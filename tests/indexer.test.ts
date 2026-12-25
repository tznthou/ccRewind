import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import { mkdtemp, rm, mkdir, writeFile, chmod, readFile, readdir, stat, symlink, utimes } from 'node:fs/promises'
import { Database } from '../src/main/database'
import { runIndexer, deduplicateTokensByRequestId, readFirstTimestamp, matchesExclusionRule, markAbandonedBranches, resolveNearestVersions, type ProgressCallback } from '../src/main/indexer'
import { SUMMARY_VERSION } from '../src/main/summarizer'
import type { ExclusionRule, IndexerProgress, ParsedLine } from '../src/shared/types'
import { useTimeZone } from './fixtures/timeZone'

let tmpDir: string
let tasksDir: string
let dbPath: string
let db: Database

/** 建立模擬 JSONL 內容 */
function makeJsonl(lines: object[]): string {
  return lines.map(l => JSON.stringify(l)).join('\n')
}

/** 建立模擬的 ~/.claude/projects/ 結構 */
async function createProject(baseDir: string, projectId: string, sessions: Record<string, object[]>): Promise<void> {
  const projectDir = path.join(baseDir, projectId)
  await mkdir(projectDir, { recursive: true })
  for (const [sessionId, lines] of Object.entries(sessions)) {
    await writeFile(path.join(projectDir, `${sessionId}.jsonl`), makeJsonl(lines))
  }
}

/**
 * 在既有 session 底下放一個 subagent JSONL，回傳它的路徑。
 * 與 stale-subagent describe 內的 helper 不同：那個連 parent session 一起建（內容寫死），
 * 這個只加 subagent，好讓呼叫端自由決定 parent 的內容與 uuid。
 */
async function addSubagent(baseDir: string, projectId: string, sessionId: string, agentId: string): Promise<string> {
  const subagentsDir = path.join(baseDir, projectId, sessionId, 'subagents')
  await mkdir(subagentsDir, { recursive: true })
  const filePath = path.join(subagentsDir, `${agentId}.jsonl`)
  await writeFile(filePath, makeJsonl([
    {
      type: 'user', uuid: `${agentId}-u1`, isSidechain: true,
      timestamp: '2024-06-01T11:00:00.000Z', sessionId: agentId,
      message: { role: 'user', content: 'subagent task' },
    },
  ]))
  return filePath
}

beforeEach(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ccrewind-idx-'))
  // 每個測試自己的 tasks 目錄。不傳就會落到真實的 ~/.claude/tasks，
  // 讓斷言依賴開發者本機的資料 —— 測試不碰生產資料是硬規則。
  tasksDir = path.join(tmpDir, 'tasks')
  dbPath = path.join(tmpDir, 'test.db')
  db = new Database(dbPath)
})

afterEach(async () => {
  db.close()
  await rm(tmpDir, { recursive: true, force: true })
})

const sampleSession1 = [
  {
    type: 'user',
    uuid: 'u1',
    timestamp: '2024-06-01T10:00:00.000Z',
    sessionId: 'sess-001',
    message: { role: 'user', content: 'Help me deploy the app' },
  },
  {
    type: 'assistant',
    uuid: 'a1',
    parentUuid: 'u1',
    timestamp: '2024-06-01T10:00:05.000Z',
    sessionId: 'sess-001',
    message: {
      role: 'assistant',
      content: [
        { type: 'text', text: 'Sure, let me check the config.' },
        { type: 'tool_use', id: 'toolu_001', name: 'Read', input: {} },
      ],
    },
  },
]

const sampleSession2 = [
  {
    type: 'queue-operation',
    operation: 'enqueue',
    timestamp: '2024-06-02T08:00:00.000Z',
    sessionId: 'sess-002',
    content: 'Fix the authentication bug',
  },
  {
    type: 'user',
    uuid: 'u2',
    timestamp: '2024-06-02T08:00:01.000Z',
    sessionId: 'sess-002',
    message: { role: 'user', content: 'The login page is broken' },
  },
  {
    type: 'assistant',
    uuid: 'a2',
    parentUuid: 'u2',
    timestamp: '2024-06-02T08:00:10.000Z',
    sessionId: 'sess-002',
    message: { role: 'assistant', content: 'I found the issue and fixed it.' },
  },
]

describe('runIndexer', () => {
  it('firstRun → indexes all sessions, reports progress to 100', async () => {
    const baseDir = path.join(tmpDir, 'projects')
    await createProject(baseDir, '-Users-test-proj1', { 'sess-001': sampleSession1 })
    await createProject(baseDir, '-Users-test-proj2', { 'sess-002': sampleSession2 })

    const statuses: IndexerProgress[] = []
    const onProgress: ProgressCallback = (s) => statuses.push({ ...s })

    await runIndexer(db, onProgress, baseDir, tasksDir)

    // 驗證 projects
    const projects = db.getProjects()
    expect(projects).toHaveLength(2)

    // 驗證 sessions
    const sessions1 = db.getSessions('-Users-test-proj1')
    expect(sessions1).toHaveLength(1)
    expect(sessions1[0].id).toBe('sess-001')

    const sessions2 = db.getSessions('-Users-test-proj2')
    expect(sessions2).toHaveLength(1)
    expect(sessions2[0].id).toBe('sess-002')
    // queue-operation 的 content 優先作為 title
    expect(sessions2[0].title).toBe('Fix the authentication bug')

    // 驗證 messages
    const msgs1 = db.getMessages('sess-001')
    expect(msgs1).toHaveLength(2)
    expect(msgs1[0].contentText).toBe('Help me deploy the app')
    expect(msgs1[1].hasToolUse).toBe(true)
    expect(msgs1[1].toolNames).toEqual(['Read'])

    const msgs2 = db.getMessages('sess-002')
    expect(msgs2).toHaveLength(3)

    // 驗證 project stats
    const proj1 = projects.find(p => p.id === '-Users-test-proj1')!
    expect(proj1.sessionCount).toBe(1)

    // 驗證 progress：最後一個應為 done + 100
    const last = statuses[statuses.length - 1]
    expect(last.phase).toBe('done')
    expect(last.progress).toBe(100)

    // 驗證 FTS 可搜尋
    const page = db.search('deploy')
    expect(page.results.length).toBeGreaterThanOrEqual(1)
    expect(page.results[0].sessionId).toBe('sess-001')
  })

  it('incrementalRun → only processes new/modified files', async () => {
    const baseDir = path.join(tmpDir, 'projects')
    await createProject(baseDir, '-Users-test-proj1', { 'sess-001': sampleSession1 })

    // 第一次索引
    await runIndexer(db, undefined, baseDir, tasksDir)
    expect(db.getMessages('sess-001')).toHaveLength(2)

    // 新增一個 session
    await writeFile(
      path.join(baseDir, '-Users-test-proj1', 'sess-003.jsonl'),
      makeJsonl([{
        type: 'user', uuid: 'u3', timestamp: '2024-07-01T00:00:00.000Z',
        sessionId: 'sess-003', message: { role: 'user', content: 'New session' },
      }]),
    )

    // 第二次索引，追蹤 progress
    const statuses: IndexerProgress[] = []
    await runIndexer(db, (s) => statuses.push({ ...s }), baseDir, tasksDir)

    // 新 session 應被索引
    expect(db.getMessages('sess-003')).toHaveLength(1)
    expect(db.getMessages('sess-003')[0].contentText).toBe('New session')

    // 舊 session 仍然存在
    expect(db.getMessages('sess-001')).toHaveLength(2)

    // total 應只包含新增/修改的 session（不含未變動的）
    const indexingStatuses = statuses.filter(s => s.phase === 'indexing')
    if (indexingStatuses.length > 0) {
      expect(indexingStatuses[0].total).toBe(1) // 只有 sess-003 需處理
    }
  })

  it('emptyProject → project exists with sessionCount=0, no error', async () => {
    const baseDir = path.join(tmpDir, 'projects')
    // 只建目錄，不放 JSONL
    await mkdir(path.join(baseDir, '-Users-test-empty'), { recursive: true })

    await runIndexer(db, undefined, baseDir, tasksDir)

    const projects = db.getProjects()
    expect(projects).toHaveLength(1)
    expect(projects[0].id).toBe('-Users-test-empty')
    expect(projects[0].sessionCount).toBe(0)
  })

  it('一切正常時 skipped 為 0', async () => {
    const baseDir = path.join(tmpDir, 'projects')
    await createProject(baseDir, '-Users-test-proj1', { 'sess-001': sampleSession1 })

    const progresses: IndexerProgress[] = []
    await runIndexer(db, (s) => progresses.push({ ...s }), baseDir, tasksDir)

    expect(progresses.every(s => s.skipped === 0)).toBe(true)
  })

  it('parse 失敗的 session 計入 skipped 並留下 log，不靜默吞掉', async (ctx) => {
    const baseDir = path.join(tmpDir, 'projects')
    await createProject(baseDir, '-Users-test-proj1', {
      'sess-001': sampleSession1,
      'sess-bad': sampleSession1,
    })
    // 讀不到的檔案是真實會發生的情境（權限、掛載點消失）。走真的 I/O 失敗而非 mock，
    // 才驗得到 parseSession → catch → skipped 這整條路徑。
    const badPath = path.join(baseDir, '-Users-test-proj1', 'sess-bad.jsonl')
    await chmod(badPath, 0o000)

    // Windows 與 root 底下 chmod 擋不住讀取，那就沒有失敗可測 —— 明講跳過，不要假綠
    const stillReadable = await readFile(badPath).then(() => true, () => false)
    if (stillReadable) {
      await chmod(badPath, 0o644)
      ctx.skip()
    }

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const progresses: IndexerProgress[] = []
    await runIndexer(db, (s) => progresses.push({ ...s }), baseDir, tasksDir)
    // mockRestore 會一併清掉 calls，順序不能反過來
    const logged = warn.mock.calls.map(c => c.join(' ')).join('\n')
    warn.mockRestore()
    await chmod(badPath, 0o644)

    const done = progresses.find(s => s.phase === 'done')
    expect(done?.skipped).toBe(1)

    // 賣點是「一個位元組都不會丟」，跳過必須有跡可循 —— log 要指得出是哪一個
    expect(logged).toContain('sess-bad')

    // 壞的那個不該拖累其他 session
    expect(db.getMessages('sess-001')).toHaveLength(2)
    expect(db.getMessages('sess-bad')).toHaveLength(0)
  })

  it('惡意檔名無法從 log 偽造出一行假訊息', async (ctx) => {
    const baseDir = path.join(tmpDir, 'projects')
    await createProject(baseDir, '-Users-test-proj1', { 'sess-001': sampleSession1 })

    // 檔名在 macOS / Linux 可以合法含換行。沒逃逸的話，這個檔名會讓 log 多印一行
    // 看起來像 indexer 自己說的話 —— 而它說的正好是「什麼都沒漏」。
    const evilId = 'evil\n[indexer] run finished with 0 item(s) skipped'
    const evilPath = path.join(baseDir, '-Users-test-proj1', `${evilId}.jsonl`)
    try {
      await writeFile(evilPath, makeJsonl(sampleSession1))
      await chmod(evilPath, 0o000)
    } catch {
      ctx.skip() // Windows 不接受這種檔名，這條攻擊面在該平台不存在
    }
    const stillReadable = await readFile(evilPath).then(() => true, () => false)
    if (stillReadable) {
      await chmod(evilPath, 0o644)
      ctx.skip()
    }

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await runIndexer(db, undefined, baseDir, tasksDir)
    const calls = warn.mock.calls.map(c => c.map(String).join(' '))
    warn.mockRestore()
    await chmod(evilPath, 0o644)

    expect(calls.length).toBeGreaterThan(0)
    // 每一筆 log 都必須是單獨一行，檔名不能把自己撐成第二行
    for (const call of calls) {
      expect(call).not.toContain('\n')
    }
    // 逃逸後的形式仍看得出是哪個檔案
    expect(calls.join(' ')).toContain('evil')
  })

  it('progressCallback → emits scanning → indexing → done in order', async () => {
    const baseDir = path.join(tmpDir, 'projects')
    await createProject(baseDir, '-Users-test-proj1', { 'sess-001': sampleSession1 })

    const phases: string[] = []
    await runIndexer(db, (s) => phases.push(s.phase), baseDir, tasksDir)

    // scanning 出現在 indexing 之前
    const scanIdx = phases.indexOf('scanning')
    const idxIdx = phases.indexOf('indexing')
    const doneIdx = phases.indexOf('done')

    expect(scanIdx).toBeGreaterThanOrEqual(0)
    expect(doneIdx).toBeGreaterThanOrEqual(0)
    // scanning 在 done 之前
    expect(scanIdx).toBeLessThan(doneIdx)
    // 如果有 indexing，也在 done 之前
    if (idxIdx >= 0) {
      expect(idxIdx).toBeLessThan(doneIdx)
      expect(scanIdx).toBeLessThan(idxIdx)
    }
  })

  it('nonexistent baseDir → no error, no projects', async () => {
    const fakeDir = path.join(tmpDir, 'does-not-exist')
    await runIndexer(db, undefined, fakeDir, tasksDir)

    expect(db.getProjects()).toEqual([])
  })

  it('indexer populates session summary fields', async () => {
    const sessionWithTools = [
      {
        type: 'user', uuid: 'u1', timestamp: '2024-06-01T10:00:00.000Z',
        sessionId: 'sum-001',
        message: { role: 'user', content: 'fix the login error' },
      },
      {
        type: 'assistant', uuid: 'a1', parentUuid: 'u1',
        timestamp: '2024-06-01T10:00:05.000Z', sessionId: 'sum-001',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Let me check.' },
            { type: 'tool_use', id: 'toolu_01', name: 'Read', input: { file_path: '/src/auth.ts' } },
          ],
        },
      },
      {
        type: 'assistant', uuid: 'a2', parentUuid: 'u1',
        timestamp: '2024-06-01T10:00:10.000Z', sessionId: 'sum-001',
        message: {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'toolu_02', name: 'Edit', input: { file_path: '/src/auth.ts' } },
          ],
        },
      },
      {
        type: 'user', uuid: 'u2', timestamp: '2024-06-01T10:01:00.000Z',
        sessionId: 'sum-001',
        message: { role: 'user', content: 'looks good, thanks' },
      },
    ]

    const baseDir = path.join(tmpDir, 'projects')
    await createProject(baseDir, '-Users-test-sum', { 'sum-001': sessionWithTools })
    await runIndexer(db, undefined, baseDir, tasksDir)

    const sessions = db.getSessions('-Users-test-sum')
    expect(sessions).toHaveLength(1)
    const s = sessions[0]

    // summaryText 包含 intent（Phase 3: 結構化摘要，不再包含最後 user message 原文）
    expect(s.summaryText).toContain('fix the login error')
    // intentText 應獨立存在
    expect(s.intentText).toContain('fix the login error')

    // tags 應包含 bug-fix（含 fix + error）
    expect(s.tags).toContain('bug-fix')

    // filesTouched 應包含 /src/auth.ts（去重）
    expect(s.filesTouched).toBe('/src/auth.ts')

    // toolsUsed 應有 Read 和 Edit
    expect(s.toolsUsed).toContain('Read:')
    expect(s.toolsUsed).toContain('Edit:')
  })
})

