import { parentPort, workerData } from 'node:worker_threads'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { Database } from './database'
import { runIndexer } from './indexer'
import { serializeError, type IndexerWorkerData, type WorkerReply, type WorkerRequest } from './indexerProtocol'

// 索引 worker 的進入點：啟動後所有 DB 寫入都在這條執行緒上，主程序只讀。better-sqlite3 是同步的，寫入放在
// 主程序會讓整個 app 停住。這個檔案（與它 import 到的）不能碰 electron：worker 執行緒裡沒有那個模組。
//
// 指令之間不必搶鎖：寫入都是同步的，只會在索引的 await 之間插隊，那些時刻沒有開著的 transaction。

if (!parentPort) throw new Error('indexerWorker must run in a worker thread')
const port = parentPort
const db = new Database((workerData as IndexerWorkerData).dbPath, { existing: true })

/** 正在跑的那一輪索引；主程序會合併觸發，同時最多一輪 */
let round: Promise<void> | null = null

const reply = (message: WorkerReply): void => port.postMessage(message)

async function roundFinished(): Promise<void> {
  // 成敗由發起索引的那個請求回報，這裡只等它結束
  while (round) await round.catch(() => {})
}

// 單純的寫入在第一個 await 之前就做完：排在 shutdown 前面的寫入，輪到 shutdown 時一定已經 commit
async function run(request: WorkerRequest): Promise<unknown> {
  switch (request.op) {
    case 'index': {
      await roundFinished()
      round = runIndexer(
        db,
        (progress) => reply({ id: request.id, type: 'progress', progress }),
        request.baseDir,
        request.tasksBaseDir,
      )
      try {
        return await round
      } finally {
        round = null
      }
    }
    case 'setSessionStarred':
      return db.setSessionStarred(...request.args)
    case 'addExclusionRule':
      return db.addExclusionRule(...request.args)
    case 'removeExclusionRule':
      return db.removeExclusionRule(...request.args)
    case 'applyExclusion': {
      const deletion = db.deleteExcluded(...request.args)
      reply({ id: request.id, type: 'committed' })
      // VACUUM 會占住這條執行緒幾十秒，先讓已經在排隊的指令（包含 shutdown）跑完
      await nextTurn()
      return { rule: deletion.rule, ...db.vacuumAfterDelete(deletion) }
    }
    case 'compactDatabase':
      await roundFinished()
      return db.compactDatabase()
    case 'shutdown':
      // 收到時不會有開著的 transaction。沒跑完的索引就停在這裡，沒寫到的 session 下次啟動照 mtime 補上
      db.close()
      return process.exit(0)
  }
}

port.on('message', (request: WorkerRequest) => {
  run(request).then(
    (value) => reply({ id: request.id, type: 'result', value }),
    (err: unknown) => reply({ id: request.id, type: 'error', error: serializeError(err) }),
  )
})
