import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { PREVIEW_EXPIRED_MESSAGE } from '../src/shared/applyToken'
import type { IpcMainInvokeEvent } from 'electron'

// Mock electron — 必須在 import ipc-handlers 之前
vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn(),
  },
  BrowserWindow: {
    getAllWindows: vi.fn(() => []),
  },
}))

import { ipcMain, BrowserWindow } from 'electron'
import { Database, type MessageInput } from '../src/main/database'
import { registerIpcHandlers, sendIndexerStatus } from '../src/main/ipc-handlers'
import type { DatabaseWriter } from '../src/main/indexerClient'

/** 取得某 channel 註冊的 handler callback */
function getHandler(channel: string) {
  const calls = vi.mocked(ipcMain.handle).mock.calls
  const call = calls.find(c => c[0] === channel)
  if (!call) throw new Error(`Handler not registered for channel: ${channel}`)
  return call[1]
}

/** DRY helper：建立測試用 MessageInput */
function msg(overrides: Partial<MessageInput> & Pick<MessageInput, 'type' | 'role' | 'sequence'>): MessageInput {
  return {
    uuid: null,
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

/** 建立標準測試資料：1 project + 1 session + 2 messages */
function seedData(db: Database) {
  db.indexSession({
    sessionId: 'sess-1',
    projectId: 'proj-1',
    projectDisplayName: '/home/user/project-a',
    title: 'Test session',
    messageCount: 2,
    filePath: '/fake/path/sess-1.jsonl',
    fileSize: 1000,
    fileMtime: '2026-01-01T00:00:00Z',
    startedAt: '2026-01-01T00:00:00Z',
    endedAt: '2026-01-01T01:00:00Z',
    messages: [
      msg({ type: 'user', role: 'user', contentText: 'Hello world', timestamp: '2026-01-01T00:00:00Z', sequence: 0 }),
      msg({ type: 'assistant', role: 'assistant', contentText: 'Hi there', timestamp: '2026-01-01T00:30:00Z', sequence: 1 }),
    ],
  })
  db.updateProjectStats('proj-1')
}

/** 代替索引 worker：直接寫進同一個 DB（真的 worker 在 indexerClient.test.ts 驗） */
function directWriter(db: Database): DatabaseWriter {
  return {
    setSessionStarred: vi.fn(async (sessionId, starred) => db.setSessionStarred(sessionId, starred)),
    addExclusionRule: vi.fn(async (rule) => db.addExclusionRule(rule)),
    removeExclusionRule: vi.fn(async (id) => db.removeExclusionRule(id)),
    applyExclusion: vi.fn(async (rule, previewedSessionIds) => {
      const deletion = db.deleteExcluded(rule, previewedSessionIds)
      return deletion && { rule: deletion.rule }
    }),
    compactDatabase: vi.fn(async () => db.compactDatabase()),
    triggerIndexer: vi.fn(async () => {}),
  }
}

describe('IPC Handlers', () => {
  let db: Database
  let writer: DatabaseWriter
  const event = {} as IpcMainInvokeEvent

  beforeEach(() => {
    vi.clearAllMocks()
    db = new Database(':memory:')
    writer = directWriter(db)
    registerIpcHandlers(db, writer)
  })

  afterEach(() => {
    db.close()
  })

  describe('registerIpcHandlers', () => {
    it('registers all required channels', () => {
      const channels = vi.mocked(ipcMain.handle).mock.calls.map(c => c[0])
      expect(channels).toContain('projects:list')
      expect(channels).toContain('sessions:list')
      expect(channels).toContain('session:load')
      expect(channels).toContain('search:query')
      expect(channels).toContain('storage:overview')
      expect(channels).toContain('storage:preview')
      expect(channels).toContain('storage:apply')
      expect(channels).toContain('storage:remove-rule')
      expect(channels).toContain('storage:db-stats')
      expect(channels).toContain('storage:compact')
    })
  })

  describe('projects:list', () => {
    it('returns project list from database', () => {
      seedData(db)
      const handler = getHandler('projects:list')
      const result = handler(event)
      expect(result).toEqual([
        expect.objectContaining({
          id: 'proj-1',
          displayName: '/home/user/project-a',
          sessionCount: 1,
        }),
      ])
    })

    it('returns empty array when no projects', () => {
      const handler = getHandler('projects:list')
      expect(handler(event)).toEqual([])
    })
  })

  describe('sessions:list', () => {
    it('returns sessions for given project', () => {
      seedData(db)
      const handler = getHandler('sessions:list')
      const result = handler(event, 'proj-1')
      expect(result).toHaveLength(1)
      expect(result[0]).toEqual(expect.objectContaining({
        id: 'sess-1',
        title: 'Test session',
        messageCount: 2,
      }))
    })

    it('returns empty array for nonexistent project', () => {
      const handler = getHandler('sessions:list')
      expect(handler(event, 'nonexistent')).toEqual([])
    })
  })

  describe('session:load', () => {
    it('returns messages ordered by sequence', () => {
      seedData(db)
      const handler = getHandler('session:load')
      const result = handler(event, 'sess-1')
      expect(result).toHaveLength(2)
      expect(result[0]).toEqual(expect.objectContaining({
        type: 'user',
        contentText: 'Hello world',
        sequence: 0,
      }))
      expect(result[1]).toEqual(expect.objectContaining({
        type: 'assistant',
        contentText: 'Hi there',
        sequence: 1,
      }))
    })

    it('returns empty array for invalid session id', () => {
      const handler = getHandler('session:load')
      expect(handler(event, 'invalid-id')).toEqual([])
    })
  })

  describe('search:query', () => {
    it('returns search results for matching query', () => {
      seedData(db)
      const handler = getHandler('search:query')
      const page = handler(event, 'Hello')
      expect(page.results).toHaveLength(1)
      expect(page.results[0]).toEqual(expect.objectContaining({
        sessionId: 'sess-1',
        projectId: 'proj-1',
      }))
    })

    it('returns empty page for no matches', () => {
      seedData(db)
      const handler = getHandler('search:query')
      const page = handler(event, 'nonexistent-xyz-query')
      expect(page.results).toEqual([])
      expect(page.hasMore).toBe(false)
    })

    it('filters by project when projectId provided', () => {
      seedData(db)
      db.indexSession({
        sessionId: 'sess-2',
        projectId: 'proj-2',
        projectDisplayName: '/home/user/project-b',
        title: 'Second session',
        messageCount: 1,
        filePath: '/fake/path/sess-2.jsonl',
        fileSize: 500,
        fileMtime: '2026-01-02T00:00:00Z',
        startedAt: '2026-01-02T00:00:00Z',
        endedAt: '2026-01-02T01:00:00Z',
        messages: [
          msg({ type: 'user', role: 'user', contentText: 'Hello from project b', timestamp: '2026-01-02T00:00:00Z', sequence: 0 }),
        ],
      })

      const handler = getHandler('search:query')
      const page = handler(event, 'Hello', 'proj-2')
      expect(page.results).toHaveLength(1)
      expect(page.results[0].projectId).toBe('proj-2')
    })
  })

  // ── v1.9.0: 儲存管理 handlers ──

  describe('search date options', () => {
    it.each(['search:query', 'search:sessions'])('%s drops dates that do not exist and keeps the rest', (channel) => {
      // 搜尋的起訖要換成本地午夜的時刻：02-30 會滾到 03-02、0050 年會被 Date 當成 1950 年
      const spy = vi.spyOn(db, channel === 'search:query' ? 'search' : 'searchSessions')
      getHandler(channel)(event, 'Hello', null, 0, { dateFrom: '2026-02-30', dateTo: '2026-03-01', sortBy: 'date' })
      getHandler(channel)(event, 'Hello', null, 0, { dateFrom: '0050-01-01', dateTo: '2026-02-30' })
      expect(spy.mock.calls.map(c => c[4])).toEqual([{ dateTo: '2026-03-01', sortBy: 'date' }, {}])
    })
  })

  describe('storage:overview', () => {
    it('returns aggregated { stats, projects, rules }', () => {
      seedData(db)
      const handler = getHandler('storage:overview')
      const result = handler(event)
      expect(result.stats.sessionCount).toBe(1)
      expect(result.stats.messageCount).toBe(2)
      expect(Array.isArray(result.projects)).toBe(true)
      expect(result.projects[0].projectId).toBe('proj-1')
      expect(result.rules).toEqual([])
    })
  })

  describe('storage:preview', () => {
    it('returns non-zero preview with applyToken for matching rule', () => {
      seedData(db)
      const handler = getHandler('storage:preview')
      const preview = handler(event, { projectId: 'proj-1', dateFrom: null, dateTo: null })
      expect(preview.sessionCount).toBe(1)
      expect(preview.messageCount).toBe(2)
      expect(typeof preview.applyToken).toBe('string')
      expect(preview.applyToken.length).toBeGreaterThan(0)
    })

    it('returns zero counts for rule matching nothing (still includes applyToken)', () => {
      seedData(db)
      const handler = getHandler('storage:preview')
      const preview = handler(event, { projectId: 'no-such-proj', dateFrom: null, dateTo: null })
      expect(preview.sessionCount).toBe(0)
      expect(preview.messageCount).toBe(0)
      expect(preview.estimatedBytes).toBe(0)
      expect(typeof preview.applyToken).toBe('string')
    })

    it('issues a fresh applyToken on each call (latest overwrites previous)', () => {
      seedData(db)
      const handler = getHandler('storage:preview')
      const a = handler(event, { projectId: 'proj-1', dateFrom: null, dateTo: null })
      const b = handler(event, { projectId: 'proj-1', dateFrom: null, dateTo: null })
      expect(a.applyToken).not.toBe(b.applyToken)
    })

    it('throws on non-object input', () => {
      const handler = getHandler('storage:preview')
      expect(() => handler(event, null)).toThrow(/Invalid exclusion rule input/)
      expect(() => handler(event, 'not-an-object')).toThrow(/Invalid exclusion rule input/)
    })

    it('throws on wrong-type field', () => {
      const handler = getHandler('storage:preview')
      expect(() => handler(event, { projectId: 123, dateFrom: null, dateTo: null })).toThrow(/string or null/)
    })

    it('throws when all fields are null (DB normalizeRule rejects empty rule)', () => {
      const handler = getHandler('storage:preview')
      expect(() => handler(event, { projectId: null, dateFrom: null, dateTo: null })).toThrow(/at least one/)
    })
  })

  describe('storage:apply (apply-token handshake)', () => {
    it('consumes a preview token to delete bound rule', async () => {
      seedData(db)
      const previewHandler = getHandler('storage:preview')
      const { applyToken } = previewHandler(event, { projectId: 'proj-1', dateFrom: null, dateTo: null })

      const applyHandler = getHandler('storage:apply')
      const result = await applyHandler(event, applyToken, 'delete')
      expect(result.rule.projectId).toBe('proj-1')
      expect(result.rule.mode).toBe('delete')
      expect(writer.applyExclusion).toHaveBeenCalledTimes(1)
      expect(db.getMessages('sess-1')).toEqual([])
      expect(db.getExclusionRules()).toHaveLength(1)
    })

    it('rule-only mode keeps the matching sessions and records a rule-only rule', async () => {
      seedData(db)
      const previewHandler = getHandler('storage:preview')
      const { applyToken } = previewHandler(event, { projectId: 'proj-1', dateFrom: null, dateTo: null })

      const applyHandler = getHandler('storage:apply')
      const result = await applyHandler(event, applyToken, 'rule-only')
      expect(result.rule.mode).toBe('rule-only')
      expect(result).toEqual({ rule: db.getExclusionRules()[0] })
      expect(db.getMessages('sess-1')).toHaveLength(2)
      expect(db.getExclusionRules()).toHaveLength(1)
    })

    it('a missing mode is rejected instead of defaulting to delete', () => {
      // 刪除不可逆：呼叫端漏帶參數時要大聲失敗，不能靜默走刪除
      seedData(db)
      const previewHandler = getHandler('storage:preview')
      const { applyToken } = previewHandler(event, { projectId: 'proj-1', dateFrom: null, dateTo: null })
      const applyHandler = getHandler('storage:apply')
      expect(() => applyHandler(event, applyToken)).toThrow(/Invalid exclusion mode/)
      expect(db.getMessages('sess-1')).toHaveLength(2)
      expect(db.getExclusionRules()).toEqual([])
    })

    it('an unknown mode is rejected without consuming the token', async () => {
      seedData(db)
      const previewHandler = getHandler('storage:preview')
      const { applyToken } = previewHandler(event, { projectId: 'proj-1', dateFrom: null, dateTo: null })
      const applyHandler = getHandler('storage:apply')
      expect(() => applyHandler(event, applyToken, 'bogus')).toThrow(/Invalid exclusion mode/)
      expect(db.getMessages('sess-1')).toHaveLength(2)
      // 模式錯是呼叫端的 bug，不該逼使用者重新預覽：同一個 token 仍可用
      const result = await applyHandler(event, applyToken, 'rule-only')
      expect(result.rule.mode).toBe('rule-only')
    })

    it('rejects a non-string / empty token', () => {
      const handler = getHandler('storage:apply')
      expect(() => handler(event, null)).toThrow(/Invalid apply token/)
      expect(() => handler(event, 123)).toThrow(/Invalid apply token/)
      expect(() => handler(event, '')).toThrow(/Invalid apply token/)
    })

    it('rejects an unknown token (defense against renderer-forged calls)', () => {
      seedData(db)
      const previewHandler = getHandler('storage:preview')
      previewHandler(event, { projectId: 'proj-1', dateFrom: null, dateTo: null })

      const applyHandler = getHandler('storage:apply')
      expect(() => applyHandler(event, 'forged-token-not-issued-by-main')).toThrow(/expired or invalid/)
      // Valid session is NOT deleted
      expect(db.getMessages('sess-1')).toHaveLength(2)
    })

    it('token is one-time: second apply with same token throws', async () => {
      seedData(db)
      const previewHandler = getHandler('storage:preview')
      const { applyToken } = previewHandler(event, { projectId: 'proj-1', dateFrom: null, dateTo: null })
      const applyHandler = getHandler('storage:apply')
      await applyHandler(event, applyToken, 'delete')
      expect(() => applyHandler(event, applyToken, 'delete')).toThrow(/expired or invalid/)
    })

    // renderer 靠整句訊息認出「預覽失效」（exclusionDialog.ts 的 isPreviewExpired），所以比對整句
    it.each(['delete', 'rule-only'])('an expired preview changes nothing and says so in the words the renderer looks for (%s)', (mode) => {
      seedData(db)
      vi.useFakeTimers({ toFake: ['Date'] })
      try {
        const { applyToken } = getHandler('storage:preview')(event, { projectId: 'proj-1', dateFrom: null, dateTo: null })
        vi.setSystemTime(Date.now() + 60_001)
        let message = ''
        try { getHandler('storage:apply')(event, applyToken, mode) } catch (err) { message = (err as Error).message }
        expect(message).toBe(PREVIEW_EXPIRED_MESSAGE)
      } finally {
        vi.useRealTimers()
      }
      expect(db.getMessages('sess-1')).toHaveLength(2)
      expect(db.getExclusionRules()).toEqual([])
    })

    it('new preview invalidates the previous token', () => {
      seedData(db)
      const previewHandler = getHandler('storage:preview')
      const first = previewHandler(event, { projectId: 'proj-1', dateFrom: null, dateTo: null })
      previewHandler(event, { projectId: 'proj-1', dateFrom: null, dateTo: null }) // overwrite
      const applyHandler = getHandler('storage:apply')
      expect(() => applyHandler(event, first.applyToken)).toThrow(/expired or invalid/)
    })

    describe('when a matching session was indexed after the preview', () => {
      const rule = { projectId: 'proj-1', dateFrom: null, dateTo: null }
      const addSession = (sessionId: string): void => db.indexSession({
        sessionId, projectId: 'proj-1', projectDisplayName: '/home/user/project-a', title: sessionId, messageCount: 1,
        filePath: `/fake/path/${sessionId}.jsonl`, fileSize: 1, fileMtime: '2026-01-02T00:00:00Z',
        startedAt: '2026-01-02T00:00:00Z', endedAt: '2026-01-02T00:00:00Z',
        messages: [msg({ type: 'user', role: 'user', contentText: sessionId, timestamp: '2026-01-02T00:00:00Z', sequence: 0 })],
      })

      it('delete is refused and answers with a new preview, whose token deletes them all', async () => {
        seedData(db)
        const first = getHandler('storage:preview')(event, rule)
        addSession('sess-2')
        const apply = getHandler('storage:apply')
        const refused = await apply(event, first.applyToken, 'delete')
        expect(refused).toEqual({ updatedPreview: { ...db.previewExclusion(rule), applyToken: expect.any(String) } })
        expect(refused.updatedPreview).toMatchObject({ sessionCount: 2, messageCount: 3 })
        expect(db.getSessions('proj-1')).toHaveLength(2)
        expect(db.getExclusionRules()).toEqual([])

        // 舊的 token 用掉了；新的綁定新的那份名單
        expect(refused.updatedPreview.applyToken).not.toBe(first.applyToken)
        const applied = await apply(event, refused.updatedPreview.applyToken, 'delete')
        expect(applied).toEqual({ rule: db.getExclusionRules()[0] })
        expect(db.getSessions('proj-1')).toEqual([])
      })

      it('it is refused again when yet another one arrives before the second confirmation', async () => {
        seedData(db)
        const first = getHandler('storage:preview')(event, rule)
        const apply = getHandler('storage:apply')
        addSession('sess-2')
        const second = await apply(event, first.applyToken, 'delete')
        addSession('sess-3')
        const third = await apply(event, second.updatedPreview.applyToken, 'delete')
        expect(third.updatedPreview.sessionCount).toBe(3)
        expect(db.getSessions('proj-1')).toHaveLength(3)
      })

      it('rule-only still creates the rule and keeps everything', async () => {
        seedData(db)
        const { applyToken } = getHandler('storage:preview')(event, rule)
        addSession('sess-2')
        const result = await getHandler('storage:apply')(event, applyToken, 'rule-only')
        expect(result).toEqual({ rule: db.getExclusionRules()[0] })
        expect(result.rule.mode).toBe('rule-only')
        expect(db.getSessions('proj-1')).toHaveLength(2)
        // 保留範圍照舊是建立當下的全部，預覽之後才進來的也算
        expect(db.getRuleIdsKeeping('sess-2')).toEqual(new Set([result.rule.id]))
      })
    })

    it('the preview does not hand the session ids to the renderer', () => {
      seedData(db)
      const preview = getHandler('storage:preview')(event, { projectId: 'proj-1', dateFrom: null, dateTo: null })
      expect(Object.keys(preview).sort()).toEqual(['applyToken', 'estimatedBytes', 'messageCount', 'sessionCount'])
    })
  })

  describe('storage:remove-rule', () => {
    it('removes the rule by id', async () => {
      seedData(db)
      const previewHandler = getHandler('storage:preview')
      const { applyToken } = previewHandler(event, { projectId: 'proj-1', dateFrom: null, dateTo: null })
      const applyHandler = getHandler('storage:apply')
      const { rule } = await applyHandler(event, applyToken, 'delete')
      expect(db.getExclusionRules()).toHaveLength(1)

      const removeHandler = getHandler('storage:remove-rule')
      await removeHandler(event, rule.id)
      expect(db.getExclusionRules()).toEqual([])
    })

    it('throws on non-integer or negative id', () => {
      const handler = getHandler('storage:remove-rule')
      expect(() => handler(event, 'not-a-number')).toThrow(/Invalid rule id/)
      expect(() => handler(event, -1)).toThrow(/Invalid rule id/)
      expect(() => handler(event, 1.5)).toThrow(/Invalid rule id/)
    })
  })

  describe('storage:db-stats', () => {
    it('returns maintenance stats with expected shape', () => {
      const handler = getHandler('storage:db-stats')
      const stats = handler(event)
      expect(typeof stats.dbBytes).toBe('number')
      expect(typeof stats.freelistPages).toBe('number')
      expect(typeof stats.pageSize).toBe('number')
      expect(stats.reclaimableBytes).toBe(stats.freelistPages * stats.pageSize)
    })
  })

  // writer 自己決定何時完成、回什麼，跟 db 無關：handler 不等它、或自己另外算一份，都會被抓到
  describe.each([
    ['storage:compact', 'compactDatabase', { bytesBefore: 3, bytesAfter: 1, releasedBytes: 2 }],
    ['indexer:reindex', 'triggerIndexer', undefined],
  ] as const)('%s waits for the writer', (channel, method, value) => {
    it('and forwards its result', async () => {
      const { promise, resolve } = Promise.withResolvers<never>()
      vi.mocked(writer[method]).mockReturnValueOnce(promise)
      let settled = false
      const call = Promise.resolve(getHandler(channel)(event)).finally(() => { settled = true })
      await new Promise((done) => setTimeout(done, 5))
      expect(writer[method]).toHaveBeenCalledTimes(1)
      expect(settled).toBe(false)
      resolve(value as never)
      await expect(call).resolves.toEqual(value)
    })

    it('and forwards its error', async () => {
      vi.mocked(writer[method]).mockRejectedValueOnce(new Error('from the writer'))
      await expect(getHandler(channel)(event)).rejects.toThrow('from the writer')
    })
  })

  describe('storage:compact', () => {
    it('executes VACUUM and returns byte deltas', async () => {
      const handler = getHandler('storage:compact')
      const result = await handler(event)
      expect(typeof result.bytesBefore).toBe('number')
      expect(typeof result.bytesAfter).toBe('number')
      expect(result.releasedBytes).toBeGreaterThanOrEqual(0)
    })
  })

  // 啟動後主程序的連線只准讀（index.ts 的 db.blockWrites）：每個 channel 都跑一次，漏改的寫入會丟 SQLITE_READONLY
  describe('with the main connection blocked from writing', () => {
    const rule = { projectId: 'proj-1', dateFrom: null, dateTo: null }

    it('every reading channel still works', async () => {
      seedData(db)
      db.blockWrites()
      const args: Record<string, unknown[]> = {
        'projects:list': [], 'sessions:list': ['proj-1'], 'session:load': ['sess-1'], 'search:query': ['hello'],
        'search:sessions': ['test'], 'message:context': [1], 'session:token-stats': ['sess-1'], 'files:history': ['/a'],
        'files:session': ['sess-1'], 'session:related': ['sess-1'], 'session:subagents': ['sess-1'], 'session:tasks': ['sess-1'],
        'stats:usage': [], 'stats:projects': [], 'stats:tools': [], 'stats:tags': [], 'stats:patterns': [], 'stats:efficiency': [],
        'stats:waste': [], 'stats:project-health': [], 'storage:overview': [], 'storage:preview': [rule], 'storage:db-stats': [],
      }
      for (const [channel, params] of Object.entries(args)) await getHandler(channel)(event, ...params)
      // 新增的 channel 要歸到這裡、或歸到下面交給 writer 的那組
      const elsewhere = ['session:set-starred', 'storage:apply', 'storage:remove-rule', 'storage:compact', 'indexer:reindex',
        'export:markdown', 'updates:check', 'updates:open-release', 'updates:dismiss']
      expect(vi.mocked(ipcMain.handle).mock.calls.map(c => c[0]).sort()).toEqual([...Object.keys(args), ...elsewhere].sort())
      expect(getHandler('search:query')(event, 'hello').results).toHaveLength(1)
    })

    it('every write goes to the writer and its failure reaches the caller', async () => {
      seedData(db)
      db.blockWrites()
      const apply = (mode: string): unknown =>
        getHandler('storage:apply')(event, getHandler('storage:preview')(event, rule).applyToken, mode)
      // directWriter 寫的是同一條唯讀連線，所以每個都該被拒絕：證明 handler 等的是 writer 的結果
      await expect(getHandler('session:set-starred')(event, 'sess-1', true)).rejects.toThrow(/readonly/)
      await expect(apply('delete')).rejects.toThrow(/readonly/)
      await expect(apply('rule-only')).rejects.toThrow(/readonly/)
      await expect(getHandler('storage:remove-rule')(event, 1)).rejects.toThrow(/readonly/)
      await expect(getHandler('storage:compact')(event)).rejects.toThrow(/readonly/)
      await getHandler('indexer:reindex')(event)
      expect(writer.setSessionStarred).toHaveBeenCalledWith('sess-1', true)
      expect(writer.applyExclusion).toHaveBeenCalledWith(rule, ['sess-1'])
      expect(writer.addExclusionRule).toHaveBeenCalledWith(rule)
      expect(writer.removeExclusionRule).toHaveBeenCalledWith(1)
      expect(writer.triggerIndexer).toHaveBeenCalledWith(sendIndexerStatus)
    })
  })

  describe('dashboard range (days)', () => {
    it('stats:usage passes 0 through as "all time" instead of clamping it to one day', () => {
      const spy = vi.spyOn(db, 'getUsageStats')
      getHandler('stats:usage')(event, null, 0)
      expect(spy).toHaveBeenCalledWith(null, 0)
    })

    it.each([
      [7.4, 7],
      [500, 365],
      [-5, 30],
      ['7', 30], // 字串不轉成數字：拒收，用預設
      [0.3, 1], // 正數四捨五入成 0 也不能變成「全部」
      [-0.3, 30], // 負數一律用預設（-0.3 四捨五入是 -0，-0 === 0）
      [Number.NaN, 30],
      [undefined, 30],
    ])('stats:usage turns days=%s into %s', (input, expected) => {
      const spy = vi.spyOn(db, 'getUsageStats')
      getHandler('stats:usage')(event, null, input)
      expect(spy).toHaveBeenCalledWith(null, expected)
    })

    it.each([
      ['stats:efficiency', 'getEfficiencyTrend'],
      ['stats:tools', 'getToolDistribution'],
      ['stats:tags', 'getTagDistribution'],
      ['stats:patterns', 'getWorkPatterns'],
    ] as const)('%s parses days the same way and passes it on', (channel, method) => {
      const spy = vi.spyOn(db, method)
      const handler = getHandler(channel)
      handler(event, 'proj-1', 90)
      expect(spy).toHaveBeenLastCalledWith('proj-1', 90)
      handler(event, null, 0)
      expect(spy).toHaveBeenLastCalledWith(null, 0)
      handler(event, null, 500)
      expect(spy).toHaveBeenLastCalledWith(null, 365)
      handler(event, null, -5)
      expect(spy).toHaveBeenLastCalledWith(null, 30)
    })
  })

  describe('sendIndexerStatus', () => {
    it('broadcasts status to all windows', () => {
      const mockSend = vi.fn()
      vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([
        { webContents: { send: mockSend } } as unknown as Electron.BrowserWindow,
      ])

      const status = {
        phase: 'indexing' as const, progress: 50, total: 10, current: 5,
        skipped: 0, lastIndexedAt: null,
      }
      sendIndexerStatus(status)
      expect(mockSend).toHaveBeenCalledWith('indexer:status', status)
    })

    it('handles no windows gracefully', () => {
      vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([])
      expect(() => sendIndexerStatus({
        phase: 'done', progress: 100, total: 0, current: 0,
        skipped: 0, lastIndexedAt: '2026-08-02T00:00:00.000Z',
      })).not.toThrow()
    })
  })
})
