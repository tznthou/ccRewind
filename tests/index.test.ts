import path from 'node:path'
import { app } from 'electron'
import { describe, it, expect, vi, afterAll } from 'vitest'

// index.ts 是 Electron 入口: 一 import 就跑啟動流程(whenReady → 開 DB、註冊 IPC、建主視窗、掛 activate)。
// electron、DB、IPC、indexer、建視窗都換成假的就載得進來, 驗它把這些接在一起的方式。
// macOS 從 Dock 重開的視窗靠的就是 activate 那一行: 傳錯 reindex、或拿掉「沒有視窗才建」, 其他測試都不會紅
const h = vi.hoisted(() => {
  const handlers: Record<string, Array<(event?: unknown) => void>> = {}
  let resolveReady: () => void = () => {}
  const ready = new Promise<void>((resolve) => {
    resolveReady = resolve
  })
  return { handlers, ready, resolveReady: () => resolveReady(), windows: [] as unknown[] }
})

// DB 路徑走 os.homedir(): 指到暫存路徑, 萬一哪天拿掉 Database 的 mock 也碰不到真的 ~/.ccrewind
const fakeHome = await vi.hoisted(async () => {
  const os = await import('node:os')
  const nodePath = await import('node:path')
  const home = nodePath.join(os.tmpdir(), `ccrewind-index-test-${process.pid}`)
  vi.stubEnv('HOME', home)
  vi.stubEnv('USERPROFILE', home)
  return home
})

vi.mock('electron', () => ({
  app: {
    isPackaged: true, // 不走只在開發中才加的 CSP
    whenReady: () => h.ready,
    on: (event: string, handler: (event?: unknown) => void) => {
      ;(h.handlers[event] ??= []).push(handler)
    },
    quit: vi.fn(),
    exit: vi.fn(),
  },
  BrowserWindow: { getAllWindows: () => h.windows },
  session: { defaultSession: { webRequest: { onHeadersReceived: vi.fn() } } },
}))
vi.mock('../src/main/database', () => ({
  Database: vi.fn(function (this: { close: () => void; blockWrites: () => void }) {
    this.close = vi.fn()
    this.blockWrites = vi.fn()
  }),
}))
vi.mock('../src/main/ipc-handlers', () => ({ registerIpcHandlers: vi.fn(), sendIndexerStatus: vi.fn() }))
vi.mock('../src/main/indexerClient', () => ({
  IndexerClient: vi.fn(function (this: Record<string, unknown>) {
    this.triggerIndexer = vi.fn(() => Promise.resolve())
    this.stop = vi.fn(() => Promise.resolve())
  }),
}))
// electron-vite 才認得的後綴；不換掉的話會在這個程序裡執行那兩個進入點
vi.mock('../src/main/indexerWorker?modulePath', () => ({ default: '/built/indexerWorker.js' }))
vi.mock('../src/main/databaseVacuum?modulePath', () => ({ default: '/built/databaseVacuum.js' }))
vi.mock('../src/main/mainWindow', () => ({ createMainWindow: vi.fn() }))

import { Database } from '../src/main/database'
import { registerIpcHandlers, sendIndexerStatus } from '../src/main/ipc-handlers'
import { IndexerClient } from '../src/main/indexerClient'
import { createMainWindow, type ReindexTrigger } from '../src/main/mainWindow'
import '../src/main/index'

afterAll(() => {
  vi.unstubAllEnvs()
})

function reindexPassedTo(call: number): (trigger: ReindexTrigger) => void {
  return vi.mocked(createMainWindow).mock.calls[call][0]
}

const database = () => vi.mocked(vi.mocked(Database).mock.instances[0])
const client = () => vi.mocked(vi.mocked(IndexerClient).mock.instances[0])

