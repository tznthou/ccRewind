import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import path from 'node:path'
import os from 'node:os'
import { mkdtemp, rm } from 'node:fs/promises'
import { Database, existingUuidsSql } from '../src/main/database'
import type { IndexSessionParams, MessageInput } from '../src/main/database'
import { BACKFILL_HAS_REMOTE_CONTROL_SQL } from '../src/main/migrations'
import { SUMMARY_VERSION } from '../src/main/summarizer'
import { matchesExclusionRule } from '../src/main/indexer'
import type { ExclusionRule } from '../src/shared/types'
import { useTimeZone } from './fixtures/timeZone'

let tmpDir: string
let db: Database

/** 建立測試用 message，rawJson 預設 null */
function msg(overrides: Partial<MessageInput> & { type: string; sequence: number }): MessageInput {
  return {
    uuid: null,
    role: null,
    contentText: null,
    contentJson: null,
    hasToolUse: false,
    hasToolResult: false,
    toolNames: [],
    timestamp: null,
    rawJson: null,
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheCreationTokens: null,
    model: null,
    hasImage: false,
    attributionSkill: null,
    attributionPlugin: null,
    attributionMcpServer: null,
    attributionMcpTool: null,
    attributionAgent: null,
    systemSubtype: null,
    apiErrorStatus: null,
    parentUuid: null,
    isCompactSummary: false,
    isSidechain: false,
    isAbandonedBranch: false,
    version: null,
    frameUrl: null,
    bridgeSessionId: null,
    ...overrides,
  }
}

beforeEach(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ccrewind-db-'))
  db = new Database(path.join(tmpDir, 'test.db'))
})

afterEach(async () => {
  db.close()
  await rm(tmpDir, { recursive: true, force: true })
})

describe('schema', () => {
  it('createSchema → tables, indexes, FTS5 all exist', () => {
    const tables = db.rawAll<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type IN ('table', 'trigger') ORDER BY name",
    )
    const names = tables.map(r => r.name)

    expect(names).toContain('projects')
    expect(names).toContain('sessions')
    expect(names).toContain('messages')
    expect(names).toContain('messages_fts')
    expect(names).toContain('messages_ai')
    expect(names).toContain('messages_ad')

    const indexes = db.rawAll<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%'",
    )
    const idxNames = indexes.map(r => r.name)
    expect(idxNames).toContain('idx_messages_session')
    expect(idxNames).toContain('idx_sessions_project')
  })
})

describe('migration system', () => {
  it('schema_version table exists with baseline', () => {
    const rows = db.rawAll<{ version: number; description: string }>(
      'SELECT version, description FROM schema_version ORDER BY version',
    )
    expect(rows.length).toBeGreaterThanOrEqual(1)
    expect(rows[0].version).toBe(0)
    expect(rows[0].description).toBe('baseline')
  })

  it('getSchemaVersion returns current version', () => {
    expect(db.getSchemaVersion()).toBeGreaterThanOrEqual(0)
  })

  it('double construction does not re-apply migrations', () => {
    const v1 = db.getSchemaVersion()
    // 用同一路徑重新建構 Database，不應重跑已套用的 migration
    const db2 = new Database(path.join(tmpDir, 'test.db'))
    const v2 = db2.getSchemaVersion()
    db2.close()
    expect(v2).toBe(v1)
  })
})

describe('upsertProject', () => {
  it('insert then update → only one row, displayName updated', () => {
    db.upsertProject('proj-1', '/Users/test/proj1')
    db.upsertProject('proj-1', '/Users/test/proj1-renamed')

    const projects = db.getProjects()
    expect(projects).toHaveLength(1)
    expect(projects[0].id).toBe('proj-1')
    expect(projects[0].displayName).toBe('/Users/test/proj1-renamed')
  })
})

describe('indexSession', () => {
  it('writes project + session + messages atomically', () => {
    db.indexSession({
      sessionId: 'sess-001',
      projectId: 'proj-1',
      projectDisplayName: '/Users/test/proj1',
      title: 'Test session',
      messageCount: 2,
      filePath: '/tmp/fake.jsonl',
      fileSize: 1024,
      fileMtime: '2024-06-01T10:00:00.000Z',
      startedAt: '2024-06-01T10:00:00.000Z',
      endedAt: '2024-06-01T10:00:05.000Z',
      messages: [
        msg({
          type: 'user', role: 'user', contentText: 'Hello world',
          contentJson: '"Hello world"', timestamp: '2024-06-01T10:00:00.000Z', sequence: 0,
        }),
        msg({
          type: 'assistant', role: 'assistant', contentText: 'Hi there! Let me help you.',
          contentJson: '"Hi there! Let me help you."',
          hasToolUse: true, toolNames: ['Read', 'Bash'],
          timestamp: '2024-06-01T10:00:05.000Z', sequence: 1,
        }),
      ],
    })

    const projects = db.getProjects()
    expect(projects).toHaveLength(1)
    expect(projects[0].id).toBe('proj-1')

    const sessions = db.getSessions('proj-1')
    expect(sessions).toHaveLength(1)
    expect(sessions[0].id).toBe('sess-001')
    expect(sessions[0].title).toBe('Test session')

    const messages = db.getMessages('sess-001')
    expect(messages).toHaveLength(2)
    expect(messages[0].contentText).toBe('Hello world')
    expect(messages[0].role).toBe('user')
    expect(messages[0].sequence).toBe(0)
    expect(messages[1].hasToolUse).toBe(true)
    expect(messages[1].toolNames).toEqual(['Read', 'Bash'])
    expect(messages[1].sequence).toBe(1)
  })

  it('re-index replaces old messages', () => {
    db.indexSession({
      sessionId: 'sess-001', projectId: 'proj-1', projectDisplayName: '/Users/test/proj1',
      title: 'Original', messageCount: 1, filePath: '/tmp/fake.jsonl', fileSize: 512,
      fileMtime: '2024-06-01T10:00:00.000Z',
      startedAt: '2024-06-01T10:00:00.000Z', endedAt: '2024-06-01T10:00:00.000Z',
      messages: [msg({ type: 'user', role: 'user', contentText: 'Old message', timestamp: '2024-06-01T10:00:00.000Z', sequence: 0 })],
    })

    db.indexSession({
      sessionId: 'sess-001', projectId: 'proj-1', projectDisplayName: '/Users/test/proj1',
      title: 'Updated', messageCount: 1, filePath: '/tmp/fake.jsonl', fileSize: 600,
      fileMtime: '2024-06-01T11:00:00.000Z',
      startedAt: '2024-06-01T10:00:00.000Z', endedAt: '2024-06-01T10:00:00.000Z',
      messages: [msg({ type: 'user', role: 'user', contentText: 'New message', timestamp: '2024-06-01T10:00:00.000Z', sequence: 0 })],
    })

    const sessions = db.getSessions('proj-1')
    expect(sessions).toHaveLength(1)
    expect(sessions[0].title).toBe('Updated')

    const messages = db.getMessages('sess-001')
    expect(messages).toHaveLength(1)
    expect(messages[0].contentText).toBe('New message')
  })

  it('session containing a bridge-session type message → hasRemoteControl true', () => {
    db.indexSession({
      sessionId: 'sess-remote', projectId: 'proj-1', projectDisplayName: '/Users/test/proj1',
      title: 'Remote session', messageCount: 2, filePath: '/tmp/fake.jsonl', fileSize: 512,
      fileMtime: '2024-06-01T10:00:00.000Z',
      startedAt: '2024-06-01T10:00:00.000Z', endedAt: '2024-06-01T10:00:05.000Z',
      messages: [
        msg({ type: 'bridge-session', sequence: 0 }),
        msg({ type: 'user', role: 'user', contentText: 'hi', sequence: 1 }),
      ],
    })

    const sessions = db.getSessions('proj-1')
    const session = sessions.find(s => s.id === 'sess-remote')
    expect(session?.hasRemoteControl).toBe(true)
  })

  it('session without any bridge-session type message → hasRemoteControl false', () => {
    db.indexSession({
      sessionId: 'sess-local', projectId: 'proj-1', projectDisplayName: '/Users/test/proj1',
      title: 'Local session', messageCount: 1, filePath: '/tmp/fake.jsonl', fileSize: 512,
      fileMtime: '2024-06-01T10:00:00.000Z',
      startedAt: '2024-06-01T10:00:00.000Z', endedAt: '2024-06-01T10:00:05.000Z',
      messages: [msg({ type: 'user', role: 'user', contentText: 'hi', sequence: 0 })],
    })

    const sessions = db.getSessions('proj-1')
    const session = sessions.find(s => s.id === 'sess-local')
    expect(session?.hasRemoteControl).toBe(false)
  })
})

describe('getSessionMtime', () => {
  it('returns null for unknown session', () => {
    expect(db.getSessionMtime('nonexistent')).toBeNull()
  })

  it('returns mtime for indexed session', () => {
    db.indexSession({
      sessionId: 'sess-001', projectId: 'proj-1', projectDisplayName: '/test',
      title: null, messageCount: 0, filePath: '/tmp/fake.jsonl', fileSize: 0,
      fileMtime: '2024-06-01T10:00:00.000Z', startedAt: null, endedAt: null, messages: [],
    })
    expect(db.getSessionMtime('sess-001')).toBe('2024-06-01T10:00:00.000Z')
  })
})

describe('getMessages', () => {
  it('returns messages ordered by sequence', () => {
    db.indexSession({
      sessionId: 'sess-001', projectId: 'proj-1', projectDisplayName: '/test',
      title: null, messageCount: 3, filePath: '/tmp/fake.jsonl', fileSize: 0,
      fileMtime: '2024-01-01T00:00:00.000Z', startedAt: null, endedAt: null,
      messages: [
        msg({ type: 'assistant', role: 'assistant', contentText: 'Third', sequence: 2 }),
        msg({ type: 'user', role: 'user', contentText: 'First', sequence: 0 }),
        msg({ type: 'assistant', role: 'assistant', contentText: 'Second', sequence: 1 }),
      ],
    })

    const msgs = db.getMessages('sess-001')
    expect(msgs.map(m => m.contentText)).toEqual(['First', 'Second', 'Third'])
    expect(msgs.map(m => m.sequence)).toEqual([0, 1, 2])
  })
})

describe('updateProjectStats', () => {
  it('recomputes session_count and last_activity_at', () => {
    db.indexSession({
      sessionId: 'sess-001', projectId: 'proj-1', projectDisplayName: '/test',
      title: null, messageCount: 0, filePath: '/tmp/a.jsonl', fileSize: 0,
      fileMtime: '2024-01-01T00:00:00.000Z',
      startedAt: '2024-01-01T00:00:00.000Z', endedAt: '2024-01-01T01:00:00.000Z', messages: [],
    })
    db.indexSession({
      sessionId: 'sess-002', projectId: 'proj-1', projectDisplayName: '/test',
      title: null, messageCount: 0, filePath: '/tmp/b.jsonl', fileSize: 0,
      fileMtime: '2024-01-02T00:00:00.000Z',
      startedAt: '2024-01-02T00:00:00.000Z', endedAt: '2024-01-02T05:00:00.000Z', messages: [],
    })

    db.updateProjectStats('proj-1')

    const projects = db.getProjects()
    expect(projects).toHaveLength(1)
    expect(projects[0].sessionCount).toBe(2)
    expect(projects[0].lastActivityAt).toBe('2024-01-02T05:00:00.000Z')
  })
})

describe('archiveStaleSessionsExcept', () => {
  it('archives sessions not in keepIds set (messages preserved, FTS still works)', () => {
    db.indexSession({
      sessionId: 'keep-me', projectId: 'proj-1', projectDisplayName: '/test',
      title: null, messageCount: 1, filePath: '/tmp/a.jsonl', fileSize: 0,
      fileMtime: '2024-01-01T00:00:00.000Z', startedAt: null, endedAt: null,
      messages: [msg({ type: 'user', role: 'user', contentText: 'Keep this', sequence: 0 })],
    })
    db.indexSession({
      sessionId: 'archive-me', projectId: 'proj-1', projectDisplayName: '/test',
      title: null, messageCount: 1, filePath: '/tmp/b.jsonl', fileSize: 0,
      fileMtime: '2024-01-01T00:00:00.000Z', startedAt: null, endedAt: null,
      messages: [msg({ type: 'user', role: 'user', contentText: 'Archive this content', sequence: 0 })],
    })

    db.archiveStaleSessionsExcept(new Set(['keep-me']))

    const sessions = db.getSessions('proj-1')
    expect(sessions).toHaveLength(2)

    const kept = sessions.find(s => s.id === 'keep-me')!
    expect(kept.archived).toBe(false)

    const archived = sessions.find(s => s.id === 'archive-me')!
    expect(archived.archived).toBe(true)

    // archived session 的 messages 仍存在
    const msgs = db.getMessages('archive-me')
    expect(msgs).toHaveLength(1)
    expect(msgs[0].contentText).toBe('Archive this content')

    // FTS 仍可搜尋到 archived session 的內容
    const page = db.search('Archive')
    expect(page.results.length).toBeGreaterThanOrEqual(1)
    expect(page.results.some(r => r.sessionId === 'archive-me')).toBe(true)
  })

  it('re-indexing an archived session un-archives it', () => {
    db.indexSession({
      sessionId: 'revive-me', projectId: 'proj-1', projectDisplayName: '/test',
      title: 'Original', messageCount: 1, filePath: '/tmp/c.jsonl', fileSize: 0,
      fileMtime: '2024-01-01T00:00:00.000Z', startedAt: null, endedAt: null,
      messages: [msg({ type: 'user', role: 'user', contentText: 'Will be archived', sequence: 0 })],
    })

    db.archiveStaleSessionsExcept(new Set([]))
    let sessions = db.getSessions('proj-1')
    expect(sessions[0].archived).toBe(true)

    // re-index → un-archive
    db.indexSession({
      sessionId: 'revive-me', projectId: 'proj-1', projectDisplayName: '/test',
      title: 'Revived', messageCount: 1, filePath: '/tmp/c.jsonl', fileSize: 100,
      fileMtime: '2024-01-02T00:00:00.000Z', startedAt: null, endedAt: null,
      messages: [msg({ type: 'user', role: 'user', contentText: 'Back alive', sequence: 0 })],
    })

    sessions = db.getSessions('proj-1')
    expect(sessions[0].archived).toBe(false)
    expect(sessions[0].title).toBe('Revived')
  })
})

describe('table split (message_content + message_archive)', () => {
  it('message_content and message_archive tables exist', () => {
    const tables = db.rawAll<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name",
    )
    const names = tables.map(r => r.name)
    expect(names).toContain('message_content')
    expect(names).toContain('message_archive')
  })

  it('indexSession stores content_json in message_content, raw_json in message_archive', () => {
    db.indexSession({
      sessionId: 'split-001', projectId: 'proj-split', projectDisplayName: '/test/split',
      title: 'Split test', messageCount: 1, filePath: '/tmp/split.jsonl', fileSize: 100,
      fileMtime: '2024-06-01T00:00:00.000Z', startedAt: '2024-06-01T00:00:00.000Z', endedAt: '2024-06-01T00:00:00.000Z',
      messages: [msg({
        type: 'user', role: 'user', contentText: 'split test',
        contentJson: '["test content json"]', rawJson: '{"raw":"json line"}',
        sequence: 0,
      })],
    })

    // messages 表不應有 content_json 和 raw_json 欄位
    const msgCols = db.rawAll<{ name: string }>(
      "PRAGMA table_info(messages)",
    ).map(r => r.name)
    expect(msgCols).not.toContain('content_json')
    expect(msgCols).not.toContain('raw_json')

    // message_content 應有資料
    const content = db.rawAll<{ content_json: string }>(
      "SELECT content_json FROM message_content",
    )
    expect(content).toHaveLength(1)
    expect(content[0].content_json).toBe('["test content json"]')

    // message_archive 應有資料
    const archive = db.rawAll<{ raw_json: string }>(
      "SELECT raw_json FROM message_archive",
    )
    expect(archive).toHaveLength(1)
    expect(archive[0].raw_json).toBe('{"raw":"json line"}')
  })

  it('getMessages returns contentJson via JOIN', () => {
    db.indexSession({
      sessionId: 'join-001', projectId: 'proj-join', projectDisplayName: '/test/join',
      title: 'Join test', messageCount: 1, filePath: '/tmp/join.jsonl', fileSize: 100,
      fileMtime: '2024-06-01T00:00:00.000Z', startedAt: null, endedAt: null,
      messages: [msg({
        type: 'assistant', role: 'assistant', contentText: 'hello',
        contentJson: '{"blocks":[]}', sequence: 0,
      })],
    })

    const msgs = db.getMessages('join-001')
    expect(msgs).toHaveLength(1)
    expect(msgs[0].contentJson).toBe('{"blocks":[]}')
  })

  it('re-index cascades delete to message_content and message_archive', () => {
    db.indexSession({
      sessionId: 'cascade-001', projectId: 'proj-cas', projectDisplayName: '/test/cas',
      title: 'Cascade', messageCount: 1, filePath: '/tmp/cas.jsonl', fileSize: 100,
      fileMtime: '2024-06-01T00:00:00.000Z', startedAt: null, endedAt: null,
      messages: [msg({
        type: 'user', role: 'user', contentText: 'old',
        contentJson: '"old"', rawJson: '{"old":true}', sequence: 0,
      })],
    })

    // re-index with new data
    db.indexSession({
      sessionId: 'cascade-001', projectId: 'proj-cas', projectDisplayName: '/test/cas',
      title: 'Cascade Updated', messageCount: 1, filePath: '/tmp/cas.jsonl', fileSize: 200,
      fileMtime: '2024-06-02T00:00:00.000Z', startedAt: null, endedAt: null,
      messages: [msg({
        type: 'user', role: 'user', contentText: 'new',
        contentJson: '"new"', rawJson: '{"new":true}', sequence: 0,
      })],
    })

    const content = db.rawAll<{ content_json: string }>(
      "SELECT content_json FROM message_content mc JOIN messages m ON m.id = mc.message_id WHERE m.session_id = 'cascade-001'",
    )
    expect(content).toHaveLength(1)
    expect(content[0].content_json).toBe('"new"')

    const archive = db.rawAll<{ raw_json: string }>(
      "SELECT raw_json FROM message_archive ma JOIN messages m ON m.id = ma.message_id WHERE m.session_id = 'cascade-001'",
    )
    expect(archive).toHaveLength(1)
    expect(archive[0].raw_json).toBe('{"new":true}')
  })
})

describe('FTS5 search', () => {
  beforeEach(() => {
    db.indexSession({
      sessionId: 'sess-001', projectId: 'proj-1', projectDisplayName: '/project/alpha',
      title: 'Alpha session', messageCount: 2, filePath: '/tmp/a.jsonl', fileSize: 0,
      fileMtime: '2024-01-01T00:00:00.000Z',
      startedAt: '2024-01-01T00:00:00.000Z', endedAt: '2024-01-01T00:01:00.000Z',
      messages: [
        msg({ type: 'user', role: 'user', contentText: 'How do I deploy to production?', timestamp: '2024-01-01T00:00:00.000Z', sequence: 0 }),
        msg({ type: 'assistant', role: 'assistant', contentText: 'You can deploy using docker compose.', timestamp: '2024-01-01T00:01:00.000Z', sequence: 1 }),
      ],
    })
    db.indexSession({
      sessionId: 'sess-002', projectId: 'proj-2', projectDisplayName: '/project/beta',
      title: 'Beta session', messageCount: 1, filePath: '/tmp/b.jsonl', fileSize: 0,
      fileMtime: '2024-01-01T00:00:00.000Z',
      startedAt: '2024-01-01T00:00:00.000Z', endedAt: '2024-01-01T00:00:00.000Z',
      messages: [
        msg({ type: 'user', role: 'user', contentText: 'Help me deploy my app', timestamp: '2024-01-01T00:00:00.000Z', sequence: 0 }),
      ],
    })
  })

  it('fts5Query → returns matches with snippet', () => {
    const page = db.search('deploy')
    expect(page.results.length).toBeGreaterThanOrEqual(2)
    for (const r of page.results) {
      expect(r.snippet.toLowerCase()).toContain('deploy')
    }
  })

  it('search with projectId filter → only returns from that project', () => {
    const page = db.search('deploy', 'proj-1')
    expect(page.results.length).toBeGreaterThanOrEqual(1)
    for (const r of page.results) {
      expect(r.projectId).toBe('proj-1')
    }
  })

  it('search no match → returns empty page', () => {
    const page = db.search('nonexistentkeyword12345')
    expect(page.results).toEqual([])
    expect(page.hasMore).toBe(false)
  })

  it('malformed FTS query → returns empty page, no throw', () => {
    expect(() => db.search('"unclosed quote')).not.toThrow()
    const page = db.search('"unclosed quote')
    expect(page.results).toEqual([])
    expect(page.hasMore).toBe(false)
  })

  it('re-index cleans up FTS → old content not searchable', () => {
    db.indexSession({
      sessionId: 'sess-001', projectId: 'proj-1', projectDisplayName: '/project/alpha',
      title: 'Alpha session', messageCount: 1, filePath: '/tmp/a.jsonl', fileSize: 0,
      fileMtime: '2024-01-02T00:00:00.000Z',
      startedAt: '2024-01-01T00:00:00.000Z', endedAt: '2024-01-01T00:00:00.000Z',
      messages: [
        msg({ type: 'user', role: 'user', contentText: 'Something completely different', timestamp: '2024-01-01T00:00:00.000Z', sequence: 0 }),
      ],
    })

    const page = db.search('deploy')
    for (const r of page.results) {
      expect(r.sessionId).not.toBe('sess-001')
    }
  })

  it('pagination: offset + limit + hasMore', () => {
    // 已有 3 筆含 "deploy" 的 messages（2 from sess-001, 1 from sess-002）
    const page1 = db.search('deploy', null, 0, 2)
    expect(page1.results).toHaveLength(2)
    expect(page1.offset).toBe(0)
    expect(page1.hasMore).toBe(true)

    const page2 = db.search('deploy', null, 2, 2)
    expect(page2.results.length).toBeGreaterThanOrEqual(1)
    expect(page2.offset).toBe(2)
    expect(page2.hasMore).toBe(false)
  })
})

