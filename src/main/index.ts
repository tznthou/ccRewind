/// <reference types="electron-vite/node" />
import { app, BrowserWindow, session } from 'electron'
import path from 'path'
import os from 'os'
import { Database } from './database'
import { registerIpcHandlers, sendIndexerStatus } from './ipc-handlers'
import { IndexerClient } from './indexerClient'
import indexerWorkerPath from './indexerWorker?modulePath'
import databaseVacuumPath from './databaseVacuum?modulePath'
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

  // 初始化 Database + IPC。主程序的寫入到 blockWrites 為止（建立、migration），之後只讀，寫入都歸索引 worker
  db = new Database(DB_PATH)
  db.blockWrites()
  const client = new IndexerClient({ workerPath: indexerWorkerPath, vacuumPath: databaseVacuumPath, dbPath: DB_PATH })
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
  writer.stop().finally(() => {
    db?.close()
    db = null
  }).catch((err) => {
    console.error('Failed to shut down cleanly:', err)
  }).finally(() => {
    writer = null // 下面會再發一次 will-quit，這次放行，讓 Electron 照正常流程結束
    // 沒有 worker 時 stop() 立刻完成，上面整串會在這次 will-quit 返回之前就跑完。那時 Electron 還在處理這次結束，
    // app.quit() 會被忽略，接著這次又被 preventDefault 取消，app 就關到一半留在那裡。所以等事件返回後才呼叫。
    setImmediate(() => app.quit())
  })
})
