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
  session: { defaultSession: { webRequest: { onHeadersReceived: vi.fn() }, flushStorageData: vi.fn() } },
}))
vi.mock('../src/main/database', () => ({
  Database: vi.fn(function (this: { close: () => void; blockWrites: () => void }) {
    this.close = vi.fn()
    this.blockWrites = vi.fn()
  }),
}))
vi.mock('../src/main/ipc-handlers', () => ({ registerIpcHandlers: vi.fn(), sendIndexerStatus: vi.fn() }))
vi.mock('../src/main/databasePendingWrites', () => ({ replayPendingWrites: vi.fn() }))
vi.mock('../src/main/indexerClient', () => ({
  IndexerClient: vi.fn(function (this: Record<string, unknown>) {
    this.triggerIndexer = vi.fn(() => Promise.resolve())
    this.stop = vi.fn(() => Promise.resolve({ clean: true }))
  }),
}))
// electron-vite 才認得的後綴；不換掉的話會在這個程序裡執行 worker 進入點
vi.mock('../src/main/indexerWorker?modulePath', () => ({ default: '/built/indexerWorker.js' }))
vi.mock('../src/main/mainWindow', () => ({ createMainWindow: vi.fn() }))

import { Database } from '../src/main/database'
import { registerIpcHandlers, sendIndexerStatus } from '../src/main/ipc-handlers'
import { IndexerClient } from '../src/main/indexerClient'
import { replayPendingWrites } from '../src/main/databasePendingWrites'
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
    expect(IndexerClient).toHaveBeenCalledWith({ workerPath: '/built/indexerWorker.js', dbPath: path.join(fakeHome, '.ccrewind', 'index.db') })
    expect(registerIpcHandlers).toHaveBeenCalledWith(database(), client())
    expect(createMainWindow).toHaveBeenCalledTimes(1)
    expect(reindexPassedTo(0)).toBeTypeOf('function')
  })

  it('redoes writes left over from the last quit, then blocks writes on the main connection', () => {
    expect(replayPendingWrites).toHaveBeenCalledWith(database(), path.join(fakeHome, '.ccrewind', 'index.db'))
    expect(vi.mocked(replayPendingWrites).mock.invocationCallOrder[0]).toBeLessThan(database().blockWrites.mock.invocationCallOrder[0])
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

  it('on quit waits for the worker, closes the database and exits; no window is opened meanwhile', async () => {
    let finish: (result: { clean: boolean }) => void = () => {}
    client().stop.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    const event = { preventDefault: vi.fn() }
    h.handlers['will-quit'][0](event)
    h.handlers['will-quit'][0](event) // 等待期間再按一次結束
    expect(event.preventDefault).toHaveBeenCalledTimes(2)
    expect(client().stop).toHaveBeenCalledTimes(1)
    h.handlers.activate[0]()
    expect(createMainWindow).toHaveBeenCalledTimes(2)
    expect(app.exit).not.toHaveBeenCalled()
    // 被結束打斷的那輪索引不是失敗，不留下 Indexer failed
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    client().triggerIndexer.mockRejectedValueOnce(new Error('The app is quitting'))
    reindexPassedTo(0)('load')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(error).not.toHaveBeenCalled()
    error.mockRestore()

    finish({ clean: true })
    await vi.waitFor(() => expect(app.exit).toHaveBeenCalledWith(0))
    expect(database().close).toHaveBeenCalledTimes(1)
  })
})

// 結束只會發生一次，所以每種結局各載入一次 index.ts
describe('index.ts quitting while the worker is stuck', () => {
  it.each([
    ['the worker does not stop in time', () => Promise.resolve({ clean: false })],
    ['stopping fails', () => Promise.reject(new Error('disk full'))],
  ])('kills the process instead of waiting for the thread when %s', async (_name, stop) => {
    vi.resetModules()
    vi.clearAllMocks()
    for (const key of Object.keys(h.handlers)) delete h.handlers[key]
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true)
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    await import('../src/main/index')
    await h.ready
    const { IndexerClient: Reloaded } = await import('../src/main/indexerClient')
    vi.mocked(vi.mocked(Reloaded).mock.instances[0]).stop.mockImplementationOnce(stop)
    h.handlers['will-quit'][0]({ preventDefault: vi.fn() })
    await vi.waitFor(() => expect(kill).toHaveBeenCalledWith(process.pid, 'SIGKILL'))
    expect(app.exit).not.toHaveBeenCalled()
    kill.mockRestore()
    error.mockRestore()
  })
})
