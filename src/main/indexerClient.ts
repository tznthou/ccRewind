import { Worker } from 'node:worker_threads'
import { setImmediate as nextTurn } from 'node:timers/promises'
import type { ApplyExclusionResult, CompactResult, ExclusionRule, ExclusionRuleInput, IndexerProgress, IndexerStatus } from '../shared/types'
import { savePendingWrites } from './databasePendingWrites'
import { deserializeError, type IndexCommand, type IndexerWorkerData, type WorkerReply, type WorkerRequest, type WriteCommand, type WriteOperation, type WriteOperations } from './indexerProtocol'

/**
 * 結束 app 時最多等 worker 多久。單一 session 的寫入在 3 GB 的 DB 上量到最長約 0.5 秒，這是它的六倍；
 * 會超過的只有 VACUUM 與特別大的檔案，兩者都可以中斷（SQLite 重開時復原），不值得讓使用者等。
 */
export const STOP_TIMEOUT_MS = 3000

/** ipc-handlers 需要的部分：啟動後的寫入與索引都經過它 */
export interface DatabaseWriter {
  setSessionStarred(sessionId: string, starred: boolean): Promise<void>
  addExclusionRule(rule: ExclusionRuleInput): Promise<ExclusionRule>
  removeExclusionRule(id: number): Promise<void>
  applyExclusion(rule: ExclusionRuleInput): Promise<ApplyExclusionResult>
  compactDatabase(): Promise<CompactResult>
  triggerIndexer(onStatus?: (status: IndexerStatus) => void): Promise<void>
}

export interface IndexerClientOptions {
  /** worker 進入點打包後的路徑。由外面傳入：`?modulePath` 只有 electron-vite 認得，測試自己打包 */
  workerPath: string
  dbPath: string
  /** 不帶就用預設的 ~/.claude 底下 */
  baseDir?: string
  tasksBaseDir?: string
}

interface PendingRequest {
  command: IndexCommand | WriteCommand
  /** worker 回報已 commit（applyExclusion 還在 VACUUM） */
  committed: boolean
  onProgress?: (progress: IndexerProgress) => void
  resolve: (value: unknown) => void
  reject: (err: Error) => void
}

/**
 * 主程序這端的索引 worker。worker 第一次用到才開，之後一直留著；死掉的話把等著的請求全部 reject，
 * 下一個請求會開新的。
 */
export class IndexerClient implements DatabaseWriter {
  private worker: Worker | null = null
  private readonly pending = new Map<number, PendingRequest>()
  private nextId = 1
  private inFlight: Promise<void> | null = null
  private lastIndexedAt: string | null = null
  private stopped: Promise<{ clean: boolean }> | null = null

  constructor(private readonly options: IndexerClientOptions) {}

  setSessionStarred(sessionId: string, starred: boolean): Promise<void> {
    return this.write('setSessionStarred', [sessionId, starred])
  }

  addExclusionRule(rule: ExclusionRuleInput): Promise<ExclusionRule> {
    return this.write('addExclusionRule', [rule])
  }

  removeExclusionRule(id: number): Promise<void> {
    return this.write('removeExclusionRule', [id])
  }

  applyExclusion(rule: ExclusionRuleInput): Promise<ApplyExclusionResult> {
    return this.write('applyExclusion', [rule])
  }

  /** 會等正在跑的那一輪索引結束才開始 */
  compactDatabase(): Promise<CompactResult> {
    return this.write('compactDatabase', [])
  }

  /**
   * 觸發索引（in-flight 合併）：focus auto-trigger 與手動 sync now 共用此入口，已在跑就 return 同一 Promise。
   * 完成時把 IndexerProgress 補成 IndexerStatus（done 時帶 lastIndexedAt）後給 caller。
   */
  triggerIndexer(onStatus?: (status: IndexerStatus) => void): Promise<void> {
    if (this.inFlight) return this.inFlight
    let statusError: unknown
    const onProgress = (progress: IndexerProgress): void => {
      if (progress.phase === 'done') this.lastIndexedAt = new Date().toISOString()
      if (statusError !== undefined) return
      try {
        onStatus?.({ ...progress, lastIndexedAt: progress.phase === 'done' ? this.lastIndexedAt : null })
      } catch (err) {
        // 這裡在 worker 的訊息事件裡，丟出去會變成主程序的 uncaught exception；留到這輪結束再 reject
        statusError = err ?? new Error('status callback failed')
      }
    }
    const { baseDir, tasksBaseDir } = this.options
    const round = (async () => {
      try {
        await this.request({ op: 'index', baseDir, tasksBaseDir }, onProgress)
        if (statusError !== undefined) throw statusError
      } finally {
        this.inFlight = null
      }
    })()
    this.inFlight = round
    return round
  }

