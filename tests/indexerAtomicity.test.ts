import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import { rmSync, symlinkSync } from 'node:fs'
import { mkdtemp, rm, mkdir, writeFile, utimes } from 'node:fs/promises'

// runIndexer 的檢查與寫入之間插進別的寫入會怎樣。索引與指令同在一條 worker 執行緒，指令能在任何一個 await 插隊；
// 這裡用掛勾把「插隊的那一刻」釘死，要驗原子性的地方用第二條真的連線去搶寫入鎖，不靠時間碰運氣。
const hooks = vi.hoisted(() => ({
  afterParse: undefined as ((sessionId: string) => void) | undefined,
  afterSubagentScan: undefined as ((sessionId: string) => void) | undefined,
  beforeTaskParse: undefined as ((filePath: string) => void) | undefined,
  afterTaskParse: undefined as ((filePath: string) => void) | undefined,
}))

vi.mock('../src/main/parser', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/main/parser')>()
  return {
    ...original,
    parseSession: async (filePath: string, sessionId: string) => {
      const parsed = await original.parseSession(filePath, sessionId)
      hooks.afterParse?.(sessionId)
      return parsed
    },
  }
})
vi.mock('../src/main/scanner', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/main/scanner')>()
  const scanSubagents: typeof original.scanSubagents = async (dir, sessionId, onFailure) => {
    const found = await original.scanSubagents(dir, sessionId, onFailure)
    hooks.afterSubagentScan?.(sessionId)
    return found
  }
  return { ...original, scanSubagents }
})
vi.mock('../src/main/task-parser', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/main/task-parser')>()
  return {
    ...original,
    parseTaskFile: async (...args: Parameters<typeof original.parseTaskFile>) => {
      const [filePath] = args
      hooks.beforeTaskParse?.(filePath)
      const content = await original.parseTaskFile(...args)
      hooks.afterTaskParse?.(filePath)
      return content
    },
  }
})

import { Database } from '../src/main/database'
import { runIndexer } from '../src/main/indexer'
import { SUMMARY_VERSION } from '../src/main/summarizer'
import type { ExclusionRuleInput } from '../src/shared/types'
import { useTimeZone } from './fixtures/timeZone'

let tmpDir: string
let baseDir: string
let tasksDir: string
let db: Database
/** 第二條連線：busy_timeout 歸零，搶不到寫入鎖就立刻丟 SQLITE_BUSY */
let other: Database

beforeEach(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ccrewind-atomic-'))
  baseDir = path.join(tmpDir, 'projects')
  tasksDir = path.join(tmpDir, 'tasks')
  db = new Database(path.join(tmpDir, 'test.db'))
  other = new Database(path.join(tmpDir, 'test.db'))
  other.rawAll('PRAGMA busy_timeout = 0')
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(async () => {
  hooks.afterParse = hooks.afterSubagentScan = hooks.beforeTaskParse = hooks.afterTaskParse = undefined
  vi.restoreAllMocks()
  other.close()
  db.close()
  await rm(tmpDir, { recursive: true, force: true })
})

const entry = (uuid: string, timestamp: string, content = uuid): object => ({
  type: 'user', uuid, timestamp, sessionId: 's', message: { role: 'user', content },
})

async function writeSession(projectId: string, sessionId: string, lines: object[], mtime = '2024-06-10T00:00:00.000Z'): Promise<void> {
  const file = path.join(baseDir, projectId, `${sessionId}.jsonl`)
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, lines.map(l => JSON.stringify(l)).join('\n'))
  await utimes(file, new Date(mtime), new Date(mtime))
}

async function writeSubagent(projectId: string, sessionId: string, agentId: string): Promise<void> {
  const dir = path.join(baseDir, projectId, sessionId, 'subagents')
  await mkdir(dir, { recursive: true })
  await writeFile(path.join(dir, `${agentId}.jsonl`), JSON.stringify(entry(`${sessionId}-${agentId}`, '2024-06-01T11:00:00.000Z')))
}

const byProject = (projectId: string): ExclusionRuleInput => ({ projectId, dateFrom: null, dateTo: null })

