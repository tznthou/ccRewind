import BetterSqlite3 from 'better-sqlite3'

// VACUUM 子程序的進入點，由索引 worker 開（ELECTRON_RUN_AS_NODE）：node databaseVacuum.js <dbPath>
// VACUUM 是一個可能跑幾十秒、中斷不了的原生呼叫。放在自己的程序裡，worker 期間還能收訊息，結束 app 時也能單獨砍掉它：
// 沒 commit 的 VACUUM 被砍等於沒跑過，作業系統會放開它的鎖。

try {
  const db = new BetterSqlite3(process.argv[2], { fileMustExist: true })
  db.exec('VACUUM')
  // WAL 模式下 VACUUM 把整個新的 DB 寫進 WAL：不收回來，磁碟上反而多一份，要到 app 結束才消失。
  // 有人正在讀而收不了時，等滿 busy timeout 就算了（回傳 busy，不丟錯）；VACUUM 本身已經 commit，照樣算成功。
  try {
    db.pragma('wal_checkpoint(TRUNCATE)')
  } catch { /* 同上 */ }
  db.close()
} catch (err) {
  // worker 拿 stderr 當失敗原因
  console.error(err instanceof Error ? err.message : String(err))
  process.exitCode = 1
}
