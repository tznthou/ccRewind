import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import os from 'node:os'
import { mkdtemp, rm, mkdir, writeFile, utimes } from 'node:fs/promises'
import BetterSqlite3 from 'better-sqlite3'
import { Database } from '../src/main/database'
import { IndexerClient, type IndexerClientOptions } from '../src/main/indexerClient'
import { runIndexer } from '../src/main/indexer'
import type { AppliedExclusion, CompactResult, ExclusionRuleInput, IndexerProgress, IndexerStatus } from '../src/shared/types'
import { buildIndexerFiles, holdVacuum, wrapIndexerWorker, type BuiltFiles } from './fixtures/indexerWorker'

// 這裡開的都是真的 worker 執行緒、真的 VACUUM 子程序與真的 DB 檔，沒有 mock

let buildDir: string
let built: BuiltFiles
let tmpDir: string
let baseDir: string
let tasksDir: string
let dbPath: string
/** 主程序那條連線：跟正式版一樣，開好之後只讀 */
let db: Database
const clients: IndexerClient[] = []

beforeAll(async () => {
  buildDir = await mkdtemp(path.join(os.tmpdir(), 'ccrewind-worker-build-'))
  built = await buildIndexerFiles(buildDir)
})
afterAll(() => rm(buildDir, { recursive: true, force: true }))

beforeEach(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ccrewind-client-'))
  baseDir = path.join(tmpDir, 'projects')
  tasksDir = path.join(tmpDir, 'tasks')
  dbPath = path.join(tmpDir, 'test.db')
  db = new Database(dbPath)
  db.blockWrites()
})

afterEach(async () => {
  await Promise.all(clients.splice(0).map(c => c.stop()))
  db.close()
  await rm(tmpDir, { recursive: true, force: true, maxRetries: 5 })
})

function createClient(overrides: Partial<IndexerClientOptions> = {}): IndexerClient {
  const client = new IndexerClient({ ...built, dbPath, baseDir, tasksBaseDir: tasksDir, ...overrides })
  clients.push(client)
  return client
}

const byProject = (projectId: string): ExclusionRuleInput => ({ projectId, dateFrom: null, dateTo: null })

/** 預覽完馬上按確認 */
const applyPreviewed = (client: IndexerClient, rule: ExclusionRuleInput): Promise<AppliedExclusion | null> =>
  client.applyExclusion(rule, db.previewExclusionMatches(rule).sessionIds)

const user = (uuid: string, timestamp: string, content: string): object => ({
  type: 'user', uuid, timestamp, sessionId: 's', version: '2.0.1', message: { role: 'user', content },
})

let written = 0
async function writeJsonl(file: string, lines: object[]): Promise<void> {
  // mtime 決定索引順序，給每個檔案固定的先後。要在第一個 await 之前取號：平行寫檔時照呼叫順序，不照誰先寫完
  const mtime = new Date(Date.UTC(2024, 5, 1) + written++ * 60_000)
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, lines.map(l => JSON.stringify(l)).join('\n'))
  await utimes(file, mtime, mtime)
}

/** 每種資料都有一點：工具呼叫（session_files）、resume 的 replay、純 replay 帶 subagent、不認得的 type（進 message_archive）、task */
async function writeRichFixture(extra: object[] = []): Promise<void> {
  const assistant = {
    type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: '2024-06-01T10:00:05.000Z', requestId: 'req-1', sessionId: 's',
    message: {
      role: 'assistant', model: 'claude-test', usage: { input_tokens: 10, output_tokens: 20 },
      content: [
        { type: 'text', text: 'Reading the config' },
        { type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: '/repo/config.ts', old_string: 'a', new_string: 'b' } },
      ],
    },
  }
  const unknownType = { type: 'brand-new-type', payload: 1 }
  const first = user('u1', '2024-06-01T10:00:00.000Z', 'Deploy the giraffe service')
  await writeJsonl(path.join(baseDir, '-proj-a', 'first.jsonl'), [first, assistant, unknownType, ...extra])
  await writeJsonl(path.join(baseDir, '-proj-a', 'resumed.jsonl'), [first, assistant, user('u2', '2024-06-02T10:00:00.000Z', 'Continue with zebra'), unknownType])
  await writeJsonl(path.join(baseDir, '-proj-b', 'replay.jsonl'), [first])
  await writeJsonl(path.join(baseDir, '-proj-b', 'replay', 'subagents', 'agent-1.jsonl'), [user('s1', '2024-06-02T11:00:00.000Z', 'subagent work')])
  await writeJsonl(path.join(tasksDir, 'first', '1.json'), [{ id: '1', subject: 'Ship', description: 'd', status: 'pending', blocks: [], blockedBy: [] }])
}