/** 用第二條連線排除；搶不到寫入鎖回 'busy'，其他錯誤照丟 */
function excludeFromOther(rule: ExclusionRuleInput): 'done' | 'busy' {
  try {
    other.applyExclusion(rule)
    return 'done'
  } catch (err) {
    if (String((err as { code?: string }).code).startsWith('SQLITE_BUSY')) return 'busy'
    throw err
  }
}

const run = (): Promise<void> => runIndexer(db, undefined, baseDir, tasksDir)
const sessionIds = (): string[] => db.rawAll<{ id: string }>('SELECT id FROM sessions ORDER BY id').map(r => r.id)

describe('runIndexer phase 3 — the rules re-check and the write are one step', () => {
  it('a session excluded between the re-check and the write is not written back', async () => {
    await writeSession('-proj', 'sess', [entry('u1', '2024-06-01T10:00:00.000Z')])

    // 寫入的前一刻排除。檢查與寫入在同一個交易裡：這時搶不到鎖，輪到它時 session 已寫完、會被它刪掉。
    // 拆開的話這裡會排除成功，接著那筆寫入把 session 寫回來
    const write = db.indexSession.bind(db)
    const attempts: string[] = []
    vi.spyOn(db, 'indexSession').mockImplementation((params) => {
      attempts.push(excludeFromOther(byProject('-proj')))
      write(params)
    })
    await run()
    if (attempts[0] === 'busy') attempts.push(excludeFromOther(byProject('-proj')))

    expect(attempts.at(-1)).toBe('done')
    expect(sessionIds()).toEqual([])
    expect(attempts).toEqual(['busy', 'done'])
  })

  it('the owner of replayed entries cannot be deleted between the dedup and the write', async () => {
    await writeSession('-proj-owner', 'owner', [entry('shared', '2024-05-01T10:00:00.000Z')])
    await run()
    await writeSession('-proj-resume', 'resumed', [
      entry('shared', '2024-05-01T10:00:00.000Z'), entry('own', '2024-06-01T10:00:00.000Z'),
    ])

    const lookup = db.getExistingUuids.bind(db)
    const attempts: string[] = []
    vi.spyOn(db, 'getExistingUuids').mockImplementation((uuids, exclude) => {
      const found = lookup(uuids, exclude)
      if (exclude === 'resumed') attempts.push(excludeFromOther(byProject('-proj-owner')))
      return found
    })
    await run()

    // 刪得掉的話，resumed 已經把 shared 當成「owner 有」而丟掉，那一筆就兩邊都沒有了
    expect(attempts).toEqual(['busy'])
    expect(db.rawAll<{ uuid: string }>('SELECT uuid FROM messages ORDER BY uuid').map(r => r.uuid)).toEqual(['own', 'shared'])
  })

  it('a session deleted while it was being parsed stays out, even if its content no longer matches the rule', async () => {
    useTimeZone('UTC')
    await writeSession('-proj', 'sess', [entry('u1', '2024-06-01T10:00:00.000Z')])
    await run()
    // 檔案改寫後最早的時間落在規則範圍外：只看規則的話擋不住，但使用者剛把這個 session 刪掉
    await writeSession('-proj', 'sess', [entry('u0', '2024-05-01T10:00:00.000Z')], '2024-07-01T00:00:00.000Z')
    hooks.afterParse = () => { db.applyExclusion({ projectId: null, dateFrom: '2024-06-01', dateTo: '2024-06-30' }) }
    await run()
    expect(sessionIds()).toEqual([])
  })
})