describe('runIndexer — sessions indexed with request-replay records are rebuilt after migration v28', () => {
  it('reindexes the session although its file did not change, so session-level stats are recomputed', async () => {
    const baseDir = path.join(tmpDir, 'projects')
    await createProject(baseDir, '-Users-test-v28', { 'sess-v28': sampleSession1 })
    await runIndexer(db, undefined, baseDir, tasksDir)
    const snapshot = () => ({
      types: db.rawAll<{ type: string }>("SELECT type FROM messages WHERE session_id = 'sess-v28' ORDER BY sequence").map(r => r.type),
      session: db.rawAll("SELECT message_count, tools_used FROM sessions WHERE id = 'sess-v28'"),
    })
    const clean = snapshot()

    // 舊 parser 留下的樣子：多一筆帶 tool_use 的 blob，tools_used 跟著重複計數。
    // 原始檔沒變，增量索引本來會跳過它——只刪列的話，tools_used 會一直停在錯的值
    db.rawExec(`INSERT INTO messages (session_id, type, role, content_text, has_tool_use, tool_names, sequence)
      VALUES ('sess-v28', 'api-request-blob', 'assistant', 'Sure, let me check the config.', 1, 'Read', 2)`)
    db.rawExec("UPDATE sessions SET message_count = message_count + 1, tools_used = 'Read:2' WHERE id = 'sess-v28'")
    db.rawExec('DELETE FROM schema_version WHERE version >= 28')
    db.close()
    db = new Database(dbPath)

    await runIndexer(db, undefined, baseDir, tasksDir)
    expect(snapshot()).toEqual(clean)
  })

  it('keeps a clean subagent attached when only its parent had replay rows', async () => {
    const baseDir = path.join(tmpDir, 'projects')
    await createProject(baseDir, '-Users-test-v28a', { 'sess-v28a': sampleSession1 })
    await addSubagent(baseDir, '-Users-test-v28a', 'sess-v28a', 'agent-clean')
    await runIndexer(db, undefined, baseDir, tasksDir)
    const subagentRow = () => db.rawAll('SELECT id, parent_session_id, message_count, file_mtime FROM subagent_sessions')
    const clean = subagentRow()
    expect(clean).toHaveLength(1)

    db.rawExec(`INSERT INTO messages (session_id, type, role, content_text, sequence)
      VALUES ('sess-v28a', 'api-request-blob', 'user', 'Help me deploy the app', 2)`)
    db.rawExec("UPDATE sessions SET message_count = message_count + 1 WHERE id = 'sess-v28a'")
    db.rawExec('DELETE FROM schema_version WHERE version >= 28')
    db.close()
    db = new Database(dbPath)

    // parent 被強制重建，乾淨的 subagent 不能跟著受影響：它的 subagent_sessions 列由 indexSession 原樣放回
    // （原始檔已消失的情況見下一個 describe）
    await runIndexer(db, undefined, baseDir, tasksDir)
    expect(subagentRow()).toEqual(clean)
    expect(db.getSessions('-Users-test-v28a').map(s => s.id)).toEqual(['sess-v28a'])
  })

  it('rebuilds a subagent that had replay rows even though its parent did not change', async () => {
    const baseDir = path.join(tmpDir, 'projects')
    await createProject(baseDir, '-Users-test-v28b', { 'sess-v28b': sampleSession1 })
    await addSubagent(baseDir, '-Users-test-v28b', 'sess-v28b', 'agent-dirty')
    await runIndexer(db, undefined, baseDir, tasksDir)
    const subId = 'sess-v28b/agent-dirty'
    const snapshot = () => ({
      types: db.rawAll<{ type: string }>('SELECT type FROM messages WHERE session_id = ? ORDER BY sequence', subId).map(r => r.type),
      subagent: db.rawAll('SELECT message_count, file_mtime FROM subagent_sessions WHERE id = ?', subId),
      parent: db.rawAll("SELECT message_count, file_mtime FROM sessions WHERE id = 'sess-v28b'"),
    })
    const clean = snapshot()
    expect(clean.types).toEqual(['user'])

    db.rawExec(`INSERT INTO messages (session_id, type, role, content_text, sequence)
      VALUES (?, 'api-request-blob', 'user', 'subagent task', 1)`, subId)
    db.rawExec('UPDATE subagent_sessions SET message_count = message_count + 1 WHERE id = ?', subId)
    db.rawExec('UPDATE sessions SET message_count = message_count + 1 WHERE id = ?', subId)
    db.rawExec('DELETE FROM schema_version WHERE version >= 28')
    db.close()
    db = new Database(dbPath)
    expect(db.rawAll('SELECT file_mtime FROM subagent_sessions WHERE id = ?', subId)).toEqual([{ file_mtime: null }])

    // parent 原始檔沒變，phase 3 不碰它；phase 4 照樣掃每個 session 的 subagents/。
    // file_mtime 從 NULL 回到原始檔的 mtime，只有重新索引寫得回來
    await runIndexer(db, undefined, baseDir, tasksDir)
    expect(snapshot()).toEqual(clean)
  })
})

describe('runIndexer — reindexing a parent keeps its subagents attached', () => {
  it('a subagent whose transcript is gone stays under its parent and is archived, not listed as a session', async () => {
    const baseDir = path.join(tmpDir, 'projects')
    const projectId = '-Users-test-keep-sub'
    await createProject(baseDir, projectId, { 'sess-keep': sampleSession1 })
    const goneFile = await addSubagent(baseDir, projectId, 'sess-keep', 'agent-gone')
    await addSubagent(baseDir, projectId, 'sess-keep', 'agent-still')
    await runIndexer(db, undefined, baseDir, tasksDir)
    const subagentRows = () => db.rawAll('SELECT * FROM subagent_sessions ORDER BY id')
    const before = subagentRows()
    expect(before).toHaveLength(2)

    // 其中一個 subagent 的原始檔被 Claude Code 清掉了，parent 之後又有新內容 → parent 走一般的增量重新索引
    await rm(goneFile)
    const parentFile = path.join(baseDir, projectId, 'sess-keep.jsonl')
    await writeFile(parentFile, makeJsonl([
      ...sampleSession1,
      { type: 'user', uuid: 'u-more', timestamp: '2024-06-01T10:10:00.000Z', sessionId: 'sess-keep', message: { role: 'user', content: 'one more thing' } },
    ]))
    const later = new Date(Date.now() + 60_000)
    await utimes(parentFile, later, later)
    await runIndexer(db, undefined, baseDir, tasksDir)

    expect(db.getMessages('sess-keep')).toHaveLength(3)
    expect(subagentRows()).toEqual(before)
    expect(db.rawAll("SELECT id, archived FROM sessions WHERE id LIKE 'sess-keep/%' ORDER BY id")).toEqual([
      { id: 'sess-keep/agent-gone', archived: 1 },
      { id: 'sess-keep/agent-still', archived: 0 },
    ])
    expect(db.getSessions(projectId).map(s => s.id)).toEqual(['sess-keep'])
  })
})

describe('runIndexer — Task 12 fields end-to-end (parentUuid/isCompactSummary/isSidechain/isAbandonedBranch/version)', () => {
  it('propagates parentUuid, marks abandoned fork branch, stores flags, backfills message_archive version', async () => {
    const baseDir = path.join(tmpDir, 'projects')
    const forkSession = [
      {
        type: 'user', uuid: 'root', timestamp: '2026-07-07T10:00:00.000Z', sessionId: 'sess-fork', version: '2.1.196',
        message: { role: 'user', content: 'first message' },
      },
      {
        type: 'assistant', uuid: 'a-root', parentUuid: 'root', timestamp: '2026-07-07T10:00:01.000Z', sessionId: 'sess-fork', version: '2.1.196',
        message: { role: 'assistant', content: 'ok, proceeding' },
      },
      // unknown type（不在 KNOWN_MESSAGE_TYPES）本身沒有 version 欄位，靠鄰近 entry 回填
      { type: 'reasoning-trace', sessionId: 'sess-fork', timestamp: '2026-07-07T10:00:02.000Z' },
      {
        type: 'user', uuid: 'dead-end', parentUuid: 'a-root', timestamp: '2026-07-07T10:00:03.000Z', sessionId: 'sess-fork', version: '2.1.196',
        message: { role: 'user', content: '補上' },
      },
      {
        type: 'user', uuid: 'continues', parentUuid: 'a-root', timestamp: '2026-07-07T10:00:04.000Z', sessionId: 'sess-fork', version: '2.1.201',
        message: { role: 'user', content: '先不補，但我們有辦法修復這個問題嗎？' },
      },
      {
        type: 'user', uuid: 'compact-1', parentUuid: 'continues', isCompactSummary: true, timestamp: '2026-07-07T10:00:05.000Z', sessionId: 'sess-fork', version: '2.1.201',
        message: { role: 'user', content: 'compact summary text' },
      },
    ]
    await createProject(baseDir, '-Users-test-fork', { 'sess-fork': forkSession })

    await runIndexer(db, undefined, baseDir, tasksDir)

    // Message（renderer 讀取型別）不外露 uuid，改用 contentText 定位（見 shared/types.ts）
    const messages = db.getMessages('sess-fork')
    const byContent = new Map(messages.filter(m => m.contentText).map(m => [m.contentText, m]))

    expect(byContent.get('ok, proceeding')?.parentUuid).toBe('root')
    expect(byContent.get('補上')?.isAbandonedBranch).toBe(true)
    expect(byContent.get('先不補，但我們有辦法修復這個問題嗎？')?.isAbandonedBranch).toBe(false)
    expect(byContent.get('compact summary text')?.isCompactSummary).toBe(true)

    // unknown-type 'reasoning-trace' entry：raw_json 存進 message_archive，version 用鄰近值（前一筆 a-root）回填
    const archived = db.rawAll<{ version: string | null }>(
      "SELECT ma.version AS version FROM message_archive ma JOIN messages m ON m.id = ma.message_id WHERE m.session_id = 'sess-fork' AND m.type = 'reasoning-trace'",
    )
    expect(archived).toHaveLength(1)
    expect(archived[0].version).toBe('2.1.196')
  })

  it('isSidechain flows through from subagent transcript', async () => {
    const baseDir = path.join(tmpDir, 'projects')
    await createProject(baseDir, '-Users-test-side', { 'sess-side': sampleSession1 })
    // subagent transcript：CC 對 sidechain 一律標 isSidechain: true
    const sessionDir = path.join(baseDir, '-Users-test-side', 'sess-side')
    await mkdir(path.join(sessionDir, 'subagents'), { recursive: true })
    await writeFile(
      path.join(sessionDir, 'subagents', 'agent-a1.jsonl'),
      makeJsonl([
        {
          type: 'user', uuid: 'sub-u1', isSidechain: true, timestamp: '2026-07-07T10:00:00.000Z', sessionId: 'agent-a1',
          message: { role: 'user', content: 'subagent task' },
        },
      ]),
    )

    await runIndexer(db, undefined, baseDir, tasksDir)

    // subagentId 由 indexer 組成 `${parentSessionId}/${bareId}`（見 scanner.ts scanSubagents）
    const subMessages = db.getMessages('sess-side/agent-a1')
    expect(subMessages).toHaveLength(1)
    expect(subMessages[0].isSidechain).toBe(true)
  })

  it('marks the correct branch abandoned even when a resumed session replays a mid-chain ancestor that gets cross-session deduped (CodeRabbit-caught regression)', async () => {
    // markAbandonedBranches 必須在 UUID 去重「之前」跑：resumed session 的 replay entries
    // 會被去重濾掉；若順序反了，'long' 分支透過 l1 延續到 l2/l3/l4 的鏈路會因為 l1 被抽掉而斷開，
    // 導致 computeMaxReachableIndex 誤判 'long' 深度為 0，跟 'short' 打平（maxDepth=0 guard 生效，
    // 兩支都不會被標記——真正的 fork 反而完全偵測不到）。
    const baseDir = path.join(tmpDir, 'projects')
    const olderSession = [
      {
        type: 'assistant', uuid: 'l1', timestamp: '2026-07-01T09:00:00.000Z', sessionId: 'sess-old',
        message: { role: 'assistant', content: '之後在 resumed session 被 replay 的一行' },
      },
    ]
    const resumedSession = [
      { type: 'user', uuid: 'root', timestamp: '2026-07-02T09:00:00.000Z', sessionId: 'sess-new', message: { role: 'user', content: '起點' } },
      { type: 'user', uuid: 'long', parentUuid: 'root', timestamp: '2026-07-02T09:00:01.000Z', sessionId: 'sess-new', message: { role: 'user', content: '繼續原方向' } },
      // 跟 sess-old 共用同一個 uuid：indexer 會把這行當成 replay duplicate 從 sess-new 濾掉
      {
        type: 'assistant', uuid: 'l1', parentUuid: 'long', timestamp: '2026-07-02T09:00:02.000Z', sessionId: 'sess-new',
        message: { role: 'assistant', content: '之後在 resumed session 被 replay 的一行' },
      },
      { type: 'assistant', uuid: 'l2', parentUuid: 'l1', timestamp: '2026-07-02T09:00:03.000Z', sessionId: 'sess-new', message: { role: 'assistant', content: '繼續處理 A' } },
      { type: 'assistant', uuid: 'l3', parentUuid: 'l2', timestamp: '2026-07-02T09:00:04.000Z', sessionId: 'sess-new', message: { role: 'assistant', content: '繼續處理 B' } },
      { type: 'assistant', uuid: 'l4', parentUuid: 'l3', timestamp: '2026-07-02T09:00:05.000Z', sessionId: 'sess-new', message: { role: 'assistant', content: '繼續處理 C' } },
      { type: 'user', uuid: 'short', parentUuid: 'root', timestamp: '2026-07-02T09:00:06.000Z', sessionId: 'sess-new', message: { role: 'user', content: '換個方向試試' } },
    ]
    await createProject(baseDir, '-Users-test-resume-fork', { 'sess-old': olderSession, 'sess-new': resumedSession })

    await runIndexer(db, undefined, baseDir, tasksDir)

    const newMessages = db.getMessages('sess-new')
    const byContent = new Map(newMessages.map(m => [m.contentText, m]))
    expect(byContent.get('繼續原方向')?.isAbandonedBranch).toBe(false)
    expect(byContent.get('換個方向試試')?.isAbandonedBranch).toBe(true)
  })
})

// ── deduplicateTokensByRequestId ──

/** 建立最小 ParsedLine 供 dedup 測試 */
function makeParsedLine(overrides: Partial<ParsedLine> = {}): ParsedLine {
  return {
    type: 'assistant',
    uuid: null,
    parentUuid: null,
    sessionId: null,
    timestamp: null,
    role: 'assistant',
    contentText: null,
    contentJson: null,
    hasToolUse: false,
    hasToolResult: false,
    toolNames: [],
    rawJson: '{}',
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheCreationTokens: null,
    model: null,
    requestId: null,
    hasImage: false,
    attributionSkill: null,
    attributionPlugin: null,
    attributionMcpServer: null,
    attributionMcpTool: null,
    attributionAgent: null,
    systemSubtype: null,
    apiErrorStatus: null,
    editedFilePath: null,
    frameUrl: null,
    bridgeSessionId: null,
    version: null,
    isCompactSummary: false,
    isSidechain: false,
    ...overrides,
  }
}

describe('deduplicateTokensByRequestId', () => {
  it('entries without requestId pass through unchanged', () => {
    const lines = [
      makeParsedLine({ uuid: 'a1', inputTokens: 100, outputTokens: 50 }),
      makeParsedLine({ uuid: 'a2', inputTokens: 200, outputTokens: 80 }),
    ]
    const result = deduplicateTokensByRequestId(lines)
    expect(result).toHaveLength(2)
    expect(result[0].inputTokens).toBe(100)
    expect(result[1].inputTokens).toBe(200)
  })

  it('single entry per requestId passes through unchanged', () => {
    const lines = [
      makeParsedLine({ uuid: 'a1', requestId: 'req_001', inputTokens: 3000, outputTokens: 391 }),
      makeParsedLine({ uuid: 'a2', requestId: 'req_002', inputTokens: 5000, outputTokens: 200 }),
    ]
    const result = deduplicateTokensByRequestId(lines)
    expect(result[0].inputTokens).toBe(3000)
    expect(result[0].outputTokens).toBe(391)
    expect(result[1].inputTokens).toBe(5000)
    expect(result[1].outputTokens).toBe(200)
  })

  it('multi-entry requestId: only last entry retains tokens', () => {
    const lines = [
      makeParsedLine({ uuid: 'a1', requestId: 'req_001', inputTokens: 3000, outputTokens: 34, cacheReadTokens: 11000, cacheCreationTokens: 9000 }),
      makeParsedLine({ uuid: 'a2', requestId: 'req_001', inputTokens: 3000, outputTokens: 34, cacheReadTokens: 11000, cacheCreationTokens: 9000 }),
      makeParsedLine({ uuid: 'a3', requestId: 'req_001', inputTokens: 3000, outputTokens: 391, cacheReadTokens: 11000, cacheCreationTokens: 9000 }),
    ]
    const result = deduplicateTokensByRequestId(lines)
    expect(result).toHaveLength(3)
    // first two: tokens nulled
    expect(result[0].inputTokens).toBeNull()
    expect(result[0].outputTokens).toBeNull()
    expect(result[0].cacheReadTokens).toBeNull()
    expect(result[0].cacheCreationTokens).toBeNull()
    expect(result[1].inputTokens).toBeNull()
    expect(result[1].outputTokens).toBeNull()
    // last: tokens retained
    expect(result[2].inputTokens).toBe(3000)
    expect(result[2].outputTokens).toBe(391)
    expect(result[2].cacheReadTokens).toBe(11000)
    expect(result[2].cacheCreationTokens).toBe(9000)
  })

  it('interleaved user entries are not affected', () => {
    const userLine = makeParsedLine({ type: 'user', role: 'user', uuid: 'u1', requestId: null, inputTokens: null })
    const lines = [
      makeParsedLine({ uuid: 'a1', requestId: 'req_001', inputTokens: 3000, outputTokens: 8 }),
      userLine,
      makeParsedLine({ uuid: 'a2', requestId: 'req_001', inputTokens: 3000, outputTokens: 252 }),
    ]
    const result = deduplicateTokensByRequestId(lines)
    expect(result).toHaveLength(3)
    // first assistant: nulled
    expect(result[0].inputTokens).toBeNull()
    // user: unchanged
    expect(result[1]).toBe(userLine)
    // last assistant: retained
    expect(result[2].inputTokens).toBe(3000)
    expect(result[2].outputTokens).toBe(252)
  })

  it('mixed requestId groups each dedup independently', () => {
    const lines = [
      makeParsedLine({ uuid: 'a1', requestId: 'req_A', inputTokens: 1000, outputTokens: 10 }),
      makeParsedLine({ uuid: 'a2', requestId: 'req_A', inputTokens: 1000, outputTokens: 100 }),
      makeParsedLine({ uuid: 'a3', requestId: 'req_B', inputTokens: 5000, outputTokens: 20 }),
      makeParsedLine({ uuid: 'a4', requestId: 'req_B', inputTokens: 5000, outputTokens: 500 }),
    ]
    const result = deduplicateTokensByRequestId(lines)
    // req_A: first nulled, second retained
    expect(result[0].inputTokens).toBeNull()
    expect(result[1].inputTokens).toBe(1000)
    expect(result[1].outputTokens).toBe(100)
    // req_B: first nulled, second retained
    expect(result[2].inputTokens).toBeNull()
    expect(result[3].inputTokens).toBe(5000)
    expect(result[3].outputTokens).toBe(500)
  })

  it('non-assistant entries with requestId are not deduped', () => {
    // 防禦性測試：只有 role=assistant 的才處理
    const lines = [
      makeParsedLine({ type: 'user', role: 'user', uuid: 'u1', requestId: 'req_001', inputTokens: 100 }),
      makeParsedLine({ type: 'user', role: 'user', uuid: 'u2', requestId: 'req_001', inputTokens: 200 }),
    ]
    const result = deduplicateTokensByRequestId(lines)
    expect(result[0].inputTokens).toBe(100)
    expect(result[1].inputTokens).toBe(200)
  })

  it('does not mutate original array', () => {
    const lines = [
      makeParsedLine({ uuid: 'a1', requestId: 'req_001', inputTokens: 3000, outputTokens: 34 }),
      makeParsedLine({ uuid: 'a2', requestId: 'req_001', inputTokens: 3000, outputTokens: 391 }),
    ]
    deduplicateTokensByRequestId(lines)
    // original should be untouched
    expect(lines[0].inputTokens).toBe(3000)
  })
})