/** 很多個小 session：讓一輪索引長到能在中途下指令 */
async function writeManySessions(projectId: string, count: number): Promise<void> {
  await Promise.all(Array.from({ length: count }, (_, i) => {
    const id = `${projectId.slice(1)}-${String(i).padStart(3, '0')}`
    return writeJsonl(path.join(baseDir, projectId, `${id}.jsonl`),
      Array.from({ length: 20 }, (_, n) => user(`${id}-u${n}`, '2024-06-01T10:00:00.000Z', `message ${n}`)))
  }))
}

const TABLES = ['projects', 'sessions', 'messages', 'message_content', 'message_archive', 'session_files', 'subagent_sessions', 'session_tasks']

/** 所有索引寫入的列（去掉寫入當下的時間），加上兩個 FTS 索引實際查得到什麼 */
function dump(database: Database): Record<string, unknown> {
  const tables = TABLES.map(table => [table, database.rawAll<Record<string, unknown>>(`SELECT * FROM ${table}`)
    .map(row => JSON.stringify({ ...row, created_at: undefined, updated_at: undefined })).sort()])
  const matches = ['giraffe', 'zebra', 'config', 'subagent'].map(word => [`fts:${word}`, {
    sessions: database.rawAll('SELECT rowid FROM sessions_fts WHERE sessions_fts MATCH ? ORDER BY rowid', word),
    messages: database.rawAll('SELECT rowid FROM messages_fts WHERE messages_fts MATCH ? ORDER BY rowid', word),
  }])
  return Object.fromEntries([...tables, ...matches])
}

const integrity = (database: Database): unknown => database.rawAll('PRAGMA integrity_check')

/** zombie 算死了：開它的 worker 比它先走時沒人回收，會在程序表留到主程序結束，但鎖與檔案都已經放開 */
const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return process.platform === 'win32' || !execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf-8' }).startsWith('Z')
  } catch {
    return false
  }
}

/** 用另一條連線試搶寫入鎖，搶不到立刻放棄 */
function writeLockIsFree(): boolean {
  const probe = new Database(dbPath, { existing: true })
  try {
    probe.rawAll('PRAGMA busy_timeout = 0')
    probe.runTransaction(() => {})
    return true
  } catch (err) {
    if ((err as { code?: string }).code === 'SQLITE_BUSY') return false
    throw err
  } finally {
    probe.close()
  }
}

async function waitUntil(condition: () => boolean): Promise<void> {
  await vi.waitFor(() => { if (!condition()) throw new Error('not yet') }, { timeout: 5000, interval: 5 })
}