describe('runIndexer phase 4 — a parent deleted midway', () => {
  it('skips the subagent instead of aborting the run on a foreign-key error', async () => {
    await writeSession('-proj-a', 'gone', [entry('g1', '2024-06-01T10:00:00.000Z')])
    await writeSubagent('-proj-a', 'gone', 'agent-1')
    await writeSubagent('-proj-a', 'gone', 'agent-2')
    await writeSession('-proj-b', 'kept', [entry('k1', '2024-06-01T10:00:00.000Z')])
    await writeSubagent('-proj-b', 'kept', 'agent-3')

    let fired = 0
    hooks.afterParse = (sessionId) => {
      if (!sessionId.startsWith('gone/') || fired++ > 0) return
      db.applyExclusion(byProject('-proj-a'))
    }
    await run()

    expect(fired).toBe(1)
    expect(sessionIds()).toEqual(['kept', 'kept/agent-3'])
    expect(vi.mocked(console.warn).mock.calls.flat().join('\n')).toMatch(/subagent.*parent.*gone/)
  })

  it('does not restore a deleted parent whose file starts before the rule range (resumed session)', async () => {
    useTimeZone('UTC')
    await writeSession('-proj', 'owner', [entry('shared', '2024-05-01T10:00:00.000Z')], '2024-05-02T00:00:00.000Z')
    // DB 裡 started_at 是 6 月（5 月那筆歸 owner），檔案第一個時間戳卻是 5 月：重讀檔案判斷不出它被 6 月的規則刪了
    await writeSession('-proj', 'resumed', [
      entry('shared', '2024-05-01T10:00:00.000Z'), entry('own', '2024-06-01T10:00:00.000Z'),
    ])
    await writeSubagent('-proj', 'resumed', 'agent-1')
    await run()
    expect(sessionIds()).toEqual(['owner', 'resumed', 'resumed/agent-1'])

    let fired = false
    hooks.afterSubagentScan = (sessionId) => {
      if (fired || sessionId !== 'resumed') return
      fired = true
      db.applyExclusion({ projectId: null, dateFrom: '2024-06-01', dateTo: '2024-06-30' })
    }
    await run()
    expect(fired).toBe(true)
    expect(sessionIds()).toEqual(['owner'])
  })

  it('does not restore a session first written in this round and deleted before its subagents were read', async () => {
    useTimeZone('UTC')
    await writeSession('-proj', 'owner', [entry('shared', '2024-05-01T10:00:00.000Z')], '2024-05-02T00:00:00.000Z')
    await writeSession('-proj', 'resumed', [
      entry('shared', '2024-05-01T10:00:00.000Z'), entry('own', '2024-06-01T10:00:00.000Z'),
    ])
    await writeSubagent('-proj', 'resumed', 'agent-1')
    let fired = false
    hooks.afterSubagentScan = (sessionId) => {
      if (fired || sessionId !== 'resumed') return
      fired = true
      expect(sessionIds()).toEqual(['owner', 'resumed'])
      db.applyExclusion({ projectId: null, dateFrom: '2024-06-01', dateTo: '2024-06-30' })
    }
    await run()
    expect(fired).toBe(true)
    expect(sessionIds()).toEqual(['owner'])
  })

  it('a replay whose owner is deleted before its parent row is stored gets its content in the next round', async () => {
    await writeSession('-proj-owner', 'owner', [entry('shared', '2024-05-01T10:00:00.000Z')], '2024-05-02T00:00:00.000Z')
    await writeSession('-proj-replay', 'replay', [entry('shared', '2024-05-01T10:00:00.000Z')])
    await writeSubagent('-proj-replay', 'replay', 'agent-1')
    let fired = false
    hooks.afterSubagentScan = (sessionId) => {
      if (fired || sessionId !== 'replay') return
      fired = true
      db.applyExclusion(byProject('-proj-owner'))
    }
    await run()
    expect(fired).toBe(true)
    expect(sessionIds()).toEqual(['replay', 'replay/agent-1'])
    await run()
    expect(db.getMessages('replay').map(m => m.contentText)).toEqual(['shared'])
    expect(sessionIds()).toEqual(['replay', 'replay/agent-1'])
  })

  it('a replay whose owner is still there is stored as finished and not read again every round', async () => {
    await writeSession('-proj-owner', 'owner', [entry('shared', '2024-05-01T10:00:00.000Z')], '2024-05-02T00:00:00.000Z')
    await writeSession('-proj-replay', 'replay', [entry('shared', '2024-05-01T10:00:00.000Z')])
    await writeSubagent('-proj-replay', 'replay', 'agent-1')
    await run()
    expect(db.rawAll('SELECT message_count, summary_version FROM sessions WHERE id = ?', 'replay'))
      .toEqual([{ message_count: 0, summary_version: SUMMARY_VERSION }])
    const parsed: string[] = []
    hooks.afterParse = (sessionId) => { parsed.push(sessionId) }
    await run()
    expect(parsed).toEqual([])
  })

  it('a rule added right before a metadata-only parent is stored still keeps it out', async () => {
    await writeSession('-proj', 'owner', [entry('shared', '2024-05-01T10:00:00.000Z')], '2024-05-02T00:00:00.000Z')
    await writeSession('-proj-replay', 'replay', [entry('shared', '2024-05-01T10:00:00.000Z')])
    await writeSubagent('-proj-replay', 'replay', 'agent-1')
    hooks.afterSubagentScan = (sessionId) => {
      if (sessionId === 'replay') db.addExclusionRule(byProject('-proj-replay'))
    }
    await run()
    expect(db.getExclusionRules()).toHaveLength(1)
    expect(sessionIds()).toEqual(['owner'])
  })
})

