import { closeSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import type { Database } from './database'
import type { WriteCommand } from './indexerProtocol'
import { logSafeError } from './logSafe'

// 結束 app 時還沒輪到的寫入：VACUUM 可能占住 worker 幾十秒，結束不能等它，但使用者已經按下的星號、規則也不能丟。
// 存在 DB 旁邊的檔案，下次啟動、worker 開始之前補做。

const pendingPath = (dbPath: string): string => `${dbPath}.pending.json`

/** 先寫暫存檔再改名：結束途中被砍掉也不會留下半個檔案 */
export function savePendingWrites(dbPath: string, commands: WriteCommand[]): void {
  const target = pendingPath(dbPath)
  const fd = openSync(`${target}.tmp`, 'w', 0o600)
  try {
    writeFileSync(fd, JSON.stringify(commands.map(({ op, args }) => ({ op, args }))))
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(`${target}.tmp`, target)
}

function apply(db: Database, command: WriteCommand): void {
  switch (command.op) {
    case 'setSessionStarred': return db.setSessionStarred(...command.args)
    case 'addExclusionRule': return void db.addExclusionRule(...command.args)
    case 'removeExclusionRule': return db.removeExclusionRule(...command.args)
    // 只補刪除，不補 VACUUM：這裡在主程序的啟動路徑上，空間之後可以手動壓縮
    case 'applyExclusion': return void db.deleteExcluded(...command.args)
    case 'compactDatabase': return
    default: throw new Error('unknown command')
  }
}

/** 補做上次結束時留下的寫入。要在 db.blockWrites() 之前呼叫；個別失敗只記 log，不擋啟動 */
export function replayPendingWrites(db: Database, dbPath: string): void {
  const file = pendingPath(dbPath)
  let content: string
  try {
    content = readFileSync(file, 'utf-8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.error(`[database] cannot read pending writes: ${logSafeError(err)}`)
    return
  }
  try {
    for (const command of JSON.parse(content) as WriteCommand[]) {
      try {
        apply(db, command)
      } catch (err) {
        console.error(`[database] a write left over from the last quit failed: ${logSafeError(err)}`)
      }
    }
  } catch (err) {
    console.error(`[database] pending writes are unreadable, dropped: ${logSafeError(err)}`)
  }
  try {
    rmSync(file)
  } catch (err) {
    console.error(`[database] cannot remove the pending writes file: ${logSafeError(err)}`)
  }
}