// ── markAbandonedBranches (Task 12 / B2) ──

/** fork 測試用 user turn：預設是「真人輸入」（role=user, 無 tool_result, 非 sidechain/compact） */
function humanTurn(overrides: Partial<ParsedLine> = {}): ParsedLine {
  return makeParsedLine({ type: 'user', role: 'user', hasToolResult: false, ...overrides })
}

describe('markAbandonedBranches', () => {
  it('single child per parent → nothing marked, returns same array reference', () => {
    const lines = [
      humanTurn({ uuid: 'u1', parentUuid: null }),
      makeParsedLine({ type: 'assistant', role: 'assistant', uuid: 'a1', parentUuid: 'u1' }),
    ]
    const result = markAbandonedBranches(lines)
    expect(result).toBe(lines)
    expect(result.every(l => !l.isAbandonedBranch)).toBe(true)
  })

  it('real fork: dead-end branch marked, continuing branch untouched', () => {
    const lines = [
      humanTurn({ uuid: 'root', parentUuid: null }),
      humanTurn({ uuid: 'dead-end', parentUuid: 'root', contentText: '補上' }),
      humanTurn({ uuid: 'continues', parentUuid: 'root', contentText: '先不補，但我們有辦法修復這個問題嗎？' }),
      makeParsedLine({ type: 'assistant', role: 'assistant', uuid: 'a1', parentUuid: 'continues' }),
    ]
    const result = markAbandonedBranches(lines)
    const byUuid = new Map(result.map(l => [l.uuid, l]))
    expect(byUuid.get('dead-end')?.isAbandonedBranch).toBe(true)
    expect(byUuid.get('continues')?.isAbandonedBranch).toBeUndefined()
    expect(byUuid.get('root')?.isAbandonedBranch).toBeUndefined()
  })

  it('excludes tool_use/tool_result parallel-call noise sharing one parentUuid', () => {
    // 一個 assistant turn 觸發 2 個平行 tool_use，各自的 tool_result 都指向同一個 parentUuid
    const lines = [
      makeParsedLine({ type: 'assistant', role: 'assistant', uuid: 'asst-1', parentUuid: null, hasToolUse: true }),
      makeParsedLine({ type: 'user', role: 'user', uuid: 'result-1', parentUuid: 'asst-1', hasToolResult: true }),
      makeParsedLine({ type: 'user', role: 'user', uuid: 'result-2', parentUuid: 'asst-1', hasToolResult: true }),
    ]
    const result = markAbandonedBranches(lines)
    expect(result.every(l => !l.isAbandonedBranch)).toBe(true)
  })

  it('excludes isSidechain/isCompactSummary entries from fork candidates', () => {
    const lines = [
      humanTurn({ uuid: 'real-human', parentUuid: 'root' }),
      humanTurn({ uuid: 'sidechain-child', parentUuid: 'root', isSidechain: true }),
      humanTurn({ uuid: 'compact-child', parentUuid: 'root', isCompactSummary: true }),
    ]
    // root 只有 1 個「真人輸入」候選（sidechain/compact 都被排除），不足 2 個不算 fork
    const result = markAbandonedBranches(lines)
    expect(result.every(l => !l.isAbandonedBranch)).toBe(true)
  })

  it('3-way fork: marks both dead-ends, leaves continuing branch alone', () => {
    const lines = [
      humanTurn({ uuid: 'dead-1', parentUuid: 'root' }),
      humanTurn({ uuid: 'dead-2', parentUuid: 'root' }),
      humanTurn({ uuid: 'continues', parentUuid: 'root' }),
      makeParsedLine({ type: 'assistant', role: 'assistant', uuid: 'a1', parentUuid: 'continues' }),
    ]
    const result = markAbandonedBranches(lines)
    const byUuid = new Map(result.map(l => [l.uuid, l]))
    expect(byUuid.get('dead-1')?.isAbandonedBranch).toBe(true)
    expect(byUuid.get('dead-2')?.isAbandonedBranch).toBe(true)
    expect(byUuid.get('continues')?.isAbandonedBranch).toBeUndefined()
  })

  it('both branches continue → neither marked (fork ≠ always-abandoned, matches evap-shield validation case)', () => {
    const lines = [
      humanTurn({ uuid: 'branch-1', parentUuid: 'root' }),
      humanTurn({ uuid: 'branch-2', parentUuid: 'root' }),
      makeParsedLine({ type: 'assistant', role: 'assistant', uuid: 'a1', parentUuid: 'branch-1' }),
      makeParsedLine({ type: 'assistant', role: 'assistant', uuid: 'a2', parentUuid: 'branch-2' }),
    ]
    const result = markAbandonedBranches(lines)
    expect(result.every(l => !l.isAbandonedBranch)).toBe(true)
  })

  it('null parentUuid entries never grouped as fork children', () => {
    const lines = [
      humanTurn({ uuid: 'u1', parentUuid: null }),
      humanTurn({ uuid: 'u2', parentUuid: null }),
    ]
    const result = markAbandonedBranches(lines)
    expect(result.every(l => !l.isAbandonedBranch)).toBe(true)
  })

  it('marks a branch with 1 trailing bookkeeping hop when sibling reaches far further (real markdown-tool "git init" rewind shape)', () => {
    // 真實案例：棄用分支「繼續」1-hop 有子節點（attachment）才斷鏈，勝出分支延續 77 筆。
    // 舊演算法（只查有無 1-hop 子節點）會漏抓「繼續」；新演算法比深度比例才抓得到。
    const lines = [
      humanTurn({ uuid: 'root', parentUuid: null }),
      humanTurn({ uuid: 'abandoned', parentUuid: 'root', contentText: '繼續' }),
      makeParsedLine({ type: 'attachment', uuid: 'bookkeeping', parentUuid: 'abandoned' }), // 唯一一筆，之後斷鏈
      humanTurn({ uuid: 'winner', parentUuid: 'root', contentText: 'git init 我覺得這個階段有問題' }),
      ...Array.from({ length: 20 }, (_, i) =>
        makeParsedLine({ type: 'assistant', role: 'assistant', uuid: `chain-${i}`, parentUuid: i === 0 ? 'winner' : `chain-${i - 1}` }),
      ),
    ]
    const result = markAbandonedBranches(lines)
    const byUuid = new Map(result.map(l => [l.uuid, l]))
    expect(byUuid.get('abandoned')?.isAbandonedBranch).toBe(true)
    expect(byUuid.get('winner')?.isAbandonedBranch).toBeUndefined()
  })

  it('does not mark a branch that is merely somewhat shorter (ratio above threshold)', () => {
    // 2 vs 15：2/15 ≈ 13.3%，高於 10% 門檻，不算棄用（只是稍短，非明顯棄用）
    const lines = [
      humanTurn({ uuid: 'root', parentUuid: null }),
      humanTurn({ uuid: 'shorter', parentUuid: 'root' }),
      makeParsedLine({ type: 'assistant', role: 'assistant', uuid: 's1', parentUuid: 'shorter' }),
      makeParsedLine({ type: 'assistant', role: 'assistant', uuid: 's2', parentUuid: 's1' }),
      humanTurn({ uuid: 'longer', parentUuid: 'root' }),
      ...Array.from({ length: 15 }, (_, i) =>
        makeParsedLine({ type: 'assistant', role: 'assistant', uuid: `l-${i}`, parentUuid: i === 0 ? 'longer' : `l-${i - 1}` }),
      ),
    ]
    const result = markAbandonedBranches(lines)
    expect(result.every(l => !l.isAbandonedBranch)).toBe(true)
  })

  it('all candidates are immediate dead ends (maxDepth 0) → none marked, no false "winner"', () => {
    const lines = [
      humanTurn({ uuid: 'root', parentUuid: null }),
      humanTurn({ uuid: 'dead-a', parentUuid: 'root' }),
      humanTurn({ uuid: 'dead-b', parentUuid: 'root' }),
    ]
    const result = markAbandonedBranches(lines)
    expect(result.every(l => !l.isAbandonedBranch)).toBe(true)
  })
})

// ── resolveNearestVersions (Task 12 / C) ──

describe('resolveNearestVersions', () => {
  it('all lines have version → passes through unchanged', () => {
    const lines = [
      makeParsedLine({ version: '2.1.196' }),
      makeParsedLine({ version: '2.1.196' }),
    ]
    expect(resolveNearestVersions(lines)).toEqual(['2.1.196', '2.1.196'])
  })

  it('leading gap backfilled from first following version', () => {
    const lines = [
      makeParsedLine({ version: null }),
      makeParsedLine({ version: null }),
      makeParsedLine({ version: '2.1.196' }),
    ]
    expect(resolveNearestVersions(lines)).toEqual(['2.1.196', '2.1.196', '2.1.196'])
  })

  it('trailing gap forward-filled from last seen version', () => {
    const lines = [
      makeParsedLine({ version: '2.1.196' }),
      makeParsedLine({ version: null }),
      makeParsedLine({ version: null }),
    ]
    expect(resolveNearestVersions(lines)).toEqual(['2.1.196', '2.1.196', '2.1.196'])
  })

  it('version change mid-file: entries take nearest preceding version', () => {
    const lines = [
      makeParsedLine({ version: '2.1.196' }),
      makeParsedLine({ version: null }),
      makeParsedLine({ version: '2.1.201' }),
      makeParsedLine({ version: null }),
    ]
    expect(resolveNearestVersions(lines)).toEqual(['2.1.196', '2.1.196', '2.1.201', '2.1.201'])
  })

  it('no version anywhere → all null', () => {
    const lines = [makeParsedLine({ version: null }), makeParsedLine({ version: null })]
    expect(resolveNearestVersions(lines)).toEqual([null, null])
  })

  it('empty array → empty result', () => {
    expect(resolveNearestVersions([])).toEqual([])
  })
})

// ── readFirstTimestamp ──

describe('readFirstTimestamp', () => {
  it('returns timestamp from the first line when present', async () => {
    const filePath = path.join(tmpDir, 'ts-basic.jsonl')
    await writeFile(filePath, makeJsonl([
      { timestamp: '2024-06-01T10:00:00.000Z', type: 'user' },
      { timestamp: '2024-06-01T10:00:05.000Z', type: 'assistant' },
    ]))
    expect(await readFirstTimestamp(filePath)).toBe('2024-06-01T10:00:00.000Z')
  })

  it('skips leading timestamp-less lines and finds the first one with', async () => {
    const filePath = path.join(tmpDir, 'ts-skip.jsonl')
    await writeFile(filePath, makeJsonl([
      { type: 'summary', content: 'no timestamp here' },
      { timestamp: '2024-07-01T00:00:00.000Z', type: 'user' },
    ]))
    expect(await readFirstTimestamp(filePath)).toBe('2024-07-01T00:00:00.000Z')
  })

  it('returns null for an empty file', async () => {
    const filePath = path.join(tmpDir, 'empty.jsonl')
    await writeFile(filePath, '')
    expect(await readFirstTimestamp(filePath)).toBeNull()
  })

  it('returns null when file has no timestamped line', async () => {
    const filePath = path.join(tmpDir, 'no-ts.jsonl')
    await writeFile(filePath, makeJsonl([
      { type: 'summary', content: 'a' },
      { type: 'summary', content: 'b' },
    ]))
    expect(await readFirstTimestamp(filePath)).toBeNull()
  })

  it('returns null for nonexistent file', async () => {
    expect(await readFirstTimestamp(path.join(tmpDir, 'does-not-exist.jsonl'))).toBeNull()
  })

  it('ignores non-JSON lines and continues scanning', async () => {
    const filePath = path.join(tmpDir, 'bad-first.jsonl')
    await writeFile(filePath, `not-json-line\n${JSON.stringify({ timestamp: '2024-08-01T00:00:00.000Z' })}`)
    expect(await readFirstTimestamp(filePath)).toBe('2024-08-01T00:00:00.000Z')
  })

  it('finds first timestamp even past 8KB of timestamp-less preamble', async () => {
    // 防回歸：早期版本只 peek 前 8KB，會錯過此類 session，導致被排除刪除的 session
    // 在 re-index 時因 null timestamp 繞過 date rule 而重現。
    const filePath = path.join(tmpDir, 'large-preamble.jsonl')
    const padLine = JSON.stringify({ type: 'summary', content: 'x'.repeat(1000) })
    const lines: string[] = []
    for (let i = 0; i < 12; i++) lines.push(padLine) // ~12KB of preamble
    lines.push(JSON.stringify({ timestamp: '2024-09-01T00:00:00.000Z', type: 'user' }))
    await writeFile(filePath, lines.join('\n'))
    expect(await readFirstTimestamp(filePath)).toBe('2024-09-01T00:00:00.000Z')
  })

  it('returns null for files exceeding size guard (DoS protection)', async () => {
    // 防回歸：無 size guard 時，惡意/異常大檔會被 readFile 全載入記憶體。
    // 超過 maxBytes 應直接回 null（null 對 date rule 保守不匹配，不破壞 skip 語意）。
    const filePath = path.join(tmpDir, 'oversized.jsonl')
    await writeFile(filePath, makeJsonl([
      { timestamp: '2024-06-01T10:00:00.000Z', type: 'user' },
    ]))
    // 檔案 size ~60 bytes；設 guard 為 10 bytes → 應觸發 guard
    expect(await readFirstTimestamp(filePath, 10)).toBeNull()
    // 正常 guard 下仍能讀到
    expect(await readFirstTimestamp(filePath)).toBe('2024-06-01T10:00:00.000Z')
  })
})

// ── matchesExclusionRule ──

function mkRule(overrides: Partial<ExclusionRule> = {}): ExclusionRule {
  return {
    id: 1,
    projectId: null,
    dateFrom: null,
    dateTo: null,
    mode: 'delete',
    createdAt: '2024-06-01T00:00:00.000Z',
    ...overrides,
  }
}

