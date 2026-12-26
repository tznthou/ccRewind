import { execFile, type ChildProcess } from 'node:child_process'
import { parentPort, workerData } from 'node:worker_threads'
import { setImmediate as nextTurn } from 'node:timers/promises'
import type { AppliedExclusion, CompactResult, ExclusionRuleInput } from '../shared/types'
import { Database } from './database'
import { runIndexer } from './indexer'
import { serializeError, type IndexCommand, type IndexerWorkerData, type WorkerReply, type WorkerRequest } from './indexerProtocol'

// 索引 worker 的進入點：啟動後所有 DB 寫入都由這條執行緒負責，主程序只讀。better-sqlite3 是同步的，寫入放在
// 主程序會讓整個 app 停住。這個檔案（與它 import 到的）不能碰 electron：worker 執行緒裡沒有那個模組。
//
// 三種工作：
// - 寫入：同步、很快。平常一收到就做，可以在索引的 await 之間插隊（那些時刻沒有開著的 transaction）；
//   VACUUM 子程序拿著寫入鎖時先排著，等它結束再照順序做。
// - 索引一輪、VACUUM：很久，一次只跑一個，照收到的順序（inTurn）。
//   已經有 VACUUM 在排隊或在跑時，後來的要求共用它（requestVacuum）。

if (!parentPort) throw new Error('indexerWorker must run in a worker thread')
const port = parentPort
const { dbPath, vacuumPath } = workerData as IndexerWorkerData
const db = new Database(dbPath, { existing: true })

const reply = (message: WorkerReply): void => port.postMessage(message)

/** 收到 shutdown 之後不再開始任何一輪索引或 VACUUM */
let stopping = false
/** 最後一個排進去的長工作 */
let lastTurn: Promise<unknown> = Promise.resolve()
/** 正在跑的 VACUUM 子程序，與等它放開寫入鎖的寫入 */
let vacuumChild: ChildProcess | null = null
const waitingWrites: Array<() => void> = []
/** 排隊中或正在跑的 VACUUM；沒有就是 null */
let sharedVacuum: Promise<CompactResult> | null = null

function inTurn<T>(job: () => Promise<T>): Promise<T> {
  const turn = lastTurn.then(() => {
    if (stopping) throw new Error('The app is quitting')
    return job()
  })
  lastTurn = turn.catch(() => {})
  return turn
}

function write<T>(job: () => T): T | Promise<T> {
  if (!vacuumChild) return job()
  return new Promise((resolve, reject) => {
    waitingWrites.push(() => {
      try {
        resolve(job())
      } catch (err) {
        reject(err)
      }
    })
  })
}

/** 只能在 requestVacuum 排到的那一刻呼叫 */
function runVacuum(): Promise<CompactResult> {
  const bytesBefore = db.getDbBytes()
  return new Promise((resolve, reject) => {
    vacuumChild = execFile(
      process.execPath,
      [vacuumPath, dbPath],
      { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true },
      // 子程序結束、輸出都收完才會到這裡，寫入鎖已經放開
      (err, _stdout, stderr) => {
        const bytesAfter = db.getDbBytes()
        // 要在等著的寫入之前清掉：其中的刪除這時才 commit，要的是下一個 VACUUM，不是這個跑完的
        vacuumChild = null
        sharedVacuum = null
        for (const job of waitingWrites.splice(0)) job()
        if (err) reject(new Error(`VACUUM failed: ${stderr.trim() || (err.signal ?? `exit code ${err.code}`)}`))
        else resolve({ bytesBefore, bytesAfter, releasedBytes: Math.max(0, bytesBefore - bytesAfter) })
      },
    )
  })
}

/** 等著的人共用一個 VACUUM，拿到同一個結果或同一個錯誤。失敗在這裡記一次 log，在背景跑的呼叫端就不必管結果 */
function requestVacuum(): Promise<CompactResult> {
  if (sharedVacuum) return sharedVacuum
  const requested = inTurn(runVacuum)
  sharedVacuum = requested
  requested.catch((err: unknown) => {
    if (sharedVacuum === requested) sharedVacuum = null // 子程序根本沒開成
    if (!stopping) console.error('[indexer]', err) // 結束 app 時被跳過或砍掉的不算失敗
  })
  return requested
}

// 這條執行緒自己死掉（沒接住的例外）時不能留下子程序：它拿著寫入鎖，重開的 worker 會寫不進去
process.on('exit', () => { vacuumChild?.kill('SIGKILL') })

/** 刪除 commit 就回報。空出來的空間在背景還給磁碟：那可能要等一輪索引加上 VACUUM，不該讓使用者等 */
function applyExclusion(rawRule: ExclusionRuleInput, previewedSessionIds: readonly string[]): AppliedExclusion | null {
  const deletion = db.deleteExcluded(rawRule, previewedSessionIds)
  if (!deletion) return null
  if (deletion.deletedCount > 0) void requestVacuum()
  return { rule: deletion.rule }
}

function index(id: number, { baseDir, tasksBaseDir }: IndexCommand): Promise<void> {
  return inTurn(() => runIndexer(db, (progress) => reply({ id, type: 'progress', progress }), baseDir, tasksBaseDir))
}

/** 排在前面的寫入都已經做完，或排在 VACUUM 後面：砍掉它、讓它們做完。沒跑完的索引停在目前這個 await，下次啟動照 mtime 補上 */
async function shutDown(): Promise<never> {
  stopping = true
  try {
    if (vacuumChild) {
      const { promise: ended, resolve } = Promise.withResolvers<void>()
      waitingWrites.push(resolve)
      vacuumChild.kill('SIGKILL')
      await ended
      await nextTurn() // 讓剛做完的寫入送出回覆
    }
    db.close()
  } catch (err) {
    console.error('[indexer] failed to close the database while quitting:', err)
  }
  // 不論如何都要結束：主程序在等這條執行緒
  return process.exit(0)
}

function run(request: WorkerRequest): unknown {
  switch (request.op) {
    case 'index': return index(request.id, request)
    case 'setSessionStarred': return write(() => db.setSessionStarred(...request.args))
    case 'addExclusionRule': return write(() => db.addExclusionRule(...request.args))
    case 'removeExclusionRule': return write(() => db.removeExclusionRule(...request.args))
    case 'applyExclusion': return write(() => applyExclusion(...request.args))
    case 'compactDatabase': return requestVacuum()
    case 'shutdown': return shutDown()
  }
}

port.on('message', (request: WorkerRequest) => {
  // run 在第一個 await 之前就把能做的寫入做完：排在 shutdown 前面的寫入，輪到 shutdown 時一定已經 commit 或在排隊
  new Promise((resolve) => resolve(run(request))).then(
    (value) => reply({ id: request.id, type: 'result', value }),
    (err: unknown) => reply({ id: request.id, type: 'error', error: serializeError(err) }),
  )
})