describe('session summary columns (migration v5)', () => {
  it('summary columns exist after migration', () => {
    const cols = db.rawAll<{ name: string }>('PRAGMA table_info(sessions)').map(r => r.name)
    expect(cols).toContain('summary_text')
    expect(cols).toContain('tags')
    expect(cols).toContain('files_touched')
    expect(cols).toContain('tools_used')
  })

  it('indexSession with summary fields → getSessions returns them', () => {
    db.indexSession({
      sessionId: 'sum-001', projectId: 'proj-sum', projectDisplayName: '/test/sum',
      title: 'Summary test', messageCount: 0, filePath: '/tmp/sum.jsonl', fileSize: 0,
      fileMtime: '2024-01-01T00:00:00.000Z', startedAt: null, endedAt: null,
      summaryText: 'Intent: fix bug',
      tags: 'bug-fix,auth',
      filesTouched: '/src/a.ts,/src/b.ts',
      toolsUsed: 'Read:5,Edit:3',
      messages: [],
    })

    const sessions = db.getSessions('proj-sum')
    expect(sessions).toHaveLength(1)
    expect(sessions[0].summaryText).toBe('Intent: fix bug')
    expect(sessions[0].tags).toBe('bug-fix,auth')
    expect(sessions[0].filesTouched).toBe('/src/a.ts,/src/b.ts')
    expect(sessions[0].toolsUsed).toBe('Read:5,Edit:3')
  })

  it('indexSession without summary fields → NULLs (backward compat)', () => {
    db.indexSession({
      sessionId: 'nosum-001', projectId: 'proj-nosum', projectDisplayName: '/test/nosum',
      title: 'No summary', messageCount: 0, filePath: '/tmp/nosum.jsonl', fileSize: 0,
      fileMtime: '2024-01-01T00:00:00.000Z', startedAt: null, endedAt: null,
      messages: [],
    })

    const sessions = db.getSessions('proj-nosum')
    expect(sessions).toHaveLength(1)
    expect(sessions[0].summaryText).toBeNull()
    expect(sessions[0].tags).toBeNull()
    expect(sessions[0].filesTouched).toBeNull()
    expect(sessions[0].toolsUsed).toBeNull()
  })

  it('re-index updates summary fields', () => {
    db.indexSession({
      sessionId: 'resum-001', projectId: 'proj-resum', projectDisplayName: '/test/resum',
      title: 'V1', messageCount: 0, filePath: '/tmp/resum.jsonl', fileSize: 0,
      fileMtime: '2024-01-01T00:00:00.000Z', startedAt: null, endedAt: null,
      summaryText: 'old summary', tags: 'old-tag',
      filesTouched: '/old.ts', toolsUsed: 'Read:1',
      messages: [],
    })

    db.indexSession({
      sessionId: 'resum-001', projectId: 'proj-resum', projectDisplayName: '/test/resum',
      title: 'V2', messageCount: 0, filePath: '/tmp/resum.jsonl', fileSize: 100,
      fileMtime: '2024-01-02T00:00:00.000Z', startedAt: null, endedAt: null,
      summaryText: 'new summary', tags: 'new-tag',
      filesTouched: '/new.ts', toolsUsed: 'Edit:2',
      messages: [],
    })

    const sessions = db.getSessions('proj-resum')
    expect(sessions).toHaveLength(1)
    expect(sessions[0].summaryText).toBe('new summary')
    expect(sessions[0].tags).toBe('new-tag')
  })
})

describe('getMessageContext', () => {
  beforeEach(() => {
    db.indexSession({
      sessionId: 'ctx-001', projectId: 'proj-ctx', projectDisplayName: '/test/ctx',
      title: 'Context test', messageCount: 5, filePath: '/tmp/ctx.jsonl', fileSize: 0,
      fileMtime: '2024-01-01T00:00:00.000Z', startedAt: null, endedAt: null,
      messages: [
        msg({ type: 'user', role: 'user', contentText: 'msg-0', sequence: 0 }),
        msg({ type: 'assistant', role: 'assistant', contentText: 'msg-1', sequence: 1 }),
        msg({ type: 'user', role: 'user', contentText: 'msg-2', sequence: 2 }),
        msg({ type: 'assistant', role: 'assistant', contentText: 'msg-3', sequence: 3 }),
        msg({ type: 'user', role: 'user', contentText: 'msg-4', sequence: 4 }),
      ],
    })
  })

  it('returns target + before + after messages', () => {
    const allMsgs = db.getMessages('ctx-001')
    const targetId = allMsgs[2].id // msg-2, sequence 2

    const ctx = db.getMessageContext(targetId, 2)
    expect(ctx.target).not.toBeNull()
    expect(ctx.target!.contentText).toBe('msg-2')
    expect(ctx.before).toHaveLength(2)
    expect(ctx.before[0].contentText).toBe('msg-0')
    expect(ctx.before[1].contentText).toBe('msg-1')
    expect(ctx.after).toHaveLength(2)
    expect(ctx.after[0].contentText).toBe('msg-3')
    expect(ctx.after[1].contentText).toBe('msg-4')
  })

  it('clamps at session boundaries', () => {
    const allMsgs = db.getMessages('ctx-001')
    const firstId = allMsgs[0].id
    const ctx = db.getMessageContext(firstId, 2)
    expect(ctx.target).not.toBeNull()
    expect(ctx.target!.contentText).toBe('msg-0')
    expect(ctx.before).toHaveLength(0)
    expect(ctx.after).toHaveLength(2)
  })

  it('nonexistent messageId → null target', () => {
    const ctx = db.getMessageContext(99999, 2)
    expect(ctx.target).toBeNull()
    expect(ctx.before).toHaveLength(0)
    expect(ctx.after).toHaveLength(0)
  })

  it('target/before/after all carry frameUrl (not undefined) when present', () => {
    db.indexSession({
      sessionId: 'ctx-frame', projectId: 'proj-ctx', projectDisplayName: '/test/ctx',
      title: 'Frame context test', messageCount: 3, filePath: '/tmp/ctx-frame.jsonl', fileSize: 0,
      fileMtime: '2024-01-01T00:00:00.000Z', startedAt: null, endedAt: null,
      messages: [
        msg({ type: 'user', role: 'user', contentText: 'before', sequence: 0 }),
        msg({ type: 'frame-link', sequence: 1, frameUrl: 'https://claude.ai/code/artifact/abc' }),
        msg({ type: 'user', role: 'user', contentText: 'after', sequence: 2 }),
      ],
    })
    const allMsgs = db.getMessages('ctx-frame')
    const targetId = allMsgs[1].id // frame-link entry, sequence 1

    const ctx = db.getMessageContext(targetId, 1)
    expect(ctx.target!.frameUrl).toBe('https://claude.ai/code/artifact/abc')
    expect(ctx.before[0].frameUrl).toBeNull()
    expect(ctx.after[0].frameUrl).toBeNull()
  })
})

describe('sessions_fts (migration v6)', () => {
  it('sessions_fts table exists', () => {
    const tables = db.rawAll<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name",
    ).map(r => r.name)
    expect(tables).toContain('sessions_fts')
  })

  it('searchSessions matches by tags', () => {
    db.indexSession({
      sessionId: 'sfts-001', projectId: 'proj-sfts', projectDisplayName: '/test/sfts',
      title: 'Auth fix session', messageCount: 0, filePath: '/tmp/sfts.jsonl', fileSize: 0,
      fileMtime: '2024-01-01T00:00:00.000Z', startedAt: null, endedAt: null,
      tags: 'bug-fix,auth', summaryText: 'Fixed login error', filesTouched: '/src/auth.ts',
      messages: [],
    })

    const page = db.searchSessions('auth')
    expect(page.results.length).toBeGreaterThanOrEqual(1)
    expect(page.results[0].sessionId).toBe('sfts-001')
    expect(page.results[0].tags).toBe('bug-fix,auth')
  })

  it('searchSessions matches by file path', () => {
    db.indexSession({
      sessionId: 'sfts-002', projectId: 'proj-sfts', projectDisplayName: '/test/sfts',
      title: 'Refactor', messageCount: 0, filePath: '/tmp/sfts2.jsonl', fileSize: 0,
      fileMtime: '2024-01-01T00:00:00.000Z', startedAt: null, endedAt: null,
      tags: 'refactor', filesTouched: '/src/components/Sidebar.tsx',
      messages: [],
    })

    const page = db.searchSessions('Sidebar')
    expect(page.results.length).toBeGreaterThanOrEqual(1)
    expect(page.results[0].sessionId).toBe('sfts-002')
  })

  it('searchSessions matches by title', () => {
    db.indexSession({
      sessionId: 'sfts-003', projectId: 'proj-sfts', projectDisplayName: '/test/sfts',
      title: 'Deploy pipeline setup', messageCount: 0, filePath: '/tmp/sfts3.jsonl', fileSize: 0,
      fileMtime: '2024-01-01T00:00:00.000Z', startedAt: null, endedAt: null,
      messages: [],
    })

    const page = db.searchSessions('pipeline')
    expect(page.results.length).toBeGreaterThanOrEqual(1)
    expect(page.results[0].sessionTitle).toBe('Deploy pipeline setup')
  })

  it('searchSessions with projectId filter', () => {
    db.indexSession({
      sessionId: 'sfts-a', projectId: 'proj-a', projectDisplayName: '/a',
      title: 'Alpha unique', messageCount: 0, filePath: '/tmp/a.jsonl', fileSize: 0,
      fileMtime: '2024-01-01T00:00:00.000Z', startedAt: null, endedAt: null,
      messages: [],
    })
    db.indexSession({
      sessionId: 'sfts-b', projectId: 'proj-b', projectDisplayName: '/b',
      title: 'Beta unique', messageCount: 0, filePath: '/tmp/b.jsonl', fileSize: 0,
      fileMtime: '2024-01-01T00:00:00.000Z', startedAt: null, endedAt: null,
      messages: [],
    })

    const page = db.searchSessions('unique', 'proj-a')
    expect(page.results).toHaveLength(1)
    expect(page.results[0].sessionId).toBe('sfts-a')
  })

  it('searchSessions handles hyphenated tags like bug-fix', () => {
    db.indexSession({
      sessionId: 'sfts-hyp', projectId: 'proj-sfts', projectDisplayName: '/test/sfts',
      title: 'Hyphen test', messageCount: 0, filePath: '/tmp/hyp.jsonl', fileSize: 0,
      fileMtime: '2024-01-01T00:00:00.000Z', startedAt: null, endedAt: null,
      tags: 'bug-fix,auth',
      messages: [],
    })

    const page = db.searchSessions('bug-fix')
    expect(page.results.length).toBeGreaterThanOrEqual(1)
    expect(page.results[0].tags).toContain('bug-fix')
  })

  it('searchSessions handles file paths with / and .', () => {
    db.indexSession({
      sessionId: 'sfts-path', projectId: 'proj-sfts', projectDisplayName: '/test/sfts',
      title: 'Path test', messageCount: 0, filePath: '/tmp/path.jsonl', fileSize: 0,
      fileMtime: '2024-01-01T00:00:00.000Z', startedAt: null, endedAt: null,
      filesTouched: '/src/components/auth.ts',
      messages: [],
    })

    // 含 / 的搜尋不應 throw，應自動包引號
    const page = db.searchSessions('/src/components/auth.ts')
    expect(page.results.length).toBeGreaterThanOrEqual(1)
  })

  it('re-index updates sessions_fts', () => {
    db.indexSession({
      sessionId: 'sfts-upd', projectId: 'proj-upd', projectDisplayName: '/upd',
      title: 'Old title', messageCount: 0, filePath: '/tmp/upd.jsonl', fileSize: 0,
      fileMtime: '2024-01-01T00:00:00.000Z', startedAt: null, endedAt: null,
      tags: 'old-tag', messages: [],
    })

    // old title searchable
    expect(db.searchSessions('Old').results.length).toBeGreaterThanOrEqual(1)

    // re-index
    db.indexSession({
      sessionId: 'sfts-upd', projectId: 'proj-upd', projectDisplayName: '/upd',
      title: 'New title', messageCount: 0, filePath: '/tmp/upd.jsonl', fileSize: 100,
      fileMtime: '2024-01-02T00:00:00.000Z', startedAt: null, endedAt: null,
      tags: 'new-tag', messages: [],
    })

    // new title searchable
    const page = db.searchSessions('New')
    expect(page.results.length).toBeGreaterThanOrEqual(1)
    expect(page.results[0].sessionTitle).toBe('New title')

    // old title no longer matches this session
    const oldPage = db.searchSessions('Old')
    const oldMatch = oldPage.results.find(r => r.sessionId === 'sfts-upd')
    expect(oldMatch).toBeUndefined()
  })
})

describe('Phase 3: session_files reverse index', () => {
  it('session_files table exists with correct schema', () => {
    const tables = db.rawAll<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name",
    ).map(r => r.name)
    expect(tables).toContain('session_files')

    const indexes = db.rawAll<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_session_files%'",
    ).map(r => r.name)
    expect(indexes).toContain('idx_session_files_path')
    expect(indexes).toContain('idx_session_files_session')
  })

  it('indexSession writes session_files', () => {
    db.indexSession({
      sessionId: 'sf-001', projectId: 'proj-sf', projectDisplayName: '/test/sf',
      title: 'File test', messageCount: 0, filePath: '/tmp/sf.jsonl', fileSize: 0,
      fileMtime: '2024-01-01T00:00:00.000Z', startedAt: null, endedAt: null,
      sessionFiles: [
        { filePath: '/src/a.ts', operation: 'edit', count: 3, firstSeenSeq: 1, lastSeenSeq: 5 },
        { filePath: '/src/b.ts', operation: 'read', count: 1, firstSeenSeq: 0, lastSeenSeq: 0 },
      ],
      messages: [],
    })

    const files = db.getSessionFiles('sf-001')
    expect(files).toHaveLength(2)
    const editFile = files.find(f => f.filePath === '/src/a.ts')!
    expect(editFile.operation).toBe('edit')
    expect(editFile.count).toBe(3)
    expect(editFile.firstSeenSeq).toBe(1)
    expect(editFile.lastSeenSeq).toBe(5)
  })

  it('getFileHistory returns sessions that touched a file', () => {
    db.indexSession({
      sessionId: 'fh-001', projectId: 'proj-fh', projectDisplayName: '/test/fh',
      title: 'Session A', messageCount: 0, filePath: '/tmp/fh1.jsonl', fileSize: 0,
      fileMtime: '2024-01-01T00:00:00.000Z',
      startedAt: '2024-01-01T10:00:00.000Z', endedAt: null,
      sessionFiles: [
        { filePath: '/src/shared.ts', operation: 'edit', count: 2, firstSeenSeq: 0, lastSeenSeq: 3 },
      ],
      messages: [],
    })
    db.indexSession({
      sessionId: 'fh-002', projectId: 'proj-fh', projectDisplayName: '/test/fh',
      title: 'Session B', messageCount: 0, filePath: '/tmp/fh2.jsonl', fileSize: 0,
      fileMtime: '2024-01-02T00:00:00.000Z',
      startedAt: '2024-01-02T10:00:00.000Z', endedAt: null,
      sessionFiles: [
        { filePath: '/src/shared.ts', operation: 'read', count: 1, firstSeenSeq: 0, lastSeenSeq: 0 },
      ],
      messages: [],
    })

    const history = db.getFileHistory('/src/shared.ts')
    expect(history).toHaveLength(2)
    // 倒序：最新的先
    expect(history[0].sessionId).toBe('fh-002')
    expect(history[0].operation).toBe('read')
    expect(history[1].sessionId).toBe('fh-001')
    expect(history[1].operation).toBe('edit')
  })

  it('re-index clears old session_files', () => {
    db.indexSession({
      sessionId: 'sf-reindex', projectId: 'proj-sf', projectDisplayName: '/test/sf',
      title: 'V1', messageCount: 0, filePath: '/tmp/sfr.jsonl', fileSize: 0,
      fileMtime: '2024-01-01T00:00:00.000Z', startedAt: null, endedAt: null,
      sessionFiles: [
        { filePath: '/src/old.ts', operation: 'edit', count: 1, firstSeenSeq: 0, lastSeenSeq: 0 },
      ],
      messages: [],
    })

    db.indexSession({
      sessionId: 'sf-reindex', projectId: 'proj-sf', projectDisplayName: '/test/sf',
      title: 'V2', messageCount: 0, filePath: '/tmp/sfr.jsonl', fileSize: 100,
      fileMtime: '2024-01-02T00:00:00.000Z', startedAt: null, endedAt: null,
      sessionFiles: [
        { filePath: '/src/new.ts', operation: 'write', count: 1, firstSeenSeq: 0, lastSeenSeq: 0 },
      ],
      messages: [],
    })

    const files = db.getSessionFiles('sf-reindex')
    expect(files).toHaveLength(1)
    expect(files[0].filePath).toBe('/src/new.ts')
    expect(files[0].operation).toBe('write')

    // old file should not appear in reverse lookup
    const oldHistory = db.getFileHistory('/src/old.ts')
    expect(oldHistory).toHaveLength(0)
  })
})

describe('Phase 3: structured summary fields', () => {
  it('sessions table has Phase 3 columns', () => {
    const cols = db.rawAll<{ name: string }>('PRAGMA table_info(sessions)').map(r => r.name)
    expect(cols).toContain('intent_text')
    expect(cols).toContain('outcome_status')
    expect(cols).toContain('outcome_signals')
    expect(cols).toContain('duration_seconds')
    expect(cols).toContain('summary_version')
  })

  it('indexSession with Phase 3 fields → getSessions returns them', () => {
    db.indexSession({
      sessionId: 'p3-001', projectId: 'proj-p3', projectDisplayName: '/test/p3',
      title: 'Phase 3 test', messageCount: 0, filePath: '/tmp/p3.jsonl', fileSize: 0,
      fileMtime: '2024-01-01T00:00:00.000Z', startedAt: null, endedAt: null,
      intentText: 'Fix auth bug',
      outcomeStatus: 'committed',
      outcomeSignals: '{"gitCommitInvoked":true}',
      durationSeconds: 1800,
      summaryVersion: 1,
      messages: [],
    })

    const sessions = db.getSessions('proj-p3')
    expect(sessions).toHaveLength(1)
    expect(sessions[0].intentText).toBe('Fix auth bug')
    expect(sessions[0].outcomeStatus).toBe('committed')
    expect(sessions[0].durationSeconds).toBe(1800)
    expect(sessions[0].summaryVersion).toBe(1)
  })
})

// ── Phase 3.5: Dashboard Stats ──

describe('Phase 3.5: getUsageStats', () => {
  beforeEach(() => {
    // 期望的日期照 UTC 寫：儀表板用本地時間後，結果跟著跑測試那台電腦的時區走，釘住 UTC 才穩定（這組不是在測時區）
    useTimeZone('UTC')
    db.indexSession({
      sessionId: 'usage-001', projectId: 'proj-u', projectDisplayName: '/test/u',
      title: 'Day 1 session', messageCount: 1, filePath: '/tmp/u1.jsonl', fileSize: 0,
      fileMtime: '2024-03-01T00:00:00.000Z',
      startedAt: '2024-03-01T10:00:00.000Z', endedAt: '2024-03-01T11:00:00.000Z',
      messages: [msg({ type: 'assistant', role: 'assistant', sequence: 0, inputTokens: 1000, outputTokens: 500 })],
    })
    db.indexSession({
      sessionId: 'usage-002', projectId: 'proj-u', projectDisplayName: '/test/u',
      title: 'Day 1 session 2', messageCount: 1, filePath: '/tmp/u2.jsonl', fileSize: 0,
      fileMtime: '2024-03-01T00:00:00.000Z',
      startedAt: '2024-03-01T14:00:00.000Z', endedAt: '2024-03-01T15:00:00.000Z',
      messages: [msg({ type: 'assistant', role: 'assistant', sequence: 0, inputTokens: 2000, outputTokens: 800 })],
    })
    db.indexSession({
      sessionId: 'usage-003', projectId: 'proj-u2', projectDisplayName: '/test/u2',
      title: 'Day 2 session', messageCount: 1, filePath: '/tmp/u3.jsonl', fileSize: 0,
      fileMtime: '2024-03-02T00:00:00.000Z',
      startedAt: '2024-03-02T10:00:00.000Z', endedAt: '2024-03-02T11:00:00.000Z',
      messages: [msg({ type: 'assistant', role: 'assistant', sequence: 0, inputTokens: 500, outputTokens: 200 })],
    })
  })

  it('returns daily aggregation across all projects', () => {
    const stats = db.getUsageStats(null, 0) // days=0 → no date filter
    expect(stats.length).toBeGreaterThanOrEqual(2)
    const day1 = stats.find(s => s.date === '2024-03-01')!
    expect(day1.sessionCount).toBe(2)
    expect(day1.totalTokens).toBe(4300) // (1000+500) + (2000+800)
  })

  it('filters by projectId', () => {
    const stats = db.getUsageStats('proj-u', 0)
    expect(stats).toHaveLength(1)
    expect(stats[0].date).toBe('2024-03-01')
    expect(stats[0].sessionCount).toBe(2)
  })
})

