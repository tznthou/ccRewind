/// <reference types="electron-vite/node" />
import { app, BrowserWindow, session } from 'electron'
import path from 'path'
import os from 'os'
import { Database } from './database'
import { registerIpcHandlers, sendIndexerStatus } from './ipc-handlers'
import { IndexerClient } from './indexerClient'
import { replayPendingWrites } from './databasePendingWrites'
import indexerWorkerPath from './indexerWorker?modulePath'
import { createMainWindow, type ReindexTrigger } from './mainWindow'

const DB_PATH = path.join(os.homedir(), '.ccrewind', 'index.db')

let db: Database | null = null
let writer: IndexerClient | null = null
let quitting = false

app.whenReady().then(() => {
  // CSP — production 由 index.html <meta> 處理；dev 放行 Vite HMR 所需
  if (!app.isPackaged) {
    const devCsp = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; font-src 'self'; connect-src 'self' ws://localhost:*"
    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
      callback({
        responseHeaders: {
          ...details.responseHeaders,
          'Content-Security-Policy': [devCsp]
        }
      })
    })
  }

  // 初始化 Database + IPC。主程序的寫入到 blockWrites 為止（建立、migration、補做上次結束時留下的寫入），
  // 之後只讀，寫入都歸索引 worker
  db = new Database(DB_PATH)
  replayPendingWrites(db, DB_PATH)
  db.blockWrites()
  const client = new IndexerClient({ workerPath: indexerWorkerPath, dbPath: DB_PATH })
  writer = client
  registerIpcHandlers(db, client)

  // 每個主視窗(包括 macOS 從 Dock 重開的)都在頁面載入完、與使用者切回來時索引(觸發在 createMainWindow 裡)
  const reindex = (trigger: ReindexTrigger): void => {
    client.triggerIndexer(sendIndexerStatus).catch((err) => {
      if (quitting) return // 結束 app 打斷的，不是失敗；沒索引完的下次啟動補
      console.error(trigger === 'load' ? 'Indexer failed:' : 'Focus reindex failed:', err)
    })
  }
  createMainWindow(reindex)

  // 留在 whenReady 裡: ready 之前 db 還沒開
  app.on('activate', () => {
    if (!quitting && BrowserWindow.getAllWindows().length === 0) {
      createMainWindow(reindex)
    }
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

app.on('will-quit', (event) => {
  if (!writer) return
  event.preventDefault()
  if (quitting) return
  quitting = true
  // 下面可能強制結束，先把 renderer 的 localStorage（主題等設定）寫進磁碟
  session.defaultSession.flushStorageData()
  writer.stop().then(({ clean }) => {
    if (!clean) return forceExit()
    db?.close()
    db = null
    app.exit(0)
  }).catch((err) => {
    console.error('Failed to stop the indexer worker:', err)
    forceExit()
  })
})

/**
 * worker 還卡在 VACUUM 這種原生呼叫裡時用。app.exit() 會等每條 worker 執行緒結束（2026-12-24 在 Electron 44 實測），
 * 等於等完整個 VACUUM；SIGKILL 不等。DB 不會壞：沒 commit 的 transaction 下次開啟時由 SQLite 復原。
 */
function forceExit(): void {
  process.kill(process.pid, 'SIGKILL')
}
