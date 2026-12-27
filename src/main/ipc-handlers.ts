import { ipcMain, BrowserWindow } from 'electron'
import { randomUUID } from 'node:crypto'
import type { Database } from './database'
import type { ExclusionMode, ExclusionPreviewResult, ExclusionRuleInput, IndexerStatus, SearchOptions } from '../shared/types'
import { PREVIEW_EXPIRED_MESSAGE } from '../shared/applyToken'
import { isCalendarDate } from '../shared/localDate'
import { exportSessionAsMarkdown } from './exporter'
import type { DatabaseWriter } from './indexerClient'
import { checkForUpdates, openReleasePage, dismissUpdate } from './updater'

/** 搜尋字串的長度上限，兩種搜尋共用 */
const MAX_QUERY_LENGTH = 500

/** 將 unknown 轉為 optional string（IPC 參數驗證用） */
function parseOptionalString(v: unknown): string | null {
  return v != null && typeof v === 'string' ? v : null
}

/**
 * 儀表板區間天數：0 = 全部期間（刻意放行，儀表板的「全部」就是送 0）；正數四捨五入後夾在 1–365（超過 365 一律當 365）；
 * 其他值（非數字、NaN、負數）用預設 30 天。0 本來就能查全部期間，所以夾值不是在限制查詢量，只是把值正規化。
 * 這是儀表板區間唯一決定預設值的地方：DB 層的 days 是必填。
 */
function parseRangeDays(v: unknown): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return 30
  if (v === 0) return 0
  return Math.min(Math.max(Math.round(v), 1), 365)
}

/** 將 unknown 轉為 ExclusionRuleInput（IPC 參數驗證用；DB 層 normalizeRule 會做日期格式嚴驗） */
function parseExclusionRuleInput(v: unknown): ExclusionRuleInput {
  if (v == null || typeof v !== 'object') throw new Error('Invalid exclusion rule input')
  const obj = v as Record<string, unknown>
  const field = (f: unknown): string | null => {
    if (f == null) return null
    if (typeof f === 'string') return f
    throw new Error('Exclusion rule fields must be string or null')
  }
  return {
    projectId: field(obj.projectId),
    dateFrom: field(obj.dateFrom),
    dateTo: field(obj.dateTo),
  }
}

/** 排除模式必填、沒有預設值：刪除不可逆，漏帶參數要大聲失敗而不是靜默走刪除 */
function parseExclusionMode(v: unknown): ExclusionMode {
  if (v === 'delete' || v === 'rule-only') return v
  throw new Error('Invalid exclusion mode')
}

/** 將 unknown 轉為 SearchOptions（IPC 參數驗證用） */
function parseSearchOptions(v: unknown): SearchOptions | undefined {
  if (v == null || typeof v !== 'object') return undefined
  const obj = v as Record<string, unknown>
  const opts: SearchOptions = {}
  // 要是真的日期：起訖會換成本地午夜的時刻，02-30 會滾到 03-02、0050 年會被 Date 當成 1950 年
  if (typeof obj.dateFrom === 'string' && isCalendarDate(obj.dateFrom)) opts.dateFrom = obj.dateFrom
  if (typeof obj.dateTo === 'string' && isCalendarDate(obj.dateTo)) opts.dateTo = obj.dateTo
  if (obj.sortBy === 'rank' || obj.sortBy === 'date') opts.sortBy = obj.sortBy
  return opts
}