describe('indexing through the worker', () => {
  it('leaves the same rows and reports the same progress as running runIndexer directly, also on a second round', async () => {
    await writeRichFixture()
    const direct = new Database(path.join(tmpDir, 'direct.db'))
    const client = createClient()
    try {
      for (const round of ['first', 'incremental']) {
        if (round === 'incremental') {
          await writeRichFixture([user('u9', '2024-06-03T10:00:00.000Z', 'later')])
        }
        const expected: IndexerProgress[] = []
        await runIndexer(direct, p => expected.push(p), baseDir, tasksDir)
        const statuses: IndexerStatus[] = []
        await client.triggerIndexer(s => statuses.push(s))

        const actual = dump(db)
        expect(actual).toEqual(dump(direct))
        // 比對的不是兩份空資料
        for (const table of TABLES) expect(actual[table], table).not.toEqual([])
        expect((actual['fts:giraffe'] as { sessions: unknown[] }).sessions).not.toEqual([])

        // toEqual 把值是 undefined 的欄位當成沒有
        expect(statuses.map(s => ({ ...s, lastIndexedAt: undefined }))).toEqual(expected)
        expect(statuses[0].phase).toBe('scanning')
        expect(statuses.at(-1)!.phase).toBe('done')
        expect(statuses.slice(0, -1).every(s => s.lastIndexedAt === null)).toBe(true)
        expect(Date.parse(statuses.at(-1)!.lastIndexedAt!)).toBeGreaterThan(Date.now() - 60_000)
      }
    } finally {
      direct.close()
    }
  })

  it('merges triggers while a round is running and starts a new round afterwards', async () => {
    await writeRichFixture()
    const client = createClient()
    const ignored = vi.fn()
    const first = client.triggerIndexer()
    expect(client.triggerIndexer(ignored)).toBe(first)
    await first
    expect(ignored).not.toHaveBeenCalled()
    const next = vi.fn()
    await client.triggerIndexer(next)
    expect(next).toHaveBeenCalled()
  })

  it('a failed round ends with one final status carrying the last successful time; the next success updates it', async () => {
    await writeManySessions('-proj', 20)
    // 每個 worker 都在 marker 存在時死在途中
    const wrapped = wrapIndexerWorker(built.workerPath, tmpDir, `
      const post = parentPort.postMessage.bind(parentPort)
      parentPort.postMessage = (m) => {
        post(m)
        if (fs.existsSync(marker) && m.type === 'progress' && m.progress.current === 5) setImmediate(() => { throw new Error('boom') })
      }`)
    const client = createClient({ workerPath: wrapped.workerPath })
    const round = async (): Promise<IndexerStatus[]> => {
      const statuses: IndexerStatus[] = []
      await client.triggerIndexer(s => statuses.push(s)).catch((err: Error) => expect(err.message).toBe('boom'))
      return statuses
    }

    await writeFile(wrapped.marker, '')
    const failedFirst = await round()
    expect(failedFirst.filter(s => s.phase === 'done')).toEqual([expect.objectContaining({ lastIndexedAt: null, failed: true })])
    expect(failedFirst.at(-1)!.phase).toBe('done')

    await rm(wrapped.marker)
    const succeeded = await round()
    const time = succeeded.at(-1)!.lastIndexedAt
    expect(time).not.toBeNull()
    expect(succeeded.filter(s => s.phase === 'done')).toHaveLength(1)
    expect(succeeded.some(s => s.failed)).toBe(false)

    await writeManySessions('-proj', 20)
    await writeFile(wrapped.marker, '')
    await new Promise(resolve => setTimeout(resolve, 5)) // 時間往前走，誤更新才看得出來
    const failedAgain = await round()
    expect(failedAgain.filter(s => s.phase === 'done')).toEqual([expect.objectContaining({ lastIndexedAt: time, failed: true })])
    expect(failedAgain.at(-1)!.phase).toBe('done')
  })

  it('rejects when the status callback throws, without an uncaught exception, and the next round works', async () => {
    await writeRichFixture()
    const client = createClient()
    await expect(client.triggerIndexer(() => { throw new Error('window is gone') })).rejects.toThrow('window is gone')
    await expect(client.triggerIndexer()).resolves.toBeUndefined()
  })
})

