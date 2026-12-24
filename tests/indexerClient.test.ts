import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest'
import { existsSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { mkdtemp, rm, mkdir, writeFile, utimes } from 'node:fs/promises'
import { Database } from '../src/main/database'
import { replayPendingWrites } from '../src/main/databasePendingWrites'
import { IndexerClient, type IndexerClientOptions } from '../src/main/indexerClient'
import { runIndexer } from '../src/main/indexer'
import type { ExclusionRuleInput, IndexerProgress, IndexerStatus } from '../src/shared/types'
import { buildIndexerWorker, wrapIndexerWorker } from './fixtures/indexerWorker'

// 這裡開的都是真的 worker 執行緒與真的 DB 檔，沒有 mock

let buildDir: string
let workerPath: string
let tmpDir: string
let baseDir: string
let tasksDir: string
let dbPath: string
/** 主程序那條連線：跟正式版一樣，開好之後只讀 */
let db: Database
const clients: IndexerClient[] = []

beforeAll(async () => {
  buildDir = await mkdtemp(path.join(os.tmpdir(), 'ccrewind-worker-build-'))
  workerPath = await buildIndexerWorker(buildDir)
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
  const client = new IndexerClient({ workerPath, dbPath, baseDir, tasksBaseDir: tasksDir, ...overrides })
  clients.push(client)
  return client
}

const byProject = (projectId: string): ExclusionRuleInput => ({ projectId, dateFrom: null, dateTo: null })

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
    await log('round', client.triggerIndexer((status) => {
      if (status.phase === 'done') order.push('done')
      if (status.phase !== 'indexing' || commands) return
      commands = Promise.all([
        log('compact', client.compactDatabase()),
        log('star', client.setSessionStarred('keep-000', true)),
        log('add+remove', client.addExclusionRule(byProject('-keep')).then(rule => client.removeExclusionRule(rule.id))),
        log('apply', client.applyExclusion(byProject('-drop'))),
      ])
    }))
    const [compacted, , , applied] = await commands as [{ bytesBefore: number }, void, void, { vacuumed: boolean }]

    // 指令在這輪還沒結束時就做完了，只有 compact 等到這輪之後
    for (const name of ['star', 'add+remove', 'apply']) expect(order.indexOf(name), order.join()).toBeLessThan(order.indexOf('done'))
    expect(order.at(-1)).toBe('compact')
    expect(compacted.bytesBefore).toBeGreaterThan(0)
    expect(applied.vacuumed).toBe(true)

    expect(db.getSessions('-keep')).toHaveLength(60)
    expect(db.getSessions('-keep').filter(s => s.starred).map(s => s.id)).toEqual(['keep-000'])
    expect(db.getSessions('-drop')).toEqual([])
    expect(db.getExclusionRules().map(r => [r.projectId, r.mode])).toEqual([['-drop', 'delete']])
    expect(integrity(db)).toEqual([{ integrity_check: 'ok' }])
  })

  it('passes an error from the database back to the caller and keeps the worker', async () => {
    const client = createClient()
    await expect(client.setSessionStarred('nope', true)).rejects.toThrow('Session not found')
    await expect(client.triggerIndexer()).resolves.toBeUndefined()
  })
})

describe('when the worker dies', () => {
  // 第一個 worker 在這輪開始寫入後死掉；重開的那個（marker 已存在）正常
  it.each([
    ['throws', `throw new Error('boom')`, /boom/],
    ['exits unexpectedly', 'process.exit(7)', /exited unexpectedly \(code 7\)/],
  ])('%s: the round and pending commands reject, and the next trigger recovers', async (_name, death, message) => {
    await writeManySessions('-proj', 40)
    const wrapped = wrapIndexerWorker(workerPath, tmpDir, `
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
    await expect(createClient({ dbPath: missing }).triggerIndexer()).rejects.toThrow(/unable to open database/)
    expect(existsSync(missing)).toBe(false)
  })
})

describe('quitting', () => {
  it('mid-round: a write already sent is kept, the database is healthy and the rest is indexed next time', async () => {
    await writeManySessions('-proj', 80)
    const client = createClient()
    let stopping: Promise<{ clean: boolean }> | undefined
    let star: Promise<void> | undefined
    const round = client.triggerIndexer((s) => {
      if (s.current !== 5 || stopping) return
      star = client.setSessionStarred('proj-000', true)
      stopping = client.stop()
    })
    await expect(round).rejects.toThrow('quitting')
    await expect(star).resolves.toBeUndefined()
    await expect(stopping).resolves.toEqual({ clean: true })
    expect(existsSync(`${dbPath}.pending.json`)).toBe(false)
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

  it('during a VACUUM: gives up after the limit, and writes still waiting are redone at the next start', async () => {
    await writeManySessions('-keep', 2)
    await writeManySessions('-drop', 2)
    // VACUUM 換成一個跑一秒以上、拿著寫入鎖、JS 中斷不了的原生呼叫
    const wrapped = wrapIndexerWorker(workerPath, tmpDir, `
      const exec = Sqlite.prototype.exec
      Sqlite.prototype.exec = function (sql) {
        if (sql !== 'VACUUM') return exec.call(this, sql)
        exec.call(this, 'BEGIN IMMEDIATE')
        fs.writeFileSync(marker, '')
        this.prepare('WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 20000000) SELECT count(*) FROM c').get()
        return exec.call(this, 'COMMIT')
      }`)
    const client = createClient({ workerPath: wrapped.workerPath })
    await client.triggerIndexer()
    const rejected = [client.applyExclusion(byProject('-drop'))]
    await waitUntil(() => existsSync(wrapped.marker))
    // 主程序的讀取不受 VACUUM 影響，也看得到刪除已經生效
    const readStart = performance.now()
    expect(db.getSessions('-drop')).toEqual([])
    expect(performance.now() - readStart).toBeLessThan(200)

    const queued = [client.setSessionStarred('keep-000', true), client.addExclusionRule(byProject('-keep'))]
    const settled = Promise.allSettled([...rejected, ...queued])
    const { clean } = await client.stop(200)
    expect(clean).toBe(false)
    expect(writeLockIsFree()).toBe(false) // 沒有等它跑完
    expect((await settled).map(r => r.status)).toEqual(['rejected', 'rejected', 'rejected'])

    // 正式版這時強制結束程序；測試裡等那個原生呼叫跑完、放開鎖
    await waitUntil(writeLockIsFree)
    db.close()
    db = new Database(dbPath)
    expect(db.getSessions('-keep').some(s => s.starred)).toBe(false)
    replayPendingWrites(db, dbPath)
    expect(db.getSessions('-keep').filter(s => s.starred).map(s => s.id)).toEqual(['keep-000'])
    // 已經 commit 的排除不會重做一次（那會多一條規則）
    expect(db.getExclusionRules().map(r => [r.projectId, r.mode]).sort()).toEqual([['-drop', 'delete'], ['-keep', 'rule-only']])
    expect(existsSync(`${dbPath}.pending.json`)).toBe(false)
    expect(integrity(db)).toEqual([{ integrity_check: 'ok' }])
  })

  it('does nothing when no worker was ever started', async () => {
    await expect(createClient().stop()).resolves.toEqual({ clean: true })
  })
})