describe('runIndexer task scanning — the session deleted midway', () => {
  it('does not store tasks of a session deleted while its task files were read', async () => {
    await writeSession('-proj', 'sess', [entry('u1', '2024-06-01T10:00:00.000Z')])
    await mkdir(path.join(tasksDir, 'sess'), { recursive: true })
    await writeFile(path.join(tasksDir, 'sess', '1.json'), JSON.stringify({
      id: '1', subject: 'secret', description: '', status: 'pending', blocks: [], blockedBy: [],
    }))
    let fired = false
    hooks.afterTaskParse = () => {
      fired = true
      db.applyExclusion(byProject('-proj'))
    }
    await run()
    expect(fired).toBe(true)
    expect(db.getSessionTasks('sess')).toEqual([])
  })
})

describe('runIndexer task scanning — a task file changing midway', () => {
  it('does not count a file that disappears between the scan and the read as skipped', async () => {
    await writeSession('-proj', 'sess', [entry('u1', '2024-06-01T10:00:00.000Z')])
    await mkdir(path.join(tasksDir, 'sess'), { recursive: true })
    for (const id of ['1', '2']) {
      await writeFile(path.join(tasksDir, 'sess', `${id}.json`), JSON.stringify({
        id, subject: `task ${id}`, status: 'pending', blocks: [], blockedBy: [],
      }))
    }
    let fired = false
    hooks.beforeTaskParse = (filePath) => {
      if (path.basename(filePath) !== '1.json') return
      fired = true
      rmSync(filePath)
    }
    let skipped: number | undefined
    await runIndexer(db, (s) => { if (s.phase === 'done') skipped = s.skipped }, baseDir, tasksDir)
    expect(fired).toBe(true)
    expect(skipped).toBe(0)
    expect(db.getSessionTasks('sess').map(t => t.subject)).toEqual(['task 2'])
  })

  it('counts a file that turns unreadable between the scan and the read', async (ctx) => {
    await writeSession('-proj', 'sess', [entry('u1', '2024-06-01T10:00:00.000Z')])
    await mkdir(path.join(tasksDir, 'sess'), { recursive: true })
    await writeFile(path.join(tasksDir, 'sess', '1.json'), JSON.stringify({
      id: '1', subject: 'task 1', status: 'pending', blocks: [], blockedBy: [],
    }))
    // 換成指向自己的 symlink：讀取與 stat 都回 ELOOP，不是 ENOENT。Windows 建不出 symlink 就跳過
    let fired = false
    let looped = false
    hooks.beforeTaskParse = (filePath) => {
      fired = true
      rmSync(filePath)
      try {
        symlinkSync(filePath, filePath)
        looped = true
      } catch { /* 下面跳過 */ }
    }
    let skipped: number | undefined
    await runIndexer(db, (s) => { if (s.phase === 'done') skipped = s.skipped }, baseDir, tasksDir)
    expect(fired).toBe(true)
    if (!looped) ctx.skip()
    expect(skipped).toBe(1)
    expect(db.getSessionTasks('sess')).toEqual([])
  })

  it('still counts a malformed file that is deleted right after it was read', async () => {
    await writeSession('-proj', 'sess', [entry('u1', '2024-06-01T10:00:00.000Z')])
    await mkdir(path.join(tasksDir, 'sess'), { recursive: true })
    await writeFile(path.join(tasksDir, 'sess', '1.json'), '{not valid json')
    let fired = false
    hooks.afterTaskParse = (filePath) => {
      fired = true
      rmSync(filePath)
    }
    let skipped: number | undefined
    await runIndexer(db, (s) => { if (s.phase === 'done') skipped = s.skipped }, baseDir, tasksDir)
    expect(fired).toBe(true)
    expect(skipped).toBe(1)
  })
})