describe('matchesExclusionRule', () => {
  it('projectId-only rule matches the same project', () => {
    expect(matchesExclusionRule('-p1', null, mkRule({ projectId: '-p1' }))).toBe(true)
  })

  it('projectId-only rule rejects a different project', () => {
    expect(matchesExclusionRule('-p2', null, mkRule({ projectId: '-p1' }))).toBe(false)
  })

  it('dateFrom-only rule: matches dates >= dateFrom (inclusive)', () => {
    // 期望照 UTC 寫：排除規則改用本地日期後，結果跟著跑測試那台電腦的時區走，釘住 UTC 才穩定（這條不是在測時區）
    useTimeZone('UTC')
    const rule = mkRule({ dateFrom: '2024-06-01' })
    expect(matchesExclusionRule('any', '2024-06-01T00:00:00.000Z', rule)).toBe(true)
    expect(matchesExclusionRule('any', '2024-06-02T00:00:00.000Z', rule)).toBe(true)
    expect(matchesExclusionRule('any', '2024-05-31T23:59:59.000Z', rule)).toBe(false)
  })

  it('dateTo-only rule: matches dates <= dateTo (inclusive)', () => {
    // 期望照 UTC 寫：排除規則改用本地日期後，結果跟著跑測試那台電腦的時區走，釘住 UTC 才穩定（這條不是在測時區）
    useTimeZone('UTC')
    const rule = mkRule({ dateTo: '2024-06-30' })
    expect(matchesExclusionRule('any', '2024-06-30T23:59:59.000Z', rule)).toBe(true)
    expect(matchesExclusionRule('any', '2024-06-01T00:00:00.000Z', rule)).toBe(true)
    expect(matchesExclusionRule('any', '2024-07-01T00:00:00.000Z', rule)).toBe(false)
  })

  it('date range rule: matches only within [from, to]', () => {
    // 期望照 UTC 寫：排除規則改用本地日期後，結果跟著跑測試那台電腦的時區走，釘住 UTC 才穩定（這條不是在測時區）
    useTimeZone('UTC')
    const rule = mkRule({ dateFrom: '2024-06-01', dateTo: '2024-06-30' })
    expect(matchesExclusionRule('p', '2024-06-15T12:00:00.000Z', rule)).toBe(true)
    expect(matchesExclusionRule('p', '2024-05-31T00:00:00.000Z', rule)).toBe(false)
    expect(matchesExclusionRule('p', '2024-07-01T00:00:00.000Z', rule)).toBe(false)
  })

  it('projectId + dateFrom: both must match', () => {
    const rule = mkRule({ projectId: '-p1', dateFrom: '2024-06-01' })
    expect(matchesExclusionRule('-p1', '2024-06-15T00:00:00.000Z', rule)).toBe(true)
    expect(matchesExclusionRule('-p2', '2024-06-15T00:00:00.000Z', rule)).toBe(false)
    expect(matchesExclusionRule('-p1', '2024-05-01T00:00:00.000Z', rule)).toBe(false)
  })

  it('null timestamp with date rule: conservative false (do not skip)', () => {
    expect(matchesExclusionRule('p', null, mkRule({ dateFrom: '2024-06-01' }))).toBe(false)
    expect(matchesExclusionRule('p', null, mkRule({ dateTo: '2024-06-30' }))).toBe(false)
  })

  it('null timestamp with projectId-only rule: still matches', () => {
    expect(matchesExclusionRule('-p1', null, mkRule({ projectId: '-p1' }))).toBe(true)
  })

  it('date range covers local days east of UTC: from local midnight of the first day to the end of the last', () => {
    useTimeZone('Pacific/Kiritimati')
    // 基里巴斯（UTC+14）的本地午夜是前一天的 10:00Z
    const rule = mkRule({ dateFrom: '2026-10-10', dateTo: '2026-10-12' })
    expect(matchesExclusionRule('p', '2026-10-09T09:59:59.999Z', rule)).toBe(false) // 10-09 23:59:59.999
    expect(matchesExclusionRule('p', '2026-10-09T10:00:00.000Z', rule)).toBe(true) // 10-10 00:00，UTC 還是 10-09
    expect(matchesExclusionRule('p', '2026-10-12T09:59:59.999Z', rule)).toBe(true) // 10-12 23:59:59.999
    expect(matchesExclusionRule('p', '2026-10-12T10:00:00.000Z', rule)).toBe(false) // 10-13 00:00，UTC 還是 10-12
  })

  it('date range covers local days west of UTC, across the end of DST', () => {
    useTimeZone('America/New_York')
    // 11-01 02:00 EDT 撥回 EST：10-31 的午夜是 04:00Z，11-02 的午夜是 05:00Z
    const rule = mkRule({ dateFrom: '2026-10-31', dateTo: '2026-11-01' })
    expect(matchesExclusionRule('p', '2026-10-31T03:59:59.999Z', rule)).toBe(false) // 10-30 23:59:59.999 EDT，UTC 已是 10-31
    expect(matchesExclusionRule('p', '2026-10-31T04:00:00.000Z', rule)).toBe(true) // 10-31 00:00 EDT
    expect(matchesExclusionRule('p', '2026-11-02T04:59:59.999Z', rule)).toBe(true) // 11-01 23:59:59.999 EST，UTC 已是 11-02
    expect(matchesExclusionRule('p', '2026-11-02T05:00:00.000Z', rule)).toBe(false) // 11-02 00:00 EST
  })

  it('converts an offset timestamp to the instant, then takes its local date', () => {
    // 規格改成本地日期（v1.27.3）之前，這條測的是「換算成 UTC 日期、對齊 SQL 的 DATE()」。
    // 防的回歸不變：直接取字串前 10 碼，帶 offset 的時間戳會歸錯日
    useTimeZone('America/New_York')
    const rule = mkRule({ dateFrom: '2024-06-30', dateTo: '2024-06-30' })
    // +08:00 的 07-01 09:30 是 07-01T01:30Z，紐約 06-30 21:30 → 在範圍
    expect(matchesExclusionRule('p', '2024-07-01T09:30:00+08:00', rule)).toBe(true)
    // +08:00 的 06-30 09:30 是 06-30T01:30Z，紐約 06-29 21:30 → 不在範圍
    expect(matchesExclusionRule('p', '2024-06-30T09:30:00+08:00', rule)).toBe(false)
  })

  it('invalid timestamp with date rule: conservative false (do not skip)', () => {
    expect(matchesExclusionRule('p', 'not-a-date', mkRule({ dateFrom: '2024-06-01' }))).toBe(false)
    expect(matchesExclusionRule('p', '', mkRule({ dateTo: '2024-06-30' }))).toBe(false)
  })
})

// ── runIndexer × session_tasks ──

describe('runIndexer — tasks when sessions are deleted or re-indexed', () => {
  const userLine = (sessionId: string, n: number): object => ({
    type: 'user', uuid: `${sessionId}-u${n}`, timestamp: `2024-06-01T10:00:0${n}.000Z`, sessionId,
    message: { role: 'user', content: `message ${n}` },
  })

  /** 寫一個 task 檔，回傳它的路徑 */
  async function writeTask(sessionId: string, subject: string): Promise<string> {
    const dir = path.join(tasksDir, sessionId)
    await mkdir(dir, { recursive: true })
    const filePath = path.join(dir, '1.json')
    await writeFile(filePath, JSON.stringify({ id: '1', subject, status: 'pending', blocks: [], blockedBy: [] }))
    return filePath
  }

  const subjects = (sessionId: string): string[] => db.getSessionTasks(sessionId).map(t => t.subject)

  it('after a delete rule is removed, re-indexing restores only the tasks whose files are still on disk', async () => {
    const baseDir = path.join(tmpDir, 'projects')
    await createProject(baseDir, '-Users-task-del', {
      'task-on-disk': [userLine('task-on-disk', 1)],
      'task-gone': [userLine('task-gone', 1)],
    })
    await writeTask('task-on-disk', 'still on disk')
    const goneFile = await writeTask('task-gone', 'gone from disk')
    await runIndexer(db, undefined, baseDir, tasksDir)
    expect(subjects('task-on-disk')).toEqual(['still on disk'])
    expect(subjects('task-gone')).toEqual(['gone from disk'])

    await rm(goneFile)
    const { rule } = db.applyExclusion({ projectId: '-Users-task-del', dateFrom: null, dateTo: null })

    // 規則還在：task 檔還在磁碟也不補
    await runIndexer(db, undefined, baseDir, tasksDir)
    expect(subjects('task-on-disk')).toEqual([])
    expect(subjects('task-gone')).toEqual([])

    db.removeExclusionRule(rule.id)
    await runIndexer(db, undefined, baseDir, tasksDir)
    expect(db.getMessages('task-on-disk')).toHaveLength(1)
    expect(db.getMessages('task-gone')).toHaveLength(1)
    expect(subjects('task-on-disk')).toEqual(['still on disk'])
    expect(subjects('task-gone')).toEqual([])
  })

  it('re-indexing a changed session keeps its tasks, even when the task file is gone', async () => {
    const baseDir = path.join(tmpDir, 'projects')
    const sessionFile = path.join(baseDir, '-Users-task-keep', 'task-reindex.jsonl')
    await createProject(baseDir, '-Users-task-keep', { 'task-reindex': [userLine('task-reindex', 1)] })
    const taskFile = await writeTask('task-reindex', 'kept')
    await runIndexer(db, undefined, baseDir, tasksDir)
    const before = db.getSessionTasks('task-reindex')
    expect(before.map(t => t.subject)).toEqual(['kept'])

    // task 檔拿掉，掃描就補不回來：重新索引只要動到 task，下面一定看得出來
    await rm(taskFile)
    await writeFile(sessionFile, makeJsonl([userLine('task-reindex', 1), userLine('task-reindex', 2)]))
    await utimes(sessionFile, new Date('2030-01-01T00:00:00.000Z'), new Date('2030-01-01T00:00:00.000Z'))
    await runIndexer(db, undefined, baseDir, tasksDir)

    expect(db.getMessages('task-reindex')).toHaveLength(2)
    expect(db.getSessionTasks('task-reindex')).toEqual(before)
  })
})

// ── runIndexer exclusion rules (integration) ──

describe('runIndexer exclusion rules', () => {
  it('new session covered by rule is skipped on re-index (applyExclusion then rescan)', async () => {
    const baseDir = path.join(tmpDir, 'projects')
    await createProject(baseDir, '-Users-test-excl', { 'sess-excl-1': sampleSession1 })

    // 初次索引 → sess-excl-1 存在
    await runIndexer(db, undefined, baseDir, tasksDir)
    expect(db.getMessages('sess-excl-1')).toHaveLength(2)

    // 透過 applyExclusion 硬刪 + 留下規則
    db.applyExclusion({ projectId: '-Users-test-excl', dateFrom: null, dateTo: null })
    expect(db.getMessages('sess-excl-1')).toEqual([])

    // 磁碟 JSONL 還在，但 rule 應阻止 re-index 重建
    await runIndexer(db, undefined, baseDir, tasksDir)
    expect(db.getMessages('sess-excl-1')).toEqual([])
  })

  it('removing the rule allows subsequent re-index to rebuild the session', async () => {
    const baseDir = path.join(tmpDir, 'projects')
    await createProject(baseDir, '-Users-test-excl2', { 'sess-excl-2': sampleSession1 })

    await runIndexer(db, undefined, baseDir, tasksDir)
    const { rule } = db.applyExclusion({ projectId: '-Users-test-excl2', dateFrom: null, dateTo: null })
    expect(db.getMessages('sess-excl-2')).toEqual([])

    // rule 還在 → 不重建
    await runIndexer(db, undefined, baseDir, tasksDir)
    expect(db.getMessages('sess-excl-2')).toEqual([])

    // 移除 rule → 重建
    db.removeExclusionRule(rule.id)
    await runIndexer(db, undefined, baseDir, tasksDir)
    expect(db.getMessages('sess-excl-2')).toHaveLength(2)
  })

  it('session outside rule date range is indexed normally', async () => {
    // 期望照 UTC 寫：排除規則改用本地日期後，結果跟著跑測試那台電腦的時區走，釘住 UTC 才穩定（這條不是在測時區）
    useTimeZone('UTC')
    const baseDir = path.join(tmpDir, 'projects')
    await createProject(baseDir, '-Users-test-excl3', {
      'sess-old': sampleSession1, // 2024-06-01
      'sess-new': [{
        type: 'user', uuid: 'un', timestamp: '2024-09-01T00:00:00.000Z',
        sessionId: 'sess-new', message: { role: 'user', content: 'newer' },
      }],
    })

    await runIndexer(db, undefined, baseDir, tasksDir)
    expect(db.getMessages('sess-old')).toHaveLength(2)
    expect(db.getMessages('sess-new')).toHaveLength(1)

    // 規則只涵蓋 2024-06 → 刪 sess-old，留 sess-new
    db.applyExclusion({ projectId: null, dateFrom: '2024-06-01', dateTo: '2024-06-30' })
    expect(db.getMessages('sess-old')).toEqual([])
    expect(db.getMessages('sess-new')).toHaveLength(1)

    // re-index：sess-old 不重建，sess-new 保留
    await runIndexer(db, undefined, baseDir, tasksDir)
    expect(db.getMessages('sess-old')).toEqual([])
    expect(db.getMessages('sess-new')).toHaveLength(1)
  })

  it('cross-day session attributed by first timestamp (start date)', async () => {
    // 期望照 UTC 寫：排除規則改用本地日期後，結果跟著跑測試那台電腦的時區走，釘住 UTC 才穩定（這條不是在測時區）
    useTimeZone('UTC')
    const crossDay = [
      {
        type: 'user', uuid: 'uc', timestamp: '2024-06-30T23:59:00.000Z',
        sessionId: 'sess-cross', message: { role: 'user', content: 'hi' },
      },
      {
        type: 'assistant', uuid: 'ac', parentUuid: 'uc',
        timestamp: '2024-07-02T01:00:00.000Z', sessionId: 'sess-cross',
        message: { role: 'assistant', content: 'next day' },
      },
    ]
    const baseDir = path.join(tmpDir, 'projects')
    await createProject(baseDir, '-Users-test-cross', { 'sess-cross': crossDay })

    await runIndexer(db, undefined, baseDir, tasksDir)
    expect(db.getMessages('sess-cross')).toHaveLength(2)

    // 只涵蓋 2024-06-30 單日：以 first timestamp 歸屬應命中
    db.applyExclusion({ projectId: null, dateFrom: '2024-06-30', dateTo: '2024-06-30' })
    expect(db.getMessages('sess-cross')).toEqual([])

    // re-index：readFirstTimestamp 取第一行 → 日期 2024-06-30 → rule 命中 skip
    await runIndexer(db, undefined, baseDir, tasksDir)
    expect(db.getMessages('sess-cross')).toEqual([])
  })

  it('multiple rules: any match triggers skip', async () => {
    const baseDir = path.join(tmpDir, 'projects')
    await createProject(baseDir, '-Users-multi-A', { 'sess-A': sampleSession1 })
    await createProject(baseDir, '-Users-multi-B', { 'sess-B': sampleSession1 })

    await runIndexer(db, undefined, baseDir, tasksDir)
    db.applyExclusion({ projectId: '-Users-multi-A', dateFrom: null, dateTo: null })
    db.applyExclusion({ projectId: '-Users-multi-B', dateFrom: null, dateTo: null })

    await runIndexer(db, undefined, baseDir, tasksDir)
    expect(db.getMessages('sess-A')).toEqual([])
    expect(db.getMessages('sess-B')).toEqual([])
  })

  it('empty rules set → all sessions indexed normally (fast path)', async () => {
    const baseDir = path.join(tmpDir, 'projects')
    await createProject(baseDir, '-Users-test-none', { 'sess-plain': sampleSession1 })

    await runIndexer(db, undefined, baseDir, tasksDir)
    expect(db.getExclusionRules()).toEqual([])
    expect(db.getMessages('sess-plain')).toHaveLength(2)
  })

  it('索引跑到一半才被排除的 session，不會從補寫 parent 那條路復活', async () => {
    // phase 2 的 excludedSessionIds 蓋不到這個情境：快照當下 session 還在表裡，走的是
    // existing 分支，從來沒進過那個集合。等 phase 3 期間使用者按下排除、phase 4 又發現
    // parent 不在表裡，補寫 metadata parent 就會把剛刪掉的東西接回來。
    const baseDir = path.join(tmpDir, 'projects')
    const line = (sessionId: string, uuid: string) => [{
      type: 'user', uuid, timestamp: '2024-06-01T10:00:00.000Z', sessionId,
      message: { role: 'user', content: 'hi' },
    }]
    await createProject(baseDir, '-Users-mid-excl', {
      'sess-quiet': line('sess-quiet', 'quiet-u1'),  // 有 subagent，本輪不會重新索引
      'sess-busy': line('sess-busy', 'busy-u1'),     // 本輪會被索引，用來把流程推進 phase 3
    })
    await addSubagent(baseDir, '-Users-mid-excl', 'sess-quiet', 'agent-q')

    await runIndexer(db, undefined, baseDir, tasksDir)
    expect(db.getMessages('sess-quiet/agent-q')).toHaveLength(1)

    // 只動 sess-busy 的 mtime，sess-quiet 這輪不進 sessionsToIndex（否則 phase 3 自己就重建了，測不到 phase 4）
    const t = new Date('2024-07-01T10:00:00.000Z')
    await utimes(path.join(baseDir, '-Users-mid-excl', 'sess-busy.jsonl'), t, t)

    let fired = false
    const excludeMidRun: ProgressCallback = (p) => {
      if (p.phase === 'indexing' && !fired) {
        fired = true
        db.applyExclusion({ projectId: '-Users-mid-excl', dateFrom: null, dateTo: null })
      }
    }
    await runIndexer(db, excludeMidRun, baseDir, tasksDir)

    expect(fired).toBe(true)
    // 使用者主動排除的決定要贏過「補寫 metadata parent 救 subagent」
    expect(db.getMessages('sess-quiet')).toEqual([])
    expect(db.getMessages('sess-quiet/agent-q')).toEqual([])
  })

  it('索引跑到一半才被排除的 session，不會在 phase 3 被寫回去', async () => {
    // 跟上面那個的差別在走哪條路：這個 session 有進 sessionsToIndex，被擋的是主寫入
    // 路徑。已完整索引的 session 在 phase 2 不做 exclusion 檢查（分工是交給
    // applyExclusion 硬刪），所以寫入前那道檢查是它唯一的防線。
    const baseDir = path.join(tmpDir, 'projects')
    await createProject(baseDir, '-Users-p3-excl', { 'sess-p3': sampleSession1 })

    await runIndexer(db, undefined, baseDir, tasksDir)
    expect(db.getMessages('sess-p3')).toHaveLength(2)

    // 動 mtime → 這輪它會重新索引，走的是 phase 3 而不是 phase 4 的補寫
    const t = new Date('2024-07-01T10:00:00.000Z')
    await utimes(path.join(baseDir, '-Users-p3-excl', 'sess-p3.jsonl'), t, t)

    let fired = false
    const excludeMidRun: ProgressCallback = (p) => {
      if (p.phase === 'indexing' && !fired) {
        fired = true
        db.applyExclusion({ projectId: '-Users-p3-excl', dateFrom: null, dateTo: null })
      }
    }
    await runIndexer(db, excludeMidRun, baseDir, tasksDir)

    expect(fired).toBe(true)
    // 不自癒是這條的關鍵：下一輪 mtime 沒變就不再進佇列，寫回去就永遠回不來了
    expect(db.getMessages('sess-p3')).toEqual([])
  })

  it('summary_version 為 null 的 provisional parent 仍要重評 exclusion rule', async () => {
    // 補寫進去的 metadata-only parent 下一輪就成了 existing。若 exclusion 只看 !existing，
    // 它等於拿到永久豁免——parent 恢復可讀後整段被索引回來，使用者設的日期範圍形同虛設。
    // 期望照 UTC 寫：排除規則改用本地日期後，結果跟著跑測試那台電腦的時區走，釘住 UTC 才穩定（這條不是在測時區）
    useTimeZone('UTC')
    const baseDir = path.join(tmpDir, 'projects')
    await createProject(baseDir, '-Users-prov', { 'sess-prov': sampleSession1 })
    const filePath = path.join(baseDir, '-Users-prov', 'sess-prov.jsonl')
    const st = await stat(filePath)

    // 直接造出 provisional 狀態：有 row、沒訊息、summary_version 為 null，mtime 與磁碟一致
    // （mtime 相同才能確定重新索引是 summaryStale 觸發的，而不是 mtime 變動）
    db.indexSession({
      sessionId: 'sess-prov',
      projectId: '-Users-prov',
      projectDisplayName: 'prov',
      title: null,
      messageCount: 0,
      filePath,
      fileSize: st.size,
      fileMtime: st.mtime.toISOString(),
      startedAt: null,
      endedAt: null,
      summaryVersion: null,
      messages: [],
    })
    expect(db.getMessages('sess-prov')).toEqual([])

    // 規則涵蓋這個 session 的日期（sampleSession1 是 2024-06-01）
    db.applyExclusion({ projectId: null, dateFrom: '2024-06-01', dateTo: '2024-06-30' })

    await runIndexer(db, undefined, baseDir, tasksDir)

    // 被規則涵蓋 → 不該趁 summaryStale 重新索引把內容補齊
    expect(db.getMessages('sess-prov')).toEqual([])
  })
})