describe('write commands during a round', () => {
  it('stars, rules and exclusions succeed mid-round; compact waits for the round; excluded sessions stay out', async () => {
    await writeManySessions('-keep', 60)
    await writeManySessions('-drop', 60)
    const client = createClient()
    await client.triggerIndexer()
    // 全部改過 mtime：第二輪每個 session 都要重新索引
    await writeManySessions('-keep', 60)
    await writeManySessions('-drop', 60)

    const order: string[] = []
    const log = <T>(name: string, p: Promise<T>): Promise<T> => p.then((v) => { order.push(name); return v })
    let commands: Promise<unknown> | undefined
    let deletedMidRound = false
    await log('round', client.triggerIndexer((status) => {
      if (status.phase === 'done') order.push('done')
      else if (commands && db.getExclusionRules().some(r => r.mode === 'delete')) deletedMidRound = true
      if (status.phase !== 'indexing' || commands) return
      commands = Promise.all([
        log('compact', client.compactDatabase()),
        log('star', client.setSessionStarred('keep-000', true)),
        log('add+remove', client.addExclusionRule(byProject('-keep')).then(rule => client.removeExclusionRule(rule.id))),
        log('apply', applyPreviewed(client, byProject('-drop'))),
      ])
    }))
    const [compacted, , , applied] = await commands as [{ bytesBefore: number }, void, void, unknown]

    // 寫入在這輪還沒結束時就做完了，apply 也是：刪完就回，不等 VACUUM。compact 等到這輪之後
    for (const name of ['star', 'add+remove', 'apply']) expect(order.indexOf(name), order.join()).toBeLessThan(order.indexOf('done'))
    expect(order.indexOf('compact'), order.join()).toBeGreaterThan(order.indexOf('done'))
    expect(deletedMidRound).toBe(true)
    expect(compacted.bytesBefore).toBeGreaterThan(0)
    expect(applied).toEqual({ rule: db.getExclusionRules()[0] })

    expect(db.getSessions('-keep')).toHaveLength(60)
    expect(db.getSessions('-keep').filter(s => s.starred).map(s => s.id)).toEqual(['keep-000'])
    expect(db.getSessions('-drop')).toEqual([])
    expect(db.getExclusionRules().map(r => [r.projectId, r.mode])).toEqual([['-drop', 'delete']])
    expect(integrity(db)).toEqual([{ integrity_check: 'ok' }])
  })

  it.each([
    ['a whole project', byProject('-drop')],
    ['a date range', { projectId: null, dateFrom: '2024-05-31', dateTo: '2024-06-02' }],
  ])('%s: a session indexed while the deletion waits for its turn stops the whole deletion', async (_name, rule) => {
    await writeManySessions('-drop', 3)
    // 索引寫入是同步的，寫到一半送來的刪除要等 worker 有空才輪到。這裡把刪除扣到新的那場寫完才交給 worker，固定住這個順序
    const wrapped = wrapIndexerWorker(built.workerPath, tmpDir, `
      const on = parentPort.on.bind(parentPort)
      const post = parentPort.postMessage.bind(parentPort)
      let deliver
      parentPort.on = (event, handle) => on(event, (m) => {
        if (m.op === 'applyExclusion' && fs.existsSync(marker)) deliver = () => handle(m)
        else handle(m)
      })
      parentPort.postMessage = (m) => {
        post(m)
        if (deliver && m.type === 'progress' && m.progress.current === 1) { fs.rmSync(marker); deliver(); deliver = undefined }
      }`)
    const client = createClient({ workerPath: wrapped.workerPath })
    await client.triggerIndexer()
    await client.setSessionStarred('drop-000', true)

    const { sessionIds } = db.previewExclusionMatches(rule)
    await writeFile(wrapped.marker, '')
    const applied = client.applyExclusion(rule, sessionIds)
    expect(db.getSessions('-drop')).toHaveLength(3) // 送出刪除的這一刻還沒有新的那場
    await writeJsonl(path.join(baseDir, '-drop', 'late.jsonl'), [user('late-1', '2024-06-01T10:00:00.000Z', 'late')])
    await writeJsonl(path.join(baseDir, '-drop', 'later.jsonl'), [user('later-1', '2024-06-01T10:00:00.000Z', 'later')])
    const round = client.triggerIndexer()
    await expect(applied).resolves.toBeNull()
    await round

    expect(db.getSessions('-drop').map(s => s.id).sort()).toEqual(['drop-000', 'drop-001', 'drop-002', 'late', 'later'])
    expect(db.getSessions('-drop').filter(s => s.starred).map(s => s.id)).toEqual(['drop-000'])
    expect(db.getExclusionRules()).toEqual([])
    // 重新預覽過就照常刪
    await expect(applyPreviewed(client, rule)).resolves.toMatchObject({ rule: { mode: 'delete' } })
    expect(db.getSessions('-drop')).toEqual([])
  })

  it('a refused deletion does not start a VACUUM', async () => {
    const held = holdVacuum(built.vacuumPath, tmpDir)
    held.release() // 只用它來數開過幾個子程序
    await writeManySessions('-drop', 3)
    const client = createClient({ vacuumPath: held.vacuumPath })
    await client.triggerIndexer()
    await expect(client.applyExclusion(byProject('-drop'), ['drop-000', 'drop-001'])).resolves.toBeNull()
    await client.triggerIndexer() // 排在任何多出來的 VACUUM 後面
    expect(held.starts()).toBe(0)
  })

  it('passes an error from the database back to the caller and keeps the same worker', async () => {
    const wrapped = wrapIndexerWorker(built.workerPath, tmpDir, `fs.appendFileSync(marker, 'start;')`)
    const client = createClient({ workerPath: wrapped.workerPath })
    await expect(client.setSessionStarred('nope', true)).rejects.toThrow('Session not found')
    await expect(client.triggerIndexer()).resolves.toBeUndefined()
    expect(readFileSync(wrapped.marker, 'utf-8')).toBe('start;')
  })
})