describe('Phase 3.5: getProjectStats', () => {
  beforeEach(() => {
    db.indexSession({
      sessionId: 'ps-001', projectId: 'proj-a', projectDisplayName: '/project/alpha',
      title: 'A1', messageCount: 1, filePath: '/tmp/a1.jsonl', fileSize: 0,
      fileMtime: '2024-01-01T00:00:00.000Z',
      startedAt: '2024-01-01T10:00:00.000Z', endedAt: null,
      messages: [msg({ type: 'assistant', role: 'assistant', sequence: 0, inputTokens: 1000, outputTokens: 500 })],
    })
    db.indexSession({
      sessionId: 'ps-002', projectId: 'proj-a', projectDisplayName: '/project/alpha',
      title: 'A2', messageCount: 1, filePath: '/tmp/a2.jsonl', fileSize: 0,
      fileMtime: '2024-01-02T00:00:00.000Z',
      startedAt: '2024-01-02T10:00:00.000Z', endedAt: null,
      messages: [msg({ type: 'assistant', role: 'assistant', sequence: 0, inputTokens: 2000, outputTokens: 1000 })],
    })
    db.indexSession({
      sessionId: 'ps-003', projectId: 'proj-b', projectDisplayName: '/project/beta',
      title: 'B1', messageCount: 0, filePath: '/tmp/b1.jsonl', fileSize: 0,
      fileMtime: '2024-01-01T00:00:00.000Z',
      startedAt: '2024-01-01T10:00:00.000Z', endedAt: null,
      messages: [],
    })
  })

  it('returns projects sorted by session count', () => {
    const stats = db.getProjectStats()
    expect(stats.length).toBeGreaterThanOrEqual(2)
    expect(stats[0].projectId).toBe('proj-a')
    expect(stats[0].sessionCount).toBe(2)
    expect(stats[0].totalTokens).toBe(4500) // (1000+500)+(2000+1000)
    expect(stats[1].projectId).toBe('proj-b')
    expect(stats[1].sessionCount).toBe(1)
  })
})

describe('Phase 3.5: getToolDistribution', () => {
  beforeEach(() => {
    db.indexSession({
      sessionId: 'td-001', projectId: 'proj-td', projectDisplayName: '/test/td',
      title: 'Tool test 1', messageCount: 0, filePath: '/tmp/td1.jsonl', fileSize: 0,
      fileMtime: '2024-01-01T00:00:00.000Z', startedAt: null, endedAt: null,
      toolsUsed: 'Read:5,Edit:3,Bash:2',
      messages: [],
    })
    db.indexSession({
      sessionId: 'td-002', projectId: 'proj-td', projectDisplayName: '/test/td',
      title: 'Tool test 2', messageCount: 0, filePath: '/tmp/td2.jsonl', fileSize: 0,
      fileMtime: '2024-01-01T00:00:00.000Z', startedAt: null, endedAt: null,
      toolsUsed: 'Read:10,Write:1',
      messages: [],
    })
  })

  it('aggregates tool counts across sessions', () => {
    const dist = db.getToolDistribution(null, 0)
    expect(dist.length).toBeGreaterThanOrEqual(3)

    const read = dist.find(d => d.name === 'Read')!
    expect(read.count).toBe(15) // 5 + 10

    const edit = dist.find(d => d.name === 'Edit')!
    expect(edit.count).toBe(3)

    // sorted by count desc
    expect(dist[0].name).toBe('Read')
  })

  it('filters by projectId', () => {
    db.indexSession({
      sessionId: 'td-003', projectId: 'proj-other', projectDisplayName: '/other',
      title: 'Other', messageCount: 0, filePath: '/tmp/td3.jsonl', fileSize: 0,
      fileMtime: '2024-01-01T00:00:00.000Z', startedAt: null, endedAt: null,
      toolsUsed: 'Grep:100',
      messages: [],
    })

    const dist = db.getToolDistribution('proj-td', 0)
    const grep = dist.find(d => d.name === 'Grep')
    expect(grep).toBeUndefined()
  })
})

describe('Phase 3.5: getTagDistribution', () => {
  beforeEach(() => {
    db.indexSession({
      sessionId: 'tag-001', projectId: 'proj-tag', projectDisplayName: '/test/tag',
      title: 'Tag test 1', messageCount: 0, filePath: '/tmp/tag1.jsonl', fileSize: 0,
      fileMtime: '2024-01-01T00:00:00.000Z', startedAt: null, endedAt: null,
      tags: 'bug-fix,auth,testing',
      messages: [],
    })
    db.indexSession({
      sessionId: 'tag-002', projectId: 'proj-tag', projectDisplayName: '/test/tag',
      title: 'Tag test 2', messageCount: 0, filePath: '/tmp/tag2.jsonl', fileSize: 0,
      fileMtime: '2024-01-01T00:00:00.000Z', startedAt: null, endedAt: null,
      tags: 'bug-fix,refactor',
      messages: [],
    })
  })

  it('aggregates tag counts across sessions', () => {
    const dist = db.getTagDistribution(null, 0)
    const bugFix = dist.find(d => d.name === 'bug-fix')!
    expect(bugFix.count).toBe(2) // appears in both sessions

    const auth = dist.find(d => d.name === 'auth')!
    expect(auth.count).toBe(1)

    // sorted by count desc
    expect(dist[0].name).toBe('bug-fix')
  })
})

describe('Phase 3.5: getWorkPatterns', () => {
  beforeEach(() => {
    // 期望的時段照 UTC 寫：儀表板用本地時間後，結果跟著跑測試那台電腦的時區走，釘住 UTC 才穩定（這組不是在測時區）
    useTimeZone('UTC')
    db.indexSession({
      sessionId: 'wp-001', projectId: 'proj-wp', projectDisplayName: '/test/wp',
      title: 'Morning session', messageCount: 0, filePath: '/tmp/wp1.jsonl', fileSize: 0,
      fileMtime: '2024-01-01T00:00:00.000Z',
      startedAt: '2024-01-01T09:30:00.000Z', endedAt: null,
      durationSeconds: 3600,
      messages: [],
    })
    db.indexSession({
      sessionId: 'wp-002', projectId: 'proj-wp', projectDisplayName: '/test/wp',
      title: 'Morning session 2', messageCount: 0, filePath: '/tmp/wp2.jsonl', fileSize: 0,
      fileMtime: '2024-01-02T00:00:00.000Z',
      startedAt: '2024-01-02T09:00:00.000Z', endedAt: null,
      durationSeconds: 1800,
      messages: [],
    })
    db.indexSession({
      sessionId: 'wp-003', projectId: 'proj-wp', projectDisplayName: '/test/wp',
      title: 'Evening session', messageCount: 0, filePath: '/tmp/wp3.jsonl', fileSize: 0,
      fileMtime: '2024-01-03T00:00:00.000Z',
      startedAt: '2024-01-03T21:00:00.000Z', endedAt: null,
      durationSeconds: 900,
      messages: [],
    })
  })

  it('returns 24 hours with counts', () => {
    const patterns = db.getWorkPatterns(null, 0)
    expect(patterns.hourly).toHaveLength(24)

    const hour9 = patterns.hourly.find(h => h.hour === 9)!
    expect(hour9.count).toBe(2) // two sessions at 09:xx

    const hour21 = patterns.hourly.find(h => h.hour === 21)!
    expect(hour21.count).toBe(1)

    // hours with no sessions should be 0
    const hour3 = patterns.hourly.find(h => h.hour === 3)!
    expect(hour3.count).toBe(0)
  })

  it('returns average duration', () => {
    const patterns = db.getWorkPatterns(null, 0)
    // (3600 + 1800 + 900) / 3 = 2100
    expect(patterns.avgDurationSeconds).toBe(2100)
  })
})

describe('Phase 3.5: getRelatedSessions', () => {
  beforeEach(() => {
    // Session A: files x, y, z
    db.indexSession({
      sessionId: 'rel-a', projectId: 'proj-rel', projectDisplayName: '/test/rel',
      title: 'Session A', messageCount: 0, filePath: '/tmp/ra.jsonl', fileSize: 0,
      fileMtime: '2024-01-01T00:00:00.000Z',
      startedAt: '2024-01-01T10:00:00.000Z', endedAt: null,
      sessionFiles: [
        { filePath: '/src/x.ts', operation: 'edit', count: 1, firstSeenSeq: 0, lastSeenSeq: 0 },
        { filePath: '/src/y.ts', operation: 'edit', count: 1, firstSeenSeq: 1, lastSeenSeq: 1 },
        { filePath: '/src/z.ts', operation: 'read', count: 1, firstSeenSeq: 2, lastSeenSeq: 2 },
      ],
      messages: [],
    })
    // Session B: files x, y (2/3 overlap with A → Jaccard = 2/3)
    db.indexSession({
      sessionId: 'rel-b', projectId: 'proj-rel', projectDisplayName: '/test/rel',
      title: 'Session B', messageCount: 0, filePath: '/tmp/rb.jsonl', fileSize: 0,
      fileMtime: '2024-01-02T00:00:00.000Z',
      startedAt: '2024-01-02T10:00:00.000Z', endedAt: null,
      intentText: 'Fix auth',
      outcomeStatus: 'committed',
      sessionFiles: [
        { filePath: '/src/x.ts', operation: 'edit', count: 2, firstSeenSeq: 0, lastSeenSeq: 3 },
        { filePath: '/src/y.ts', operation: 'read', count: 1, firstSeenSeq: 1, lastSeenSeq: 1 },
      ],
      messages: [],
    })
    // Session C: files x, w (1/4 overlap with A → Jaccard = 1/4)
    db.indexSession({
      sessionId: 'rel-c', projectId: 'proj-rel', projectDisplayName: '/test/rel',
      title: 'Session C', messageCount: 0, filePath: '/tmp/rc.jsonl', fileSize: 0,
      fileMtime: '2024-01-03T00:00:00.000Z',
      startedAt: '2024-01-03T10:00:00.000Z', endedAt: null,
      sessionFiles: [
        { filePath: '/src/x.ts', operation: 'read', count: 1, firstSeenSeq: 0, lastSeenSeq: 0 },
        { filePath: '/src/w.ts', operation: 'edit', count: 1, firstSeenSeq: 1, lastSeenSeq: 1 },
      ],
      messages: [],
    })
    // Session D: no shared files with A
    db.indexSession({
      sessionId: 'rel-d', projectId: 'proj-rel', projectDisplayName: '/test/rel',
      title: 'Session D', messageCount: 0, filePath: '/tmp/rd.jsonl', fileSize: 0,
      fileMtime: '2024-01-04T00:00:00.000Z',
      startedAt: '2024-01-04T10:00:00.000Z', endedAt: null,
      sessionFiles: [
        { filePath: '/src/unrelated.ts', operation: 'edit', count: 1, firstSeenSeq: 0, lastSeenSeq: 0 },
      ],
      messages: [],
    })
  })

  it('returns related sessions sorted by Jaccard desc', () => {
    const related = db.getRelatedSessions('rel-a')
    expect(related).toHaveLength(2) // B and C, not D

    expect(related[0].sessionId).toBe('rel-b')
    expect(related[0].jaccard).toBe(0.667) // 2/3 rounded to 3 decimals
    expect(related[0].sharedFiles).toContain('/src/x.ts')
    expect(related[0].sharedFiles).toContain('/src/y.ts')
    expect(related[0].intentText).toBe('Fix auth')
    expect(related[0].outcomeStatus).toBe('committed')

    expect(related[1].sessionId).toBe('rel-c')
    expect(related[1].jaccard).toBe(0.25) // 1/4
  })

  it('respects limit parameter', () => {
    const related = db.getRelatedSessions('rel-a', 1)
    expect(related).toHaveLength(1)
    expect(related[0].sessionId).toBe('rel-b')
  })

  it('returns empty for session with no files', () => {
    db.indexSession({
      sessionId: 'rel-empty', projectId: 'proj-rel', projectDisplayName: '/test/rel',
      title: 'Empty', messageCount: 0, filePath: '/tmp/re.jsonl', fileSize: 0,
      fileMtime: '2024-01-05T00:00:00.000Z', startedAt: null, endedAt: null,
      messages: [],
    })
    expect(db.getRelatedSessions('rel-empty')).toEqual([])
  })
})

// ── Phase 4: Dashboard 進階功能 ──

describe('Phase 4: getEfficiencyTrend', () => {
  beforeEach(() => {
    // 期望的日期照 UTC 寫：儀表板用本地時間後，結果跟著跑測試那台電腦的時區走，釘住 UTC 才穩定（這組不是在測時區）
    useTimeZone('UTC')
    // Session with 10 JSONL records, 5000 total tokens => 500 tokens per record
    db.indexSession({
      sessionId: 'eff-001', projectId: 'proj-eff', projectDisplayName: '/test/eff',
      title: 'Efficient session', messageCount: 10, filePath: '/tmp/eff1.jsonl', fileSize: 0,
      fileMtime: '2024-03-01T00:00:00.000Z',
      startedAt: '2024-03-01T10:00:00.000Z', endedAt: '2024-03-01T11:00:00.000Z',
      messages: [msg({ type: 'assistant', role: 'assistant', sequence: 0, inputTokens: 3000, outputTokens: 2000 })],
    })
    // Session with 2 JSONL records, 10000 total tokens => 5000 tokens per record
    db.indexSession({
      sessionId: 'eff-002', projectId: 'proj-eff', projectDisplayName: '/test/eff',
      title: 'Wasteful session', messageCount: 2, filePath: '/tmp/eff2.jsonl', fileSize: 0,
      fileMtime: '2024-03-01T00:00:00.000Z',
      startedAt: '2024-03-01T14:00:00.000Z', endedAt: '2024-03-01T15:00:00.000Z',
      messages: [msg({ type: 'assistant', role: 'assistant', sequence: 0, inputTokens: 6000, outputTokens: 4000 })],
    })
  })

  it('computes daily avg tokens per JSONL record', () => {
    const trend = db.getEfficiencyTrend(null, 0)
    const day = trend.find(d => d.date === '2024-03-01')!
    // total tokens = 15000, total JSONL records = 12, avg = 1250
    expect(day.avgTokensPerTurn).toBe(1250)
    expect(day.totalTurns).toBe(12)
    expect(day.sessionCount).toBe(2)
  })

  it('filters by projectId', () => {
    db.indexSession({
      sessionId: 'eff-003', projectId: 'proj-other', projectDisplayName: '/test/other',
      title: 'Other', messageCount: 5, filePath: '/tmp/eff3.jsonl', fileSize: 0,
      fileMtime: '2024-03-01T00:00:00.000Z',
      startedAt: '2024-03-01T10:00:00.000Z', endedAt: null,
      messages: [msg({ type: 'assistant', role: 'assistant', sequence: 0, inputTokens: 1000, outputTokens: 500 })],
    })
    const trend = db.getEfficiencyTrend('proj-eff', 0)
    expect(trend).toHaveLength(1)
    expect(trend[0].sessionCount).toBe(2)
  })
})

describe('Phase 4: getWasteSessions', () => {
  beforeEach(() => {
    // High-token session with NO productive outcome
    db.indexSession({
      sessionId: 'waste-001', projectId: 'proj-w', projectDisplayName: '/test/w',
      title: 'Wasteful', messageCount: 20, filePath: '/tmp/w1.jsonl', fileSize: 0,
      fileMtime: '2024-03-01T00:00:00.000Z',
      startedAt: '2024-03-01T10:00:00.000Z', endedAt: '2024-03-01T11:00:00.000Z',
      intentText: 'Refactor auth module',
      outcomeStatus: 'in-progress',
      durationSeconds: 3600,
      filesTouched: 'auth.ts,login.ts,middleware.ts',
      messages: [msg({ type: 'assistant', role: 'assistant', sequence: 0, inputTokens: 50000, outputTokens: 30000 })],
    })
    // Committed session — should NOT appear
    db.indexSession({
      sessionId: 'waste-002', projectId: 'proj-w', projectDisplayName: '/test/w',
      title: 'Productive', messageCount: 5, filePath: '/tmp/w2.jsonl', fileSize: 0,
      fileMtime: '2024-03-01T00:00:00.000Z',
      startedAt: '2024-03-01T12:00:00.000Z', endedAt: '2024-03-01T13:00:00.000Z',
      outcomeStatus: 'committed',
      messages: [msg({ type: 'assistant', role: 'assistant', sequence: 0, inputTokens: 40000, outputTokens: 20000 })],
    })
  })

  it('returns sessions with no productive outcome, sorted by tokens desc', () => {
    const waste = db.getWasteSessions(null, 10)
    expect(waste.length).toBeGreaterThanOrEqual(1)
    expect(waste[0].sessionId).toBe('waste-001')
    expect(waste[0].totalTokens).toBe(80000)
    expect(waste[0].fileCount).toBe(3)
    expect(waste[0].intentText).toBe('Refactor auth module')
    // committed session should be excluded
    expect(waste.find(w => w.sessionId === 'waste-002')).toBeUndefined()
  })

  it('filters by projectId', () => {
    const waste = db.getWasteSessions('proj-nonexistent', 10)
    expect(waste).toHaveLength(0)
  })

  it('respects limit', () => {
    const waste = db.getWasteSessions(null, 1)
    expect(waste).toHaveLength(1)
  })
})

describe('Phase 4: getProjectHealth', () => {
  beforeEach(() => {
    db.indexSession({
      sessionId: 'ph-001', projectId: 'proj-h', projectDisplayName: '/test/health',
      title: 'H1', messageCount: 10, filePath: '/tmp/h1.jsonl', fileSize: 0,
      fileMtime: '2024-03-01T00:00:00.000Z',
      startedAt: '2024-03-01T10:00:00.000Z', endedAt: null,
      outcomeStatus: 'committed',
      messages: [msg({ type: 'assistant', role: 'assistant', sequence: 0, inputTokens: 5000, outputTokens: 3000 })],
    })
    db.indexSession({
      sessionId: 'ph-002', projectId: 'proj-h', projectDisplayName: '/test/health',
      title: 'H2', messageCount: 5, filePath: '/tmp/h2.jsonl', fileSize: 0,
      fileMtime: '2024-03-02T00:00:00.000Z',
      startedAt: '2024-03-02T10:00:00.000Z', endedAt: null,
      outcomeStatus: 'tested',
      messages: [msg({ type: 'assistant', role: 'assistant', sequence: 0, inputTokens: 2000, outputTokens: 1000 })],
    })
    db.indexSession({
      sessionId: 'ph-003', projectId: 'proj-h', projectDisplayName: '/test/health',
      title: 'H3', messageCount: 3, filePath: '/tmp/h3.jsonl', fileSize: 0,
      fileMtime: '2024-03-03T00:00:00.000Z',
      startedAt: '2024-03-03T10:00:00.000Z', endedAt: null,
      outcomeStatus: null,
      messages: [msg({ type: 'assistant', role: 'assistant', sequence: 0, inputTokens: 1000, outputTokens: 500 })],
    })
  })

  it('returns outcome distribution per project', () => {
    const health = db.getProjectHealth()
    const h = health.find(p => p.projectId === 'proj-h')!
    expect(h.outcomeDistribution.committed).toBe(1)
    expect(h.outcomeDistribution.tested).toBe(1)
    expect(h.outcomeDistribution.unknown).toBe(1)
    expect(h.outcomeDistribution.inProgress).toBe(0)
  })

  it('computes avg tokens per JSONL record across all sessions', () => {
    const health = db.getProjectHealth()
    const h = health.find(p => p.projectId === 'proj-h')!
    // total tokens = 12500, total JSONL records = 18, avg ≈ 694
    expect(h.avgTokensPerTurn).toBe(694)
  })
})

// ── 儀表板統計範圍：封存的 session 與 subagent ──
// 封存＝原始 JSONL 已從磁碟消失（多半是 Claude Code 的 30 天自動清理），索引庫裡的副本是那段對話唯一還在的地方，
// 所以儀表板與相關 session 都要算進來。subagent 在 sessions 表另有一列：不算場數，使用量的 token 照算。