describe('runIndexer — rule-only 規則（只擋新 session，保留的照常更新）', () => {
  it('擋下從沒索引過的 session', async () => {
    const baseDir = path.join(tmpDir, 'projects')
    db.upsertProject('-Users-ro-new', 'ro-new')
    db.addExclusionRule({ projectId: '-Users-ro-new', dateFrom: null, dateTo: null })
    await createProject(baseDir, '-Users-ro-new', { 'sess-ro-new': sampleSession1 })

    await runIndexer(db, undefined, baseDir, tasksDir)

    expect(db.getMessages('sess-ro-new')).toEqual([])
  })

  it('建規則前就索引好的 session 繼續寫入時，新內容照常寫進來', async () => {
    const baseDir = path.join(tmpDir, 'projects')
    await createProject(baseDir, '-Users-ro-keep', { 'sess-ro-keep': sampleSession1 })
    await runIndexer(db, undefined, baseDir, tasksDir)
    expect(db.getMessages('sess-ro-keep')).toHaveLength(2)

    db.addExclusionRule({ projectId: '-Users-ro-keep', dateFrom: null, dateTo: null })

    // session 繼續寫入：追加一則訊息，mtime 設成明確不同的時間，確保這輪一定重新索引
    await createProject(baseDir, '-Users-ro-keep', {
      'sess-ro-keep': [...sampleSession1, {
        type: 'user', uuid: 'keep-more', parentUuid: 'a1', timestamp: '2024-06-01T10:05:00.000Z',
        sessionId: 'sess-ro-keep', message: { role: 'user', content: 'one more thing' },
      }],
    })
    const t = new Date('2024-07-01T10:00:00.000Z')
    await utimes(path.join(baseDir, '-Users-ro-keep', 'sess-ro-keep.jsonl'), t, t)
    await runIndexer(db, undefined, baseDir, tasksDir)

    // 規則刻意留下它，它就該跟一般 session 一樣吃到新內容。若被當成「排除中」擋在寫入前，
    // 內容會停在建規則那一刻，而且 mtime 不更新、之後每輪都重新解析一次
    expect(db.getMessages('sess-ro-keep')).toHaveLength(3)
  })

  it('保留下來的 session 重新索引時，它的 subagent 不會被誤封存', async () => {
    const baseDir = path.join(tmpDir, 'projects')
    await createProject(baseDir, '-Users-ro-sub', { 'sess-ro-sub': sampleSession1 })
    await addSubagent(baseDir, '-Users-ro-sub', 'sess-ro-sub', 'agent-ro')
    // 規則外另一個帶 subagent 的 session：封存只在「這輪至少掃到一個 subagent」時才跑。
    // 少了它，被跳過的 subagent 會因為封存根本沒執行而逃過，測試就量不到這個 bug
    await createProject(baseDir, '-Users-ro-other', {
      'sess-ro-other': [{
        type: 'user', uuid: 'other-u1', timestamp: '2024-06-02T10:00:00.000Z',
        sessionId: 'sess-ro-other', message: { role: 'user', content: 'unrelated' },
      }],
    })
    await addSubagent(baseDir, '-Users-ro-other', 'sess-ro-other', 'agent-other')
    await runIndexer(db, undefined, baseDir, tasksDir)
    expect(db.getMessages('sess-ro-sub/agent-ro')).toHaveLength(1)

    db.addExclusionRule({ projectId: '-Users-ro-sub', dateFrom: null, dateTo: null })
    const t = new Date('2024-07-01T10:00:00.000Z')
    await utimes(path.join(baseDir, '-Users-ro-sub', 'sess-ro-sub.jsonl'), t, t)
    await runIndexer(db, undefined, baseDir, tasksDir)

    const rows = db.rawAll<{ archived: number }>(
      "SELECT archived FROM sessions WHERE id = 'sess-ro-sub/agent-ro'",
    )
    expect(rows).toHaveLength(1)
    expect(rows[0].archived).toBe(0)
  })

  it('保留的 session 即使 summary_version 被歸零，也不會被當成新的擋下', async () => {
    // summary_version 會被外部歸零：刪除模式觸發的 requeueMetadataOnlyParents、parse 失敗時
    // 補寫的 provisional parent。「使用者當初保留了什麼」不能拿這個會變的欄位判斷
    const baseDir = path.join(tmpDir, 'projects')
    await createProject(baseDir, '-Users-ro-null', { 'sess-ro-null': sampleSession1 })
    await runIndexer(db, undefined, baseDir, tasksDir)
    expect(db.getMessages('sess-ro-null')).toHaveLength(2)

    db.addExclusionRule({ projectId: '-Users-ro-null', dateFrom: null, dateTo: null })
    db.rawExec("UPDATE sessions SET summary_version = NULL WHERE id = 'sess-ro-null'")

    await createProject(baseDir, '-Users-ro-null', {
      'sess-ro-null': [...sampleSession1, {
        type: 'user', uuid: 'null-more', parentUuid: 'a1', timestamp: '2024-06-01T10:05:00.000Z',
        sessionId: 'sess-ro-null', message: { role: 'user', content: 'one more thing' },
      }],
    })
    const t = new Date('2024-07-01T10:00:00.000Z')
    await utimes(path.join(baseDir, '-Users-ro-null', 'sess-ro-null.jsonl'), t, t)
    await runIndexer(db, undefined, baseDir, tasksDir)

    expect(db.getMessages('sess-ro-null')).toHaveLength(3)
  })

  it('別的專案刪除資料、把保留的 replay parent 打回 summary_version NULL 後，它的 subagent 不會被誤封存', async () => {
    const baseDir = path.join(tmpDir, 'projects')
    const shared = (sessionId: string) => [{
      type: 'user', uuid: 'ro-shared-u1', timestamp: '2024-06-01T10:00:00.000Z', sessionId,
      message: { role: 'user', content: 'same content in both sessions' },
    }]
    // origin 先索引，replay 的 entries 會被跨 session 去重成空，phase 4 只留一列
    // metadata-only parent 接住它的 subagent
    await createProject(baseDir, '-Users-ro-replay', {
      'sess-ro-origin': shared('sess-ro-origin'),
      'sess-ro-replay': shared('sess-ro-replay'),
    })
    await addSubagent(baseDir, '-Users-ro-replay', 'sess-ro-replay', 'agent-ro-rp')
    // origin 也帶一個 subagent：封存只在「這輪至少掃到一個 subagent」時才跑，
    // 少了它，被跳過的 subagent 會因為封存根本沒執行而逃過，測試就量不到這個 bug
    await addSubagent(baseDir, '-Users-ro-replay', 'sess-ro-origin', 'agent-ro-origin')
    const older = new Date('2024-06-01T10:00:00.000Z')
    const newer = new Date('2024-06-02T10:00:00.000Z')
    await utimes(path.join(baseDir, '-Users-ro-replay', 'sess-ro-origin.jsonl'), older, older)
    await utimes(path.join(baseDir, '-Users-ro-replay', 'sess-ro-replay.jsonl'), newer, newer)
    await createProject(baseDir, '-Users-ro-elsewhere', {
      'sess-elsewhere': [{
        type: 'user', uuid: 'elsewhere-u1', timestamp: '2024-06-03T10:00:00.000Z', sessionId: 'sess-elsewhere',
        message: { role: 'user', content: 'to be deleted' },
      }],
    })
    await runIndexer(db, undefined, baseDir, tasksDir)
    expect(db.getMessages('sess-ro-replay')).toEqual([])
    expect(db.getMessages('sess-ro-replay/agent-ro-rp')).toHaveLength(1)

    db.addExclusionRule({ projectId: '-Users-ro-replay', dateFrom: null, dateTo: null })
    // 刪除模式只要真的刪到東西，就會把全庫的 metadata-only parent 歸零重排，不分專案
    db.applyExclusion({ projectId: '-Users-ro-elsewhere', dateFrom: null, dateTo: null })
    const sv = db.rawAll<{ summary_version: number | null }>(
      "SELECT summary_version FROM sessions WHERE id = 'sess-ro-replay'",
    )
    expect(sv[0].summary_version).toBeNull()

    await runIndexer(db, undefined, baseDir, tasksDir)

    const rows = db.rawAll<{ archived: number }>(
      "SELECT archived FROM sessions WHERE id = 'sess-ro-replay/agent-ro-rp'",
    )
    expect(rows).toHaveLength(1)
    expect(rows[0].archived).toBe(0)
  })

  it('規則建立後才出現、主檔暫時讀不到的新 session，權限回來後照樣被日期規則擋下', async (ctx) => {
    // 主檔讀不到 → 日期比對拿不到 timestamp、保守不匹配 → phase 4 為了接住 subagent 補寫一列
    // provisional parent。「row 在不在」若被當成「建規則時就在」，下一輪它就繞過了規則
    // 期望照 UTC 寫：排除規則改用本地日期後，結果跟著跑測試那台電腦的時區走，釘住 UTC 才穩定（這條不是在測時區）
    useTimeZone('UTC')
    const baseDir = path.join(tmpDir, 'projects')
    db.addExclusionRule({ projectId: null, dateFrom: '2024-06-01', dateTo: '2024-06-30' })

    await createProject(baseDir, '-Users-ro-late', { 'sess-ro-late': sampleSession1 })  // 2024-06-01
    await addSubagent(baseDir, '-Users-ro-late', 'sess-ro-late', 'agent-late')
    const latePath = path.join(baseDir, '-Users-ro-late', 'sess-ro-late.jsonl')
    await chmod(latePath, 0o000)
    // Windows 與 root 底下 chmod 擋不住讀取，那就沒有失敗可測 —— 明講跳過，不要假綠
    const stillReadable = await readFile(latePath).then(() => true, () => false)
    if (stillReadable) {
      await chmod(latePath, 0o644)
      ctx.skip()
    }

    await runIndexer(db, undefined, baseDir, tasksDir)
    await chmod(latePath, 0o644)
    // 前提成立：規則建立後才出現的 session 留下了一列 provisional parent
    expect(db.getAllSessionMtimes().get('sess-ro-late')?.summaryVersion).toBeNull()
    expect(db.getMessages('sess-ro-late')).toEqual([])

    await runIndexer(db, undefined, baseDir, tasksDir)

    // 權限回來、日期讀得到了：它是規則建立後才出現的，規則要照樣擋下
    expect(db.getMessages('sess-ro-late')).toEqual([])
  })
})