describe('VACUUM in a child process', () => {
  async function indexedClient(overrides: Partial<IndexerClientOptions> = {}): Promise<IndexerClient> {
    await writeManySessions('-keep', 3)
    await writeManySessions('-drop', 3)
    const client = createClient(overrides)
    await client.triggerIndexer()
    return client
  }

  it('writes and a round arriving meanwhile wait in order, then all succeed; reads are not blocked', async () => {
    const held = holdVacuum(built.vacuumPath, tmpDir)
    const client = await indexedClient({ vacuumPath: held.vacuumPath })
    const order: string[] = []
    const log = (name: string) => (): void => { order.push(name) }
    const compact = client.compactDatabase().then(log('compact'))
    await waitUntil(() => held.pid() !== undefined)

    const writes = [
      client.setSessionStarred('keep-000', true).then(log('star')),
      client.setSessionStarred('keep-000', false).then(log('unstar')),
      client.addExclusionRule(byProject('-keep')).then(log('add')),
      applyPreviewed(client, byProject('-drop')).then(log('apply')),
    ]
    const statuses: IndexerStatus[] = []
    const round = client.triggerIndexer(s => statuses.push(s)).then(log('round'))
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(order).toEqual([])
    expect(statuses).toEqual([]) // 這輪還沒開始
    const started = performance.now()
    expect(db.getSessions('-drop')).toHaveLength(3)
    expect(performance.now() - started).toBeLessThan(100)

    held.release()
    await Promise.all([compact, round, ...writes])
    expect(order.filter(name => name !== 'compact')).toEqual(['star', 'unstar', 'add', 'apply', 'round'])
    expect(db.getSessions('-keep').some(s => s.starred)).toBe(false)
    expect(db.getSessions('-drop')).toEqual([])
    // 刪除 commit 時前一個 VACUUM 已經結束，不能算在它頭上：要再跑一個
    await waitUntil(() => db.getDatabaseMaintenanceStats().freelistPages === 0)
    await client.triggerIndexer()
    expect(held.starts()).toBe(2)
  })

  /**
   * worker 索引到第一個 session 時停住，等測試把指令送出（writeFile(marker)）才繼續，指令因此一定在這輪途中處理。
   * events 記下 worker 裡事情發生的順序：開 VACUUM 子程序的那一刻、這輪結束。不看子程序多快跑起來。
   */
  function gatedWorker(): { workerPath: string; marker: string; events: () => string[] } {
    const log = path.join(tmpDir, 'events')
    const wrapped = wrapIndexerWorker(built.workerPath, tmpDir, `
      const event = (name) => fs.appendFileSync(${JSON.stringify(log)}, name + '\\n')
      const childProcess = require('node:child_process')
      const { execFile } = childProcess
      childProcess.execFile = (...args) => { event('vacuum'); return execFile(...args) }
      const post = parentPort.postMessage.bind(parentPort)
      const cell = new Int32Array(new SharedArrayBuffer(4))
      parentPort.postMessage = (m) => {
        if (m.type === 'progress' && m.progress.phase === 'done') event('done')
        post(m)
        if (m.type !== 'progress' || m.progress.phase !== 'indexing' || m.progress.total < 10) return
        for (let i = 0; i < 1000 && !fs.existsSync(marker); i++) Atomics.wait(cell, 0, 0, 5)
      }`)
    return { ...wrapped, events: () => existsSync(log) ? readFileSync(log, 'utf-8').split('\n').filter(Boolean) : [] }
  }

  it('a VACUUM waits for the running round and serves everyone who asked meanwhile', async () => {
    const gated = gatedWorker()
    const client = await indexedClient({ workerPath: gated.workerPath })
    await writeManySessions('-more', 40)
    let commands: Promise<[CompactResult, unknown, CompactResult]> | undefined
    let bytesAtRequest = 0
    await client.triggerIndexer((s) => {
      if (s.phase !== 'indexing' || commands) return
      bytesAtRequest = db.getDbBytes()
      commands = Promise.all([client.compactDatabase(), applyPreviewed(client, byProject('-drop')), client.compactDatabase()])
      writeFileSync(gated.marker, '')
    })
    const [first, , second] = await commands!
    await client.triggerIndexer() // 排在任何多出來的 VACUUM 後面
    expect(gated.events()).toEqual(['done', 'done', 'vacuum', 'done'])
    expect(second).toEqual(first)
    expect(first.bytesBefore).toBeGreaterThan(bytesAtRequest) // 開始前才量，不是要求的時候
    expect(db.getDatabaseMaintenanceStats().freelistPages).toBe(0)
  })

  it('a compact requested while one is running joins it and gets the same result', async () => {
    const held = holdVacuum(built.vacuumPath, tmpDir)
    const client = await indexedClient({ vacuumPath: held.vacuumPath })
    const first = client.compactDatabase()
    await waitUntil(() => held.pid() !== undefined)
    const second = client.compactDatabase()
    await new Promise(resolve => setTimeout(resolve, 100)) // worker 收到 second 之後才放行
    held.release()
    expect(await second).toEqual(await first)
    await client.triggerIndexer()
    expect(held.starts()).toBe(1)
    // 結束之後再要求的，是新的一個
    await client.compactDatabase()
    expect(held.starts()).toBe(2)
  })

  it('nothing deleted: no VACUUM', async () => {
    const gated = gatedWorker()
    const client = await indexedClient({ workerPath: gated.workerPath })
    await expect(applyPreviewed(client, { projectId: null, dateFrom: '1990-01-01', dateTo: '1990-01-02' })).resolves.toMatchObject({ rule: { dateFrom: '1990-01-01' } })
    await client.triggerIndexer()
    expect(gated.events()).toEqual(['done', 'done'])
  })

  const fileSize = (suffix: string): number => statSync(dbPath + suffix).size

  it('gives the space back on disk while the main connection stays open', async () => {
    await writeManySessions('-drop', 200)
    const client = await indexedClient()
    await applyPreviewed(client, byProject('-drop')) // 背景的 VACUUM 與下面的 compact 是同一個
    const result = await client.compactDatabase()
    expect(fileSize('-wal')).toBe(0)
    expect(result.bytesAfter).toBe(fileSize('') + fileSize('-shm'))
    expect(result.releasedBytes).toBe(result.bytesBefore - result.bytesAfter)
    expect(result.releasedBytes).toBeGreaterThan(0)
    expect(db.getDatabaseMaintenanceStats().freelistPages).toBe(0)
  })

  it('a reader blocking the checkpoint does not make the VACUUM fail', async () => {
    const client = await indexedClient()
    const reader = new BetterSqlite3(dbPath, { readonly: true })
    const cursor = reader.prepare('SELECT * FROM messages').iterate()
    cursor.next()
    await applyPreviewed(client, byProject('-drop'))
    await expect(client.compactDatabase()).resolves.toMatchObject({ bytesBefore: expect.any(Number) })
    expect(fileSize('-wal')).toBeGreaterThan(0) // 真的有擋到
    cursor.return!()
    reader.close()
    expect(db.getDatabaseMaintenanceStats().freelistPages).toBe(0)
  }, 15_000) // checkpoint 會等讀取的人等滿 busy timeout（5 秒）

  /** worker 自己的 console.error 寫進 marker */
  const loggingWorker = (setup = ''): { workerPath: string; logged: () => string } => {
    const { workerPath, marker } = wrapIndexerWorker(built.workerPath, tmpDir, `
      console.error = (...args) => fs.appendFileSync(marker, args.join(' ') + '\\n')
      ${setup}`)
    return { workerPath, logged: () => existsSync(marker) ? readFileSync(marker, 'utf-8') : '' }
  }

  it.each([
    ['fails', `console.error('disk is full'); process.exit(1)`, /disk is full/],
    ['is killed', `process.kill(process.pid, 'SIGKILL')`, /SIGKILL|code/],
  ])('a child that %s: the deletion still succeeds, the worker logs it once, every compact gets the error, and the worker goes on', async (_name, script, message) => {
    const vacuumPath = path.join(tmpDir, 'broken.cjs')
    await writeFile(vacuumPath, script)
    const { workerPath, logged } = loggingWorker()
    const client = await indexedClient({ workerPath, vacuumPath })
    const applied = await applyPreviewed(client, byProject('-drop'))
    expect(applied).toEqual({ rule: db.getExclusionRules()[0] })
    await waitUntil(() => logged() !== '')
    expect(logged()).toMatch(message)
    expect(logged().match(/VACUUM failed/g)).toHaveLength(1)
    const both = await Promise.allSettled([client.compactDatabase(), client.compactDatabase()])
    for (const result of both) expect(String((result as PromiseRejectedResult).reason)).toMatch(message)
    expect(logged().match(/VACUUM failed/g)).toHaveLength(2) // 兩個 compact 是同一個 VACUUM
    await expect(client.setSessionStarred('keep-000', true)).resolves.toBeUndefined()
  })

  it('the worker dying during a background VACUUM: the deletion was already reported, the child is killed and writes work again', async () => {
    const held = holdVacuum(built.vacuumPath, tmpDir)
    const wrapped = wrapIndexerWorker(built.workerPath, tmpDir, `
      const timer = setInterval(() => { if (fs.existsSync(marker)) { fs.rmSync(marker); throw new Error('boom') } }, 5)
      timer.unref()`)
    const client = await indexedClient({ workerPath: wrapped.workerPath, vacuumPath: held.vacuumPath })
    await expect(applyPreviewed(client, byProject('-drop'))).resolves.toMatchObject({ rule: { projectId: '-drop' } })
    await waitUntil(() => held.pid() !== undefined)
    const star = client.setSessionStarred('keep-000', true)
    star.catch(() => {})
    await writeFile(wrapped.marker, '')
    await expect(star).rejects.toThrow('boom')
    await expect(client.setSessionStarred('keep-000', true)).resolves.toBeUndefined()
    await waitUntil(() => !isAlive(held.pid()!)) // SIGKILL 送出後過一下才生效；沒送的話它會活到 10 秒後
  })
})