// 同一次 app 啟動, 依序跑(index.ts 只會 import 一次)
describe('index.ts start-up wiring', () => {
  it('does nothing before the app is ready, not even listening for activate', () => {
    expect(Database).not.toHaveBeenCalled()
    expect(createMainWindow).not.toHaveBeenCalled()
    expect(h.handlers.activate).toBeUndefined()
  })

  it('opens the database under the home directory, registers IPC and creates the main window once ready', async () => {
    h.resolveReady()
    await h.ready
    expect(Database).toHaveBeenCalledWith(path.join(fakeHome, '.ccrewind', 'index.db'))
    expect(IndexerClient).toHaveBeenCalledWith({
      workerPath: '/built/indexerWorker.js', vacuumPath: '/built/databaseVacuum.js', dbPath: path.join(fakeHome, '.ccrewind', 'index.db'),
    })
    expect(registerIpcHandlers).toHaveBeenCalledWith(database(), client())
    expect(createMainWindow).toHaveBeenCalledTimes(1)
    expect(reindexPassedTo(0)).toBeTypeOf('function')
  })

  it('blocks writes on the main connection', () => {
    expect(database().blockWrites).toHaveBeenCalledTimes(1)
  })

  it('indexes through the worker client with the status sender', () => {
    reindexPassedTo(0)('load')
    expect(client().triggerIndexer).toHaveBeenCalledWith(sendIndexerStatus)
  })

  it('logs a failed index, with a message for each trigger, instead of leaving the rejection unhandled', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    client().triggerIndexer.mockRejectedValueOnce(new Error('scan failed'))
    reindexPassedTo(0)('load')
    client().triggerIndexer.mockRejectedValueOnce(new Error('scan failed'))
    reindexPassedTo(0)('focus')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(error.mock.calls.map((args) => args[0])).toEqual(['Indexer failed:', 'Focus reindex failed:'])
    error.mockRestore()
  })

  // macOS: 關掉最後一個視窗 app 還在, 點 Dock 由 activate 重建; 重建的視窗要拿到同一個 reindex 才會索引
  it('on activate creates a window only when none is open, with the same reindex', () => {
    expect(h.handlers.activate).toHaveLength(1)
    h.windows.push({})
    h.handlers.activate[0]()
    expect(createMainWindow).toHaveBeenCalledTimes(1)
    h.windows.length = 0
    h.handlers.activate[0]()
    expect(createMainWindow).toHaveBeenCalledTimes(2)
    expect(reindexPassedTo(1)).toBe(reindexPassedTo(0))
  })

  it('on quit waits for the worker, closes the database and quits normally; no window is opened meanwhile', async () => {
    let finish: () => void = () => {}
    client().stop.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    const event = { preventDefault: vi.fn() }
    h.handlers['will-quit'][0](event)
    h.handlers['will-quit'][0](event) // 等待期間再按一次結束
    expect(event.preventDefault).toHaveBeenCalledTimes(2)
    expect(client().stop).toHaveBeenCalledTimes(1)
    h.handlers.activate[0]()
    expect(createMainWindow).toHaveBeenCalledTimes(2)
    expect(app.quit).not.toHaveBeenCalled()
    // 被結束打斷的那輪索引不是失敗，不留下 Indexer failed
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    client().triggerIndexer.mockRejectedValueOnce(new Error('The app is quitting'))
    reindexPassedTo(0)('load')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(error).not.toHaveBeenCalled()
    error.mockRestore()

    finish()
    await vi.waitFor(() => expect(app.quit).toHaveBeenCalledTimes(1))
    expect(database().close).toHaveBeenCalledTimes(1)
    expect(app.exit).not.toHaveBeenCalled()

    // app.quit() 會再發一次 will-quit：這次要放行，不能又攔下來繞圈
    h.handlers['will-quit'][0](event)
    expect(event.preventDefault).toHaveBeenCalledTimes(2)
    expect(client().stop).toHaveBeenCalledTimes(1)
  })
})

// 還沒有 worker 時（頁面載入前就結束、worker 當掉後沒有新的要求）stop() 立刻完成
describe('index.ts quitting without a worker', () => {
  it('calls app.quit() only after the will-quit event has returned, and only once', async () => {
    vi.resetModules()
    vi.clearAllMocks()
    for (const key of Object.keys(h.handlers)) delete h.handlers[key]
    await import('../src/main/index')
    await h.ready
    h.handlers['will-quit'][0]({ preventDefault: vi.fn() })
    // Electron 會在事件返回前跑完所有 microtask，這期間呼叫 app.quit() 會被忽略
    for (let i = 0; i < 100; i++) await Promise.resolve()
    expect(app.quit).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(app.quit).toHaveBeenCalledTimes(1))
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(app.quit).toHaveBeenCalledTimes(1)
  })
})

// 結束只會發生一次，所以另外載入一次 index.ts
describe('index.ts quitting when something fails', () => {
  it.each(['stopping the worker', 'closing the database'])('%s fails: logs it and still quits', async (failure) => {
    vi.resetModules()
    vi.clearAllMocks()
    for (const key of Object.keys(h.handlers)) delete h.handlers[key]
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    await import('../src/main/index')
    await h.ready
    const { IndexerClient: ReloadedClient } = await import('../src/main/indexerClient')
    const { Database: ReloadedDatabase } = await import('../src/main/database')
    const { close } = vi.mocked(vi.mocked(ReloadedDatabase).mock.instances[0])
    if (failure === 'closing the database') close.mockImplementationOnce(() => { throw new Error('broken') })
    else vi.mocked(vi.mocked(ReloadedClient).mock.instances[0]).stop.mockRejectedValueOnce(new Error('broken'))
    h.handlers['will-quit'][0]({ preventDefault: vi.fn() })
    await vi.waitFor(() => expect(app.quit).toHaveBeenCalledTimes(1))
    expect(close).toHaveBeenCalledTimes(1)
    expect(error).toHaveBeenCalledWith('Failed to shut down cleanly:', expect.objectContaining({ message: 'broken' }))
    error.mockRestore()
  })
})