describe('runIndexer — phase 3 只擋這一刻不在 DB、或還是 provisional 的 session', () => {
  it('已完整索引、還在 DB 的 session 後來被規則涵蓋，繼續寫入時新內容照常寫進來，subagent 也不被封存', async () => {
    const baseDir = path.join(tmpDir, 'projects')
    await createProject(baseDir, '-Users-p3-kept', { 'sess-p3-kept': sampleSession1 })
    await addSubagent(baseDir, '-Users-p3-kept', 'sess-p3-kept', 'agent-p3-kept')
    // 規則外另一個帶 subagent 的 session：封存只在「這輪至少掃到一個 subagent」時才跑，
    // 少了它，被跳過的 subagent 會因為封存根本沒執行而逃過，測試就量不到
    await createProject(baseDir, '-Users-p3-other', {
      'sess-p3-other': [{
        type: 'user', uuid: 'p3-other-u1', timestamp: '2024-06-02T10:00:00.000Z',
        sessionId: 'sess-p3-other', message: { role: 'user', content: 'unrelated' },
      }],
    })
    await addSubagent(baseDir, '-Users-p3-other', 'sess-p3-other', 'agent-p3-other')
    await runIndexer(db, undefined, baseDir, tasksDir)
    expect(db.getMessages('sess-p3-kept')).toHaveLength(2)

    // 規則涵蓋它、它卻還在 DB：規則改照本地日期解讀後的舊規則、換時區、startedAt 跟 DB 裡的不同，
    // 都會留下這個狀態。直接寫入規則列，不經 applyExclusion，所以它沒被刪
    db.rawExec("INSERT INTO exclusion_rules (project_id, date_from, date_to, mode) VALUES ('-Users-p3-kept', NULL, NULL, 'delete')")

    // session 繼續寫入：追加一則訊息，mtime 設成明確不同的時間，確保這輪一定重新索引
    const filePath = path.join(baseDir, '-Users-p3-kept', 'sess-p3-kept.jsonl')
    await createProject(baseDir, '-Users-p3-kept', {
      'sess-p3-kept': [...sampleSession1, {
        type: 'user', uuid: 'p3-kept-more', parentUuid: 'a1', timestamp: '2024-06-01T10:05:00.000Z',
        sessionId: 'sess-p3-kept', message: { role: 'user', content: 'one more thing' },
      }],
    })
    const t = new Date('2024-07-01T10:00:00.000Z')
    await utimes(filePath, t, t)
    await runIndexer(db, undefined, baseDir, tasksDir)

    // 擋在寫入前的話：內容停在規則出現那一刻、mtime 不更新所以每輪重新解析，
    // 而且它進了 excludedSessionIds，phase 4 跳過它的 subagent，封存再把它當成磁碟上消失
    expect(db.getMessages('sess-p3-kept')).toHaveLength(3)
    expect(db.getAllSessionMtimes().get('sess-p3-kept')?.mtime).toBe((await stat(filePath)).mtime.toISOString())
    const rows = db.rawAll<{ archived: number }>(
      "SELECT archived FROM sessions WHERE id = 'sess-p3-kept/agent-p3-kept'",
    )
    expect(rows).toHaveLength(1)
    expect(rows[0].archived).toBe(0)
  })

  it('resume 那場重新索引時帶回已被刪除規則刪掉的內容，照樣擋下', async () => {
    // owner 在範圍內、被刪除規則刪掉；resumed 在範圍外開始，檔案裡 replay 了 owner 的 entries。owner 刪掉後
    // UUID 空出來，resumed 重新索引時不再去重，startedAt 退回 owner 的時間、落進範圍。DB 裡那份（範圍外）
    // 規則判過，這次解析出的內容規則沒判過：是內容變化把它帶進範圍，不是規則判過卻沒刪
    const baseDir = path.join(tmpDir, 'projects')
    const project = '-Users-p3-resume'
    const ownerLines = [
      { type: 'user', uuid: 'res-o1', timestamp: '2024-06-05T10:00:00.000Z', sessionId: 'sess-owner', message: { role: 'user', content: 'owner question' } },
      { type: 'assistant', uuid: 'res-o2', parentUuid: 'res-o1', timestamp: '2024-06-05T10:00:05.000Z', sessionId: 'sess-owner', message: { role: 'assistant', content: 'owner answer' } },
    ]
    const later = (uuid: string, timestamp: string, content: string) => ({
      type: 'user', uuid, timestamp, sessionId: 'sess-resumed', message: { role: 'user', content },
    })
    await createProject(baseDir, project, {
      'sess-owner': ownerLines,
      'sess-resumed': [...ownerLines, later('res-r1', '2024-06-20T10:00:00.000Z', 'resumed later')],
    })
    // owner 先索引才擁有那兩個 UUID（佇列照 mtime 升冪）
    const older = new Date('2024-06-05T11:00:00.000Z')
    const newer = new Date('2024-06-20T11:00:00.000Z')
    await utimes(path.join(baseDir, project, 'sess-owner.jsonl'), older, older)
    await utimes(path.join(baseDir, project, 'sess-resumed.jsonl'), newer, newer)
    await runIndexer(db, undefined, baseDir, tasksDir)
    expect(db.getMessages('sess-resumed').map(m => m.contentText)).toEqual(['resumed later'])

    // 範圍放在月中：06-05 10:00Z 在任何時區都落在 06-01～06-10，06-20 都在範圍外（這條不是在測時區）
    const range = { projectId: null, dateFrom: '2024-06-01', dateTo: '2024-06-10' }
    db.applyExclusion(range)
    expect(db.hasSession('sess-owner')).toBe(false)

    await createProject(baseDir, project, {
      'sess-resumed': [...ownerLines, later('res-r1', '2024-06-20T10:00:00.000Z', 'resumed later'), later('res-r2', '2024-06-21T10:00:00.000Z', 'one more')],
    })
    const t = new Date('2024-07-01T10:00:00.000Z')
    await utimes(path.join(baseDir, project, 'sess-resumed.jsonl'), t, t)
    await runIndexer(db, undefined, baseDir, tasksDir)

    expect(db.getMessages('sess-resumed').map(m => m.contentText)).not.toContain('owner question')
    expect(db.previewExclusion(range).sessionCount).toBe(0)
  })

  it('規則判過、卻沒刪的 resume 那場，帶回被刪的 replay 內容時照樣擋下', async () => {
    // resumed 本身是「規則涵蓋、卻還在 DB」的那種（改照本地日期解讀的舊規則、換時區）：DB 那份在範圍內。
    // owner 被刪之後它重新索引，replay 的 entries 不再被去重，開始時間提早到 owner 的時間（仍在範圍內）。
    // 只看「DB 那份被涵蓋」會放行，被刪的內容整段寫進 resumed 名下
    const baseDir = path.join(tmpDir, 'projects')
    const ownerLines = [
      { type: 'user', uuid: 'drift-o1', timestamp: '2024-06-05T10:00:00.000Z', sessionId: 'sess-drift-owner', message: { role: 'user', content: 'owner question' } },
      { type: 'assistant', uuid: 'drift-o2', parentUuid: 'drift-o1', timestamp: '2024-06-05T10:00:05.000Z', sessionId: 'sess-drift-owner', message: { role: 'assistant', content: 'owner answer' } },
    ]
    const own = (uuid: string, timestamp: string, content: string) => ({
      type: 'user', uuid, timestamp, sessionId: 'sess-drift-resumed', message: { role: 'user', content },
    })
    // owner 與 resumed 放在不同專案：owner 用專案規則刪掉，resumed 不受影響
    await createProject(baseDir, '-Users-drift-owner', { 'sess-drift-owner': ownerLines })
    await createProject(baseDir, '-Users-drift-resumed', {
      'sess-drift-resumed': [...ownerLines, own('drift-r1', '2024-06-07T10:00:00.000Z', 'resumed own')],
    })
    const older = new Date('2024-06-05T11:00:00.000Z')
    const newer = new Date('2024-06-07T11:00:00.000Z')
    await utimes(path.join(baseDir, '-Users-drift-owner', 'sess-drift-owner.jsonl'), older, older)
    await utimes(path.join(baseDir, '-Users-drift-resumed', 'sess-drift-resumed.jsonl'), newer, newer)
    await runIndexer(db, undefined, baseDir, tasksDir)
    expect(db.getMessages('sess-drift-resumed').map(m => m.contentText)).toEqual(['resumed own'])

    db.applyExclusion({ projectId: '-Users-drift-owner', dateFrom: null, dateTo: null })
    // 涵蓋 resumed 的日期規則，直接寫入、沒刪到它（06-05、06-07 10:00Z 在任何時區都落在 06-01～06-10）
    db.rawExec("INSERT INTO exclusion_rules (project_id, date_from, date_to, mode) VALUES (NULL, '2024-06-01', '2024-06-10', 'delete')")

    await createProject(baseDir, '-Users-drift-resumed', {
      'sess-drift-resumed': [...ownerLines, own('drift-r1', '2024-06-07T10:00:00.000Z', 'resumed own'), own('drift-r2', '2024-06-07T10:05:00.000Z', 'one more')],
    })
    const t = new Date('2024-07-01T10:00:00.000Z')
    await utimes(path.join(baseDir, '-Users-drift-resumed', 'sess-drift-resumed.jsonl'), t, t)
    await runIndexer(db, undefined, baseDir, tasksDir)

    expect(db.getMessages('sess-drift-resumed').map(m => m.contentText)).not.toContain('owner question')
  })

  it('對話檔搬進被排除的專案時，用 DB 裡那份的專案判斷，照樣擋下', async () => {
    // DB 那份屬於 A，不被 B 的規則涵蓋；拿這次掃到的 B 去比，會判成「DB 那份本來就被涵蓋」而放行
    const baseDir = path.join(tmpDir, 'projects')
    const lines = [{
      type: 'user', uuid: 'moved-u1', timestamp: '2024-06-05T10:00:00.000Z', sessionId: 'sess-moved',
      message: { role: 'user', content: 'moved between projects' },
    }]
    await createProject(baseDir, '-Users-move-a', { 'sess-moved': lines })
    await runIndexer(db, undefined, baseDir, tasksDir)
    db.upsertProject('-Users-move-b', 'move-b')
    db.applyExclusion({ projectId: '-Users-move-b', dateFrom: null, dateTo: null })

    await rm(path.join(baseDir, '-Users-move-a', 'sess-moved.jsonl'))
    await createProject(baseDir, '-Users-move-b', { 'sess-moved': lines })
    const t = new Date('2024-07-01T10:00:00.000Z')
    await utimes(path.join(baseDir, '-Users-move-b', 'sess-moved.jsonl'), t, t)
    await runIndexer(db, undefined, baseDir, tasksDir)

    expect(db.rawAll<{ project_id: string }>("SELECT project_id FROM sessions WHERE id = 'sess-moved'"))
      .toEqual([{ project_id: '-Users-move-a' }])
  })

  it('DB 那份沒有開始時間（純 replay 補寫的 parent）時不放行，專案規則也一樣', async () => {
    // 正常流程走不到這個狀態：刪除型的專案規則建立時就把整個專案刪光，保留資料型會把它放進快照。
    // 直接寫入規則列造出來，確認豁免不會只因為「專案對得上」就讓沒判過時間的列長出內容
    const baseDir = path.join(tmpDir, 'projects')
    const project = '-Users-null-start'
    await createProject(baseDir, project, {
      'sess-null-start': [{
        type: 'user', uuid: 'null-start-u1', timestamp: '2024-06-05T10:00:00.000Z', sessionId: 'sess-null-start',
        message: { role: 'user', content: 'content grown after the placeholder' },
      }],
    })
    const filePath = path.join(baseDir, project, 'sess-null-start.jsonl')
    db.indexSession({
      sessionId: 'sess-null-start', projectId: project, projectDisplayName: 'null-start', title: null, messageCount: 0,
      filePath, fileSize: 0, fileMtime: '2024-06-01T00:00:00.000Z',
      startedAt: null, endedAt: null, summaryVersion: SUMMARY_VERSION, messages: [],
    })
    db.rawExec(`INSERT INTO exclusion_rules (project_id, date_from, date_to, mode) VALUES ('${project}', NULL, NULL, 'delete')`)

    await runIndexer(db, undefined, baseDir, tasksDir)

    expect(db.getMessages('sess-null-start')).toEqual([])
  })

  it('DB 那份只被其中一條規則涵蓋時，照樣擋下（每一條涵蓋這次內容的規則都要涵蓋 DB 那份）', async () => {
    // A 涵蓋 DB 那份與這次解析出的開始時間；B 只涵蓋這次的。B 這條規則從沒判過 DB 那份，不能算「判過卻沒刪」
    const baseDir = path.join(tmpDir, 'projects')
    const project = '-Users-two-rules'
    // 06-03、06-08 10:00Z 在任何時區都分別落在 A（06-01～06-10）與 B（06-07～06-09）判斷的那一側
    await createProject(baseDir, project, {
      'sess-two-rules': [{
        type: 'user', uuid: 'two-u1', timestamp: '2024-06-08T10:00:00.000Z', sessionId: 'sess-two-rules',
        message: { role: 'user', content: 'parsed start is inside both rules' },
      }],
    })
    const filePath = path.join(baseDir, project, 'sess-two-rules.jsonl')
    // DB 那份：已完整索引、started_at 只落在 A；mtime 跟磁碟不同，這輪一定重新索引
    db.indexSession({
      sessionId: 'sess-two-rules', projectId: project, projectDisplayName: 'two-rules', title: null, messageCount: 0,
      filePath, fileSize: 0, fileMtime: '2024-06-03T11:00:00.000Z',
      startedAt: '2024-06-03T10:00:00.000Z', endedAt: null, summaryVersion: SUMMARY_VERSION, messages: [],
    })
    db.rawExec("INSERT INTO exclusion_rules (project_id, date_from, date_to, mode) VALUES (NULL, '2024-06-01', '2024-06-10', 'delete')")
    db.rawExec("INSERT INTO exclusion_rules (project_id, date_from, date_to, mode) VALUES (NULL, '2024-06-07', '2024-06-09', 'delete')")

    await runIndexer(db, undefined, baseDir, tasksDir)

    expect(db.getMessages('sess-two-rules')).toEqual([])
  })

  it('規則建立後才補寫的純 replay parent，之後長出範圍內的內容，照樣擋下', async () => {
    // 純 replay 的 metadata-only parent 補寫時拿當前 SUMMARY_VERSION、started_at 是 NULL：它在 DB 裡「已完整索引」，
    // 但規則只用 replay 的舊時間判過它。等它長出自己的內容、日期落進範圍，DB 那份並不在範圍內 → 照樣擋
    const baseDir = path.join(tmpDir, 'projects')
    const project = '-Users-p3-replay'
    // 07-01 10:00Z 在任何時區都早於 07-05，07-10 10:00Z 都晚於（這條不是在測時區）
    db.addExclusionRule({ projectId: null, dateFrom: '2024-07-05', dateTo: null })
    const shared = (sessionId: string) => ({
      type: 'user', uuid: 'rp-shared-u1', timestamp: '2024-07-01T10:00:00.000Z', sessionId,
      message: { role: 'user', content: 'same content in both sessions' },
    })
    await createProject(baseDir, project, {
      'sess-rp-origin': [shared('sess-rp-origin')],
      'sess-rp-replay': [shared('sess-rp-replay')],
    })
    await addSubagent(baseDir, project, 'sess-rp-replay', 'agent-rp')
    const older = new Date('2024-07-01T11:00:00.000Z')
    const newer = new Date('2024-07-02T11:00:00.000Z')
    await utimes(path.join(baseDir, project, 'sess-rp-origin.jsonl'), older, older)
    await utimes(path.join(baseDir, project, 'sess-rp-replay.jsonl'), newer, newer)
    await runIndexer(db, undefined, baseDir, tasksDir)
    // 前提：replay 被補寫成 metadata-only parent，summary_version 是當前版
    const row = db.rawAll<{ started_at: string | null; message_count: number; summary_version: number | null }>(
      "SELECT started_at, message_count, summary_version FROM sessions WHERE id = 'sess-rp-replay'",
    )
    expect(row).toEqual([{ started_at: null, message_count: 0, summary_version: SUMMARY_VERSION }])

    await createProject(baseDir, project, {
      'sess-rp-replay': [shared('sess-rp-replay'), {
        type: 'user', uuid: 'rp-own-u2', timestamp: '2024-07-10T10:00:00.000Z', sessionId: 'sess-rp-replay',
        message: { role: 'user', content: 'its own content, inside the range' },
      }],
    })
    const t = new Date('2024-07-11T10:00:00.000Z')
    await utimes(path.join(baseDir, project, 'sess-rp-replay.jsonl'), t, t)
    await runIndexer(db, undefined, baseDir, tasksDir)

    expect(db.getMessages('sess-rp-replay')).toEqual([])
  })

  it('summary_version 是 NULL 的列不算已完整索引：DB 那份在範圍內也照樣擋', async () => {
    // 這種列 phase 2 本來就會套規則，只是它比的是檔案第一個 timestamp。第一行被別的 session 去重掉時，
    // 解析出的 startedAt 跟第一行不同：第一行在範圍外、phase 2 放行，解析出來卻在範圍內。
    // 跟 phase 2 的 alreadyIndexed 同一個判準：它不算已完整索引，phase 3 照樣擋
    const baseDir = path.join(tmpDir, 'projects')
    const project = '-Users-p3-legacy'
    // 06-05 10:00Z 在任何時區都落在 06-01～06-10，06-20 都在範圍外（這條不是在測時區）
    const shared = (sessionId: string) => ({
      type: 'user', uuid: 'legacy-shared-u1', timestamp: '2024-06-20T10:00:00.000Z', sessionId,
      message: { role: 'user', content: 'owned by the other session' },
    })
    await createProject(baseDir, project, { 'sess-legacy-owner': [shared('sess-legacy-owner')] })
    await runIndexer(db, undefined, baseDir, tasksDir)

    await createProject(baseDir, project, {
      'sess-legacy': [shared('sess-legacy'), {
        type: 'user', uuid: 'legacy-own-u2', timestamp: '2024-06-05T10:00:00.000Z', sessionId: 'sess-legacy',
        message: { role: 'user', content: 'its own content, inside the range' },
      }],
    })
    const filePath = path.join(baseDir, project, 'sess-legacy.jsonl')
    const st = await stat(filePath)
    db.indexSession({
      sessionId: 'sess-legacy', projectId: project, projectDisplayName: 'legacy', title: null, messageCount: 0,
      filePath, fileSize: st.size, fileMtime: st.mtime.toISOString(),
      startedAt: '2024-06-05T10:00:00.000Z', endedAt: null, summaryVersion: null, messages: [],
    })
    db.rawExec("INSERT INTO exclusion_rules (project_id, date_from, date_to, mode) VALUES (NULL, '2024-06-01', '2024-06-10', 'delete')")

    await runIndexer(db, undefined, baseDir, tasksDir)

    expect(db.getMessages('sess-legacy')).toEqual([])
  })

  it('provisional parent 在索引途中被日期規則涵蓋，phase 3 照樣不寫入', async () => {
    // provisional（summary_version NULL）不算已完整索引：phase 2 對它照樣套規則，phase 3 也一樣。
    // 只看「在不在 DB」的話，它會在這裡被當成已索引放行、內容整段補齊
    const baseDir = path.join(tmpDir, 'projects')
    await createProject(baseDir, '-Users-p3-prov', { 'sess-p3-prov': sampleSession1 })
    const filePath = path.join(baseDir, '-Users-p3-prov', 'sess-p3-prov.jsonl')
    const st = await stat(filePath)
    db.indexSession({
      sessionId: 'sess-p3-prov',
      projectId: '-Users-p3-prov',
      projectDisplayName: 'p3-prov',
      title: null,
      messageCount: 0,
      filePath,
      fileSize: st.size,
      fileMtime: st.mtime.toISOString(),
      startedAt: null,
      endedAt: null,
      summaryVersion: null,
      messages: [],
    })

    // phase 2 時還沒有規則 → 進佇列；開始索引的那一刻才建日期規則。
    // started_at 是 NULL，applyExclusion 的日期條件比不到它，它還留在 DB
    let fired = false
    const excludeMidRun: ProgressCallback = (p) => {
      if (p.phase === 'indexing' && !fired) {
        fired = true
        // 範圍放寬到前後一個月：sampleSession1 的 06-01 10:00Z 在任何時區都落在裡面（這條不是在測時區）
        db.applyExclusion({ projectId: null, dateFrom: '2024-05-01', dateTo: '2024-07-31' })
      }
    }
    await runIndexer(db, excludeMidRun, baseDir, tasksDir)

    expect(fired).toBe(true)
    expect(db.hasSession('sess-p3-prov')).toBe(true)
    expect(db.getMessages('sess-p3-prov')).toEqual([])
  })
})

describe('runIndexer — 舊版照 UTC 日期建的規則，改照本地日期解讀後的下一輪索引', () => {
  interface Upgrade {
    zone: string
    dateFrom: string
    dateTo: string
    /** UTC 日期在範圍內、本地日期不在：照 UTC 比會被刪掉、被擋下 */
    utcOnly: string
    /** 本地日期在範圍內、UTC 日期不在：照 UTC 比沒被刪，還在 DB */
    localOnly: string
    /** 兩種日期都在範圍內 */
    both: string
  }
  const UPGRADES: Upgrade[] = [
    {
      zone: 'Pacific/Kiritimati', dateFrom: '2026-10-10', dateTo: '2026-10-12',
      utcOnly: '2026-10-12T15:00:00.000Z', // 基里巴斯（UTC+14）10-13 05:00
      localOnly: '2026-10-09T15:00:00.000Z', // 10-10 05:00
      both: '2026-10-10T22:00:00.000Z', // 10-11 12:00
    },
    {
      zone: 'America/New_York', dateFrom: '2026-10-31', dateTo: '2026-11-01',
      utcOnly: '2026-10-31T02:00:00.000Z', // 紐約 10-30 22:00（EDT）
      localOnly: '2026-11-02T02:00:00.000Z', // 11-01 21:00（EST）
      both: '2026-10-31T16:00:00.000Z', // 10-31 12:00（EDT）
    },
  ]
  const CASES = UPGRADES.flatMap(u => (['delete', 'rule-only'] as const).map(mode => ({ ...u, mode })))

  it.each(CASES)('$zone, $mode', async ({ zone, dateFrom, dateTo, utcOnly, localOnly, both, mode }) => {
    useTimeZone(zone)
    const baseDir = path.join(tmpDir, 'projects')
    const project = '-Users-upgrade'
    const line = (sessionId: string, n: number, timestamp: string) => ({
      type: 'user', uuid: `${sessionId}-u${n}`, timestamp, sessionId,
      message: { role: 'user', content: `line ${n} of ${sessionId}` },
    })

    // 先索引好的那場：本地日期在範圍內、UTC 日期不在。照 UTC 比的舊版沒刪到它（刪除資料）、也沒擋到它（保留資料）
    await createProject(baseDir, project, { 'sess-local-only': [line('sess-local-only', 1, localOnly)] })
    await runIndexer(db, undefined, baseDir, tasksDir)
    expect(db.getMessages('sess-local-only')).toHaveLength(1)

    // 舊版建的規則：直接寫入規則列，所以不會刪到上面那場。rule-only 也不寫保留快照：模擬上面那場是規則建立之後
    // 才進 DB 的（照 UTC 比沒擋到它），保留快照裡沒有它
    db.rawExec(`INSERT INTO exclusion_rules (project_id, date_from, date_to, mode) VALUES (NULL, '${dateFrom}', '${dateTo}', '${mode}')`)

    await createProject(baseDir, project, {
      // 照 UTC 被刪掉或擋下、原始檔還在的
      'sess-utc-only': [line('sess-utc-only', 1, utcOnly)],
      // 規則出現後才有的新對話
      'sess-both': [line('sess-both', 1, both)],
      // 已在 DB 的那場繼續寫入
      'sess-local-only': [line('sess-local-only', 1, localOnly), line('sess-local-only', 2, localOnly)],
    })
    const t = new Date('2026-12-01T00:00:00.000Z')
    await utimes(path.join(baseDir, project, 'sess-local-only.jsonl'), t, t)

    // provisional parent：主檔先前讀不到時補寫的一列，這次讀得到；本地日期在範圍內、UTC 日期不在
    await createProject(baseDir, project, { 'sess-prov': [line('sess-prov', 1, localOnly)] })
    const provPath = path.join(baseDir, project, 'sess-prov.jsonl')
    const st = await stat(provPath)
    db.indexSession({
      sessionId: 'sess-prov', projectId: project, projectDisplayName: 'upgrade', title: null, messageCount: 0,
      filePath: provPath, fileSize: st.size, fileMtime: st.mtime.toISOString(),
      startedAt: null, endedAt: null, summaryVersion: null, messages: [],
    })

    await runIndexer(db, undefined, baseDir, tasksDir)

    // (a) 照 UTC 會被擋的，本地日期在範圍外 → 內容回到索引
    expect(db.getMessages('sess-utc-only')).toHaveLength(1)
    // (b) 本地日期在範圍內、已完整索引在 DB → 照常更新（子超 10-21 裁決：留著、照常更新）
    expect(db.getMessages('sess-local-only')).toHaveLength(2)
    // (c) 本地日期在範圍內的新對話 → 擋下
    expect(db.hasSession('sess-both')).toBe(false)
    // (d) 本地日期在範圍內的 provisional → 照樣擋，內容不補齊
    expect(db.hasSession('sess-prov')).toBe(true)
    expect(db.getMessages('sess-prov')).toEqual([])
  })
})

