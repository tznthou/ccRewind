import { Worker } from 'node:worker_threads'
import type { ApplyExclusionResult, CompactResult, ExclusionRule, ExclusionRuleInput, IndexerProgress, IndexerStatus } from '../shared/types'
import { deserializeError, type IndexCommand, type IndexerWorkerData, type WorkerReply, type WorkerRequest, type WriteCommand, type WriteOperation, type WriteOperations } from './indexerProtocol'

/**
 * 結束 app 時最多等 worker 多久。這是給 worker 卡死用的保險：VACUUM 會被砍掉、索引停在下一個 await，正常只等
 * 已經送出的寫入做完（大量刪除可能要幾秒），那些不能打斷。
 */
export const STOP_LIMIT_MS = 30_000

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
  /** VACUUM 子程序進入點打包後的路徑 */
  vacuumPath: string
  dbPath: string
  /** 不帶就用預設的 ~/.claude 底下 */
  baseDir?: string
  tasksBaseDir?: string
}

interface PendingRequest {
  command: IndexCommand | WriteCommand
  /** applyExclusion 已經 commit 的規則：有它，之後 worker 死掉或 app 結束都不算失敗，只是沒 VACUUM */
  committedRule?: ExclusionRule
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
  private stopped: Promise<void> | null = null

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
   * 失敗時（結束 app 除外）補一個 done、帶上次成功的時間：畫面看到 done 才會離開進度列、重新讀清單。
   */
  triggerIndexer(onStatus?: (status: IndexerStatus) => void): Promise<void> {
    if (this.inFlight) return this.inFlight
    let statusError: unknown
    let last: IndexerProgress = { phase: 'scanning', progress: 0, total: 0, current: 0, skipped: 0 }
    const onProgress = (progress: IndexerProgress): void => {
      last = progress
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
      } catch (err) {
        if (!this.stopped && last.phase !== 'done') {
          try {
            onStatus?.({ ...last, phase: 'done', lastIndexedAt: this.lastIndexedAt })
          } catch { /* 要回報的是這輪失敗的原因，不是這個 */ }
        }
        throw err
      } finally {
        this.inFlight = null
      }
    })()
    this.inFlight = round
    return round
  }

  /**
   * 結束 worker。已經送出的寫入都會做完才結束；正在跑的 VACUUM 會被砍掉，沒跑完的索引停下。
   * worker 卡死時最多等 limitMs：記 log、放棄還沒確認的寫入，然後照常返回。
   */
  stop(limitMs: number = STOP_LIMIT_MS): Promise<void> {
    this.stopped ??= this.shutDown(limitMs)
    return this.stopped
  }

  private async shutDown(limitMs: number): Promise<void> {
    const { worker } = this
    if (worker) {
      let timer: NodeJS.Timeout | undefined
      const exited = await Promise.race([
        new Promise<true>((resolve) => {
          worker.once('exit', () => resolve(true))
          worker.postMessage({ id: this.nextId++, op: 'shutdown' } satisfies WorkerRequest)
        }),
        new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), limitMs) }),
      ])
      clearTimeout(timer)
      if (!exited) {
        const unconfirmed = [...this.pending.values()].filter(p => p.command.op !== 'index' && p.command.op !== 'compactDatabase' && !p.committedRule)
        console.error(`[indexer] the worker did not stop within ${limitMs} ms; giving up on ${unconfirmed.length} write(s) it has not confirmed`)
        // 不 await：卡在 JS 裡的會立刻停；卡在原生呼叫裡的要等它返回，結束程序時一樣會等
        void worker.terminate()
      }
    }
    this.worker = null
    this.settlePending(new Error('The app is quitting'))
  }

  private write<K extends WriteOperation>(op: K, args: WriteOperations[K]['args']): Promise<WriteOperations[K]['result']> {
    return this.request({ op, args } as WriteCommand) as Promise<WriteOperations[K]['result']>
  }

  private request(command: IndexCommand | WriteCommand, onProgress?: PendingRequest['onProgress']): Promise<unknown> {
    if (this.stopped) return Promise.reject(new Error('The app is quitting'))
    return new Promise((resolve, reject) => {
      const worker = this.worker ??= this.startWorker()
      const id = this.nextId++
      this.pending.set(id, { command, onProgress, resolve, reject })
      worker.postMessage({ ...command, id } satisfies WorkerRequest)
    })
  }

  private startWorker(): Worker {
    const worker = new Worker(this.options.workerPath, {
      workerData: { dbPath: this.options.dbPath, vacuumPath: this.options.vacuumPath } satisfies IndexerWorkerData,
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
        request.committedRule = reply.rule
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

  /** error 之後還會有 exit，只處理第一個；結束 app 時由 shutDown 收尾 */
  private onWorkerGone(worker: Worker, err: Error): void {
    if (this.worker !== worker || this.stopped) return
    this.worker = null
    this.settlePending(err)
  }

  /** worker 不在了：等著的請求以 err 拒絕，刪除已經 commit 的照成功回報 */
  private settlePending(err: Error): void {
    const requests = [...this.pending.values()]
    this.pending.clear()
    for (const { committedRule, resolve, reject } of requests) {
      if (committedRule) resolve({ rule: committedRule, releasedBytes: 0, vacuumed: false } satisfies ApplyExclusionResult)
      else reject(err)
    }
  }
}