describe('dashboard scope: archived sessions and subagents', () => {
  const daysAgo = (n: number): string => new Date(Date.now() - n * 86_400_000).toISOString()

  interface ScopeSeed {
    projectId?: string
    startedAt?: string | null
    tokens?: [number, number]
    toolsUsed?: string
    tags?: string
    outcomeStatus?: IndexSessionParams['outcomeStatus']
    durationSeconds?: number
    files?: string[]
    archived?: boolean
  }

  function seed(sessionId: string, opts: ScopeSeed = {}): void {
    const projectId = opts.projectId ?? 'proj-scope'
    const [input, output] = opts.tokens ?? [100, 50]
    db.indexSession({
      sessionId, projectId, projectDisplayName: `/test/${projectId}`,
      title: sessionId, messageCount: 1, filePath: `/tmp/${sessionId}.jsonl`, fileSize: 0,
      fileMtime: '2026-01-01T00:00:00.000Z',
      startedAt: opts.startedAt === undefined ? daysAgo(3) : opts.startedAt, endedAt: null,
      toolsUsed: opts.toolsUsed, tags: opts.tags, outcomeStatus: opts.outcomeStatus, durationSeconds: opts.durationSeconds,
      sessionFiles: opts.files?.map((filePath, i) => ({ filePath, operation: 'edit', count: 1, firstSeenSeq: i, lastSeenSeq: i })),
      messages: [msg({ type: 'assistant', role: 'assistant', sequence: 0, inputTokens: input, outputTokens: output })],
    })
    if (opts.archived) db.rawExec('UPDATE sessions SET archived = 1 WHERE id = ?', sessionId)
  }

  /** subagent 在 subagent_sessions 與 sessions 各有一列（同 indexer 的寫法） */
  function seedSubagent(parentId: string, subId: string, opts: ScopeSeed = {}): void {
    const startedAt = opts.startedAt === undefined ? daysAgo(3) : opts.startedAt
    db.indexSubagentSession({
      id: subId, parentSessionId: parentId, agentType: 'Explore', filePath: `/tmp/${subId}.jsonl`,
      fileSize: 0, fileMtime: '2026-01-01T00:00:00.000Z', messageCount: 1, startedAt, endedAt: null,
    })
    seed(subId, { ...opts, startedAt })
  }

  it('getUsageStats counts archived sessions', () => {
    seed('u-live', { tokens: [1000, 500] })
    seed('u-gone', { startedAt: daysAgo(200), tokens: [300, 100], archived: true })

    const all = db.getUsageStats(null, 0)
    expect(all.reduce((s, d) => s + d.sessionCount, 0)).toBe(2)
    expect(all.reduce((s, d) => s + d.totalTokens, 0)).toBe(1500 + 400)
  })

  it('getUsageStats adds subagent tokens, archived or not, without counting subagents as sessions', () => {
    seed('u-parent', { tokens: [1000, 500] })
    seedSubagent('u-parent', 'u-parent/agent-a', { tokens: [200, 100] })
    seedSubagent('u-parent', 'u-parent/agent-b', { tokens: [40, 10], archived: true })

    const all = db.getUsageStats(null, 0)
    expect(all.reduce((s, d) => s + d.sessionCount, 0)).toBe(1)
    expect(all.reduce((s, d) => s + d.totalTokens, 0)).toBe(1500 + 300 + 50)
  })

  it('getUsageStats keeps subagent tokens inside the project and range filters', () => {
    seed('up-a', { projectId: 'proj-ua', tokens: [1000, 0] })
    seedSubagent('up-a', 'up-a/agent-a', { projectId: 'proj-ua', tokens: [100, 0] })
    seed('up-b', { projectId: 'proj-ub', tokens: [5000, 0] })
    seedSubagent('up-b', 'up-b/agent-b', { projectId: 'proj-ub', tokens: [500, 0] })
    seed('up-old', { projectId: 'proj-ua', startedAt: daysAgo(40), tokens: [7000, 0] })
    seedSubagent('up-old', 'up-old/agent-c', { projectId: 'proj-ua', startedAt: daysAgo(40), tokens: [700, 0] })

    const stats = db.getUsageStats('proj-ua', 30)
    expect(stats.reduce((s, d) => s + d.sessionCount, 0)).toBe(1)
    expect(stats.reduce((s, d) => s + d.totalTokens, 0)).toBe(1100)
  })

  it('getProjectStats lists projects whose sessions are all archived and ranks projects by main sessions', () => {
    for (const n of [1, 2, 3]) seed(`ps-three-${n}`, { projectId: 'proj-three' })
    for (const n of [1, 2]) seed(`ps-two-${n}`, { projectId: 'proj-two' })
    for (const n of [1, 2, 3]) seedSubagent('ps-two-1', `ps-two-1/agent-${n}`, { projectId: 'proj-two' })
    seed('ps-gone', { projectId: 'proj-gone', startedAt: daysAgo(200), archived: true })

    const stats = db.getProjectStats()
    // 這份清單只餵專案下拉，畫面上看得到的是排序：subagent 不該把專案往前推
    expect(stats.map(p => p.projectId)).toEqual(['proj-three', 'proj-two', 'proj-gone'])
    expect(stats.find(p => p.projectId === 'proj-two')?.sessionCount).toBe(2)
  })

  it('getToolDistribution counts archived sessions and follows the range', () => {
    seed('t-live', { toolsUsed: 'Read:2' })
    seed('t-gone', { startedAt: daysAgo(200), toolsUsed: 'Read:5', archived: true })
    seed('t-old', { startedAt: daysAgo(40), toolsUsed: 'Edit:4' })
    seed('t-nostart', { startedAt: null, toolsUsed: 'Grep:1' })
    seedSubagent('t-live', 't-live/agent-a', { toolsUsed: 'Read:100' }) // 守門：subagent 不算

    const all = db.getToolDistribution(null, 0)
    expect(all.find(d => d.name === 'Read')?.count).toBe(7)
    expect(all.find(d => d.name === 'Edit')?.count).toBe(4)
    expect(all.find(d => d.name === 'Grep')?.count).toBe(1) // 全部期間不看 started_at

    const recent = db.getToolDistribution(null, 30)
    expect(recent).toEqual([{ name: 'Read', count: 2 }])
  })

  it('getTagDistribution counts archived sessions and follows the range', () => {
    seed('g-live', { tags: 'bug-fix' })
    seed('g-gone', { startedAt: daysAgo(200), tags: 'bug-fix,auth', archived: true })
    seed('g-old', { startedAt: daysAgo(40), tags: 'refactor' })
    seed('g-nostart', { startedAt: null, tags: 'docs' })
    seedSubagent('g-live', 'g-live/agent-a', { tags: 'bug-fix' }) // 守門：subagent 不算

    const all = db.getTagDistribution(null, 0)
    expect(all.find(d => d.name === 'bug-fix')?.count).toBe(2)
    expect(all.find(d => d.name === 'auth')?.count).toBe(1)
    expect(all.find(d => d.name === 'refactor')?.count).toBe(1)
    expect(all.find(d => d.name === 'docs')?.count).toBe(1)

    expect(db.getTagDistribution(null, 30)).toEqual([{ name: 'bug-fix', count: 1 }])
  })

  it('getWorkPatterns counts archived sessions and applies the range to both the hours and the average', () => {
    seed('w-live', { durationSeconds: 600 })
    seed('w-gone', { startedAt: daysAgo(200), durationSeconds: 1200, archived: true })
    seed('w-old', { startedAt: daysAgo(40), durationSeconds: 3000 })
    seed('w-other', { projectId: 'proj-other', durationSeconds: 60 })
    seed('w-nostart', { startedAt: null, durationSeconds: 99_999 }) // 時段分布排不進去，平均時長也不算它
    seedSubagent('w-live', 'w-live/agent-a', { durationSeconds: 9000 }) // 守門：subagent 不算

    const all = db.getWorkPatterns(null, 0)
    expect(all.hourly.reduce((s, h) => s + h.count, 0)).toBe(4)
    expect(all.avgDurationSeconds).toBe(1215) // (600 + 1200 + 3000 + 60) / 4

    const recent = db.getWorkPatterns(null, 30)
    expect(recent.hourly.reduce((s, h) => s + h.count, 0)).toBe(2)
    expect(recent.avgDurationSeconds).toBe(330) // (600 + 60) / 2

    // 兩條 SQL 共用參數：區間與專案的佔位順序寫反時，這裡會一筆都查不到
    const project = db.getWorkPatterns('proj-scope', 30)
    expect(project.hourly.reduce((s, h) => s + h.count, 0)).toBe(1)
    expect(project.avgDurationSeconds).toBe(600)
  })

  it('getEfficiencyTrend counts archived sessions', () => {
    seed('e-live')
    seed('e-gone', { startedAt: daysAgo(200), archived: true })
    seedSubagent('e-live', 'e-live/agent-a') // 守門：subagent 不算
    expect(db.getEfficiencyTrend(null, 0).reduce((s, d) => s + d.sessionCount, 0)).toBe(2)
  })

  it('getWasteSessions lists archived sessions', () => {
    seed('x-gone', { startedAt: daysAgo(200), tokens: [90_000, 10_000], archived: true })
    seedSubagent('x-gone', 'x-gone/agent-a', { tokens: [500_000, 0] }) // 守門：subagent 不算
    expect(db.getWasteSessions(null, 10).map(w => w.sessionId)).toEqual(['x-gone'])
  })

  it('getProjectHealth counts archived sessions and leaves subagents out', () => {
    seed('h-live', { projectId: 'proj-h2', outcomeStatus: 'committed' })
    seed('h-gone', { projectId: 'proj-h2', startedAt: daysAgo(200), outcomeStatus: 'tested', archived: true })
    seedSubagent('h-live', 'h-live/agent-a', { projectId: 'proj-h2' }) // subagent 沒有 outcome

    const h = db.getProjectHealth().find(p => p.projectId === 'proj-h2')!
    expect(h.outcomeDistribution).toEqual({ committed: 1, tested: 1, inProgress: 0, quickQa: 0, unknown: 0 })
  })

  it('getRelatedSessions recommends archived sessions', () => {
    seed('r-target', { files: ['/src/a.ts', '/src/b.ts'] })
    seed('r-gone', { startedAt: daysAgo(200), files: ['/src/a.ts'], archived: true })
    seedSubagent('r-target', 'r-target/agent-a', { files: ['/src/a.ts', '/src/b.ts'] }) // 守門：subagent 不推薦
    expect(db.getRelatedSessions('r-target').map(r => r.sessionId)).toEqual(['r-gone'])
  })
})

// ── 儀表板用本地時間（v1.27.2） ──
// started_at 存 UTC（…Z）。時段、每日分組、區間邊界都照電腦目前的時區算，跟 app 其他地方一樣。
// 「最近 N 天」＝今天加前 N−1 天、從本地午夜起算：7D 就是 7 個日曆天，專案健康的近期與前期各 7 天。
// 「現在」由呼叫端傳進來：SQL 的 'now' 讀作業系統時鐘，vitest 的假時間改不到它（2026-10-18 實測）。
// 時區避開 Asia/Taipei 與 UTC（維護者本機與 CI 的預設）：切換沒生效時，測試不會在其中一邊剛好通過。

describe('dashboard local time', () => {
  // 「現在」都選過去的日期：跟跑測試那天同一天的話，查詢沒用傳進來的 now、改讀真實時鐘，結果也一樣，測不出來
  // 紐約 04-15 11:00（EDT，UTC−4）。7D＝04-09～04-15，起點是紐約 04-09 00:00＝2026-04-09T04:00:00.000Z
  const NY_NOW = new Date('2026-04-15T15:00:00.000Z')

  interface LocalSeed {
    projectId?: string
    toolsUsed?: string
    tags?: string
  }

  function seed(sessionId: string, startedAt: string, opts: LocalSeed = {}): void {
    const projectId = opts.projectId ?? 'proj-local'
    db.indexSession({
      sessionId, projectId, projectDisplayName: `/test/${projectId}`,
      title: sessionId, messageCount: 1, filePath: `/tmp/${sessionId}.jsonl`, fileSize: 0,
      fileMtime: '2026-01-01T00:00:00.000Z',
      startedAt, endedAt: null,
      toolsUsed: opts.toolsUsed, tags: opts.tags,
      messages: [msg({ type: 'assistant', role: 'assistant', sequence: 0, inputTokens: 100, outputTokens: 50 })],
    })
  }

  it('getWorkPatterns buckets hours in local time, DST included', () => {
    useTimeZone('America/New_York')
    seed('winter', '2026-03-02T03:30:00.000Z') // 紐約 03-01 22:30（EST，UTC−5）
    seed('summer', '2026-07-01T14:00:00.000Z') // 紐約 07-01 10:00（EDT，UTC−4）

    expect(db.getWorkPatterns(null, 0).hourly.filter(h => h.count > 0)).toEqual([
      { hour: 10, count: 1 },
      { hour: 22, count: 1 },
    ])
  })

  it('getWorkPatterns handles half-hour offsets', () => {
    useTimeZone('Asia/Kolkata')
    seed('early', '2026-10-17T03:15:00.000Z') // 加爾各答 10-17 08:45（UTC+5:30）
    seed('late', '2026-10-17T20:45:00.000Z') // 加爾各答 10-18 02:15

    expect(db.getWorkPatterns(null, 0).hourly.filter(h => h.count > 0)).toEqual([
      { hour: 2, count: 1 },
      { hour: 8, count: 1 },
    ])
  })

  it('getUsageStats groups days by the local date', () => {
    useTimeZone('Pacific/Kiritimati')
    seed('before-midnight', '2026-10-16T09:59:59.000Z') // 基里巴斯 10-16 23:59:59（UTC+14）
    seed('after-midnight', '2026-10-16T10:00:00.000Z') // 基里巴斯 10-17 00:00:00

    expect(db.getUsageStats(null, 0).map(d => [d.date, d.sessionCount])).toEqual([
      ['2026-10-16', 1],
      ['2026-10-17', 1],
    ])
  })

  it('getEfficiencyTrend groups days by the local date', () => {
    useTimeZone('America/New_York')
    seed('evening', '2026-11-01T03:30:00.000Z') // 紐約 10-31 23:30（EDT；11-01 02:00 才切回 EST）
    seed('past-midnight', '2026-11-01T04:30:00.000Z') // 紐約 11-01 00:30（EDT）

    expect(db.getEfficiencyTrend(null, 0).map(d => [d.date, d.sessionCount])).toEqual([
      ['2026-10-31', 1],
      ['2026-11-01', 1],
    ])
  })

  it.each([
    ['getUsageStats', () => db.getUsageStats(null, 7, NY_NOW).reduce((s, d) => s + d.sessionCount, 0)],
    ['getToolDistribution', () => db.getToolDistribution(null, 7, NY_NOW).reduce((s, d) => s + d.count, 0)],
    ['getTagDistribution', () => db.getTagDistribution(null, 7, NY_NOW).reduce((s, d) => s + d.count, 0)],
    ['getWorkPatterns', () => db.getWorkPatterns(null, 7, NY_NOW).hourly.reduce((s, h) => s + h.count, 0)],
    ['getEfficiencyTrend', () => db.getEfficiencyTrend(null, 7, NY_NOW).reduce((s, d) => s + d.sessionCount, 0)],
  ])('%s starts 7D at local midnight six days before now', (_name, countInRange) => {
    useTimeZone('America/New_York')
    // 紐約 04-09 00:00:00，起點那一刻要算進來：邊界字串少了毫秒（…00Z）會比 …00.000Z 大，把它排掉
    seed('first-moment', '2026-04-09T04:00:00.000Z', { toolsUsed: 'Read:1', tags: 'docs' })
    // 紐約 04-08 23:59:59，起點前一秒、同一個 UTC 日期：起點用 UTC 午夜、多算一天、或拿 datetime() 的空白分隔字串跟 …T…Z 比，都會把它算進來
    seed('just-before', '2026-04-09T03:59:59.000Z', { toolsUsed: 'Read:1', tags: 'docs' })

    expect(countInRange()).toBe(1)
  })

  it('getUsageStats shows seven local days for 7D', () => {
    useTimeZone('America/New_York')
    // 04-08～04-15 每天紐約早上 9 點（EDT，13:00Z）各一場
    for (let day = 8; day <= 15; day++) seed(`day-${day}`, `2026-04-${String(day).padStart(2, '0')}T13:00:00.000Z`)

    expect(db.getUsageStats(null, 7, NY_NOW).map(d => d.date)).toEqual([
      '2026-04-09', '2026-04-10', '2026-04-11', '2026-04-12', '2026-04-13', '2026-04-14', '2026-04-15',
    ])
  })

  it('getUsageStats finds local midnight on the other side of a DST change', () => {
    useTimeZone('America/New_York')
    // 現在是紐約 03-10 11:00（EDT，UTC−4，03-08 才切夏令時間）；7D 起點 03-04 00:00 那天還是 EST（UTC−5）＝2026-03-04T05:00:00.000Z。
    // 從今天的本地午夜往回減 6×24 小時會帶著 EDT 的時差落在 04:00Z，把前一晚 23:30 那場算進來
    const now = new Date('2026-03-10T15:00:00.000Z')
    seed('first-hour', '2026-03-04T05:30:00.000Z') // 紐約 03-04 00:30（EST）
    seed('evening-before', '2026-03-04T04:30:00.000Z') // 紐約 03-03 23:30（EST）

    expect(db.getUsageStats(null, 7, now).map(d => [d.date, d.sessionCount])).toEqual([['2026-03-04', 1]])
  })

  it('getProjectHealth compares the last 7 local days with the same stretch a week earlier', () => {
    useTimeZone('Asia/Kolkata')
    // 加爾各答 04-15 11:30（UTC+5:30）。近期＝04-09 00:00 到現在（6 天又 11.5 小時），起點 2026-04-08T18:30:00.000Z；
    // 前期＝04-02 00:00 到 7 天前的同一時刻 04-08 11:30（＝2026-04-08T06:00:00.000Z），一樣長。
    // 前期若算到 04-08 午夜，近期少了今天還沒過的部分，活動量沒變的專案也會顯示下降
    const now = new Date('2026-04-15T06:00:00.000Z')
    seed('recent-first', '2026-04-08T18:30:00.000Z', { projectId: 'proj-local-h' }) // 04-09 00:00:00 → 近期
    seed('after-cutoff', '2026-04-08T18:29:59.000Z', { projectId: 'proj-local-h' }) // 04-08 23:59:59 → 都不算
    seed('at-cutoff', '2026-04-08T06:00:00.000Z', { projectId: 'proj-local-h' }) // 04-08 11:30:00 → 都不算（前期不含終點）
    seed('previous-last', '2026-04-08T05:59:59.000Z', { projectId: 'proj-local-h' }) // 04-08 11:29:59 → 前期
    seed('previous-first', '2026-04-01T18:30:00.000Z', { projectId: 'proj-local-h' }) // 04-02 00:00:00 → 前期
    seed('older', '2026-04-01T18:29:59.000Z', { projectId: 'proj-local-h' }) // 04-01 23:59:59 → 都不算

    const h = db.getProjectHealth(now).find(p => p.projectId === 'proj-local-h')!
    expect([h.recentCount, h.previousCount]).toEqual([1, 2])
  })

  it('getProjectHealth cuts the previous stretch at the same wall-clock time across a DST change', () => {
    useTimeZone('America/New_York')
    // 現在是紐約 03-10 11:00（EDT，03-08 才切夏令時間）；7 天前的同一時刻是 03-03 11:00（EST）＝2026-03-03T16:00:00.000Z。
    // 直接減 7×24 小時會落在 15:00Z（EST 10:00），把 10:30 那場排掉
    const now = new Date('2026-03-10T15:00:00.000Z')
    seed('before-cutoff', '2026-03-03T15:30:00.000Z', { projectId: 'proj-local-dst' }) // 紐約 03-03 10:30（EST）→ 前期
    seed('after-cutoff', '2026-03-03T16:30:00.000Z', { projectId: 'proj-local-dst' }) // 紐約 03-03 11:30（EST）→ 都不算

    const h = db.getProjectHealth(now).find(p => p.projectId === 'proj-local-dst')!
    expect([h.recentCount, h.previousCount]).toEqual([0, 1])
  })
})

// ── 儲存管理（v1.9.0） ──

function seedSession(sessionId: string, projectId: string, projectName: string, startedAt: string, messageCount = 2): void {
  const messages: MessageInput[] = []
  for (let i = 0; i < messageCount; i++) {
    messages.push(msg({
      type: i % 2 === 0 ? 'user' : 'assistant',
      role: i % 2 === 0 ? 'user' : 'assistant',
      contentText: `msg ${i} in ${sessionId}`,
      sequence: i,
      timestamp: startedAt,
    }))
  }
  db.indexSession({
    sessionId,
    projectId,
    projectDisplayName: projectName,
    title: `session ${sessionId}`,
    messageCount: messages.length,
    filePath: `/tmp/${sessionId}.jsonl`,
    fileSize: 1024,
    fileMtime: startedAt,
    startedAt,
    endedAt: startedAt,
    messages,
  })
}