describe('when the worker dies', () => {
  // 第一個 worker 在這輪開始寫入後死掉；重開的那個（marker 已存在）正常
  it.each([
    ['throws', `throw new Error('boom')`, /boom/],
    ['exits unexpectedly', 'process.exit(7)', /exited unexpectedly \(code 7\)/],
  ])('%s: the round and pending commands reject, and the next trigger recovers', async (_name, death, message) => {
    await writeManySessions('-proj', 40)
    const wrapped = wrapIndexerWorker(built.workerPath, tmpDir, `
      if (!fs.existsSync(marker)) {
        const post = parentPort.postMessage.bind(parentPort)
        parentPort.postMessage = (m) => {
          post(m)
          if (m.type === 'progress' && m.progress.current === 5) {
            fs.writeFileSync(marker, '')
            setImmediate(() => { ${death} })
          }
        }
      }`)
    const client = createClient({ workerPath: wrapped.workerPath })
    let compact: Promise<unknown> | undefined
    const round = client.triggerIndexer((s) => {
      if (s.phase === 'indexing' && !compact) {
        compact = client.compactDatabase() // 要等這輪結束，所以 worker 死掉時一定還在等
        compact.catch(() => {})
      }
    })
    await expect(round).rejects.toThrow(message)
    await expect(compact).rejects.toThrow(message)
    expect(db.getSessions('-proj').length).toBeLessThan(40)

    await expect(client.triggerIndexer()).resolves.toBeUndefined()
    expect(db.getSessions('-proj')).toHaveLength(40)
    expect(integrity(db)).toEqual([{ integrity_check: 'ok' }])
  })

  it('rejects when the worker cannot open the database, instead of creating an empty one', async () => {
    const missing = path.join(tmpDir, 'missing.db')
    const statuses: IndexerStatus[] = []
    await expect(createClient({ dbPath: missing }).triggerIndexer(s => statuses.push(s))).rejects.toThrow(/unable to open database/)
    expect(statuses).toEqual([expect.objectContaining({ phase: 'done', lastIndexedAt: null, failed: true })])
    expect(existsSync(missing)).toBe(false)
  })
})