/** 註冊所有 IPC handlers（invoke/handle 模式）。db 只拿來讀，寫入與索引都交給 writer（索引 worker） */
export function registerIpcHandlers(db: Database, writer: DatabaseWriter): void {
  ipcMain.handle('projects:list', () => db.getProjects())

  ipcMain.handle('sessions:list', (_event, projectId: unknown) => {
    if (typeof projectId !== 'string') throw new Error('Invalid projectId')
    return db.getSessions(projectId)
  })

  ipcMain.handle('session:load', (_event, sessionId: unknown) => {
    if (typeof sessionId !== 'string') throw new Error('Invalid sessionId')
    return db.getMessages(sessionId)
  })

  ipcMain.handle('search:query', (_event, query: unknown, projectId?: unknown, offset?: unknown, options?: unknown) => {
    if (typeof query !== 'string') throw new Error('Invalid query')
    if (query.length > MAX_QUERY_LENGTH) throw new Error('Query too long')
    const pid = projectId == null ? null : typeof projectId === 'string' ? projectId : String(projectId)
    const off = typeof offset === 'number' ? offset : 0
    return db.search(query, pid, off, undefined, parseSearchOptions(options))
  })

  ipcMain.handle('search:sessions', (_event, query: unknown, projectId?: unknown, offset?: unknown, options?: unknown) => {
    if (typeof query !== 'string') throw new Error('Invalid query')
    if (query.length > MAX_QUERY_LENGTH) throw new Error('Query too long')
    const pid = projectId == null ? null : typeof projectId === 'string' ? projectId : String(projectId)
    const off = typeof offset === 'number' ? offset : 0
    return db.searchSessions(query, pid, off, undefined, parseSearchOptions(options))
  })

  ipcMain.handle('message:context', (_event, messageId: unknown, range?: unknown) => {
    if (typeof messageId !== 'number') throw new Error('Invalid messageId')
    const r = typeof range === 'number' ? Math.min(Math.max(range, 0), 10) : 2
    return db.getMessageContext(messageId, r)
  })

  ipcMain.handle('session:token-stats', (_event, sessionId: unknown) => {
    if (typeof sessionId !== 'string') throw new Error('Invalid sessionId')
    return db.getSessionTokenStats(sessionId)
  })

  ipcMain.handle('export:markdown', async (_event, sessionId: unknown) => {
    if (typeof sessionId !== 'string') throw new Error('Invalid sessionId')
    return exportSessionAsMarkdown(db, sessionId)
  })

  // ── Phase 3.5: 檔案考古 ──

  ipcMain.handle('files:history', (_event, filePath: unknown) => {
    if (typeof filePath !== 'string') throw new Error('Invalid filePath')
    return db.getFileHistory(filePath)
  })

  ipcMain.handle('files:session', (_event, sessionId: unknown) => {
    if (typeof sessionId !== 'string') throw new Error('Invalid sessionId')
    return db.getSessionFiles(sessionId)
  })

  ipcMain.handle('session:related', (_event, sessionId: unknown, limit?: unknown) => {
    if (typeof sessionId !== 'string') throw new Error('Invalid sessionId')
    const l = typeof limit === 'number' ? Math.min(Math.max(limit, 1), 20) : 5
    return db.getRelatedSessions(sessionId, l)
  })

  ipcMain.handle('session:subagents', (_event, sessionId: unknown) => {
    if (typeof sessionId !== 'string') throw new Error('Invalid sessionId')
    return db.getSubagentSessions(sessionId)
  })

  ipcMain.handle('session:tasks', (_event, sessionId: unknown) => {
    if (typeof sessionId !== 'string') throw new Error('Invalid sessionId')
    return db.getSessionTasks(sessionId)
  })

  ipcMain.handle('session:set-starred', (_event, sessionId: unknown, starred: unknown) => {
    if (typeof sessionId !== 'string') throw new Error('Invalid sessionId')
    if (typeof starred !== 'boolean') throw new Error('Invalid starred')
    return writer.setSessionStarred(sessionId, starred)
  })

  // ── Phase 3.5: 統計儀表板 ──

  ipcMain.handle('stats:usage', (_event, projectId?: unknown, days?: unknown) => {
    return db.getUsageStats(parseOptionalString(projectId), parseRangeDays(days))
  })

  ipcMain.handle('stats:projects', () => db.getProjectStats())

  ipcMain.handle('stats:tools', (_event, projectId?: unknown, days?: unknown) => {
    return db.getToolDistribution(parseOptionalString(projectId), parseRangeDays(days))
  })

  ipcMain.handle('stats:tags', (_event, projectId?: unknown, days?: unknown) => {
    return db.getTagDistribution(parseOptionalString(projectId), parseRangeDays(days))
  })

  ipcMain.handle('stats:patterns', (_event, projectId?: unknown, days?: unknown) => {
    return db.getWorkPatterns(parseOptionalString(projectId), parseRangeDays(days))
  })

  // ── Phase 4: Dashboard 進階功能 ──

  ipcMain.handle('stats:efficiency', (_event, projectId?: unknown, days?: unknown) => {
    return db.getEfficiencyTrend(parseOptionalString(projectId), parseRangeDays(days))
  })

  ipcMain.handle('stats:waste', (_event, projectId?: unknown, limit?: unknown) => {
    const pid = parseOptionalString(projectId)
    const l = Number.isFinite(limit) ? Math.min(Math.max(limit as number, 1), 50) : 20
    return db.getWasteSessions(pid, l)
  })

  ipcMain.handle('stats:project-health', () => db.getProjectHealth())

  // ── v1.9.0: 儲存管理 ──
  //
  // Apply-token handshake（防 renderer trust-boundary 繞過）：
  // preview 時 main 產一個 one-time token 並綁定 rule；apply 必須附 token，
  // main 才會執行刪除。renderer 即使被 XSS 或 devtools script 操控，也無法
  // 憑空 apply 任意 rule — 必須先走 preview 流程。token 60 秒後過期。
  //
  // token 也記著預覽時符合的主 session：刪除只准刪這些，預覽之後才索引進來的要讓使用者重看過（storage:apply）。
  let applyToken: { id: string; rule: ExclusionRuleInput; sessionIds: string[]; expiresAt: number } | null = null
  const APPLY_TOKEN_TTL_MS = 60_000

  function previewRule(rule: ExclusionRuleInput): ExclusionPreviewResult {
    const { preview, sessionIds } = db.previewExclusionMatches(rule)
    const id = randomUUID()
    applyToken = { id, rule, sessionIds, expiresAt: Date.now() + APPLY_TOKEN_TTL_MS }
    return { ...preview, applyToken: id }
  }

  ipcMain.handle('storage:overview', () => {
    return {
      stats: db.getStorageStats(),
      projects: db.getProjectBreakdown(),
      rules: db.getExclusionRules(),
    }
  })

  ipcMain.handle('storage:preview', (_event, rule: unknown) => previewRule(parseExclusionRuleInput(rule)))

  ipcMain.handle('storage:apply', (_event, token: unknown, mode: unknown) => {
    if (typeof token !== 'string' || token.length === 0) {
      throw new Error('Invalid apply token')
    }
    if (!applyToken || applyToken.id !== token || applyToken.expiresAt < Date.now()) {
      applyToken = null
      throw new Error(PREVIEW_EXPIRED_MESSAGE)
    }
    // 在消耗 token 之前驗：模式錯是呼叫端的 bug，不必逼使用者重新預覽
    const exclusionMode = parseExclusionMode(mode)
    const { rule, sessionIds } = applyToken
    applyToken = null // one-time consume
    if (exclusionMode === 'delete') {
      return writer.applyExclusion(rule, sessionIds).then(applied => applied ?? { updatedPreview: previewRule(rule) })
    }
    return writer.addExclusionRule(rule).then(created => ({ rule: created }))
  })

  ipcMain.handle('storage:remove-rule', (_event, id: unknown) => {
    if (typeof id !== 'number' || !Number.isInteger(id) || id < 0) {
      throw new Error('Invalid rule id')
    }
    return writer.removeExclusionRule(id)
  })

  ipcMain.handle('storage:db-stats', () => db.getDatabaseMaintenanceStats())

  // 在子程序裡跑：等正在跑的索引結束才開始，1GB 資料上 VACUUM 可能 10-30 秒。期間讀取照常，其他寫入與索引要排隊。
  // 已經有一個在排隊或在跑時共用它，拿到同一個結果。
  // 呼叫端負責 UX（loading 狀態）。
  ipcMain.handle('storage:compact', () => writer.compactDatabase())

  // ── 更新檢查 ──

  ipcMain.handle('updates:check', () => checkForUpdates())

  ipcMain.handle('updates:open-release', () => openReleasePage())

  ipcMain.handle('updates:dismiss', (_event, version: unknown) => {
    if (typeof version !== 'string') throw new Error('Invalid version')
    dismissUpdate(version)
  })

  // ── Indexer 手動觸發（D-1.5）──
  // focus auto-trigger 與此 handler 共用 triggerIndexer，in-flight 期間
  // 並發呼叫拿到同一個 Promise，不會重複跑。
  ipcMain.handle('indexer:reindex', () => writer.triggerIndexer(sendIndexerStatus))
}

/** 廣播 indexer 進度到所有 renderer window */
export function sendIndexerStatus(status: IndexerStatus): void {
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send('indexer:status', status)
  }
}