describe('exclusion_rules schema (v16)', () => {
  it('creates exclusion_rules table and index', () => {
    const table = db.rawAll<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='exclusion_rules'",
    )
    expect(table).toHaveLength(1)
    const idx = db.rawAll<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='index' AND name='idx_exclusion_project'",
    )
    expect(idx).toHaveLength(1)
  })

  it('CHECK constraint rejects all-null rule', () => {
    expect(() =>
      db.addExclusionRule({ projectId: null, dateFrom: null, dateTo: null }),
    ).toThrow()
  })

  it('normalize: empty-string criteria are rejected (all empty → throw)', () => {
    expect(() =>
      db.addExclusionRule({ projectId: '', dateFrom: '', dateTo: '' }),
    ).toThrow(/non-empty/)
    expect(() =>
      db.previewExclusion({ projectId: '  ', dateFrom: '', dateTo: '  ' }),
    ).toThrow(/non-empty/)
  })

  it('normalize: empty-string criteria are coerced to null (mixed)', () => {
    db.upsertProject('proj-norm', '/n')
    const preview = db.previewExclusion({ projectId: 'proj-norm', dateFrom: '', dateTo: '  ' })
    expect(preview.sessionCount).toBe(0)  // project has no sessions; '' ignored — not matching all dates
  })

  it('normalize: rejects invalid date format (防止 DATE(\'bad\')=NULL 繞過 date 條件)', () => {
    expect(() =>
      db.previewExclusion({ projectId: null, dateFrom: 'not-a-date', dateTo: null }),
    ).toThrow(/YYYY-MM-DD/)
    expect(() =>
      db.addExclusionRule({ projectId: null, dateFrom: null, dateTo: '2026/01/01' }),
    ).toThrow(/YYYY-MM-DD/)
  })

  it('normalize: rejects dates that do not exist (they would roll over to another month)', () => {
    expect(() =>
      db.previewExclusion({ projectId: null, dateFrom: '2026-02-30', dateTo: null }),
    ).toThrow(/2026-02-30/)
    expect(() =>
      db.applyExclusion({ projectId: null, dateFrom: null, dateTo: '2026-13-01' }),
    ).toThrow(/2026-13-01/)
    expect(db.getExclusionRules()).toEqual([])
  })
})

describe('exclusion rules CRUD', () => {
  beforeEach(() => {
    db.upsertProject('proj-a', '/Users/test/a')
  })

  it('add → list → remove', () => {
    const r1 = db.addExclusionRule({ projectId: 'proj-a', dateFrom: null, dateTo: null })
    const r2 = db.addExclusionRule({ projectId: null, dateFrom: '2026-01-01', dateTo: '2026-01-31' })
    const rules = db.getExclusionRules()
    expect(rules).toHaveLength(2)
    expect(rules.map(r => r.id)).toContain(r1.id)
    expect(rules.map(r => r.id)).toContain(r2.id)

    db.removeExclusionRule(r1.id)
    expect(db.getExclusionRules()).toHaveLength(1)
    expect(db.getExclusionRules()[0].id).toBe(r2.id)
  })
})

describe('previewExclusion', () => {
  beforeEach(() => {
    seedSession('s-a1', 'proj-a', '/a', '2026-01-10T00:00:00.000Z', 3)
    seedSession('s-a2', 'proj-a', '/a', '2026-02-15T00:00:00.000Z', 4)
    seedSession('s-b1', 'proj-b', '/b', '2026-01-20T00:00:00.000Z', 2)
  })

  it('project-only rule matches all sessions in that project', () => {
    const p = db.previewExclusion({ projectId: 'proj-a', dateFrom: null, dateTo: null })
    expect(p.sessionCount).toBe(2)
    expect(p.messageCount).toBe(7)
  })

  it('date-range rule matches across projects by first timestamp', () => {
    const p = db.previewExclusion({ projectId: null, dateFrom: '2026-01-01', dateTo: '2026-01-31' })
    expect(p.sessionCount).toBe(2)     // s-a1, s-b1
    expect(p.messageCount).toBe(5)
  })

  it('composite rule intersects project and date', () => {
    const p = db.previewExclusion({ projectId: 'proj-a', dateFrom: '2026-02-01', dateTo: '2026-02-28' })
    expect(p.sessionCount).toBe(1)     // s-a2
    expect(p.messageCount).toBe(4)
  })

  it('returns zero when nothing matches', () => {
    const p = db.previewExclusion({ projectId: 'proj-a', dateFrom: '2099-01-01', dateTo: '2099-12-31' })
    expect(p.sessionCount).toBe(0)
    expect(p.messageCount).toBe(0)
  })

  it('NULL started_at: unmatchable by date rules, matchable by project-only rule', () => {
    db.indexSession({
      sessionId: 's-null-ts', projectId: 'proj-a', projectDisplayName: '/a',
      title: 'null-ts session', messageCount: 1,
      filePath: '/tmp/s-null-ts.jsonl', fileSize: 100, fileMtime: '2026-01-01',
      startedAt: null, endedAt: null,
      messages: [msg({ type: 'user', role: 'user', contentText: 'x', sequence: 0 })],
    })
    const byDate = db.previewExclusion({ projectId: null, dateFrom: '2020-01-01', dateTo: '2099-12-31' })
    expect(byDate.sessionCount).toBe(3)  // s-a1, s-a2, s-b1；s-null-ts 被排除（started_at NULL）

    const byProject = db.previewExclusion({ projectId: 'proj-a', dateFrom: null, dateTo: null })
    expect(byProject.sessionCount).toBe(3)  // s-a1, s-a2, s-null-ts
  })
})

describe('applyExclusion', () => {
  beforeEach(() => {
    seedSession('s-a1', 'proj-a', '/a', '2026-01-10T00:00:00.000Z', 3)
    seedSession('s-a2', 'proj-a', '/a', '2026-02-15T00:00:00.000Z', 4)
    seedSession('s-b1', 'proj-b', '/b', '2026-01-20T00:00:00.000Z', 2)
  })

  it('hard-deletes matching sessions + messages + FTS entries', () => {
    const result = db.applyExclusion({ projectId: 'proj-a', dateFrom: null, dateTo: null })
    expect(result.rule.projectId).toBe('proj-a')
    expect(result.vacuumed).toBe(true)  // happy path: VACUUM succeeded

    const remaining = db.rawAll<{ id: string }>("SELECT id FROM sessions")
    expect(remaining.map(r => r.id)).toEqual(['s-b1'])

    const msgs = db.rawAll<{ c: number }>("SELECT COUNT(*) AS c FROM messages")
    expect(msgs[0].c).toBe(2)     // only s-b1 remains

    const ftsRows = db.rawAll<{ c: number }>("SELECT COUNT(*) AS c FROM sessions_fts")
    expect(ftsRows[0].c).toBe(1)  // only s-b1 in FTS
  })

  it('cascades CASCADE-bound side tables (message_archive, session_files)', () => {
    seedSession('s-c1', 'proj-c', '/c', '2026-03-01T00:00:00.000Z', 2)
    db.applyExclusion({ projectId: 'proj-c', dateFrom: null, dateTo: null })
    const arch = db.rawAll<{ c: number }>("SELECT COUNT(*) AS c FROM message_archive WHERE message_id IN (SELECT id FROM messages)")
    // 沒 orphan archive row
    const orphan = db.rawAll<{ c: number }>(
      "SELECT COUNT(*) AS c FROM message_archive WHERE message_id NOT IN (SELECT id FROM messages)",
    )
    expect(orphan[0].c).toBe(0)
    expect(arch[0].c).toBeGreaterThanOrEqual(0)
  })

  it('persists rule so future re-index can skip — rule row exists after apply', () => {
    db.applyExclusion({ projectId: 'proj-a', dateFrom: null, dateTo: null })
    const rules = db.getExclusionRules()
    expect(rules).toHaveLength(1)
    expect(rules[0].projectId).toBe('proj-a')
  })

  it('updates project stats after deletion', () => {
    db.applyExclusion({ projectId: 'proj-a', dateFrom: null, dateTo: null })
    const projects = db.getProjects()
    const a = projects.find(p => p.id === 'proj-a')!
    expect(a.sessionCount).toBe(0)
  })

  it('no-op apply still writes the rule (prevents future re-index of unmatched sessions matching rule later)', () => {
    db.upsertProject('proj-empty', '/empty')
    const before = db.getStorageStats()
    const result = db.applyExclusion({ projectId: 'proj-empty', dateFrom: null, dateTo: null })
    const after = db.getStorageStats()
    expect(result.releasedBytes).toBe(0)
    expect(after.sessionCount).toBe(before.sessionCount)
    expect(db.getExclusionRules()).toHaveLength(1)
  })

  it('removes subagent sessions whose parent is deleted', () => {
    seedSession('s-parent', 'proj-a', '/a', '2026-04-01T00:00:00.000Z', 2)
    db.indexSubagentSession({
      id: 's-parent/sub1',
      parentSessionId: 's-parent',
      agentType: 'Explore',
      filePath: '/tmp/sub1.jsonl',
      fileSize: 100,
      fileMtime: '2026-04-01T00:00:00.000Z',
      messageCount: 1,
      startedAt: '2026-04-01T00:00:00.000Z',
      endedAt: '2026-04-01T00:00:00.000Z',
    })
    seedSession('s-parent/sub1', 'proj-a', '/a', '2026-04-01T00:00:00.000Z', 1)
    db.applyExclusion({ projectId: 'proj-a', dateFrom: null, dateTo: null })
    const subs = db.rawAll<{ c: number }>("SELECT COUNT(*) AS c FROM subagent_sessions")
    expect(subs[0].c).toBe(0)
  })

  it('re-queues metadata-only parents whose content lived in a deleted session', () => {
    // resume 過的 session 會把前一輪的 entries replay 進自己的檔案，索引時整批撞到
    // owner 的 UUID 而被去重成空，只在 phase 4 為了接住 subagent 留下一列
    // metadata-only parent：message_count 0、started_at null、summary_version 當前版。
    seedSession('s-owner', 'proj-a', '/a', '2026-01-10T00:00:00.000Z', 3)
    db.indexSession({
      sessionId: 's-replay',
      projectId: 'proj-a',
      projectDisplayName: '/a',
      title: null,
      messageCount: 0,
      filePath: '/tmp/s-replay.jsonl',
      fileSize: 2048,
      fileMtime: '2026-03-01T00:00:00.000Z',
      startedAt: null,
      endedAt: null,
      summaryVersion: SUMMARY_VERSION,
      messages: [],
    })

    // 日期規則刪掉 owner。replay parent 逃得掉——buildExclusionWhere 的
    // `started_at IS NOT NULL` 讓 null 起始時間永遠不匹配日期條件。
    db.applyExclusion({ projectId: null, dateFrom: '2026-01-01', dateTo: '2026-01-31' })

    const rows = db.rawAll<{ id: string; summary_version: number | null }>(
      'SELECT id, summary_version FROM sessions',
    )
    const ids = rows.map(r => r.id)
    expect(ids).not.toContain('s-owner')
    expect(ids).toContain('s-replay')

    // 這一刻 replay parent 的內容只剩磁碟上那份，而 owner 的 UUID 已經不在表裡，
    // 重新索引就能把它收回自己名下。summary_version 必須歸零讓 summaryStale 排隊，
    // 否則 mtime 不變 + 版本是最新 = 這輩子不會再被索引，磁碟有檔案卻永久讀不到。
    expect(rows.find(r => r.id === 's-replay')!.summary_version).toBeNull()
  })
})

// 使用者按下確認時，刪的必須是預覽看過的那些：預覽之後才索引進來的，整批擋下來讓使用者重看
describe('deleteExcluded with the previewed sessions', () => {
  const tables = ['projects', 'sessions', 'messages', 'message_content', 'session_files', 'subagent_sessions', 'session_stars', 'session_tasks', 'exclusion_rules', 'sessions_fts', 'messages_fts']
  const dump = (): unknown => tables.map(table => [table, db.rawAll(`SELECT * FROM ${table}`)])
  const ids = (): string[] => db.rawAll<{ id: string }>('SELECT id FROM sessions ORDER BY id').map(r => r.id)

  function seedSubagent(id: string, parentSessionId: string): void {
    const at = '2026-01-11T12:00:00.000Z'
    db.indexSubagentSession({
      id, parentSessionId, agentType: 'Explore', filePath: `/tmp/${id}.jsonl`, fileSize: 100, fileMtime: at,
      messageCount: 1, startedAt: at, endedAt: at,
    })
    seedSession(id, 'proj-a', '/a', at, 1)
  }

  beforeEach(() => {
    seedSession('s-a1', 'proj-a', '/a', '2026-01-10T12:00:00.000Z', 3)
    seedSession('s-a2', 'proj-a', '/a', '2026-01-15T12:00:00.000Z', 4)
    seedSession('s-b1', 'proj-b', '/b', '2026-03-20T12:00:00.000Z', 2)
  })

  describe.each([
    ['a whole project', { projectId: 'proj-a', dateFrom: null, dateTo: null }],
    ['a date range', { projectId: null, dateFrom: '2026-01-01', dateTo: '2026-01-31' }],
  ])('%s', (_name, rule) => {
    it('the preview lists the main sessions its numbers count, not their subagents', () => {
      seedSubagent('agent-old', 's-a1')
      const { preview, sessionIds } = db.previewExclusionMatches(rule)
      expect(sessionIds.toSorted()).toEqual(['s-a1', 's-a2'])
      expect(preview).toEqual(db.previewExclusion(rule))
      expect(preview.sessionCount).toBe(2)
    })

    it('a session indexed after the preview: nothing is deleted and no rule is created', () => {
      const { sessionIds } = db.previewExclusionMatches(rule)
      seedSession('s-new', 'proj-a', '/a', '2026-01-20T12:00:00.000Z', 2)
      const before = dump()
      expect(db.deleteExcluded(rule, sessionIds)).toBeNull()
      expect(dump()).toEqual(before)
      // 重新預覽過就刪得掉，新的那場也在內
      expect(db.deleteExcluded(rule, db.previewExclusionMatches(rule).sessionIds)).toMatchObject({ deletedCount: 3, rule: { mode: 'delete' } })
      expect(ids()).toEqual(['s-b1'])
    })

    it('a missing list counts as nothing previewed, not as no check', () => {
      expect(db.deleteExcluded(rule, undefined as unknown as string[])).toBeNull()
      expect(ids()).toEqual(['s-a1', 's-a2', 's-b1'])
    })

    it('one gone and one new, so the count is the same: still refused', () => {
      const { sessionIds } = db.previewExclusionMatches(rule)
      db.deleteExcluded({ projectId: null, dateFrom: '2026-01-10', dateTo: '2026-01-11' }, null)
      expect(ids()).toEqual(['s-a2', 's-b1'])
      seedSession('s-new', 'proj-a', '/a', '2026-01-20T12:00:00.000Z', 2)
      expect(db.previewExclusion(rule).sessionCount).toBe(sessionIds.length)
      expect(db.deleteExcluded(rule, sessionIds)).toBeNull()
      expect(ids()).toEqual(['s-a2', 's-b1', 's-new'])
    })

    it.each<[string, () => void]>([
      ['more messages', () => seedSession('s-a1', 'proj-a', '/a', '2026-01-10T12:00:00.000Z', 9)],
      ['more subagents', () => seedSubagent('agent-new', 's-a1')],
      ['fewer sessions', () => {
        db.deleteExcluded({ projectId: null, dateFrom: '2026-01-10', dateTo: '2026-01-11' }, null)
        expect(ids()).toEqual(['s-a2', 's-b1'])
      }],
      ['a new session the rule does not match', () => seedSession('s-b2', 'proj-b', '/b', '2026-03-21T12:00:00.000Z', 1)],
    ])('%s since the preview: deleted as usual', (_change, change) => {
      const { sessionIds } = db.previewExclusionMatches(rule)
      change()
      expect(db.deleteExcluded(rule, sessionIds)).toMatchObject({ rule: { ...rule, mode: 'delete' } })
      expect(ids().filter(id => !id.startsWith('s-b'))).toEqual([])
      expect(ids()).toContain('s-b1')
      expect(db.rawAll('SELECT id FROM subagent_sessions')).toEqual([])
      expect(db.getExclusionRules().filter(r => r.projectId === rule.projectId && r.dateTo === rule.dateTo)).toHaveLength(1)
    })
  })
})

interface LocalDateBoundary {
  zone: string
  dateFrom: string
  dateTo: string
  /** [id, started_at, 本地日期在範圍內] */
  sessions: Array<[string, string, boolean]>
}
// 排除規則與側欄搜尋共用的日期邊界：每個時區一組，起點前 1 ms、起點、終點最後 1 ms、終點後一刻。
// 照 UTC 日期比的話，東邊的起點那一刻與西邊的終點最後一刻都不算，起點前與終點後反而算進來
const LOCAL_DATE_BOUNDARIES: LocalDateBoundary[] = [
  {
    zone: 'Pacific/Kiritimati', dateFrom: '2026-10-10', dateTo: '2026-10-12',
    sessions: [
      ['before-start', '2026-10-09T09:59:59.999Z', false], // 基里巴斯（UTC+14）10-09 23:59:59.999
      ['first-moment', '2026-10-09T10:00:00.000Z', true], // 10-10 00:00，UTC 還是 10-09
      ['last-moment', '2026-10-12T09:59:59.999Z', true], // 10-12 23:59:59.999
      ['after-end', '2026-10-12T10:00:00.000Z', false], // 10-13 00:00，UTC 還是 10-12
    ],
  },
  {
    zone: 'America/New_York', dateFrom: '2026-10-31', dateTo: '2026-11-01',
    sessions: [
      ['before-start', '2026-10-31T03:59:59.999Z', false], // 紐約 10-30 23:59:59.999（EDT），UTC 已是 10-31
      ['first-moment', '2026-10-31T04:00:00.000Z', true], // 10-31 00:00（EDT）
      ['last-moment', '2026-11-02T04:59:59.999Z', true], // 11-01 23:59:59.999（EST，那天 25 小時），UTC 已是 11-02
      ['after-end', '2026-11-02T05:00:00.000Z', false], // 11-02 00:00（EST）
    ],
  },
]

describe('exclusion by date range follows local dates (preview, apply and the indexer agree)', () => {
  it.each(LOCAL_DATE_BOUNDARIES)('$zone', ({ zone, dateFrom, dateTo, sessions }) => {
    useTimeZone(zone)
    // 訊息數用 1 / 2 / 4 / 8：場數碰巧一樣時（照 UTC 比也是 2 場），預覽的訊息數仍分得出是哪幾場
    sessions.forEach(([id, startedAt], i) => seedSession(id, 'proj-local', '/local', startedAt, 2 ** i))
    const input = { projectId: null, dateFrom, dateTo }
    const inRange = sessions.filter(([, , covered]) => covered)
    const expectedIds = inRange.map(([id]) => id).sort()
    const expectedMessages = sessions.reduce((sum, [, , covered], i) => (covered ? sum + 2 ** i : sum), 0)

    const rule: ExclusionRule = { id: 1, ...input, mode: 'delete', createdAt: '2026-10-21 00:00:00' }
    expect(sessions.filter(([, startedAt]) => matchesExclusionRule('proj-local', startedAt, rule)).map(([id]) => id).sort())
      .toEqual(expectedIds)

    const preview = db.previewExclusion(input)
    expect([preview.sessionCount, preview.messageCount]).toEqual([expectedIds.length, expectedMessages])

    db.applyExclusion(input)
    const remaining = new Set(db.rawAll<{ id: string }>('SELECT id FROM sessions').map(r => r.id))
    expect(sessions.map(([id]) => id).filter(id => !remaining.has(id)).sort()).toEqual(expectedIds)
  })
})

describe('an end date of 9999-12-31 ("no end") is read the same by the preview and the indexer', () => {
  it.each(['UTC', 'America/New_York'])('%s', (zone) => {
    useTimeZone(zone)
    seedSession('far-end', 'proj-far', '/far', '2026-10-20T12:00:00.000Z', 1)
    const input = { projectId: null, dateFrom: '2026-01-01', dateTo: '9999-12-31' }
    const rule: ExclusionRule = { id: 1, ...input, mode: 'delete', createdAt: '2026-10-21 00:00:00' }

    expect(matchesExclusionRule('proj-far', '2026-10-20T12:00:00.000Z', rule)).toBe(true)
    expect(db.previewExclusion(input).sessionCount).toBe(1)
  })
})

describe('search date filters ignore dates that do not exist', () => {
  it('drops the filter instead of rolling over or failing', () => {
    useTimeZone('America/New_York')
    seedSession('october', 'proj-dates', '/dates', '2026-10-20T12:00:00.000Z', 1)
    // 02-30 換成本地午夜會滾到 03-02（迄日就變成 03-02 為止，10 月那場被濾掉）；格式不對的會算不出時刻
    for (const options of [{ dateTo: '2026-02-30' }, { dateFrom: 'not-a-date' }]) {
      expect(db.searchSessions('session', null, 0, 100, options).results.map(r => r.sessionId)).toEqual(['october'])
      expect([...new Set(db.search('msg', null, 0, 100, options).results.map(r => r.sessionId))]).toEqual(['october'])
    }
  })
})