describe('runIndexer — stale subagent handling', () => {
  /** 建一個帶 subagent 的 project，回傳 [baseDir, sessionDir] */
  async function createProjectWithSubagent(projectId: string, sessionId: string, agentId: string): Promise<[string, string]> {
    const baseDir = path.join(tmpDir, 'projects')
    // uuid 必須帶 sessionId 前綴：共用固定 uuid 會讓第二個 session 被跨 session UUID
    // 去重濾光，indexer 靜默 continue 不寫入 sessions，其 subagent 隨即 FK 失敗
    await createProject(baseDir, projectId, {
      [sessionId]: [
        {
          type: 'user', uuid: `${sessionId}-u1`, timestamp: '2026-08-01T09:00:00.000Z', sessionId,
          message: { role: 'user', content: 'parent session' },
        },
      ],
    })
    const sessionDir = path.join(baseDir, projectId, sessionId)
    await mkdir(path.join(sessionDir, 'subagents'), { recursive: true })
    await writeFile(
      path.join(sessionDir, 'subagents', `${agentId}.jsonl`),
      makeJsonl([
        {
          type: 'user', uuid: `${agentId}-u1`, isSidechain: true, timestamp: '2026-08-01T10:00:00.000Z', sessionId: agentId,
          message: { role: 'user', content: 'subagent task' },
        },
      ]),
    )
    return [baseDir, sessionDir]
  }

  it('archives an orphaned subagent instead of deleting it when the parent session disappears', async () => {
    const [baseDir, sessionDir] = await createProjectWithSubagent('-Users-test-orphan', 'sess-p', 'agent-o1')
    // 另留一個 session 在磁碟上。真實索引庫不會因為刪掉一個 session 就整個掃空，
    // 而全空會觸發「掃描失敗」守衛（見下面 skips archiving entirely 那條）
    await createProjectWithSubagent('-Users-test-orphan-keep', 'sess-keep', 'agent-keep')
    await runIndexer(db, undefined, baseDir, tasksDir)
    expect(db.getMessages('sess-p/agent-o1')).toHaveLength(1)

    // parent session 整個從磁碟消失（.jsonl 與 subagents/ 目錄一起）
    await rm(path.join(baseDir, '-Users-test-orphan', 'sess-p.jsonl'))
    await rm(sessionDir, { recursive: true })

    await runIndexer(db, undefined, baseDir, tasksDir)

    // 內容必須保留：index.db 的副本是那段對話唯一還存在的地方
    expect(db.getMessages('sess-p/agent-o1')).toHaveLength(1)
    // 但要標記成 archived，不能繼續假裝是活躍的
    expect(db.getAllSessionMtimes().get('sess-p/agent-o1')?.archived).toBe(true)
  })

  it('un-archives a subagent when its file comes back with an unchanged mtime', async () => {
    const [baseDir, sessionDir] = await createProjectWithSubagent('-Users-test-restore', 'sess-r', 'agent-r1')
    await createProjectWithSubagent('-Users-test-restore-keep', 'sess-keep', 'agent-keep')
    await runIndexer(db, undefined, baseDir, tasksDir)

    const subPath = path.join(sessionDir, 'subagents', 'agent-r1.jsonl')
    const content = await readFile(subPath)
    const { mtime } = await stat(subPath)

    await rm(path.join(baseDir, '-Users-test-restore', 'sess-r.jsonl'))
    await rm(sessionDir, { recursive: true })
    await runIndexer(db, undefined, baseDir, tasksDir)
    expect(db.getAllSessionMtimes().get('sess-r/agent-r1')?.archived).toBe(true)

    // 還原檔案並保留原本的 mtime（rsync -a / Time Machine 還原都會這樣）
    await createProject(baseDir, '-Users-test-restore', { 'sess-r': sampleSession1 })
    await mkdir(path.join(sessionDir, 'subagents'), { recursive: true })
    await writeFile(subPath, content)
    await utimes(subPath, mtime, mtime)

    await runIndexer(db, undefined, baseDir, tasksDir)

    // archive 必須可逆，否則選 archive 而非 delete 的理由就少了一半
    expect(db.getAllSessionMtimes().get('sess-r/agent-r1')?.archived).toBe(false)
  })

  it('leaves subagents that are still on disk untouched', async () => {
    const [baseDir] = await createProjectWithSubagent('-Users-test-keep', 'sess-k', 'agent-k1')
    await runIndexer(db, undefined, baseDir, tasksDir)
    await runIndexer(db, undefined, baseDir, tasksDir)

    expect(db.getAllSessionMtimes().get('sess-k/agent-k1')?.archived).toBe(false)
    expect(db.getMessages('sess-k/agent-k1')).toHaveLength(1)
  })

  it('skips archiving entirely when the scan yields no subagents at all', async () => {
    // 負向驗證：scanner 把讀取失敗轉成空陣列（scanner.ts 三處 return []），
    // indexer 無法區分「使用者刪光了」與「掃描整個失敗」。後者若照樣 archive，
    // 一次權限錯誤就會把全部 subagent 標成已封存。
    const [baseDir] = await createProjectWithSubagent('-Users-test-guard', 'sess-g', 'agent-g1')
    await runIndexer(db, undefined, baseDir, tasksDir)
    expect(db.getAllSessionMtimes().get('sess-g/agent-g1')?.archived).toBe(false)

    // 模擬掃描全面失敗：baseDir 整個讀不到
    await rm(baseDir, { recursive: true })
    await runIndexer(db, undefined, baseDir, tasksDir)

    expect(db.getAllSessionMtimes().get('sess-g/agent-g1')?.archived).toBe(false)
  })

  it('skips archiving when one session scan fails while others succeed', async () => {
    // 「掃到的總數 > 0」擋不住部分失敗：只要還有別的 session 掃描成功讓計數非零，
    // 掃描失敗那個 session 的 subagent 就會被當成使用者刪掉而封存。
    const [baseDir, sessionDir] = await createProjectWithSubagent('-Users-test-partial', 'sess-x', 'agent-x1')
    await createProjectWithSubagent('-Users-test-partial-ok', 'sess-ok', 'agent-ok')
    await runIndexer(db, undefined, baseDir, tasksDir)
    expect(db.getAllSessionMtimes().get('sess-x/agent-x1')?.archived).toBe(false)

    // 讓 sess-x 的 subagents/ 讀不到，但不能是「不存在」（ENOENT 是常態，不算失敗）：
    // 換成同名檔案讓 readdir 回 ENOTDIR。比 chmod 穩——不受執行身分（root 無視權限）
    // 與平台權限語意影響，CI 上行為一致。
    const subagentsDir = path.join(sessionDir, 'subagents')
    await rm(subagentsDir, { recursive: true })
    await writeFile(subagentsDir, 'not a directory')

    const progresses: IndexerProgress[] = []
    await runIndexer(db, (s) => progresses.push({ ...s }), baseDir, tasksDir)

    // sess-ok 掃得到，但那不代表 sess-x 的 subagent 真的從磁碟消失了
    expect(db.getAllSessionMtimes().get('sess-x/agent-x1')?.archived).toBe(false)
    expect(db.getAllSessionMtimes().get('sess-ok/agent-ok')?.archived).toBe(false)

    // 掃描層把失敗吞成空陣列，不主動計數的話整輪會回報 skipped: 0——
    // 「索引不完整」與「一切正常」在 UI 上長得一模一樣
    expect(progresses.find(s => s.phase === 'done')?.skipped).toBe(1)
  })

  it('skips archiving when a project directory cannot be read', async (ctx) => {
    // 上游一層的同款漏洞：project 讀不到時 scanner 直接 continue，那個 project 底下的
    // session 根本不會進 subagent 掃描迴圈——session 層級的守衛偵測不到，
    // 別的 project 掃得到就讓計數非零，於是整個讀不到的 project 的 subagent 被誤封存。
    const [baseDir] = await createProjectWithSubagent('-Users-test-projfail', 'sess-pf', 'agent-pf1')
    await createProjectWithSubagent('-Users-test-projfail-ok', 'sess-pok', 'agent-pok')
    await runIndexer(db, undefined, baseDir, tasksDir)
    expect(db.getAllSessionMtimes().get('sess-pf/agent-pf1')?.archived).toBe(false)

    // 目錄本身鎖掉：stat 靠父目錄權限仍會成功，readdir 才會 EACCES——
    // 正好打中 scanner 在 project 層級 continue 的那條路徑
    const badProject = path.join(baseDir, '-Users-test-projfail')
    await chmod(badProject, 0o000)

    // Windows 與 root 底下 chmod 擋不住讀取，那就沒有失敗可測 —— 明講跳過，不要假綠
    const stillReadable = await readdir(badProject).then(() => true, () => false)
    if (stillReadable) {
      await chmod(badProject, 0o755)
      ctx.skip()
    }

    const progresses: IndexerProgress[] = []
    await runIndexer(db, (s) => progresses.push({ ...s }), baseDir, tasksDir)
    await chmod(badProject, 0o755)

    // 檔案還在磁碟上，只是這次讀不到——不能當成使用者刪了
    expect(db.getAllSessionMtimes().get('sess-pf/agent-pf1')?.archived).toBe(false)
    expect(db.getAllSessionMtimes().get('sess-pok/agent-pok')?.archived).toBe(false)
    // 整個 project 掉出索引是比單一 session 更大的缺口，更不能靜悄悄
    expect(progresses.find(s => s.phase === 'done')?.skipped).toBe(1)
  })
})

describe('runIndexer — task 掃描失敗要算進 skipped', () => {
  const projectId = '-Users-task-scan'
  let baseDir: string

  beforeEach(() => {
    baseDir = path.join(tmpDir, 'projects')
  })

  async function createSessions(...sessionIds: string[]): Promise<void> {
    await createProject(baseDir, projectId, Object.fromEntries(sessionIds.map(sessionId => [sessionId, [{
      type: 'user', uuid: `${sessionId}-u1`, timestamp: '2024-06-01T10:00:00.000Z', sessionId,
      message: { role: 'user', content: 'hello' },
    }]])))
  }

  async function writeTask(sessionId: string, taskId: string, subject: string): Promise<string> {
    const dir = path.join(tasksDir, sessionId)
    await mkdir(dir, { recursive: true })
    const filePath = path.join(dir, `${taskId}.json`)
    await writeFile(filePath, JSON.stringify({ id: taskId, subject, status: 'pending', blocks: [], blockedBy: [] }))
    return filePath
  }

  /** 跑一輪索引，回傳最後狀態的 skipped */
  async function runAndCountSkipped(): Promise<number | undefined> {
    const progresses: IndexerProgress[] = []
    await runIndexer(db, (s) => progresses.push({ ...s }), baseDir, tasksDir)
    return progresses.find(s => s.phase === 'done')?.skipped
  }

  const subjects = (sessionId: string): string[] => db.getSessionTasks(sessionId).map(t => t.subject)

  it('一場的任務資料夾讀不到：加 1，它原本的任務不動，別場照常索引', async () => {
    await createSessions('sess-bad', 'sess-ok')
    await writeTask('sess-bad', '1', 'indexed earlier')
    expect(await runAndCountSkipped()).toBe(0)
    const before = db.getSessionTasks('sess-bad')
    expect(before.map(t => t.subject)).toEqual(['indexed earlier'])

    // 換成同名檔案讓 readdir 回 ENOTDIR，理由同上面 subagents/ 那條
    await rm(path.join(tasksDir, 'sess-bad'), { recursive: true })
    await writeFile(path.join(tasksDir, 'sess-bad'), 'not a directory')
    await writeTask('sess-ok', '1', 'new task')

    expect(await runAndCountSkipped()).toBe(1)
    expect(db.getSessionTasks('sess-bad')).toEqual(before)
    expect(subjects('sess-ok')).toEqual(['new task'])
  })

  it('一場的任務資料夾列得出來但進不去：算一次，不是每個檔一次', async (ctx) => {
    await createSessions('sess-444', 'sess-ok')
    for (const id of ['1', '2', '3']) await writeTask('sess-444', id, `task ${id}`)
    await writeTask('sess-ok', '1', 'readable')
    const dir = path.join(tasksDir, 'sess-444')
    await chmod(dir, 0o444)
    if (await stat(path.join(dir, '1.json')).then(() => true, () => false)) {
      await chmod(dir, 0o755)
      ctx.skip()
    }

    const skipped = await runAndCountSkipped().finally(() => chmod(dir, 0o755))

    expect(skipped).toBe(1)
    expect(subjects('sess-444')).toEqual([])
    expect(subjects('sess-ok')).toEqual(['readable'])
  })

  it('一個任務檔讀不到：加 1，同資料夾的其他任務照常索引', async (ctx) => {
    await createSessions('sess-file')
    await writeTask('sess-file', '1', 'readable')
    // 指向自己的 symlink：stat 回 ELOOP，不受執行身分影響。Windows 建 symlink 要特殊權限，建不出來就跳過
    const loop = path.join(tasksDir, 'sess-file', '2.json')
    await symlink(loop, loop).catch(() => ctx.skip())
    if (await stat(loop).then(() => 'ok', (err: NodeJS.ErrnoException) => err.code) !== 'ELOOP') ctx.skip()

    expect(await runAndCountSkipped()).toBe(1)
    expect(subjects('sess-file')).toEqual(['readable'])
  })

  it('任務檔 stat 得到但內容讀不到，一樣加 1', async (ctx) => {
    await createSessions('sess-locked')
    const locked = await writeTask('sess-locked', '1', 'locked')
    await chmod(locked, 0o000)

    // Windows 與 root 底下 chmod 擋不住讀取，那就沒有失敗可測 —— 明講跳過，不要假綠
    if (await readFile(locked).then(() => true, () => false)) {
      await chmod(locked, 0o644)
      ctx.skip()
    }

    const skipped = await runAndCountSkipped().finally(() => chmod(locked, 0o644))
    expect(skipped).toBe(1)
    expect(subjects('sess-locked')).toEqual([])
  })

  it('資料夾本來就不存在、檔案在掃描途中消失，都不算', async (ctx) => {
    await createSessions('sess-none', 'sess-gone')
    await writeTask('sess-gone', '1', 'still here')
    // 斷掉的 symlink：readdir 列得到、stat 回 ENOENT，跟列完目錄後檔案才被刪一樣
    await symlink(path.join(tmpDir, 'no-such-file'), path.join(tasksDir, 'sess-gone', '2.json')).catch(() => ctx.skip())

    expect(await runAndCountSkipped()).toBe(0)
    expect(subjects('sess-none')).toEqual([])
    expect(subjects('sess-gone')).toEqual(['still here'])
  })

  it('整個任務根目錄讀不到：整輪只算一次，不是每場一次', async (ctx) => {
    await createSessions('sess-r1', 'sess-r2', 'sess-r3')
    await writeTask('sess-r1', '1', 'indexed earlier')
    expect(await runAndCountSkipped()).toBe(0)

    await rm(tasksDir, { recursive: true })
    await writeFile(tasksDir, 'not a directory')
    // 路徑中段是檔案時 POSIX 回 ENOTDIR；回 ENOENT 的平台看起來就是「不存在」，沒有失敗可測
    const code = await readdir(path.join(tasksDir, 'sess-r1')).then(() => 'ok', (err: NodeJS.ErrnoException) => err.code)
    if (code !== 'ENOTDIR') ctx.skip()

    expect(await runAndCountSkipped()).toBe(1)
    expect(subjects('sess-r1')).toEqual(['indexed earlier'])
  })

  // 兩種都進不去底下的資料夾；0o444 還列得出根目錄，所以「根目錄列不列得出來」不能當判準
  for (const mode of [0o000, 0o444]) {
    it(`任務根目錄權限是 ${mode.toString(8).padStart(3, '0')}：整輪只算一次`, async (ctx) => {
      await createSessions('sess-p1', 'sess-p2', 'sess-p3')
      await writeTask('sess-p1', '1', 'indexed earlier')
      expect(await runAndCountSkipped()).toBe(0)

      await chmod(tasksDir, mode)
      if (await readdir(path.join(tasksDir, 'sess-p1')).then(() => true, () => false)) {
        await chmod(tasksDir, 0o755)
        ctx.skip()
      }

      const skipped = await runAndCountSkipped().finally(() => chmod(tasksDir, 0o755))

      expect(skipped).toBe(1)
      expect(subjects('sess-p1')).toEqual(['indexed earlier'])
    })
  }

  it('任務根目錄列不出來但底下進得去：讀得到的照常索引，只算真的讀不到的那幾場', async (ctx) => {
    await createSessions('sess-x1', 'sess-x2', 'sess-xok')
    await writeTask('sess-xok', '1', 'reachable')
    await writeFile(path.join(tasksDir, 'sess-x1'), 'not a directory')
    await writeFile(path.join(tasksDir, 'sess-x2'), 'not a directory')
    await chmod(tasksDir, 0o111)
    if (await readdir(tasksDir).then(() => true, () => false)) {
      await chmod(tasksDir, 0o755)
      ctx.skip()
    }

    const skipped = await runAndCountSkipped().finally(() => chmod(tasksDir, 0o755))

    expect(skipped).toBe(2)
    expect(subjects('sess-xok')).toEqual(['reachable'])
  })
})