  /**
   * 結束 worker，最多等 timeoutMs。已經送出的寫入排在 shutdown 前面，正常情況都會做完；等不到（VACUUM 還在跑）
   * 就把還沒 commit 的寫入存檔，下次啟動補做（databasePendingWrites）。
   * clean 是 false 時 worker 還卡在原生呼叫裡：正常結束程序會等它跑完，呼叫端要強制結束。
   */
  stop(timeoutMs: number = STOP_TIMEOUT_MS): Promise<{ clean: boolean }> {
    this.stopped ??= this.shutDown(timeoutMs)
    return this.stopped
  }

  private async shutDown(timeoutMs: number): Promise<{ clean: boolean }> {
    const { worker } = this
    let clean = true
    if (worker) {
      let timer: NodeJS.Timeout | undefined
      clean = await Promise.race([
        new Promise<true>((resolve) => {
          worker.once('exit', () => resolve(true))
          worker.postMessage({ id: this.nextId++, op: 'shutdown' } satisfies WorkerRequest)
        }),
        new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs) }),
      ])
      clearTimeout(timer)
      if (!clean) {
        // 不 await（它要等原生呼叫跑完）：只是讓 worker 不再執行下一個指令，免得存檔的寫入又被做一次
        void worker.terminate()
        // 已經送到、還沒處理的回覆先收完，才知道哪些真的沒做
        await nextTurn()
      }
    }
    const unfinished = [...this.pending.values()].filter(p => !p.committed).map(p => p.command)
      .filter((c): c is WriteCommand => c.op !== 'index' && c.op !== 'compactDatabase')
    try {
      if (unfinished.length > 0) savePendingWrites(this.options.dbPath, unfinished)
    } finally {
      this.worker = null
      this.rejectPending(new Error('The app is quitting'))
    }
    return { clean }
  }

  private write<K extends WriteOperation>(op: K, args: WriteOperations[K]['args']): Promise<WriteOperations[K]['result']> {
    return this.request({ op, args } as WriteCommand) as Promise<WriteOperations[K]['result']>
  }

  private request(command: IndexCommand | WriteCommand, onProgress?: PendingRequest['onProgress']): Promise<unknown> {
    if (this.stopped) return Promise.reject(new Error('The app is quitting'))
    return new Promise((resolve, reject) => {
      const worker = this.worker ??= this.startWorker()
      const id = this.nextId++
      this.pending.set(id, { command, committed: false, onProgress, resolve, reject })
      worker.postMessage({ ...command, id } satisfies WorkerRequest)
    })
  }

  private startWorker(): Worker {
    const worker = new Worker(this.options.workerPath, {
      workerData: { dbPath: this.options.dbPath } satisfies IndexerWorkerData,
    })
    worker.on('message', (reply: WorkerReply) => this.onReply(reply))
    // 沒有 error 監聽的話，worker 裡沒接住的例外會變成主程序的 uncaught exception
    worker.on('error', (err) => this.onWorkerGone(worker, err instanceof Error ? err : new Error(String(err))))
    worker.on('exit', (code) => this.onWorkerGone(worker, new Error(`Indexer worker exited unexpectedly (code ${code})`)))
    return worker
  }

  private onReply(reply: WorkerReply): void {
    const request = this.pending.get(reply.id)
    if (!request) return
    switch (reply.type) {
      case 'progress':
        request.onProgress?.(reply.progress)
        return
      case 'committed':
        request.committed = true
        return
      case 'result':
        this.pending.delete(reply.id)
        request.resolve(reply.value)
        return
      case 'error':
        this.pending.delete(reply.id)
        request.reject(deserializeError(reply.error))
    }
  }

  /** error 之後還會有 exit，只處理第一個；結束 app 時由 shutDown 收尾（它要先挑出沒做完的寫入） */
  private onWorkerGone(worker: Worker, err: Error): void {
    if (this.worker !== worker || this.stopped) return
    this.worker = null
    this.rejectPending(err)
  }

  private rejectPending(err: Error): void {
    const requests = [...this.pending.values()]
    this.pending.clear()
    for (const request of requests) request.reject(err)
  }
}