describe('search date filters follow local dates', () => {
  it.each(LOCAL_DATE_BOUNDARIES)('message search, $zone', ({ zone, dateFrom, dateTo, sessions }) => {
    useTimeZone(zone)
    sessions.forEach(([id, startedAt]) => seedSession(id, 'proj-local', '/local', startedAt))
    const expected = sessions.filter(([, , covered]) => covered).map(([id]) => id).sort()

    // 每場的訊息內容都是「msg N in <id>」
    const page = db.search('msg', null, 0, 100, { dateFrom, dateTo })
    expect([...new Set(page.results.map(r => r.sessionId))].sort()).toEqual(expected)
  })

  it.each(LOCAL_DATE_BOUNDARIES)('session search, $zone', ({ zone, dateFrom, dateTo, sessions }) => {
    useTimeZone(zone)
    sessions.forEach(([id, startedAt]) => seedSession(id, 'proj-local', '/local', startedAt))
    const expected = sessions.filter(([, , covered]) => covered).map(([id]) => id).sort()

    // 每場的標題都是「session <id>」
    const page = db.searchSessions('session', null, 0, 100, { dateFrom, dateTo })
    expect(page.results.map(r => r.sessionId).sort()).toEqual(expected)
  })
})

describe('removeExclusionRule does not restore data', () => {
  it('removing a rule after apply keeps sessions deleted', () => {
    seedSession('s-a1', 'proj-a', '/a', '2026-01-10T00:00:00.000Z', 2)
    const { rule } = db.applyExclusion({ projectId: 'proj-a', dateFrom: null, dateTo: null })
    expect(db.getStorageStats().sessionCount).toBe(0)
    db.removeExclusionRule(rule.id)
    expect(db.getExclusionRules()).toHaveLength(0)
    expect(db.getStorageStats().sessionCount).toBe(0) // 資料仍已刪
  })
})

describe('exclusion rule mode (migration v26)', () => {
  it('schema version is at least 26', () => {
    expect(db.getSchemaVersion()).toBeGreaterThanOrEqual(26)
  })

  it('applyExclusion records mode delete — the row says its data is gone', () => {
    seedSession('s-a1', 'proj-a', '/a', '2026-01-10T00:00:00.000Z', 3)
    const { rule } = db.applyExclusion({ projectId: 'proj-a', dateFrom: null, dateTo: null })
    expect(rule.mode).toBe('delete')
    expect(db.getExclusionRules()[0].mode).toBe('delete')
  })

  it('addExclusionRule records mode rule-only and leaves matching sessions in place', () => {
    seedSession('s-a1', 'proj-a', '/a', '2026-01-10T00:00:00.000Z', 3)
    const rule = db.addExclusionRule({ projectId: 'proj-a', dateFrom: null, dateTo: null })
    expect(rule.mode).toBe('rule-only')
    expect(db.getExclusionRules()[0].mode).toBe('rule-only')
    expect(db.getStorageStats().sessionCount).toBe(1)
    expect(db.getMessages('s-a1')).toHaveLength(3)
  })

  it('rejects any mode other than delete / rule-only at the DB level', () => {
    // 欄位只承載一個語意：建規則當下資料有沒有被刪。第三種值沒有意義，擋在 DB 層
    expect(() =>
      db.rawExec("INSERT INTO exclusion_rules (date_from, mode) VALUES ('2026-01-01', 'bogus')"),
    ).toThrow(/CHECK/)
  })

  it('upgrading from v25 marks every pre-existing rule as delete', () => {
    // v26 之前唯一建規則的路徑是 applyExclusion（先刪資料、再建規則），所以舊規則一律是 delete。
    // 走真的升級路徑：拿掉 v26 加的東西、退回 v25、塞一條舊規則，重開讓 v26 實際跑一次
    db.rawExec('DROP TABLE IF EXISTS exclusion_rule_kept')
    db.rawExec('ALTER TABLE exclusion_rules DROP COLUMN mode')
    db.rawExec('DELETE FROM schema_version WHERE version >= 26')
    db.rawExec("INSERT INTO exclusion_rules (date_from, date_to) VALUES ('2026-01-01', '2026-01-31')")
    db.close()
    db = new Database(path.join(tmpDir, 'test.db'))

    expect(db.getSchemaVersion()).toBeGreaterThanOrEqual(26)
    const rules = db.getExclusionRules()
    expect(rules).toHaveLength(1)
    expect(rules[0].mode).toBe('delete')
    expect(db.rawAll("SELECT name FROM sqlite_master WHERE type='table' AND name='exclusion_rule_kept'")).toHaveLength(1)
  })
})

describe('rule-only snapshot (exclusion_rule_kept)', () => {
  it('records every main session present when the rule is created — and only those', () => {
    seedSession('s-a1', 'proj-a', '/a', '2026-01-10T00:00:00.000Z', 2)
    seedSession('s-b1', 'proj-b', '/b', '2026-01-20T00:00:00.000Z', 2)
    db.indexSubagentSession({
      id: 's-a1/sub1', parentSessionId: 's-a1', agentType: 'Explore', filePath: '/tmp/sub1.jsonl',
      fileSize: 100, fileMtime: '2026-01-10T00:00:00.000Z', messageCount: 1,
      startedAt: '2026-01-10T00:00:00.000Z', endedAt: '2026-01-10T00:00:00.000Z',
    })
    seedSession('s-a1/sub1', 'proj-a', '/a', '2026-01-10T00:00:00.000Z', 1)

    const rule = db.addExclusionRule({ projectId: 'proj-a', dateFrom: null, dateTo: null })

    // 快照所有主 session、不只符合規則的：SQL 的 started_at 比對跟 indexer 的讀檔比對，
    // 會對 started_at 為 NULL 的 metadata parent 分岔
    expect([...db.getRuleIdsKeeping('s-a1')]).toEqual([rule.id])
    expect([...db.getRuleIdsKeeping('s-b1')]).toEqual([rule.id])
    expect(db.getRuleIdsKeeping('s-a1/sub1').size).toBe(0)

    // 建規則之後才出現的 session 不在保留範圍
    seedSession('s-a2', 'proj-a', '/a', '2026-02-01T00:00:00.000Z', 2)
    expect(db.getRuleIdsKeeping('s-a2').size).toBe(0)

    // delete 規則不需要快照：它在建立當下就刪掉了符合的 session
    db.applyExclusion({ projectId: 'proj-b', dateFrom: null, dateTo: null })
    expect([...db.getRuleIdsKeeping('s-b1')]).toEqual([rule.id])
  })

  it('removing a rule removes its snapshot', () => {
    seedSession('s-a1', 'proj-a', '/a', '2026-01-10T00:00:00.000Z', 2)
    const rule = db.addExclusionRule({ projectId: 'proj-a', dateFrom: null, dateTo: null })
    expect(db.getRuleIdsKeeping('s-a1').size).toBe(1)

    db.removeExclusionRule(rule.id)

    expect(db.getRuleIdsKeeping('s-a1').size).toBe(0)
    expect(db.rawAll<{ c: number }>('SELECT COUNT(*) AS c FROM exclusion_rule_kept')[0].c).toBe(0)
  })
})

describe('getStorageStats / getProjectBreakdown', () => {
  beforeEach(() => {
    seedSession('s-a1', 'proj-a', '/a', '2026-01-10T00:00:00.000Z', 3)
    seedSession('s-a2', 'proj-a', '/a', '2026-02-15T00:00:00.000Z', 4)
    seedSession('s-b1', 'proj-b', '/b', '2026-03-20T00:00:00.000Z', 2)
  })

  it('stats: counts and range', () => {
    const s = db.getStorageStats()
    expect(s.sessionCount).toBe(3)
    expect(s.messageCount).toBe(9)
    expect(s.projectCount).toBe(2)
    expect(s.earliestTimestamp).toBe('2026-01-10T00:00:00.000Z')
    expect(s.latestTimestamp).toBe('2026-03-20T00:00:00.000Z')
    expect(s.dbBytes).toBeGreaterThan(0)
  })

  it('breakdown: per-project counts, messages proportional', () => {
    const bd = db.getProjectBreakdown()
    expect(bd).toHaveLength(2)
    const a = bd.find(b => b.projectId === 'proj-a')!
    const b = bd.find(b => b.projectId === 'proj-b')!
    expect(a.sessionCount).toBe(2)
    expect(a.messageCount).toBe(7)
    expect(b.sessionCount).toBe(1)
    expect(b.messageCount).toBe(2)
    expect(a.estimatedBytes).toBeGreaterThan(b.estimatedBytes)
  })
})

describe('migration v17: clear legacy message_archive for known types only', () => {
  it('after migration, DB at current version has no legacy archive rows from baseline', () => {
    // 新建的 DB 走全部 migrations 到 v17，message_archive 應為空
    const rows = db.rawAll<{ c: number }>("SELECT COUNT(*) AS c FROM message_archive")
    expect(rows[0].c).toBe(0)
  })

  it('message_archive schema still exists (future parser fallback writes here)', () => {
    const tables = db.rawAll<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='message_archive'",
    )
    expect(tables).toHaveLength(1)
  })

  it('conditional DELETE preserves raw_json for types outside the v17 whitelist', () => {
    // 模擬舊 DB 狀態：seed known type 和未知 type 的 archive rows
    db.indexSession({
      sessionId: 'v17-known', projectId: 'pv17', projectDisplayName: '/v17',
      title: 't', messageCount: 1, filePath: '/tmp/v17k.jsonl', fileSize: 1,
      fileMtime: '2026-01-01T00:00:00.000Z', startedAt: null, endedAt: null,
      messages: [msg({ type: 'user', role: 'user', rawJson: '{"known":"should-be-cleared"}', sequence: 0 })],
    })
    db.indexSession({
      sessionId: 'v17-unknown', projectId: 'pv17', projectDisplayName: '/v17',
      title: 't', messageCount: 1, filePath: '/tmp/v17u.jsonl', fileSize: 1,
      fileMtime: '2026-01-01T00:00:00.000Z', startedAt: null, endedAt: null,
      messages: [msg({ type: 'future-reasoning-trace', role: null, rawJson: '{"unknown":"must-be-kept"}', sequence: 0 })],
    })

    // 手動 re-run v17 邏輯（migration 本身已在建構時 apply 到空 DB 上，re-run 驗語意）
    const KNOWN_AT_V17 = [
      'user', 'assistant', 'system',
      'queue-operation', 'last-prompt',
      'progress', 'attachment', 'file-history-snapshot', 'permission-mode',
      'custom-title', 'ai-title', 'agent-name', 'pr-link',
    ]
    const placeholders = KNOWN_AT_V17.map(() => '?').join(',')
    db.rawExec(
      `DELETE FROM message_archive WHERE message_id IN (SELECT id FROM messages WHERE type IN (${placeholders}))`,
      ...KNOWN_AT_V17,
    )

    const survivors = db.rawAll<{ type: string; raw_json: string }>(`
      SELECT m.type, ma.raw_json FROM message_archive ma
      JOIN messages m ON m.id = ma.message_id
      WHERE m.session_id LIKE 'v17-%'
    `)
    expect(survivors).toHaveLength(1)
    expect(survivors[0].type).toBe('future-reasoning-trace')
    expect(survivors[0].raw_json).toBe('{"unknown":"must-be-kept"}')
  })
})

describe('migration v19: tool_error_count column on messages', () => {
  it('messages table has tool_error_count column with NOT NULL DEFAULT 0', () => {
    const cols = db.rawAll<{ name: string; notnull: number; dflt_value: string | null }>(
      "PRAGMA table_info('messages')",
    )
    const target = cols.find(c => c.name === 'tool_error_count')
    expect(target).toBeDefined()
    expect(target!.notnull).toBe(1)
    expect(target!.dflt_value).toBe('0')
  })

  it('round-trip: insert message with toolErrorCount → getMessages returns same value', () => {
    db.indexSession({
      sessionId: 'v19-rt', projectId: 'pv19', projectDisplayName: '/v19',
      title: 't', messageCount: 1, filePath: '/tmp/v19rt.jsonl', fileSize: 1,
      fileMtime: '2026-05-18T00:00:00.000Z', startedAt: null, endedAt: null,
      messages: [msg({ type: 'user', role: 'user', sequence: 0, toolErrorCount: 3 })],
    })
    const got = db.getMessages('v19-rt')
    expect(got).toHaveLength(1)
    expect(got[0].toolErrorCount).toBe(3)
  })

  it('backward compat: insert without toolErrorCount → retrieved value is 0', () => {
    db.indexSession({
      sessionId: 'v19-bc', projectId: 'pv19', projectDisplayName: '/v19',
      title: 't', messageCount: 1, filePath: '/tmp/v19bc.jsonl', fileSize: 1,
      fileMtime: '2026-05-18T00:00:00.000Z', startedAt: null, endedAt: null,
      messages: [msg({ type: 'user', role: 'user', sequence: 0 })],
    })
    const got = db.getMessages('v19-bc')
    expect(got).toHaveLength(1)
    expect(got[0].toolErrorCount).toBe(0)
  })
})

describe('migration v20: session_stars table', () => {
  it('session_stars table exists', () => {
    const tables = db.rawAll<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='session_stars'",
    )
    expect(tables).toHaveLength(1)
  })

  it('setSessionStarred toggles starred state', () => {
    db.indexSession({
      sessionId: 'star-1', projectId: 'p-star', projectDisplayName: '/star',
      title: 't', messageCount: 1, filePath: '/tmp/star.jsonl', fileSize: 1,
      fileMtime: '2026-05-26T00:00:00.000Z', startedAt: '2026-05-26T00:00:00.000Z', endedAt: null,
      messages: [msg({ type: 'user', role: 'user', sequence: 0 })],
    })
    const before = db.getSessions('p-star')
    expect(before[0].starred).toBe(false)

    db.setSessionStarred('star-1', true)
    const after = db.getSessions('p-star')
    expect(after[0].starred).toBe(true)

    db.setSessionStarred('star-1', false)
    const reverted = db.getSessions('p-star')
    expect(reverted[0].starred).toBe(false)
  })

  it('setSessionStarred is idempotent (double star does not throw)', () => {
    db.indexSession({
      sessionId: 'star-idem', projectId: 'p-star', projectDisplayName: '/star',
      title: 't', messageCount: 1, filePath: '/tmp/star-idem.jsonl', fileSize: 1,
      fileMtime: '2026-05-26T00:00:00.000Z', startedAt: null, endedAt: null,
      messages: [msg({ type: 'user', role: 'user', sequence: 0 })],
    })
    db.setSessionStarred('star-idem', true)
    db.setSessionStarred('star-idem', true)
    const sessions = db.getSessions('p-star')
    const s = sessions.find(x => x.id === 'star-idem')
    expect(s?.starred).toBe(true)
  })

  it('setSessionStarred throws for nonexistent session', () => {
    expect(() => db.setSessionStarred('nonexistent-id', true)).toThrow('Session not found')
  })

  it('starred state survives reindex (delete + reinsert)', () => {
    db.indexSession({
      sessionId: 'star-reindex', projectId: 'p-star', projectDisplayName: '/star',
      title: 'v1', messageCount: 1, filePath: '/tmp/star-reindex.jsonl', fileSize: 1,
      fileMtime: '2026-05-26T00:00:00.000Z', startedAt: '2026-05-26T00:00:00.000Z', endedAt: null,
      messages: [msg({ type: 'user', role: 'user', sequence: 0 })],
    })
    db.setSessionStarred('star-reindex', true)

    db.indexSession({
      sessionId: 'star-reindex', projectId: 'p-star', projectDisplayName: '/star',
      title: 'v2', messageCount: 2, filePath: '/tmp/star-reindex.jsonl', fileSize: 2,
      fileMtime: '2026-05-26T01:00:00.000Z', startedAt: '2026-05-26T00:00:00.000Z', endedAt: null,
      messages: [
        msg({ type: 'user', role: 'user', sequence: 0 }),
        msg({ type: 'assistant', role: 'assistant', sequence: 1 }),
      ],
    })

    const sessions = db.getSessions('p-star')
    const s = sessions.find(x => x.id === 'star-reindex')
    expect(s?.title).toBe('v2')
    expect(s?.starred).toBe(true)
  })

  it('deleteSessionsBatch cleans up orphaned stars', () => {
    db.indexSession({
      sessionId: 'star-del', projectId: 'p-del', projectDisplayName: '/del',
      title: 't', messageCount: 1, filePath: '/tmp/star-del.jsonl', fileSize: 1,
      fileMtime: '2026-05-26T00:00:00.000Z', startedAt: '2026-05-26T00:00:00.000Z', endedAt: null,
      messages: [msg({ type: 'user', role: 'user', sequence: 0 })],
    })
    db.setSessionStarred('star-del', true)

    const rule = { projectId: 'p-del', dateFrom: null, dateTo: null }
    db.applyExclusion(rule)

    const rows = db.rawAll<{ session_id: string }>(
      "SELECT session_id FROM session_stars WHERE session_id = 'star-del'",
    )
    expect(rows).toHaveLength(0)
  })

  it('deleteSessionsBatch deletes the tasks of deleted sessions and keeps the others', () => {
    for (const [sessionId, projectId] of [['task-del', 'p-task-del'], ['task-keep', 'p-task-keep']]) {
      db.indexSession({
        sessionId, projectId, projectDisplayName: `/${projectId}`,
        title: 't', messageCount: 1, filePath: `/tmp/${sessionId}.jsonl`, fileSize: 1,
        fileMtime: '2026-05-26T00:00:00.000Z', startedAt: '2026-05-26T00:00:00.000Z', endedAt: null,
        messages: [msg({ type: 'user', role: 'user', sequence: 0 })],
      })
      for (const taskId of ['1', '2']) {
        db.indexSessionTask({
          sessionId, taskId, subject: `${sessionId} ${taskId}`, description: null, activeForm: null,
          status: 'pending', blocks: [], blockedBy: [],
          filePath: `/tmp/tasks/${sessionId}/${taskId}.json`, fileSize: 1, fileMtime: '2026-05-26T00:00:00.000Z',
        })
      }
    }

    db.applyExclusion({ projectId: 'p-task-del', dateFrom: null, dateTo: null })

    const rows = db.rawAll<{ session_id: string; task_id: string }>(
      'SELECT session_id, task_id FROM session_tasks ORDER BY session_id, task_id',
    )
    expect(rows).toEqual([
      { session_id: 'task-keep', task_id: '1' },
      { session_id: 'task-keep', task_id: '2' },
    ])
  })
})

describe('database maintenance (stats + compact)', () => {
  it('getDatabaseMaintenanceStats returns current DB metrics', () => {
    const stats = db.getDatabaseMaintenanceStats()
    expect(stats.dbBytes).toBeGreaterThan(0)
    expect(stats.pageSize).toBeGreaterThan(0)
    expect(stats.freelistPages).toBeGreaterThanOrEqual(0)
    expect(stats.reclaimableBytes).toBe(stats.freelistPages * stats.pageSize)
  })

  it('compactDatabase returns non-negative releasedBytes shape', () => {
    const result = db.compactDatabase()
    expect(typeof result.bytesBefore).toBe('number')
    expect(typeof result.bytesAfter).toBe('number')
    expect(result.releasedBytes).toBeGreaterThanOrEqual(0)
    // releasedBytes 永遠 = max(0, before - after)；WAL 模式下 VACUUM 可能讓總量略增
    // （free pages 回寫主檔 + WAL truncate），此時 releasedBytes 應為 0 而非負數
    expect(result.releasedBytes).toBe(Math.max(0, result.bytesBefore - result.bytesAfter))
  })

  it('compactDatabase after applyExclusion releases space', () => {
    // applyExclusion 已有自帶 VACUUM，但驗證 compact 顯式呼叫仍能運作
    db.indexSession({
      sessionId: 'c-seed', projectId: 'p-c', projectDisplayName: '/c',
      title: 't', messageCount: 5, filePath: '/tmp/c.jsonl', fileSize: 1,
      fileMtime: '2026-01-01T00:00:00.000Z', startedAt: '2026-01-01T00:00:00.000Z', endedAt: null,
      messages: Array.from({ length: 5 }, (_, i) => msg({
        type: 'user', role: 'user', contentText: 'x'.repeat(1000), sequence: i,
      })),
    })
    const result = db.compactDatabase()
    expect(result.releasedBytes).toBeGreaterThanOrEqual(0)
  })
})

