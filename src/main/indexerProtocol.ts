import type { ApplyExclusionResult, CompactResult, ExclusionRule, ExclusionRuleInput, IndexerProgress } from '../shared/types'

// 主程序與索引 worker 之間的訊息。主程序每個請求帶遞增的 id，worker 照收到的順序處理、用同一個 id 回覆。
// 回覆剛好一個 result 或 error；之前可能有 progress（index）或 committed（applyExclusion）。

/** 交給 worker 的 DB 寫入：指令名 → 參數與回傳值 */
export interface WriteOperations {
  setSessionStarred: { args: [sessionId: string, starred: boolean]; result: void }
  addExclusionRule: { args: [rule: ExclusionRuleInput]; result: ExclusionRule }
  removeExclusionRule: { args: [id: number]; result: void }
  applyExclusion: { args: [rule: ExclusionRuleInput]; result: ApplyExclusionResult }
  compactDatabase: { args: []; result: CompactResult }
}

export type WriteOperation = keyof WriteOperations

/** 一個寫入指令（op 與它的參數） */
export type WriteCommand = { [K in WriteOperation]: { op: K; args: WriteOperations[K]['args'] } }[WriteOperation]

/** baseDir / tasksBaseDir 不帶就用 scanner 的預設（~/.claude 底下） */
export interface IndexCommand {
  op: 'index'
  baseDir?: string
  tasksBaseDir?: string
}

/** shutdown 沒有回覆：worker 關掉 DB 連線後自己結束 */
export type WorkerCommand = IndexCommand | WriteCommand | { op: 'shutdown' }

export type WorkerRequest = WorkerCommand & { id: number }

/** 錯誤拆成欄位再傳：structured clone 會丟掉 code（SQLITE_BUSY 之類） */
export interface SerializedError {
  name: string
  message: string
  stack?: string
  code?: string
}

export type WorkerReply =
  | { id: number; type: 'progress'; progress: IndexerProgress }
  /** applyExclusion 的刪除與規則已經 commit，接著才 VACUUM。之後 worker 死掉或 app 結束，這個指令仍算成功 */
  | { id: number; type: 'committed'; rule: ExclusionRule }
  | { id: number; type: 'result'; value: unknown }
  | { id: number; type: 'error'; error: SerializedError }

/** new Worker 的 workerData */
export interface IndexerWorkerData {
  dbPath: string
  /** VACUUM 子程序的進入點 */
  vacuumPath: string
}

export function serializeError(err: unknown): SerializedError {
  if (!(err instanceof Error)) return { name: 'Error', message: String(err) }
  const code = (err as { code?: unknown }).code
  return { name: err.name, message: err.message, stack: err.stack, ...(typeof code === 'string' ? { code } : {}) }
}

export function deserializeError({ name, message, stack, code }: SerializedError): Error {
  const err = new Error(message)
  err.name = name
  if (stack !== undefined) err.stack = stack
  return code === undefined ? err : Object.assign(err, { code })
}