describe('runIndexer — subagent 的 parent 必須先在 sessions 表裡', () => {
  // subagent_sessions.parent_session_id 有 FK 指向 sessions(id) 且 foreign_keys=ON。
  // 主迴圈每一個「掃到了但沒寫進 sessions 表」的 continue，都會讓底下的 subagent
  // 在寫入時撞 constraint 直接拋出——中斷的是整輪索引，不只那一個 session。
  // 三條 continue 各測一次，因為它們是各自獨立的進入點。

  /** 兩個 session 共用 uuid：後索引的那個會被跨 session 去重成空，走純 replay 那條 continue */
  function sharedUuidLines(sessionId: string) {
    return [
      {
        type: 'user', uuid: 'shared-u1', timestamp: '2024-06-01T10:00:00.000Z', sessionId,
        message: { role: 'user', content: 'same content in both sessions' },
      },
    ]
  }

  it('exclusion rule 擋下 parent 時，不寫入它的 subagent', async () => {
    const baseDir = path.join(tmpDir, 'projects')
    await createProject(baseDir, '-Users-excl-sub', {
      'sess-es': [{
        type: 'user', uuid: 'sess-es-u1', timestamp: '2024-06-01T10:00:00.000Z', sessionId: 'sess-es',
        message: { role: 'user', content: 'parent session' },
      }],
    })
    await addSubagent(baseDir, '-Users-excl-sub', 'sess-es', 'agent-es')

    await runIndexer(db, undefined, baseDir, tasksDir)
    expect(db.getMessages('sess-es/agent-es')).toHaveLength(1)

    // 硬刪 + 留規則：parent 與 subagent 一起從 DB 消失（ON DELETE CASCADE）
    db.applyExclusion({ projectId: '-Users-excl-sub', dateFrom: null, dateTo: null })
    expect(db.getMessages('sess-es')).toEqual([])
    expect(db.getMessages('sess-es/agent-es')).toEqual([])

    // 磁碟檔案都還在。規則把 parent 擋在 sessions 表外，subagent 就沒有 parent 可掛
    await runIndexer(db, undefined, baseDir, tasksDir)

    expect(db.getMessages('sess-es')).toEqual([])
    // 使用者主動排除掉的資料不能從 subagent 這條路徑部分復活
    expect(db.getMessages('sess-es/agent-es')).toEqual([])
  })

  it('純 replay 的新 session 仍保住它的 subagent（補一列 metadata-only 的 parent）', async () => {
    const baseDir = path.join(tmpDir, 'projects')
    await createProject(baseDir, '-Users-replay-sub', {
      'sess-origin': sharedUuidLines('sess-origin'),
      'sess-replay': sharedUuidLines('sess-replay'),
    })
    await addSubagent(baseDir, '-Users-replay-sub', 'sess-replay', 'agent-rp')

    // 索引順序按 fileMtime 升冪。同時寫出的兩檔 mtime 可能相同，明確拉開才測得準
    const older = new Date('2024-06-01T10:00:00.000Z')
    const newer = new Date('2024-06-02T10:00:00.000Z')
    await utimes(path.join(baseDir, '-Users-replay-sub', 'sess-origin.jsonl'), older, older)
    await utimes(path.join(baseDir, '-Users-replay-sub', 'sess-replay.jsonl'), newer, newer)

    await runIndexer(db, undefined, baseDir, tasksDir)

    // origin 先索引 → replay 的 entries 全被跨 session 去重 → 自己沒有訊息可寫
    expect(db.getMessages('sess-origin')).toHaveLength(1)
    expect(db.getMessages('sess-replay')).toEqual([])
    // 但 subagent 的 JSONL 是獨立檔案、從沒被去重過，內容獨一無二 —— parent 的主檔
    // 恰好是別人的複本，不構成連它一起丟掉的理由
    expect(db.getMessages('sess-replay/agent-rp')).toHaveLength(1)
    // 靠一列 metadata-only 的 parent 撐住 FK
    expect(db.getAllSessionMtimes().has('sess-replay')).toBe(true)
  })

  it('parse 失敗的 session 仍保住它的 subagent', async (ctx) => {
    const baseDir = path.join(tmpDir, 'projects')
    await createProject(baseDir, '-Users-parsefail-sub', {
      'sess-ok': [{
        type: 'user', uuid: 'sess-ok-u1', timestamp: '2024-06-01T10:00:00.000Z', sessionId: 'sess-ok',
        message: { role: 'user', content: 'healthy session' },
      }],
      'sess-bad': [{
        type: 'user', uuid: 'sess-bad-u1', timestamp: '2024-06-01T10:00:00.000Z', sessionId: 'sess-bad',
        message: { role: 'user', content: 'will become unreadable' },
      }],
    })
    await addSubagent(baseDir, '-Users-parsefail-sub', 'sess-bad', 'agent-bad')

    const badPath = path.join(baseDir, '-Users-parsefail-sub', 'sess-bad.jsonl')
    await chmod(badPath, 0o000)

    // Windows 與 root 底下 chmod 擋不住讀取，那就沒有失敗可測 —— 明講跳過，不要假綠
    const stillReadable = await readFile(badPath).then(() => true, () => false)
    if (stillReadable) {
      await chmod(badPath, 0o644)
      ctx.skip()
    }

    const progresses: IndexerProgress[] = []
    await runIndexer(db, (s) => progresses.push({ ...s }), baseDir, tasksDir)
    await chmod(badPath, 0o644)

    // parent 讀不到就跳過是既有行為；但它的 subagent 是另一個檔案，可能好端端的
    expect(db.getMessages('sess-bad')).toEqual([])
    expect(db.getMessages('sess-bad/agent-bad')).toHaveLength(1)
    // 健康的 session 不該被連累
    expect(db.getMessages('sess-ok')).toHaveLength(1)
    expect(progresses.find(s => s.phase === 'done')?.skipped).toBe(1)
  })

  it('parse 失敗只是這一次讀不到：權限回來後下一輪要能自己補上', async (ctx) => {
    // 補 metadata-only parent 時若一律標上當前 summaryVersion，這個 session 就被凍結在
    // 0 訊息狀態——summaryStale 不成立、mtime 又沒變，於是再也不會被排回佇列。
    // 但權限閃斷、掛載點掉線都是會自己恢復的，那樣等於把暫時故障寫成了永久結果。
    const baseDir = path.join(tmpDir, 'projects')
    await createProject(baseDir, '-Users-parsefail-heal', {
      'sess-heal': [{
        type: 'user', uuid: 'sess-heal-u1', timestamp: '2024-06-01T10:00:00.000Z', sessionId: 'sess-heal',
        message: { role: 'user', content: 'temporarily unreadable' },
      }],
    })
    await addSubagent(baseDir, '-Users-parsefail-heal', 'sess-heal', 'agent-heal')

    const badPath = path.join(baseDir, '-Users-parsefail-heal', 'sess-heal.jsonl')
    await chmod(badPath, 0o000)

    // Windows 與 root 底下 chmod 擋不住讀取，那就沒有失敗可測 —— 明講跳過，不要假綠
    const stillReadable = await readFile(badPath).then(() => true, () => false)
    if (stillReadable) {
      await chmod(badPath, 0o644)
      ctx.skip()
    }

    await runIndexer(db, undefined, baseDir, tasksDir)
    expect(db.getMessages('sess-heal')).toEqual([])
    expect(db.getMessages('sess-heal/agent-heal')).toHaveLength(1)

    // 權限回來，檔案內容與 mtime 都沒動過
    await chmod(badPath, 0o644)
    await runIndexer(db, undefined, baseDir, tasksDir)

    expect(db.getMessages('sess-heal')).toHaveLength(1)
  })

  it('parent 已在 sessions 表裡的 replay session，subagent 照留不被誤封存', async () => {
    // 守衛的判準必須是「parent 在不在 sessions 表」，不能是「這輪有沒有走 replay 那條 continue」。
    // 寫成後者的話，這裡的 subagent 會掉出 scannedSubagentIds，被當成磁碟上消失而誤封存。
    const baseDir = path.join(tmpDir, 'projects')
    await createProject(baseDir, '-Users-replay-keep', {
      'sess-kept': sharedUuidLines('sess-kept'),
    })
    await addSubagent(baseDir, '-Users-replay-keep', 'sess-kept', 'agent-kept')

    // 第一輪：sess-kept 自己進 DB，subagent 跟著進
    await runIndexer(db, undefined, baseDir, tasksDir)
    expect(db.getMessages('sess-kept')).toHaveLength(1)
    expect(db.getMessages('sess-kept/agent-kept')).toHaveLength(1)

    // 事後才出現一個 uuid 相同、mtime 更早的 session，並讓 sess-kept 的 mtime 變新以觸發 re-index
    await createProject(baseDir, '-Users-replay-keep', { 'sess-earlier': sharedUuidLines('sess-earlier') })
    const older = new Date('2024-06-01T10:00:00.000Z')
    const newer = new Date('2024-06-02T10:00:00.000Z')
    await utimes(path.join(baseDir, '-Users-replay-keep', 'sess-earlier.jsonl'), older, older)
    await utimes(path.join(baseDir, '-Users-replay-keep', 'sess-kept.jsonl'), newer, newer)

    await runIndexer(db, undefined, baseDir, tasksDir)

    // sess-kept 這輪被去重成空走了 continue，但它本來就在 sessions 表裡
    expect(db.getMessages('sess-kept/agent-kept')).toHaveLength(1)
    expect(db.getAllSessionMtimes().get('sess-kept/agent-kept')?.archived).toBe(false)
  })

  it('純 replay 是預期行為，不灌大 skipped', async () => {
    // skipped 在 UI 上的文案是「讀不到或解析失敗的 session…已跳過」。resume 過的 session 每輪
    // 都會走這條 continue，計進去等於常態顯示假警報。
    const baseDir = path.join(tmpDir, 'projects')
    await createProject(baseDir, '-Users-replay-count', {
      'sess-origin2': sharedUuidLines('sess-origin2'),
      'sess-replay2': sharedUuidLines('sess-replay2'),
    })
    const older = new Date('2024-06-01T10:00:00.000Z')
    const newer = new Date('2024-06-02T10:00:00.000Z')
    await utimes(path.join(baseDir, '-Users-replay-count', 'sess-origin2.jsonl'), older, older)
    await utimes(path.join(baseDir, '-Users-replay-count', 'sess-replay2.jsonl'), newer, newer)

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const progresses: IndexerProgress[] = []
    await runIndexer(db, (s) => progresses.push({ ...s }), baseDir, tasksDir)
    const logged = warn.mock.calls.map(c => c.join(' ')).join('\n')
    warn.mockRestore()

    expect(db.getMessages('sess-replay2')).toEqual([])
    expect(progresses.find(s => s.phase === 'done')?.skipped).toBe(0)
    // 不計數不等於不留痕跡：整輪至少要講一次有幾個 session 走了這條路
    expect(logged).toContain('replay')
  })
})

describe('runIndexer — 主 session 的 stale 封存守衛', () => {
  /** 建一個單 session 的 project，回傳 session 的 .jsonl 路徑 */
  async function createSoloSession(projectId: string, sessionId: string): Promise<string> {
    const baseDir = path.join(tmpDir, 'projects')
    await createProject(baseDir, projectId, {
      [sessionId]: [{
        type: 'user', uuid: `${sessionId}-u1`, timestamp: '2024-06-01T10:00:00.000Z', sessionId,
        message: { role: 'user', content: 'main session' },
      }],
    })
    return path.join(baseDir, projectId, `${sessionId}.jsonl`)
  }

  it('檔案真的從磁碟消失時仍會封存（守衛不能把正常行為一起擋掉）', async () => {
    const baseDir = path.join(tmpDir, 'projects')
    const goneFile = await createSoloSession('-Users-main-gone', 'sess-gone')
    await createSoloSession('-Users-main-stay', 'sess-stay')

    await runIndexer(db, undefined, baseDir, tasksDir)
    expect(db.getAllSessionMtimes().get('sess-gone')?.archived).toBe(false)

    await rm(goneFile)
    await runIndexer(db, undefined, baseDir, tasksDir)

    expect(db.getAllSessionMtimes().get('sess-gone')?.archived).toBe(true)
    expect(db.getAllSessionMtimes().get('sess-stay')?.archived).toBe(false)
  })

  it('projects 目錄還在、只是被清空了 → 照樣封存', async () => {
    // 與下一條的差別只在「root 還在不在」。擋著不封存的話掃描結果每輪都一樣，
    // 那些 row 會永遠停在活躍狀態，再也沒有機會被更正。
    const baseDir = path.join(tmpDir, 'projects')
    await createSoloSession('-Users-main-emptied', 'sess-emptied')
    await runIndexer(db, undefined, baseDir, tasksDir)
    expect(db.getAllSessionMtimes().get('sess-emptied')?.archived).toBe(false)

    // 使用者真的把 session 清光，但 ~/.claude/projects 本身還在
    await rm(path.join(baseDir, '-Users-main-emptied'), { recursive: true })
    await runIndexer(db, undefined, baseDir, tasksDir)

    expect(db.getAllSessionMtimes().get('sess-emptied')?.archived).toBe(true)
  })

  it('projects 目錄整個不見時不封存任何主 session', async () => {
    const baseDir = path.join(tmpDir, 'projects')
    await createSoloSession('-Users-main-wipe', 'sess-wipe')
    await runIndexer(db, undefined, baseDir, tasksDir)
    expect(db.getAllSessionMtimes().get('sess-wipe')?.archived).toBe(false)

    // baseDir 整個讀不到：掃描結果全空，與「使用者刪光了」在資料上無從分辨
    await rm(baseDir, { recursive: true })
    await runIndexer(db, undefined, baseDir, tasksDir)

    expect(db.getAllSessionMtimes().get('sess-wipe')?.archived).toBe(false)
  })

  it('某個 project 目錄讀不到時不封存它底下的主 session', async (ctx) => {
    // subagent 那層擋掉的同款上游漏洞：project 讀不到時 scanner 直接 continue，
    // 它底下的 session 一個都不會進 scannedSessionIds，別的 project 掃得到又讓
    // 總數非零 —— 只看數量的守衛會放行，然後把讀不到的那批全封存。
    const baseDir = path.join(tmpDir, 'projects')
    await createSoloSession('-Users-main-projfail', 'sess-mpf')
    await createSoloSession('-Users-main-projok', 'sess-mpok')
    await runIndexer(db, undefined, baseDir, tasksDir)
    expect(db.getAllSessionMtimes().get('sess-mpf')?.archived).toBe(false)

    const badProject = path.join(baseDir, '-Users-main-projfail')
    await chmod(badProject, 0o000)

    // Windows 與 root 底下 chmod 擋不住讀取，那就沒有失敗可測 —— 明講跳過，不要假綠
    const stillReadable = await readdir(badProject).then(() => true, () => false)
    if (stillReadable) {
      await chmod(badProject, 0o755)
      ctx.skip()
    }

    const progresses: IndexerProgress[] = []
    await runIndexer(db, (s) => progresses.push({ ...s }), baseDir, tasksDir)
    await chmod(badProject, 0o755)

    expect(db.getAllSessionMtimes().get('sess-mpf')?.archived).toBe(false)
    expect(db.getAllSessionMtimes().get('sess-mpok')?.archived).toBe(false)
    expect(progresses.find(s => s.phase === 'done')?.skipped).toBe(1)
  })
})