describe('migration v21: image/attribution/system_subtype/api_error columns', () => {
  it('schema version is at least 21', () => {
    expect(db.getSchemaVersion()).toBeGreaterThanOrEqual(21)
  })

  it('new columns exist on messages table', () => {
    const cols = db.rawAll<{ name: string }>("PRAGMA table_info(messages)")
    const names = cols.map(c => c.name)
    expect(names).toContain('has_image')
    expect(names).toContain('attribution_skill')
    expect(names).toContain('attribution_plugin')
    expect(names).toContain('attribution_mcp_server')
    expect(names).toContain('attribution_mcp_tool')
    expect(names).toContain('attribution_agent')
    expect(names).toContain('system_subtype')
    expect(names).toContain('api_error_status')
  })

  it('stores and retrieves hasImage', () => {
    db.upsertProject('p1', 'Project')
    db.indexSession({
      sessionId: 'img-sess', projectId: 'p1', projectDisplayName: 'Project',
      title: 'Image test', messageCount: 1, filePath: '/tmp/i.jsonl', fileSize: 1,
      fileMtime: '2026-06-07T00:00:00Z', startedAt: '2026-06-07T00:00:00Z', endedAt: null,
      messages: [msg({ type: 'user', sequence: 0, hasImage: true })],
    })
    const msgs = db.getMessages('img-sess')
    expect(msgs[0].hasImage).toBe(true)
  })

  it('stores and retrieves attribution fields', () => {
    db.upsertProject('p1', 'Project')
    db.indexSession({
      sessionId: 'attr-sess', projectId: 'p1', projectDisplayName: 'Project',
      title: 'Attribution test', messageCount: 1, filePath: '/tmp/a.jsonl', fileSize: 1,
      fileMtime: '2026-06-07T00:00:00Z', startedAt: '2026-06-07T00:00:00Z', endedAt: null,
      messages: [msg({
        type: 'assistant', sequence: 0,
        attributionSkill: 'save-t',
        attributionMcpServer: 'context7',
        attributionMcpTool: 'query-docs',
      })],
    })
    const msgs = db.getMessages('attr-sess')
    expect(msgs[0].attributionSkill).toBe('save-t')
    expect(msgs[0].attributionPlugin).toBeNull()
    expect(msgs[0].attributionMcpServer).toBe('context7')
    expect(msgs[0].attributionMcpTool).toBe('query-docs')
    expect(msgs[0].attributionAgent).toBeNull()
  })

  it('stores and retrieves systemSubtype and apiErrorStatus', () => {
    db.upsertProject('p1', 'Project')
    db.indexSession({
      sessionId: 'err-sess', projectId: 'p1', projectDisplayName: 'Project',
      title: 'Error test', messageCount: 1, filePath: '/tmp/e.jsonl', fileSize: 1,
      fileMtime: '2026-06-07T00:00:00Z', startedAt: '2026-06-07T00:00:00Z', endedAt: null,
      messages: [msg({
        type: 'system', sequence: 0,
        systemSubtype: 'api_error',
        apiErrorStatus: 529,
      })],
    })
    const msgs = db.getMessages('err-sess')
    expect(msgs[0].systemSubtype).toBe('api_error')
    expect(msgs[0].apiErrorStatus).toBe(529)
  })
})

describe('migration v22: parent_uuid/is_compact_summary/is_sidechain/is_abandoned_branch + message_archive.version', () => {
  it('schema version is at least 22', () => {
    expect(db.getSchemaVersion()).toBeGreaterThanOrEqual(22)
  })

  it('new columns exist on messages and message_archive tables', () => {
    const msgCols = db.rawAll<{ name: string }>("PRAGMA table_info(messages)").map(c => c.name)
    expect(msgCols).toContain('parent_uuid')
    expect(msgCols).toContain('is_compact_summary')
    expect(msgCols).toContain('is_sidechain')
    expect(msgCols).toContain('is_abandoned_branch')

    const archiveCols = db.rawAll<{ name: string }>("PRAGMA table_info(message_archive)").map(c => c.name)
    expect(archiveCols).toContain('version')
  })

  it('stores and retrieves parentUuid/isCompactSummary/isSidechain/isAbandonedBranch', () => {
    db.upsertProject('p1', 'Project')
    db.indexSession({
      sessionId: 'fork-sess', projectId: 'p1', projectDisplayName: 'Project',
      title: 'Fork test', messageCount: 2, filePath: '/tmp/f.jsonl', fileSize: 1,
      fileMtime: '2026-07-07T00:00:00Z', startedAt: '2026-07-07T00:00:00Z', endedAt: null,
      messages: [
        msg({ type: 'user', sequence: 0, uuid: 'root', contentText: 'root msg' }),
        msg({
          type: 'user', sequence: 1, uuid: 'dead-end', parentUuid: 'root',
          contentText: 'abandoned', isAbandonedBranch: true,
        }),
        msg({
          type: 'user', sequence: 2, uuid: 'compact-1', parentUuid: 'root',
          contentText: 'compact summary', isCompactSummary: true,
        }),
        msg({
          type: 'user', sequence: 3, uuid: 'sub-1', parentUuid: 'root',
          contentText: 'subagent line', isSidechain: true,
        }),
      ],
    })
    const msgs = db.getMessages('fork-sess')
    const byContent = new Map(msgs.map(m => [m.contentText, m]))
    expect(byContent.get('abandoned')?.parentUuid).toBe('root')
    expect(byContent.get('abandoned')?.isAbandonedBranch).toBe(true)
    expect(byContent.get('compact summary')?.isCompactSummary).toBe(true)
    expect(byContent.get('subagent line')?.isSidechain).toBe(true)
    expect(byContent.get('root msg')?.parentUuid).toBeNull()
    expect(byContent.get('root msg')?.isAbandonedBranch).toBe(false)
  })

  it('stores version alongside archived raw_json for unknown-type entries', () => {
    db.upsertProject('p1', 'Project')
    db.indexSession({
      sessionId: 'archive-sess', projectId: 'p1', projectDisplayName: 'Project',
      title: 'Archive version test', messageCount: 1, filePath: '/tmp/g.jsonl', fileSize: 1,
      fileMtime: '2026-07-07T00:00:00Z', startedAt: '2026-07-07T00:00:00Z', endedAt: null,
      messages: [
        msg({
          type: 'mode', sequence: 0, rawJson: '{"type":"mode"}', version: '2.1.196',
        }),
      ],
    })
    const rows = db.rawAll<{ version: string | null; raw_json: string }>(
      "SELECT ma.version AS version, ma.raw_json AS raw_json FROM message_archive ma JOIN messages m ON m.id = ma.message_id WHERE m.session_id = 'archive-sess'",
    )
    expect(rows).toHaveLength(1)
    expect(rows[0].version).toBe('2.1.196')
    expect(rows[0].raw_json).toBe('{"type":"mode"}')
  })

  it('parent_uuid index exists for efficient parent-child lookups', () => {
    const indexes = db.rawAll<{ name: string }>("PRAGMA index_list(messages)").map(i => i.name)
    expect(indexes).toContain('idx_messages_parent_uuid')
  })
})

describe('migration v24: backfill has_remote_control from existing bridge-session messages', () => {
  /** 建立一個含 n 筆 bridge-session 訊息的 session，並強制把旗標打回 0（模擬 v23 之前索引的舊資料） */
  function seedStaleSession(sessionId: string, opts: { bridge: boolean; archived: boolean }): void {
    db.upsertProject('p24', 'Project 24')
    db.indexSession({
      sessionId, projectId: 'p24', projectDisplayName: 'Project 24',
      title: 'v24 seed', messageCount: 2, filePath: `/tmp/${sessionId}.jsonl`, fileSize: 1,
      fileMtime: '2026-05-20T00:00:00Z', startedAt: '2026-05-20T00:00:00Z', endedAt: '2026-05-20T01:00:00Z',
      messages: [
        msg({ type: 'user', role: 'user', contentText: 'hello', sequence: 0 }),
        ...(opts.bridge ? [msg({ type: 'bridge-session', sequence: 1 })] : []),
      ],
    })
    // indexSession 會依訊息推導旗標，這裡打回 0 以重現「欄位停在 DEFAULT 0」的舊 DB 狀態
    db.rawExec('UPDATE sessions SET has_remote_control = 0 WHERE id = ?', sessionId)
    if (opts.archived) {
      db.rawExec('UPDATE sessions SET archived = 1 WHERE id = ?', sessionId)
    }
  }

  function flagOf(sessionId: string): number {
    return db.rawAll<{ has_remote_control: number }>(
      'SELECT has_remote_control FROM sessions WHERE id = ?', sessionId,
    )[0].has_remote_control
  }

  function archivedOf(sessionId: string): number {
    return db.rawAll<{ archived: number }>(
      'SELECT archived FROM sessions WHERE id = ?', sessionId,
    )[0].archived
  }

  it('schema version is at least 24', () => {
    expect(db.getSchemaVersion()).toBeGreaterThanOrEqual(24)
  })

  it('captures bridgeSessionId from bridge-session entries into the session row', () => {
    db.indexSession({
      sessionId: 'bridge-capture', projectId: 'proj-1', projectDisplayName: '/test',
      title: null, messageCount: 2, filePath: '/tmp/bridge.jsonl', fileSize: 0,
      fileMtime: '2026-08-14T00:00:00.000Z', startedAt: null, endedAt: null,
      messages: [
        msg({ type: 'user', role: 'user', contentText: 'hi', sequence: 0 }),
        msg({ type: 'bridge-session', sequence: 1, bridgeSessionId: 'cse_01EGNHv8EmxwAyZtUQUMD7uy' }),
      ],
    })

    const found = db.getSessions('proj-1').find(s => s.id === 'bridge-capture')
    expect(found?.bridgeSessionId).toBe('cse_01EGNHv8EmxwAyZtUQUMD7uy')
    expect(found?.hasRemoteControl).toBe(true)
  })

  it('takes the first non-empty bridgeSessionId when several entries carry it', () => {
    // 同一 session 的每個 bridge-session entry 帶的是同一個值；真實檔案裡這個 type
    // 會出現多次（實測單一 session 6 筆），收斂成一個即可
    db.indexSession({
      sessionId: 'bridge-multi', projectId: 'proj-1', projectDisplayName: '/test',
      title: null, messageCount: 3, filePath: '/tmp/multi.jsonl', fileSize: 0,
      fileMtime: '2026-08-14T00:00:00.000Z', startedAt: null, endedAt: null,
      messages: [
        msg({ type: 'bridge-session', sequence: 0, bridgeSessionId: null }),
        msg({ type: 'bridge-session', sequence: 1, bridgeSessionId: 'cse_01EGNHv8EmxwAyZtUQUMD7uy' }),
        msg({ type: 'bridge-session', sequence: 2, bridgeSessionId: 'cse_01EGNHv8EmxwAyZtUQUMD7uy' }),
      ],
    })

    expect(db.getSessions('proj-1').find(s => s.id === 'bridge-multi')?.bridgeSessionId)
      .toBe('cse_01EGNHv8EmxwAyZtUQUMD7uy')
  })

  it('leaves bridgeSessionId null when the entries carry none (the historical case)', () => {
    // 絕大多數既有 session 屬於這類：有 bridge-session 標記但沒有 id，
    // 因為當初沒抽出來存，而原始 JSONL 已被 30 天清理刪除
    db.indexSession({
      sessionId: 'bridge-legacy', projectId: 'proj-1', projectDisplayName: '/test',
      title: null, messageCount: 1, filePath: '/tmp/legacy.jsonl', fileSize: 0,
      fileMtime: '2026-08-14T00:00:00.000Z', startedAt: null, endedAt: null,
      messages: [msg({ type: 'bridge-session', sequence: 0, bridgeSessionId: null })],
    })

    const found = db.getSessions('proj-1').find(s => s.id === 'bridge-legacy')
    expect(found?.bridgeSessionId).toBeNull()
    expect(found?.hasRemoteControl).toBe(true)
  })

  it('backfills archived sessions that hold bridge-session messages', () => {
    // 這是本 migration 的核心：archived session 的原始 JSONL 多半已被 CC 的 30 天清理刪除，
    // 走 re-index 在物理上不可能，只能從 DB 內既存的訊息回填
    seedStaleSession('v24-archived', { bridge: true, archived: true })
    expect(flagOf('v24-archived')).toBe(0)

    db.rawExec(BACKFILL_HAS_REMOTE_CONTROL_SQL)

    expect(flagOf('v24-archived')).toBe(1)
    // 封存狀態本身不能被 backfill 動到
    expect(archivedOf('v24-archived')).toBe(1)
  })

  it('backfills non-archived sessions too', () => {
    seedStaleSession('v24-active', { bridge: true, archived: false })

    db.rawExec(BACKFILL_HAS_REMOTE_CONTROL_SQL)

    expect(flagOf('v24-active')).toBe(1)
  })

  it('leaves sessions without bridge-session messages untouched', () => {
    seedStaleSession('v24-no-bridge', { bridge: false, archived: true })

    db.rawExec(BACKFILL_HAS_REMOTE_CONTROL_SQL)

    expect(flagOf('v24-no-bridge')).toBe(0)
  })

  it('is idempotent — a second run leaves the flag at 1', () => {
    seedStaleSession('v24-idem', { bridge: true, archived: true })

    db.rawExec(BACKFILL_HAS_REMOTE_CONTROL_SQL)
    db.rawExec(BACKFILL_HAS_REMOTE_CONTROL_SQL)

    expect(flagOf('v24-idem')).toBe(1)
  })

  it('does not touch sessions already flagged as 1', () => {
    db.upsertProject('p24', 'Project 24')
    db.indexSession({
      sessionId: 'v24-already', projectId: 'p24', projectDisplayName: 'Project 24',
      title: 'already flagged', messageCount: 1, filePath: '/tmp/v24-already.jsonl', fileSize: 1,
      fileMtime: '2026-08-14T00:00:00Z', startedAt: '2026-08-14T00:00:00Z', endedAt: null,
      messages: [msg({ type: 'bridge-session', sequence: 0 })],
    })
    expect(flagOf('v24-already')).toBe(1)

    db.rawExec(BACKFILL_HAS_REMOTE_CONTROL_SQL)

    expect(flagOf('v24-already')).toBe(1)
  })
})

describe('migration v27: strip payloads the UI cannot display from message_content', () => {
  const SIGNATURE = 'EosnCkYI'.repeat(400)
  const BASE64 = 'iVBORw0KGgo'.repeat(500)

  const thinkingRow = JSON.stringify([
    { type: 'thinking', thinking: 'check the schema first', signature: SIGNATURE },
    { type: 'text', text: 'done' },
  ])
  const omittedThinkingRow = JSON.stringify([{ type: 'thinking', thinking: '', signature: SIGNATURE }])
  // v1.16.0 之前索引、原檔已被清掉的 session：頂層圖片的 base64 還在
  const legacyImageRow = JSON.stringify([
    { type: 'text', text: 'look at this' },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: BASE64 } },
  ])
  const nestedImageRow = JSON.stringify([
    {
      type: 'tool_result',
      tool_use_id: 't1',
      content: [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: BASE64 } }],
    },
  ])
  const pdfRow = JSON.stringify([
    { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: BASE64 } },
  ])
  const plainRow = JSON.stringify([{ type: 'text', text: 'nothing to strip here' }])
  const stringContentRow = JSON.stringify('plain string content')
  const brokenRow = '{not json'
  // 以下刻意用非標準空白寫：列只要被重新序列化，空白就會被正規化，「沒改寫」與「改寫成一樣的內容」才分得出來
  const looseAlreadyStrippedRow = '[{"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": "[base64-stripped]"}}]'
  const looseEmptySignatureRow = '[{"type": "thinking", "thinking": "", "signature": ""}]'
  const looseLookAlikeRow = '[{"type": "tool_use", "id": "t1", "name": "Write", "input": {"type": "function", "signature": "f(x)", "data": "not binary"}}]'
  // tool_use 的 input 是工具參數，UI 原樣顯示；形狀像 base64 source 或 thinking block 也不能動
  const looseToolInputRow = '[{"type": "tool_use", "id": "t2", "name": "mcp__files__upload", "input": {"file": {"type": "base64", "data": "SGVsbG8="}, "step": {"type": "thinking", "signature": "user-provided"}}}]'
  // 不認得的 block 照寬容模式原樣保留
  const looseUnknownBlockRow = '[{"type": "future_audio", "source": {"type": "base64", "media_type": "audio/wav", "data": "UklGRiQAAABXQVZF"}}]'

  const rows = [
    thinkingRow, omittedThinkingRow, legacyImageRow, nestedImageRow, pdfRow, plainRow, stringContentRow, brokenRow,
    looseAlreadyStrippedRow, looseEmptySignatureRow, looseLookAlikeRow, looseToolInputRow, looseUnknownBlockRow,
  ]

  /** 以 v27 之前的形狀寫進 DB（indexSession 原樣存 contentJson、不經 parser），再退回 v26 重開，讓 v27 真的跑一次 */
  function seedAndUpgradeFromV26(seedRows: Array<string | null> = rows): void {
    db.indexSession({
      sessionId: 'v27-seed', projectId: 'p27', projectDisplayName: 'Project 27',
      title: 'v27 seed', messageCount: seedRows.length, filePath: '/tmp/v27-seed.jsonl', fileSize: 1,
      fileMtime: '2026-03-10T00:00:00Z', startedAt: '2026-03-10T00:00:00Z', endedAt: '2026-03-10T01:00:00Z',
      messages: seedRows.map((contentJson, i) =>
        msg({ type: 'assistant', role: 'assistant', contentText: `text ${i}`, contentJson, sequence: i })),
    })
    db.rawExec('DELETE FROM schema_version WHERE version >= 27')
    db.close()
    db = new Database(path.join(tmpDir, 'test.db'))
  }

  function storedRows(): Array<{ content_text: string | null; content_json: string | null }> {
    return db.rawAll(
      `SELECT m.content_text, mc.content_json FROM messages m
       LEFT JOIN message_content mc ON mc.message_id = m.id
       WHERE m.session_id = 'v27-seed' ORDER BY m.sequence`,
    )
  }

  it('schema version is at least 27', () => {
    expect(db.getSchemaVersion()).toBeGreaterThanOrEqual(27)
  })

  it('replaces thinking signatures with a marker and keeps the thinking text', () => {
    seedAndUpgradeFromV26()
    const stored = storedRows()
    expect(JSON.parse(stored[0].content_json!)).toEqual([
      { type: 'thinking', thinking: 'check the schema first', signature: '[signature-stripped]' },
      { type: 'text', text: 'done' },
    ])
    // omitted thinking 的 signature 仍是非空字串，UI 照樣能說明「這段思考被 API 省略」
    expect(JSON.parse(stored[1].content_json!)).toEqual([
      { type: 'thinking', thinking: '', signature: '[signature-stripped]' },
    ])
  })

  it('strips base64 from top-level images, images inside tool results, and PDFs', () => {
    seedAndUpgradeFromV26()
    const stored = storedRows()
    expect(JSON.parse(stored[2].content_json!)[1].source).toEqual(
      { type: 'base64', media_type: 'image/png', data: '[base64-stripped]' },
    )
    expect(JSON.parse(stored[3].content_json!)[0].content[0].source).toEqual(
      { type: 'base64', media_type: 'image/jpeg', data: '[base64-stripped]' },
    )
    expect(JSON.parse(stored[4].content_json!)[0].source).toEqual(
      { type: 'base64', media_type: 'application/pdf', data: '[base64-stripped]' },
    )
  })

  it('leaves rows without such payloads byte-identical, including ones it cannot parse', () => {
    seedAndUpgradeFromV26()
    const stored = storedRows()
    expect(stored[5].content_json).toBe(plainRow)
    expect(stored[6].content_json).toBe(stringContentRow)
    expect(stored[7].content_json).toBe(brokenRow)
    expect(stored[8].content_json).toBe(looseAlreadyStrippedRow)
    expect(stored[9].content_json).toBe(looseEmptySignatureRow)
    expect(stored[10].content_json).toBe(looseLookAlikeRow)
  })

  it('leaves tool inputs and unknown block types alone even when they look like payloads', () => {
    seedAndUpgradeFromV26()
    const stored = storedRows()
    expect(stored[11].content_json).toBe(looseToolInputRow)
    expect(stored[12].content_json).toBe(looseUnknownBlockRow)
  })

  it('survives a deeply nested row — one bad row must not make every launch fail', () => {
    // JSON.parse 撐得住的深度，帶 replacer 的 JSON.stringify 約一萬層就 RangeError；
    // migration 一拋錯就回滾，版本號不前進，下次啟動撞上同一列——app 從此開不起來
    const deep = '{"a":'.repeat(20_000) + '1' + '}'.repeat(20_000)
    const deepRow = `[{"type":"thinking","thinking":"deep","signature":"${SIGNATURE}"},{"type":"tool_use","id":"t3","name":"X","input":${deep}}]`
    seedAndUpgradeFromV26([deepRow])
    expect(db.getSchemaVersion()).toBeGreaterThanOrEqual(27)
    expect(storedRows()[0].content_json).toBe(deepRow.replace(SIGNATURE, '[signature-stripped]'))
  })

  it('keeps a row it cannot re-serialize as it is, and still finishes', () => {
    // 物件帶整數 key 時 JSON.stringify 走遞迴路徑，不帶 replacer 也是五千層就 RangeError。
    // 這種列只能原樣留著，但不能讓它擋住整個 migration
    const deep = '{"0":0,"a":'.repeat(20_000) + '1' + '}'.repeat(20_000)
    const deepRow = `[{"type":"thinking","thinking":"deep","signature":"${SIGNATURE}"},{"type":"tool_use","id":"t4","name":"X","input":${deep}}]`
    seedAndUpgradeFromV26([deepRow])
    expect(db.getSchemaVersion()).toBeGreaterThanOrEqual(27)
    expect(storedRows()[0].content_json).toBe(deepRow)
  })

  it('touches only message_content — every row survives and content_text is unchanged', () => {
    seedAndUpgradeFromV26()
    const stored = storedRows()
    expect(stored).toHaveLength(rows.length)
    expect(stored.every(r => r.content_json !== null)).toBe(true)
    expect(stored.map(r => r.content_text)).toEqual(rows.map((_, i) => `text ${i}`))
  })
})