describe('quitting', () => {
  it('mid-round: a write already sent is kept, the database is healthy and the rest is indexed next time', async () => {
    await writeManySessions('-proj', 80)
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const client = createClient()
    let stopping: Promise<void> | undefined
    let star: Promise<void> | undefined
    const round = client.triggerIndexer((s) => {
      if (s.current !== 5 || stopping) return
      star = client.setSessionStarred('proj-000', true)
      stopping = client.stop()
    })
    await expect(round).rejects.toThrow('quitting')
    await expect(star).resolves.toBeUndefined()
    await stopping
    expect(error).not.toHaveBeenCalled() // 正常結束沒有東西要報
    error.mockRestore()
    await expect(client.setSessionStarred('proj-000', false)).rejects.toThrow('quitting')

    db.close()
    db = new Database(dbPath)
    expect(integrity(db)).toEqual([{ integrity_check: 'ok' }])
    const kept = db.getSessions('-proj')
    expect(kept.length).toBeLessThan(80)
    expect(kept.find(s => s.id === 'proj-000')!.starred).toBe(true)
    await createClient().triggerIndexer()
    expect(db.getSessions('-proj')).toHaveLength(80)
  })

  it('during a VACUUM: kills the child, commits every accepted write exactly once and skips the rest of the VACUUM', async () => {
    for (const project of ['-keep', '-drop', '-drop2']) await writeManySessions(project, 2)
    const held = holdVacuum(built.vacuumPath, tmpDir)
    // 跟著 app 結束的 VACUUM 不是失敗：worker 與主程序都不該留 log
    const wrapped = wrapIndexerWorker(built.workerPath, tmpDir, `console.error = (...args) => fs.appendFileSync(marker, args.join(' '))`)
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const client = createClient({ workerPath: wrapped.workerPath, vacuumPath: held.vacuumPath })
    await client.triggerIndexer()
    await expect(applyPreviewed(client, byProject('-drop'))).resolves.toMatchObject({ rule: { projectId: '-drop' } })
    await waitUntil(() => held.pid() !== undefined)
    expect(writeLockIsFree()).toBe(false)

    const roundStatus = vi.fn()
    const round = client.triggerIndexer(roundStatus) // 排在正在跑的 VACUUM 後面第一個
    const star = client.setSessionStarred('keep-000', true)
    const add = client.addExclusionRule(byProject('-keep'))
    const queued = applyPreviewed(client, byProject('-drop2'))
    const compact = client.compactDatabase()
    const rejected = Promise.allSettled([compact, round])
    const started = performance.now()
    await client.stop()
    expect(performance.now() - started).toBeLessThan(2000)

    expect(isAlive(held.pid()!)).toBe(false)
    expect(held.starts()).toBe(1)
    await expect(queued).resolves.toMatchObject({ rule: { projectId: '-drop2' } })
    await expect(star).resolves.toBeUndefined()
    await expect(add).resolves.toMatchObject({ projectId: '-keep' })
    expect((await rejected).map(r => r.status)).toEqual(['rejected', 'rejected'])
    expect(roundStatus).not.toHaveBeenCalled() // 結束途中沒有開始下一個工作
    expect(existsSync(wrapped.marker)).toBe(false)
    expect(error).not.toHaveBeenCalled()
    error.mockRestore()

    db.close()
    db = new Database(dbPath)
    expect(db.getSessions('-keep').find(s => s.id === 'keep-000')!.starred).toBe(true)
    expect(db.getSessions('-drop')).toEqual([])
    expect(db.getSessions('-drop2')).toEqual([])
    expect(db.getExclusionRules().map(r => [r.projectId, r.mode]).sort()).toEqual([['-drop', 'delete'], ['-drop2', 'delete'], ['-keep', 'rule-only']])
    expect(integrity(db)).toEqual([{ integrity_check: 'ok' }])
  })

  it('mid-round with an exclusion waiting to VACUUM: the deletion is kept and reported, no VACUUM is started', async () => {
    await writeManySessions('-drop', 2)
    const held = holdVacuum(built.vacuumPath, tmpDir)
    const client = createClient({ vacuumPath: held.vacuumPath })
    await client.triggerIndexer()
    await writeManySessions('-keep', 60)
    let applied: Promise<unknown> | undefined
    let stopping: Promise<void> | undefined
    await expect(client.triggerIndexer((s) => {
      if (s.current !== 5 || applied) return
      applied = applyPreviewed(client, byProject('-drop'))
      stopping = client.stop()
    })).rejects.toThrow('quitting')
    await stopping
    await expect(applied).resolves.toMatchObject({ rule: { projectId: '-drop' } })
    expect(held.starts()).toBe(0)
    expect(db.getSessions('-drop')).toEqual([])
    expect(db.getExclusionRules()).toHaveLength(1)
  })

  it('a hung worker is given up on after the limit, with a log that says what was not confirmed', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const wrapped = wrapIndexerWorker(built.workerPath, tmpDir, 'fs.writeFileSync(marker, \'\'); for (;;) {}')
    const client = createClient({ workerPath: wrapped.workerPath })
    const star = client.setSessionStarred('x', true)
    star.catch(() => {})
    await waitUntil(() => existsSync(wrapped.marker))
    await client.stop(100)
    await expect(star).rejects.toThrow('quitting')
    expect(error.mock.calls.flat().join()).toMatch(/did not stop within 100 ms.*1 write/)
    error.mockRestore()
  })

  it('the worker exiting before it confirmed an accepted write is logged with the count', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const held = holdVacuum(built.vacuumPath, tmpDir)
    const wrapped = wrapIndexerWorker(built.workerPath, tmpDir, `parentPort.on('message', (m) => { if (m.op === 'shutdown') process.exit(3) })`)
    const client = createClient({ workerPath: wrapped.workerPath, vacuumPath: held.vacuumPath })
    const compact = client.compactDatabase()
    await waitUntil(() => held.pid() !== undefined)
    const writes = Promise.allSettled([compact, client.setSessionStarred('x', true), client.addExclusionRule(byProject('-keep'))])
    await client.stop()
    expect((await writes).map(r => r.status)).toEqual(['rejected', 'rejected', 'rejected'])
    expect(error.mock.calls.flat().join()).toMatch(/exited.*2 write/)
    error.mockRestore()
  })

  it('a database that fails to close is logged and does not hold up quitting', async () => {
    const wrapped = wrapIndexerWorker(built.workerPath, tmpDir, `
      console.error = (...args) => fs.appendFileSync(marker, args.join(' '))
      Sqlite.prototype.close = () => { throw new Error('still busy') }`)
    const client = createClient({ workerPath: wrapped.workerPath })
    await client.triggerIndexer()
    const started = performance.now()
    await client.stop(3000)
    expect(performance.now() - started).toBeLessThan(2000)
    expect(readFileSync(wrapped.marker, 'utf-8')).toContain('still busy')
  })

  it('does nothing when no worker was ever started', async () => {
    await expect(createClient().stop()).resolves.toBeUndefined()
  })
})