describe('migration v28: remove request-replay records (Claude Code 2.1.300) that older parsers indexed as messages', () => {
  const BLOB_ONLY = 'zqxvblobonly'

  /** 舊 parser 寫進來的樣子：三種都不在白名單，raw_json 進 message_archive；blob 帶 message，另有 content_text / content_json */
  function replayRows(start: number): MessageInput[] {
    return [
      msg({ type: 'api-request-shape', rawJson: '{"type":"api-request-shape"}', sequence: start }),
      msg({ type: 'api-request', rawJson: '{"type":"api-request"}', timestamp: '2026-10-14T09:01:00.000Z', sequence: start + 1 }),
      msg({
        type: 'api-request-blob', role: 'assistant', contentText: `${BLOB_ONLY} running the tests`,
        contentJson: JSON.stringify([{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'pnpm test' } }]),
        hasToolUse: true, toolNames: ['Bash'], rawJson: '{"type":"api-request-blob"}', sequence: start + 2,
      }),
    ]
  }

  function seedCleanSession(): void {
    db.indexSession({
      sessionId: 'v28-clean', projectId: 'p28', projectDisplayName: 'Project 28',
      title: 'v28 clean', messageCount: 2, filePath: '/tmp/v28-clean.jsonl', fileSize: 1,
      fileMtime: '2026-09-01T00:00:00.000Z', startedAt: null, endedAt: null, toolsUsed: 'Read:1',
      messages: [
        msg({ type: 'user', role: 'user', contentText: 'an older session', sequence: 0 }),
        // 別的未知類型照寬容模式保留 raw_json，v28 不能動到它
        msg({ type: 'future-reasoning-trace', rawJson: '{"type":"future-reasoning-trace"}', sequence: 1 }),
      ],
    })
  }

  function seedPollutedSessions(): void {
    db.indexSession({
      sessionId: 'v28-main', projectId: 'p28', projectDisplayName: 'Project 28',
      title: 'v28 main', messageCount: 5, filePath: '/tmp/v28-main.jsonl', fileSize: 1,
      fileMtime: '2026-10-14T10:00:00.000Z', startedAt: '2026-10-14T09:00:00.000Z', endedAt: '2026-10-14T09:05:00.000Z',
      toolsUsed: 'Bash:2',
      messages: [
        msg({ type: 'user', role: 'user', contentText: 'run the tests please', sequence: 0 }),
        ...replayRows(1),
        msg({
          type: 'assistant', role: 'assistant', contentText: 'running the tests',
          contentJson: JSON.stringify([{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'pnpm test' } }]),
          hasToolUse: true, toolNames: ['Bash'], sequence: 4,
        }),
      ],
    })
    // subagent 在 sessions 與 subagent_sessions 各有一列，兩邊都記著 message_count
    db.indexSubagentSession({
      id: 'agent-v28', parentSessionId: 'v28-main', agentType: 'general-purpose',
      filePath: '/tmp/v28-main/subagents/agent-v28.jsonl', fileSize: 1, fileMtime: '2026-10-14T10:01:00.000Z',
      messageCount: 4, startedAt: null, endedAt: null,
    })
    db.indexSession({
      sessionId: 'agent-v28', projectId: 'p28', projectDisplayName: 'Project 28',
      title: 'subagent task', messageCount: 4, filePath: '/tmp/v28-main/subagents/agent-v28.jsonl', fileSize: 1,
      fileMtime: '2026-10-14T10:01:00.000Z', startedAt: null, endedAt: null,
      messages: [msg({ type: 'user', role: 'user', contentText: 'subagent task', sequence: 0 }), ...replayRows(1)],
    })
  }

  function upgradeFromV27(): void {
    db.rawExec('DELETE FROM schema_version WHERE version >= 28')
    db.close()
    db = new Database(path.join(tmpDir, 'test.db'))
  }

  const typesOf = (sessionId: string): string[] =>
    db.rawAll<{ type: string }>('SELECT type FROM messages WHERE session_id = ? ORDER BY sequence', sessionId).map(r => r.type)

  it('schema version is at least 28', () => {
    expect(db.getSchemaVersion()).toBeGreaterThanOrEqual(28)
  })

  it('removes the three record types from main sessions and subagents, keeping every other row', () => {
    seedCleanSession()
    seedPollutedSessions()
    upgradeFromV27()
    expect(typesOf('v28-main')).toEqual(['user', 'assistant'])
    expect(typesOf('agent-v28')).toEqual(['user'])
    expect(typesOf('v28-clean')).toEqual(['user', 'future-reasoning-trace'])
  })

  it('leaves no orphaned content or archive rows, and keeps the archive rows of other unknown types', () => {
    seedCleanSession()
    seedPollutedSessions()
    upgradeFromV27()
    expect(db.rawAll<{ c: number }>('SELECT COUNT(*) AS c FROM message_content WHERE message_id NOT IN (SELECT id FROM messages)')[0].c).toBe(0)
    expect(db.rawAll<{ c: number }>('SELECT COUNT(*) AS c FROM message_archive WHERE message_id NOT IN (SELECT id FROM messages)')[0].c).toBe(0)
    expect(db.rawAll<{ raw_json: string }>('SELECT raw_json FROM message_archive').map(r => r.raw_json))
      .toEqual(['{"type":"future-reasoning-trace"}'])
  })

  it('removes the copies from full-text search; the original message is still found', () => {
    seedPollutedSessions()
    const matches = (term: string): number =>
      db.rawAll<{ c: number }>('SELECT COUNT(*) AS c FROM messages_fts WHERE messages_fts MATCH ?', term)[0].c
    expect(matches(BLOB_ONLY)).toBe(2)
    upgradeFromV27()
    expect(matches(BLOB_ONLY)).toBe(0)
    expect(matches('running')).toBe(1)
  })

  it('recounts message_count and clears file_mtime of the affected sessions and subagents, so the next index rebuilds them', () => {
    seedPollutedSessions()
    upgradeFromV27()
    const sessions = db.rawAll<{ id: string; message_count: number; file_mtime: string | null }>(
      "SELECT id, message_count, file_mtime FROM sessions WHERE id IN ('v28-main', 'agent-v28') ORDER BY id",
    )
    expect(sessions).toEqual([
      { id: 'agent-v28', message_count: 1, file_mtime: null },
      { id: 'v28-main', message_count: 2, file_mtime: null },
    ])
    expect(db.rawAll('SELECT message_count, file_mtime FROM subagent_sessions WHERE id = ?', 'agent-v28'))
      .toEqual([{ message_count: 1, file_mtime: null }])
  })

  it('does not touch sessions without request-replay rows', () => {
    seedCleanSession()
    seedPollutedSessions()
    upgradeFromV27()
    expect(db.rawAll('SELECT message_count, file_mtime, tools_used FROM sessions WHERE id = ?', 'v28-clean'))
      .toEqual([{ message_count: 2, file_mtime: '2026-09-01T00:00:00.000Z', tools_used: 'Read:1' }])
  })

  it('is a no-op on a database without request-replay rows', () => {
    seedCleanSession()
    const before = db.rawAll('SELECT id, message_count, file_mtime, tools_used FROM sessions')
    upgradeFromV27()
    expect(db.getSchemaVersion()).toBeGreaterThanOrEqual(28)
    expect(db.rawAll('SELECT id, message_count, file_mtime, tools_used FROM sessions')).toEqual(before)
    expect(typesOf('v28-clean')).toEqual(['user', 'future-reasoning-trace'])
  })
})

describe('migration v29: uuid index also carries session_id, so the cross-session dedup lookup never reads the table', () => {
  const indexColumns = (name: string): string[] =>
    db.rawAll<{ name: string }>(`SELECT name FROM pragma_index_info('${name}') ORDER BY seqno`).map(r => r.name)

  /** messages 上第一欄是 uuid 的索引，名稱與欄位 */
  const uuidLeadingIndexes = (): Array<{ name: string; columns: string[] }> =>
    db.rawAll<{ name: string }>("SELECT name FROM pragma_index_list('messages') ORDER BY name")
      .map(r => ({ name: r.name, columns: indexColumns(r.name) }))
      .filter(i => i.columns[0] === 'uuid')

  function seedTwoSessions(): void {
    db.indexSession({
      sessionId: 'v29-old', projectId: 'p29', projectDisplayName: 'Project 29',
      title: 'v29 old', messageCount: 2, filePath: '/tmp/v29-old.jsonl', fileSize: 1,
      fileMtime: '2026-12-01T00:00:00.000Z', startedAt: null, endedAt: null,
      messages: [
        msg({ type: 'user', role: 'user', uuid: 'u-shared', contentText: 'first', sequence: 0 }),
        msg({ type: 'assistant', role: 'assistant', uuid: 'u-old-only', contentText: 'second', sequence: 1 }),
      ],
    })
    db.indexSession({
      sessionId: 'v29-new', projectId: 'p29', projectDisplayName: 'Project 29',
      title: 'v29 new', messageCount: 2, filePath: '/tmp/v29-new.jsonl', fileSize: 1,
      fileMtime: '2026-12-02T00:00:00.000Z', startedAt: null, endedAt: null,
      messages: [
        msg({ type: 'user', role: 'user', uuid: 'u-shared', contentText: 'first', sequence: 0 }),
        msg({ type: 'assistant', role: 'assistant', uuid: 'u-new-only', contentText: 'third', sequence: 1 }),
      ],
    })
  }

  /** 把 DB 放回 v28 的樣子（v10 建的單欄 uuid 索引）再重開，讓 v29 真的跑一次 */
  function downgradeToV28AndReopen(): void {
    db.rawExec('DROP INDEX idx_messages_uuid')
    db.rawExec('CREATE INDEX idx_messages_uuid ON messages(uuid)')
    db.rawExec('DELETE FROM schema_version WHERE version >= 29')
    db.close()
    db = new Database(path.join(tmpDir, 'test.db'))
  }

  it('schema version is at least 29', () => {
    expect(db.getSchemaVersion()).toBeGreaterThanOrEqual(29)
  })

  it('a new database has exactly one uuid index, on (uuid, session_id)', () => {
    expect(uuidLeadingIndexes()).toEqual([{ name: 'idx_messages_uuid', columns: ['uuid', 'session_id'] }])
  })

  it('upgrading from v28 replaces the single-column index instead of adding a second one', () => {
    downgradeToV28AndReopen()
    expect(db.getSchemaVersion()).toBeGreaterThanOrEqual(29)
    expect(uuidLeadingIndexes()).toEqual([{ name: 'idx_messages_uuid', columns: ['uuid', 'session_id'] }])
  })

  it('upgrading keeps every message and does not force a reindex', () => {
    seedTwoSessions()
    const before = db.rawAll('SELECT id, session_id, uuid, sequence FROM messages ORDER BY id')
    const mtimes = db.rawAll('SELECT id, file_mtime FROM sessions ORDER BY id')
    downgradeToV28AndReopen()
    expect(db.rawAll('SELECT id, session_id, uuid, sequence FROM messages ORDER BY id')).toEqual(before)
    expect(db.rawAll('SELECT id, file_mtime FROM sessions ORDER BY id')).toEqual(mtimes)
  })

  it('the dedup lookup is answered from the index alone', () => {
    const plan = db.rawAll<{ detail: string }>(`EXPLAIN QUERY PLAN ${existingUuidsSql(3)}`, 'x', 'a', 'b', 'c')
      .map(r => r.detail)
    expect(plan).toEqual(['SEARCH messages USING COVERING INDEX idx_messages_uuid (uuid=?)'])
  })

  it('getExistingUuids finds uuids stored by other sessions and ignores the excluded one', () => {
    seedTwoSessions()
    downgradeToV28AndReopen()
    const uuids = ['u-shared', 'u-old-only', 'u-new-only', 'u-nowhere']
    expect([...db.getExistingUuids(uuids, 'v29-new')].sort()).toEqual(['u-old-only', 'u-shared'])
    expect([...db.getExistingUuids(uuids, 'v29-old')].sort()).toEqual(['u-new-only', 'u-shared'])
  })

  it('getExistingUuids still finds matches past the first 500-uuid chunk', () => {
    seedTwoSessions()
    const uuids = [...Array.from({ length: 600 }, (_, i) => `u-filler-${i}`), 'u-old-only']
    expect([...db.getExistingUuids(uuids, 'v29-new')]).toEqual(['u-old-only'])
  })
})

describe('getSessionTokenStats', () => {
  const SUMMARY = 'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier part of the conversation.'
  const OPUS = 'claude-opus-4-6'

  function indexRows(sessionId: string, messages: MessageInput[]): void {
    db.indexSession({
      sessionId, projectId: 'proj-tok', projectDisplayName: '/test/tok',
      title: 'token stats', messageCount: messages.length, filePath: `/tmp/${sessionId}.jsonl`, fileSize: 0,
      fileMtime: '2026-03-01T00:00:00.000Z',
      startedAt: '2026-03-01T10:00:00.000Z', endedAt: '2026-03-01T12:00:00.000Z',
      messages,
    })
  }

  /** 一次 API 回應的一列。input 是整段 prompt(未快取 + 讀 + 寫)，與 parser 存的一致 */
  function apiRow(sequence: number, input: number, read: number, creation: number, output: number, extra: Partial<MessageInput> = {}): MessageInput {
    return msg({
      type: 'assistant', role: 'assistant', sequence, model: OPUS,
      inputTokens: input, cacheReadTokens: read, cacheCreationTokens: creation, outputTokens: output,
      ...extra,
    })
  }

  it('turns each API call into one turn: drops zero-usage rows, collapses split responses, collects the tools of the whole response', () => {
    indexRows('tok-1', [
      msg({ type: 'user', role: 'user', sequence: 0, contentText: 'hi' }),
      // 呼叫 A：同一次回應被拆成兩列(前一列輸出是串流中途值)，工具在第二列
      apiRow(1, 1000, 600, 400, 5),
      apiRow(2, 1000, 600, 400, 20, { hasToolUse: true, toolNames: ['Bash'] }),
      msg({ type: 'user', role: 'user', sequence: 3, hasToolResult: true, contentText: 'ok' }),
      // 呼叫 B：只有一列，叫了兩個工具
      apiRow(4, 1500, 1000, 500, 30, { hasToolUse: true, toolNames: ['Read', 'Grep'] }),
      // 壓縮：一則有旗標、一則(舊資料)只有開頭文字
      msg({ type: 'user', role: 'user', sequence: 5, isCompactSummary: true, contentText: SUMMARY }),
      msg({ type: 'user', role: 'user', sequence: 6, contentText: SUMMARY }),
      // tool_result 剛好引用那句話：不是壓縮
      msg({ type: 'user', role: 'user', sequence: 7, hasToolResult: true, contentText: SUMMARY }),
      // <synthetic>：Claude Code 本機寫的 thinking，usage 全 0，不是 API 呼叫
      msg({ type: 'assistant', role: 'assistant', sequence: 9, model: '<synthetic>', inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 }),
      // 呼叫 C：壓縮之後
      apiRow(10, 300, 0, 300, 40),
    ])

    const stats = db.getSessionTokenStats('tok-1')
    expect(stats.turns.map(t => t.sequence)).toEqual([2, 4, 10])
    expect(stats.turns.map(t => t.outputTokens)).toEqual([20, 30, 40])
    expect(stats.turns.map(t => t.toolNames)).toEqual([['Bash'], ['Read', 'Grep'], []])
    expect(stats.turns.map(t => t.hasToolUse)).toEqual([true, true, false])
    expect(stats.totalInputTokens).toBe(2800)
    expect(stats.totalOutputTokens).toBe(90)
    expect(stats.totalCacheReadTokens).toBe(1600)
    expect(stats.totalCacheCreationTokens).toBe(1200)
    expect(stats.models).toEqual([OPUS])
    expect(stats.primaryModel).toBe(OPUS)
    expect(stats.compactions).toEqual([{ sequence: 5 }, { sequence: 6 }])
  })

  it('leaves a clean session exactly as it was — collapsing is a no-op when nothing repeats', () => {
    indexRows('tok-clean', [
      apiRow(1, 100, 0, 100, 10),
      apiRow(2, 220, 100, 120, 12),
      apiRow(3, 400, 220, 180, 14),
    ])
    const stats = db.getSessionTokenStats('tok-clean')
    expect(stats.turns.map(t => t.contextTotal)).toEqual([100, 220, 400])
    expect(stats.totalInputTokens).toBe(720)
    expect(stats.compactions).toEqual([])
  })

  // 索引時已照 requestId 去重的 session(同一次回應只有最後一列帶 usage，前面的列是 NULL)不收合：
  // rewind 後換一句 token 數相同的話重送，棄用分支那次呼叫會跟新分支第一次呼叫三欄全等、又相鄰
  it('does not collapse a session the indexer already deduplicated — equal calls on both sides of a rewind stay two calls', () => {
    indexRows('tok-rewind', [
      msg({ type: 'user', role: 'user', sequence: 0, contentText: 'pick one' }),
      // 呼叫 A：回應拆成兩列，去重後只有最後一列帶 usage
      msg({ type: 'assistant', role: 'assistant', sequence: 1, model: OPUS }),
      apiRow(2, 1000, 600, 400, 20),
      msg({ type: 'user', role: 'user', sequence: 3, contentText: '1' }),
      // 呼叫 B：之後被 rewind 棄用的分支
      apiRow(4, 1200, 1000, 200, 30),
      msg({ type: 'user', role: 'user', sequence: 5, contentText: '2' }),
      // 呼叫 C：rewind 後的新分支，prompt 長度與快取讀寫剛好跟 B 一樣
      apiRow(6, 1200, 1000, 200, 35),
    ])
    const stats = db.getSessionTokenStats('tok-rewind')
    expect(stats.turns.map(t => t.sequence)).toEqual([2, 4, 6])
    expect(stats.totalOutputTokens).toBe(85)
  })

  // v1.18.0(schema v22)起索引的 session 都有 parent_uuid，那時 requestId 去重早已上線(v1.7.2)。
  // 每次回應都只有一列時沒有 NULL 列可認，但一樣不能收合
  it('does not collapse a session indexed with parent_uuid, even when no response was split', () => {
    indexRows('tok-rewind-v22', [
      msg({ type: 'user', role: 'user', sequence: 0, uuid: 'u0', contentText: 'pick one' }),
      apiRow(1, 1000, 600, 400, 20, { uuid: 'a1', parentUuid: 'u0' }),
      msg({ type: 'user', role: 'user', sequence: 2, uuid: 'u2', parentUuid: 'a1', contentText: '1' }),
      apiRow(3, 1200, 1000, 200, 30, { uuid: 'a3', parentUuid: 'u2' }),
      // rewind：新訊息跟「1」掛在同一個 parent 底下
      msg({ type: 'user', role: 'user', sequence: 4, uuid: 'u4', parentUuid: 'a1', contentText: '2' }),
      apiRow(5, 1200, 1000, 200, 35, { uuid: 'a5', parentUuid: 'u4' }),
    ])
    const stats = db.getSessionTokenStats('tok-rewind-v22')
    expect(stats.turns.map(t => t.sequence)).toEqual([1, 3, 5])
    expect(stats.totalOutputTokens).toBe(85)
  })

  it('does not merge consecutive calls that used no cache, even with identical numbers', () => {
    indexRows('tok-nocache', [apiRow(1, 10, 0, 0, 3), apiRow(2, 10, 0, 0, 3)])
    expect(db.getSessionTokenStats('tok-nocache').turns).toHaveLength(2)
  })

  it('reads only the requested session — tools and compactions of another session do not leak in', () => {
    indexRows('tok-a', [apiRow(1, 100, 0, 100, 10)])
    indexRows('tok-b', [
      apiRow(1, 500, 0, 500, 10, { hasToolUse: true, toolNames: ['Write'] }),
      msg({ type: 'user', role: 'user', sequence: 2, isCompactSummary: true, contentText: SUMMARY }),
    ])
    const stats = db.getSessionTokenStats('tok-a')
    expect(stats.turns.map(t => t.toolNames)).toEqual([[]])
    expect(stats.compactions).toEqual([])
  })

  it('returns an empty, well-formed result for a session with no usage', () => {
    indexRows('tok-empty', [msg({ type: 'user', role: 'user', sequence: 0, contentText: 'hi' })])
    const stats = db.getSessionTokenStats('tok-empty')
    expect(stats.turns).toEqual([])
    expect(stats.compactions).toEqual([])
    expect(stats.totalInputTokens).toBe(0)
    expect(stats.cacheHitRate).toBe(0)
    expect(stats.primaryModel).toBeNull()
  })
})
