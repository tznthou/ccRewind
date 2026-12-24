import BetterSqlite3 from 'better-sqlite3'
import { mkdirSync, statSync } from 'node:fs'
import path from 'node:path'
import type { Project, SessionMeta, Message, MessageContext, SearchPage, SearchOptions, SessionSearchPage, SessionTokenStats, SessionFile, FileOperation, OutcomeStatus, DailyUsage, ProjectStats, DistributionItem, WorkPatterns, DailyEfficiency, WasteSession, ProjectHealth, RelatedSession, FileHistoryEntry, SubagentSession, SessionTask, ExclusionRule, ExclusionRuleInput, ExclusionMode, ExclusionPreview, StorageStats, ProjectBreakdown, InactiveSession, DatabaseMaintenanceStats, CompactResult, ApplyExclusionResult } from '../shared/types'
import { isCalendarDate, localMidnightIso } from '../shared/localDate'
import { migrations } from './migrations'
import { COMPACT_SUMMARY_PREFIX, collapseDuplicateUsageRows, toolNamesPerCall, type ToolRow } from './tokenStats'

/** 安全解析 JSON 字串陣列：parse 失敗或非陣列回傳 []，過濾非字串元素 */
function safeParseStringArray(json: string | null | undefined): string[] {
  if (!json) return []
  try {
    const parsed = JSON.parse(json)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((x): x is string => typeof x === 'string')
  } catch {
    return []
  }
}

/** 寫入 messages 時使用的參數型別 */
export interface MessageInput {
  type: string
  uuid: string | null
  role: string | null
  contentText: string | null
  contentJson: string | null
  hasToolUse: boolean
  hasToolResult: boolean
  toolNames: string[]
  timestamp: string | null
  sequence: number
  rawJson: string | null
  inputTokens: number | null
  outputTokens: number | null
  cacheReadTokens: number | null
  cacheCreationTokens: number | null
  model: string | null
  toolErrorCount?: number
  hasImage: boolean
  attributionSkill: string | null
  attributionPlugin: string | null
  attributionMcpServer: string | null
  attributionMcpTool: string | null
  attributionAgent: string | null
  systemSubtype: string | null
  apiErrorStatus: number | null
  /** JSONL 頂層 parentUuid（同檔案樹狀關係中繼資料） */
  parentUuid: string | null
  isCompactSummary: boolean
  isSidechain: boolean
  /** indexer 推導：rewind 造成的棄用分支 */
  isAbandonedBranch: boolean
  /** message_archive 專用：raw_json 所屬 CC 版本（鄰近值回填，見 indexer.ts resolveNearestVersions） */
  version: string | null
  /** frame-link type 的 Artifact 連結 */
  frameUrl: string | null
  /** bridge-session type 的 bridgeSessionId。不寫進 messages 表——它是 session 層級資訊，
   *  同一 session 的每個 bridge-session entry 帶的值都相同，由 insertSession 收斂後存進 sessions */
  bridgeSessionId: string | null
}

/** session_files 寫入用型別 */
export interface SessionFileInput {
  filePath: string
  operation: FileOperation
  count: number
  firstSeenSeq: number
  lastSeenSeq: number
}

/** indexSession 的參數型別 */
export interface IndexSessionParams {
  sessionId: string
  projectId: string
  projectDisplayName: string
  title: string | null
  messageCount: number
  filePath: string
  fileSize: number
  fileMtime: string
  startedAt: string | null
  endedAt: string | null
  summaryText?: string | null
  intentText?: string | null
  outcomeStatus?: OutcomeStatus
  outcomeSignals?: string | null
  durationSeconds?: number | null
  activeDurationSeconds?: number | null
  summaryVersion?: number | null
  tags?: string | null
  filesTouched?: string | null
  toolsUsed?: string | null
  sessionFiles?: SessionFileInput[]
  messages: MessageInput[]
}

/** deleteExcluded 的結果：要不要接著 VACUUM、釋放了多少都從這裡算 */
export interface ExclusionDeletion {
  rule: ExclusionRule
  deletedCount: number
  bytesBefore: number
}

/** getMessages / getMessageContext 共用的 SELECT 欄位清單，與 MessageRow/mapMessageRow 相鄰維護避免加欄漏改 */
const MESSAGE_SELECT = `
  SELECT m.id, m.session_id, m.type, m.role, m.content_text,
         mc.content_json, m.has_tool_use, m.has_tool_result,
         m.tool_names, m.timestamp, m.sequence,
         m.input_tokens, m.output_tokens, m.cache_read_tokens, m.cache_creation_tokens, m.model,
         m.tool_error_count, m.has_image,
         m.attribution_skill, m.attribution_plugin, m.attribution_mcp_server, m.attribution_mcp_tool, m.attribution_agent,
         m.system_subtype, m.api_error_status,
         m.parent_uuid, m.is_compact_summary, m.is_sidechain, m.is_abandoned_branch, m.frame_url
  FROM messages m
  LEFT JOIN message_content mc ON mc.message_id = m.id
`

/** DB SELECT messages 的原始行型別 */
interface MessageRow {
  id: number
  session_id: string
  type: string
  role: string | null
  content_text: string | null
  content_json: string | null
  has_tool_use: number
  has_tool_result: number
  tool_names: string | null
  timestamp: string | null
  sequence: number
  input_tokens: number | null
  output_tokens: number | null
  cache_read_tokens: number | null
  cache_creation_tokens: number | null
  model: string | null
  tool_error_count: number | null
  has_image: number
  attribution_skill: string | null
  attribution_plugin: string | null
  attribution_mcp_server: string | null
  attribution_mcp_tool: string | null
  attribution_agent: string | null
  system_subtype: string | null
  api_error_status: number | null
  parent_uuid: string | null
  is_compact_summary: number
  is_sidechain: number
  is_abandoned_branch: number
  frame_url: string | null
}

/** MessageRow → Message 轉換 */
function mapMessageRow(r: MessageRow): Message {
  return {
    id: r.id,
    sessionId: r.session_id,
    type: r.type as Message['type'],
    role: r.role as Message['role'],
    contentText: r.content_text,
    contentJson: r.content_json,
    hasToolUse: r.has_tool_use === 1,
    hasToolResult: r.has_tool_result === 1,
    toolNames: r.tool_names ? r.tool_names.split(',') : null,
    timestamp: r.timestamp,
    sequence: r.sequence,
    inputTokens: r.input_tokens,
    outputTokens: r.output_tokens,
    cacheReadTokens: r.cache_read_tokens,
    cacheCreationTokens: r.cache_creation_tokens,
    model: r.model,
    toolErrorCount: r.tool_error_count ?? 0,
    hasImage: r.has_image === 1,
    attributionSkill: r.attribution_skill,
    attributionPlugin: r.attribution_plugin,
    attributionMcpServer: r.attribution_mcp_server,
    attributionMcpTool: r.attribution_mcp_tool,
    attributionAgent: r.attribution_agent,
    systemSubtype: r.system_subtype,
    apiErrorStatus: r.api_error_status,
    parentUuid: r.parent_uuid,
    isCompactSummary: r.is_compact_summary === 1,
    isSidechain: r.is_sidechain === 1,
    isAbandonedBranch: r.is_abandoned_branch === 1,
    frameUrl: r.frame_url,
  }
}

interface ExclusionRuleRow {
  id: number
  project_id: string | null
  date_from: string | null
  date_to: string | null
  mode: ExclusionMode
  created_at: string
}

function mapExclusionRuleRow(r: ExclusionRuleRow): ExclusionRule {
  return {
    id: r.id,
    projectId: r.project_id,
    dateFrom: r.date_from,
    dateTo: r.date_to,
    mode: r.mode,
    createdAt: r.created_at,
  }
}

/**
 * now 的本地日期往前 daysAgo 天的本地午夜，轉成 UTC 的 ISO 字串（…T…Z，含毫秒）。
 * 跟 started_at 同格式（Claude Code 寫在 JSONL 的時間戳原樣存進來），可以直接比字串；
 * SQLite 的 datetime() 用空白分隔（2026-10-12 04:00:00），拿來跟 …T…Z 比會錯（'T' 比空白大）。
 * 用當地年月日建構：那一天的午夜照那一天的時差算，中間隔著夏令時間切換也對。
 */
function localMidnightBefore(now: Date, daysAgo: number): string {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo).toISOString()
}

/** 專案健康近期與前期各自的天數。前期的起點、終點都從它算，兩段才會一樣長 */
const HEALTH_WINDOW_DAYS = 7

/**
 * 儀表板「最近 days 天」的起點：今天加前 days − 1 天，7D 就是 7 個日曆天。
 * now 由呼叫端傳入：SQL 的 'now' 直接讀作業系統時鐘，測試釘不住「現在」。
 */
function rangeStart(days: number, now: Date): string {
  return localMidnightBefore(now, days - 1)
}

/** now 往前 7 天的同一個鐘面時間（照當地年月日時分建構：中間隔著夏令時間切換也是同一個鐘面時間），格式同上 */
function sameTimeWeekBefore(now: Date): string {
  return new Date(
    now.getFullYear(), now.getMonth(), now.getDate() - HEALTH_WINDOW_DAYS,
    now.getHours(), now.getMinutes(), now.getSeconds(), now.getMilliseconds(),
  ).toISOString()
}

/** SQL 的 IN (…) 一批最多放幾個值，超過就分批查 */
const SQL_IN_CHUNK_SIZE = 500

/**
 * 跨 session 去重的查詢：count 個 uuid 裡，哪些已經存在別的 session。參數依序是要排除的 session id、count 個 uuid。
 * 只讀 uuid 與 session_id，兩欄都在 idx_messages_uuid 裡（v29），整個查詢不必回頭讀 messages 表。
 * 匯出給測試檢查查詢計畫用。
 */
export function existingUuidsSql(count: number): string {
  return `SELECT uuid FROM messages WHERE session_id != ? AND uuid IN (${Array(count).fill('?').join(',')})`
}

export class Database {
  private db: BetterSqlite3.Database

  /** Subagent 排除子查詢：用於所有面向使用者的 query，只顯示主 session */
  private static readonly EXCLUDE_SUBAGENTS = 'NOT IN (SELECT id FROM subagent_sessions)'

  /** started_at 的本地日期：SQLite 的 'localtime' 照程序的時區算，跟 app 其他地方一樣用電腦目前的時區 */
  private static readonly LOCAL_DATE = "date(started_at, 'localtime')"

  /**
   * @param options.existing 開一個主程序已經建好、migrate 過的 DB（索引 worker 用）：檔案不在就丟錯，
   *   不建空的、也不碰 schema——建立與 migration 只由主程序在啟動時做一次。
   */
  constructor(dbPath: string, options: { existing?: boolean } = {}) {
    const existing = options.existing ?? false
    // :memory: 不需要建目錄
    if (dbPath !== ':memory:' && !existing) {
      mkdirSync(path.dirname(dbPath), { recursive: true })
    }
    this.db = new BetterSqlite3(dbPath, { fileMustExist: existing })
    this.db.pragma('journal_mode = WAL')
    this.db.pragma('foreign_keys = ON')
    if (existing) return
    this.initSchema()
    this.runMigrations()
  }

  /**
   * 之後這條連線只准讀。啟動後所有寫入都歸索引 worker：漏改的寫入在這裡直接丟 SQLITE_READONLY，
   * 不會默默去跟 worker 搶寫入鎖、把主程序卡住。
   */
  blockWrites(): void {
    this.db.pragma('query_only = ON')
  }

  close(): void {
    this.db.close()
  }

  /** ⚠️ 測試專用：接受任意 SQL，禁止接到 IPC handler */
  rawAll<T>(sql: string, ...params: ReadonlyArray<string | number | bigint | Buffer | null>): T[] {
    return this.db.prepare(sql).all(...params) as T[]
  }

  /** ⚠️ 測試專用：執行 DML / DDL（DELETE / UPDATE / INSERT），禁止接到 IPC handler */
  rawExec(sql: string, ...params: ReadonlyArray<string | number | bigint | Buffer | null>): void {
    this.db.prepare(sql).run(...params)
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        session_count INTEGER DEFAULT 0,
        last_activity_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        title TEXT,
        message_count INTEGER DEFAULT 0,
        file_path TEXT NOT NULL,
        file_size INTEGER,
        file_mtime TEXT,
        started_at TEXT,
        ended_at TEXT,
        archived INTEGER DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL REFERENCES sessions(id),
        type TEXT NOT NULL,
        role TEXT,
        content_text TEXT,
        has_tool_use INTEGER DEFAULT 0,
        has_tool_result INTEGER DEFAULT 0,
        tool_names TEXT,
        timestamp TEXT,
        sequence INTEGER NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS message_content (
        message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
        content_json TEXT
      );

      CREATE TABLE IF NOT EXISTS message_archive (
        message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
        raw_json TEXT
      );

      CREATE TABLE IF NOT EXISTS session_files (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        file_path TEXT NOT NULL,
        operation TEXT NOT NULL,
        count INTEGER DEFAULT 1,
        first_seen_seq INTEGER,
        last_seen_seq INTEGER,
        PRIMARY KEY (session_id, file_path, operation)
      );

      CREATE TABLE IF NOT EXISTS subagent_sessions (
        id TEXT PRIMARY KEY,
        parent_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        agent_type TEXT,
        file_path TEXT NOT NULL,
        file_size INTEGER,
        file_mtime TEXT,
        message_count INTEGER DEFAULT 0,
        started_at TEXT,
        ended_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS exclusion_rules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id TEXT REFERENCES projects(id),
        date_from TEXT,
        date_to TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        CHECK (project_id IS NOT NULL OR date_from IS NOT NULL OR date_to IS NOT NULL)
      );

      CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, sequence);
      CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_id, started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_session_files_path ON session_files(file_path);
      CREATE INDEX IF NOT EXISTS idx_session_files_session ON session_files(session_id);
      CREATE INDEX IF NOT EXISTS idx_subagent_parent ON subagent_sessions(parent_session_id);
      CREATE INDEX IF NOT EXISTS idx_exclusion_project ON exclusion_rules(project_id);
    `)

    // FTS5 虛擬表不支援 IF NOT EXISTS，先查 sqlite_master
    const ftsExists = this.db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='messages_fts'",
    ).get()

    if (!ftsExists) {
      this.db.exec(`
        CREATE VIRTUAL TABLE messages_fts USING fts5(
          content_text,
          content='messages',
          content_rowid='id',
          tokenize='unicode61'
        );

        CREATE TRIGGER messages_ai AFTER INSERT ON messages BEGIN
          INSERT INTO messages_fts(rowid, content_text) VALUES (new.id, new.content_text);
        END;

        CREATE TRIGGER messages_ad AFTER DELETE ON messages BEGIN
          INSERT INTO messages_fts(messages_fts, rowid, content_text) VALUES ('delete', old.id, old.content_text);
        END;
      `)
    }

    // schema_version 表
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_version (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL DEFAULT (datetime('now')),
        description TEXT
      );
    `)
    const hasBaseline = this.db.prepare('SELECT version FROM schema_version WHERE version = 0').get()
    if (!hasBaseline) {
      this.db.prepare("INSERT INTO schema_version (version, description) VALUES (0, 'baseline')").run()
    }
  }

  /** 依序執行尚未套用的 migrations */
  private runMigrations(): void {
    // 刻意不在結尾 VACUUM：free pages 會透過 Storage 維護 card 顯示「可回收空間」，
    // 由 user 主動觸發 compact。啟動時強制 VACUUM 會讓大 DB（~1GB+）卡 10-30 秒，
    // 也跟 v1.9.1 引入的手動 compact UX 衝突。
    const current = this.getSchemaVersion()
    for (const m of migrations) {
      if (m.version <= current) continue
      const migrate = this.db.transaction(() => {
        m.up(this.db)
        this.db.prepare('INSERT INTO schema_version (version, description) VALUES (?, ?)').run(m.version, m.description)
      })
      migrate()
    }
  }

  /** 取得目前 schema 版本 */
  getSchemaVersion(): number {
    const row = this.db.prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number | null }
    return row?.v ?? 0
  }

  // ── Projects ──

  upsertProject(id: string, displayName: string): void {
    this.db.prepare(`
      INSERT INTO projects (id, display_name)
      VALUES (?, ?)
      ON CONFLICT(id) DO UPDATE SET display_name = excluded.display_name
    `).run(id, displayName)
  }

  updateProjectStats(projectId: string): void {
    this.db.prepare(`
      UPDATE projects SET
        session_count = (SELECT COUNT(*) FROM sessions WHERE project_id = ? AND id ${Database.EXCLUDE_SUBAGENTS}),
        last_activity_at = (SELECT MAX(ended_at) FROM sessions WHERE project_id = ? AND id ${Database.EXCLUDE_SUBAGENTS})
      WHERE id = ?
    `).run(projectId, projectId, projectId)
  }

  getProjects(): Project[] {
    const rows = this.db.prepare(
      'SELECT id, display_name, session_count, last_activity_at FROM projects ORDER BY last_activity_at DESC',
    ).all() as Array<{
      id: string
      display_name: string
      session_count: number
      last_activity_at: string | null
    }>

    return rows.map(r => ({
      id: r.id,
      displayName: r.display_name,
      sessionCount: r.session_count,
      lastActivityAt: r.last_activity_at,
    }))
  }

  // ── Sessions ──

  getSessionMtime(sessionId: string): string | null {
    const row = this.db.prepare(
      'SELECT file_mtime FROM sessions WHERE id = ?',
    ).get(sessionId) as { file_mtime: string } | undefined

    return row?.file_mtime ?? null
  }

  getSessions(projectId: string): SessionMeta[] {
    const rows = this.db.prepare(
      `SELECT s.id, s.project_id, s.title, s.message_count, s.started_at, s.ended_at, s.archived,
              s.summary_text, s.intent_text, s.outcome_status, s.duration_seconds, s.active_duration_seconds, s.summary_version,
              s.tags, s.files_touched, s.tools_used, s.total_input_tokens, s.total_output_tokens, s.has_remote_control, s.bridge_session_id,
              CASE WHEN st.session_id IS NOT NULL THEN 1 ELSE 0 END AS starred
       FROM sessions s
       LEFT JOIN session_stars st ON s.id = st.session_id
       WHERE s.project_id = ?
         AND s.id ${Database.EXCLUDE_SUBAGENTS}
       ORDER BY s.started_at DESC`,
    ).all(projectId) as Array<{
      id: string
      project_id: string
      title: string | null
      message_count: number
      started_at: string | null
      ended_at: string | null
      archived: number
      summary_text: string | null
      intent_text: string | null
      outcome_status: string | null
      duration_seconds: number | null
      active_duration_seconds: number | null
      summary_version: number | null
      tags: string | null
      files_touched: string | null
      tools_used: string | null
      total_input_tokens: number | null
      total_output_tokens: number | null
      has_remote_control: number
      bridge_session_id: string | null
      starred: number
    }>

    return rows.map(r => ({
      id: r.id,
      projectId: r.project_id,
      title: r.title,
      messageCount: r.message_count,
      startedAt: r.started_at,
      endedAt: r.ended_at,
      archived: r.archived === 1,
      summaryText: r.summary_text,
      intentText: r.intent_text,
      outcomeStatus: (r.outcome_status as OutcomeStatus) ?? null,
      durationSeconds: r.duration_seconds,
      activeDurationSeconds: r.active_duration_seconds,
      summaryVersion: r.summary_version,
      tags: r.tags,
      filesTouched: r.files_touched,
      toolsUsed: r.tools_used,
      totalInputTokens: r.total_input_tokens,
      totalOutputTokens: r.total_output_tokens,
      hasRemoteControl: r.has_remote_control === 1,
      bridgeSessionId: r.bridge_session_id,
      starred: r.starred === 1,
    }))
  }

  setSessionStarred(sessionId: string, starred: boolean): void {
    const exists = this.db.prepare('SELECT 1 FROM sessions WHERE id = ?').get(sessionId)
    if (!exists) throw new Error('Session not found')
    if (starred) {
      this.db.prepare('INSERT OR IGNORE INTO session_stars (session_id) VALUES (?)').run(sessionId)
    } else {
      this.db.prepare('DELETE FROM session_stars WHERE session_id = ?').run(sessionId)
    }
  }

  /** 將掃描不到的 session 標記為 archived（JSONL 已從磁碟消失），排除 subagent sessions。回傳實際標記的筆數。 */
  archiveStaleSessionsExcept(keepIds: Set<string>): number {
    const allRows = this.db.prepare(`SELECT id FROM sessions WHERE archived = 0 AND id ${Database.EXCLUDE_SUBAGENTS}`).all() as Array<{ id: string }>
    const archiveStmt = this.db.prepare('UPDATE sessions SET archived = 1 WHERE id = ?')
    let archived = 0
    const doArchive = this.db.transaction(() => {
      for (const row of allRows) {
        if (!keepIds.has(row.id)) {
          archiveStmt.run(row.id)
          archived++
        }
      }
    })
    doArchive()
    return archived
  }

  /**
   * 將磁碟上已消失的 subagent 標記為 archived，回傳實際標記的筆數。
   *
   * 不刪除：subagent 的 parent session 一旦從磁碟消失，index.db 的副本就是那段對話
   * 唯一還存在的地方。ccRewind 對 ~/.claude/ 是唯讀觀察者，沒有資格替使用者裁決
   * 這份資料的生死；要清掉是 storage 管理（使用者主動決定）的職責。
   */
  archiveStaleSubagents(keepIds: Set<string>): number {
    const rows = this.db.prepare('SELECT id FROM subagent_sessions').all() as Array<{ id: string }>
    const stale = rows.filter(r => !keepIds.has(r.id))
    if (stale.length === 0) return 0
    // archived = 0 條件讓 changes 只計真正發生的變更，重跑不會灌水
    const archiveStmt = this.db.prepare('UPDATE sessions SET archived = 1 WHERE id = ? AND archived = 0')
    let archived = 0
    const doArchive = this.db.transaction(() => {
      for (const row of stale) {
        archived += archiveStmt.run(row.id).changes
      }
    })
    doArchive()
    return archived
  }

  /** 一次取得所有 session 的 file_mtime + archived 狀態（增量索引批次比對用） */
  getAllSessionMtimes(): Map<string, { mtime: string; archived: boolean; summaryVersion: number | null }> {
    const rows = this.db.prepare('SELECT id, file_mtime, archived, summary_version FROM sessions').all() as Array<{ id: string; file_mtime: string; archived: number; summary_version: number | null }>
    const map = new Map<string, { mtime: string; archived: boolean; summaryVersion: number | null }>()
    for (const r of rows) {
      map.set(r.id, { mtime: r.file_mtime, archived: r.archived === 1, summaryVersion: r.summary_version })
    }
    return map
  }

  /** 取得匯出所需的 session metadata（含專案名稱） */
  getSessionForExport(sessionId: string): {
    title: string | null
    projectName: string
    startedAt: string | null
    endedAt: string | null
  } | null {
    const row = this.db.prepare(
      'SELECT s.title, p.display_name AS project_name, s.started_at, s.ended_at FROM sessions s JOIN projects p ON p.id = s.project_id WHERE s.id = ?',
    ).get(sessionId) as {
      title: string | null
      project_name: string
      started_at: string | null
      ended_at: string | null
    } | undefined

    if (!row) return null
    return {
      title: row.title,
      projectName: row.project_name,
      startedAt: row.started_at,
      endedAt: row.ended_at,
    }
  }

  // ── Subagent sessions ──

  /** 寫入 subagent session 記錄（upsert：重複 id 更新 mtime/count） */
  indexSubagentSession(params: {
    id: string
    parentSessionId: string
    agentType: string | null
    filePath: string
    fileSize: number | null
    fileMtime: string | null
    messageCount: number
    startedAt: string | null
    endedAt: string | null
  }): void {
    this.db.prepare(`
      INSERT INTO subagent_sessions (id, parent_session_id, agent_type, file_path, file_size, file_mtime, message_count, started_at, ended_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        agent_type = excluded.agent_type,
        file_size = excluded.file_size,
        file_mtime = excluded.file_mtime,
        message_count = excluded.message_count,
        started_at = excluded.started_at,
        ended_at = excluded.ended_at
    `).run(
      params.id, params.parentSessionId, params.agentType,
      params.filePath, params.fileSize, params.fileMtime,
      params.messageCount, params.startedAt, params.endedAt,
    )
  }

  /** 取得指定 parent session 下的所有 subagent sessions */
  getSubagentSessions(parentSessionId: string): SubagentSession[] {
    const rows = this.db.prepare(
      `SELECT id, parent_session_id, agent_type, file_path, file_size, file_mtime,
              message_count, started_at, ended_at, created_at
       FROM subagent_sessions WHERE parent_session_id = ? ORDER BY started_at`,
    ).all(parentSessionId) as Array<{
      id: string
      parent_session_id: string
      agent_type: string | null
      file_path: string
      file_size: number | null
      file_mtime: string | null
      message_count: number
      started_at: string | null
      ended_at: string | null
      created_at: string
    }>

    return rows.map(r => ({
      id: r.id,
      parentSessionId: r.parent_session_id,
      agentType: r.agent_type,
      filePath: r.file_path,
      fileSize: r.file_size,
      fileMtime: r.file_mtime,
      messageCount: r.message_count,
      startedAt: r.started_at,
      endedAt: r.ended_at,
      createdAt: r.created_at,
    }))
  }

  /** 刪除指定 parent session 的所有 subagent sessions */
  deleteSubagentSessions(parentSessionId: string): void {
    this.db.prepare('DELETE FROM subagent_sessions WHERE parent_session_id = ?').run(parentSessionId)
  }

  /** 刪除單一 subagent session（含對應的 sessions/messages 資料） */
  deleteSubagentSession(subagentId: string): void {
    const doDelete = this.db.transaction(() => {
      this.db.prepare('DELETE FROM messages WHERE session_id = ?').run(subagentId)
      this.db.prepare('DELETE FROM session_files WHERE session_id = ?').run(subagentId)
      this.db.prepare('DELETE FROM sessions WHERE id = ?').run(subagentId)
      this.db.prepare('DELETE FROM subagent_sessions WHERE id = ?').run(subagentId)
    })
    doDelete()
  }

  /** 取得指定 parent session 的所有 subagent ID */
  getSubagentSessionIds(parentSessionId: string): string[] {
    const rows = this.db.prepare('SELECT id FROM subagent_sessions WHERE parent_session_id = ?').all(parentSessionId) as Array<{ id: string }>
    return rows.map(r => r.id)
  }

  /**
   * 在單一寫入 transaction 中執行多個 DB 操作，回傳 fn 的結果。
   * 用 IMMEDIATE：呼叫端都是先讀（檢查）再寫。預設的 DEFERRED 在 WAL 下讀完才升級成寫入，中間有別的連線
   * 寫過就直接丟 SQLITE_BUSY_SNAPSHOT，不會等 busy timeout；而且讀到寫之間的檢查也不算數。
   */
  runTransaction<T>(fn: () => T): T {
    return this.db.transaction(fn).immediate()
  }

  /** 一次取得所有 subagent sessions 的 file_mtime（增量比對用） */
  getAllSubagentMtimes(): Map<string, { mtime: string; archived: boolean }> {
    // archived 只存在 sessions 表，但增量比對需要它才能讓 archive 可逆
    const rows = this.db.prepare(`
      SELECT sub.id, sub.file_mtime, s.archived
      FROM subagent_sessions sub
      LEFT JOIN sessions s ON s.id = sub.id
    `).all() as Array<{ id: string; file_mtime: string | null; archived: number | null }>
    const map = new Map<string, { mtime: string; archived: boolean }>()
    for (const r of rows) {
      if (r.file_mtime) map.set(r.id, { mtime: r.file_mtime, archived: r.archived === 1 })
    }
    return map
  }

  /** 檢查 session 是否存在於 DB（exclusion rules 排除後該 row 已刪除）*/
  hasSession(sessionId: string): boolean {
    const row = this.db.prepare('SELECT 1 FROM sessions WHERE id = ?').get(sessionId)
    return row !== undefined
  }

  /**
   * 已完整索引（summary_version 不是 NULL）的 session 在 DB 裡那份的 started_at 與 project_id；不在 DB、或
   * summary_version 是 NULL 回 undefined。已完整索引的列 started_at 也可能是 NULL（純 replay 補寫的 metadata-only parent）
   */
  getIndexedCopy(sessionId: string): { startedAt: string | null; projectId: string } | undefined {
    const row = this.db.prepare('SELECT started_at, project_id FROM sessions WHERE id = ? AND summary_version IS NOT NULL')
      .get(sessionId) as { started_at: string | null; project_id: string } | undefined
    return row && { startedAt: row.started_at, projectId: row.project_id }
  }

  // ── Session tasks（~/.claude/tasks/{sessionId}/{N}.json）──

  /** UPSERT 一筆 session task，PK 為 (session_id, task_id) */
  indexSessionTask(params: {
    sessionId: string
    taskId: string
    subject: string
    description: string | null
    activeForm: string | null
    status: string
    blocks: string[]
    blockedBy: string[]
    filePath: string
    fileSize: number | null
    fileMtime: string | null
  }): void {
    this.db.prepare(`
      INSERT INTO session_tasks (
        session_id, task_id, subject, description, active_form, status,
        blocks_json, blocked_by_json, file_path, file_size, file_mtime
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id, task_id) DO UPDATE SET
        subject = excluded.subject,
        description = excluded.description,
        active_form = excluded.active_form,
        status = excluded.status,
        blocks_json = excluded.blocks_json,
        blocked_by_json = excluded.blocked_by_json,
        file_path = excluded.file_path,
        file_size = excluded.file_size,
        file_mtime = excluded.file_mtime,
        updated_at = datetime('now')
    `).run(
      params.sessionId, params.taskId, params.subject, params.description,
      params.activeForm, params.status,
      JSON.stringify(params.blocks), JSON.stringify(params.blockedBy),
      params.filePath, params.fileSize, params.fileMtime,
    )
  }

  /** 取得指定 session 的 task 清單，依 task_id 數字順序排序（避免 "10" < "2" 字串比較） */
  getSessionTasks(sessionId: string): SessionTask[] {
    const rows = this.db.prepare(
      `SELECT session_id, task_id, subject, description, active_form, status,
              blocks_json, blocked_by_json, file_path, file_size, file_mtime,
              created_at, updated_at
       FROM session_tasks WHERE session_id = ?
       ORDER BY CAST(task_id AS INTEGER), task_id`,
    ).all(sessionId) as Array<{
      session_id: string
      task_id: string
      subject: string
      description: string | null
      active_form: string | null
      status: string
      blocks_json: string
      blocked_by_json: string
      file_path: string
      file_size: number | null
      file_mtime: string | null
      created_at: string
      updated_at: string
    }>

    return rows.map(r => ({
      sessionId: r.session_id,
      taskId: r.task_id,
      subject: r.subject,
      description: r.description,
      activeForm: r.active_form,
      status: r.status,
      blocks: safeParseStringArray(r.blocks_json),
      blockedBy: safeParseStringArray(r.blocked_by_json),
      filePath: r.file_path,
      fileSize: r.file_size,
      fileMtime: r.file_mtime,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }))
  }

  /** 一次取得所有 task 的 file_mtime（增量比對用）。
   *  key 格式：`${sessionId}/${taskId}`——main session id 不含 '/'，無 collision。 */
  getAllTaskMtimes(): Map<string, string> {
    const rows = this.db.prepare(
      'SELECT session_id, task_id, file_mtime FROM session_tasks',
    ).all() as Array<{ session_id: string; task_id: string; file_mtime: string | null }>
    const map = new Map<string, string>()
    for (const r of rows) {
      if (r.file_mtime) map.set(`${r.session_id}/${r.task_id}`, r.file_mtime)
    }
    return map
  }

  // ── UUID dedup helper ──

  /** 查詢 DB 中已存在的 uuid（用於跨 session 去重 resumed session replay） */
  getExistingUuids(uuids: string[], excludeSessionId: string): Set<string> {
    const result = new Set<string>()
    for (let i = 0; i < uuids.length; i += SQL_IN_CHUNK_SIZE) {
      const chunk = uuids.slice(i, i + SQL_IN_CHUNK_SIZE)
      const rows = this.db.prepare(existingUuidsSql(chunk.length))
        .all(excludeSessionId, ...chunk) as Array<{ uuid: string }>
      for (const r of rows) result.add(r.uuid)
    }
    return result
  }

  // ── Atomic session indexing ──

  indexSession(params: IndexSessionParams): void {
    const doIndex = this.db.transaction(() => {
      this.db.prepare('DELETE FROM messages WHERE session_id = ?').run(params.sessionId)
      // 清除 sessions_fts 中的舊資料（external content 模式需手動維護）
      const oldSession = this.db.prepare('SELECT rowid, title, tags, files_touched, summary_text, intent_text FROM sessions WHERE id = ?').get(params.sessionId) as
        { rowid: number; title: string | null; tags: string | null; files_touched: string | null; summary_text: string | null; intent_text: string | null } | undefined
      if (oldSession) {
        this.db.prepare(
          "INSERT INTO sessions_fts(sessions_fts, rowid, title, tags, files_touched, summary_text, intent_text) VALUES ('delete', ?, ?, ?, ?, ?, ?)",
        ).run(oldSession.rowid, oldSession.title ?? '', oldSession.tags ?? '', oldSession.files_touched ?? '', oldSession.summary_text ?? '', oldSession.intent_text ?? '')
      }
      this.db.prepare('DELETE FROM session_files WHERE session_id = ?').run(params.sessionId)
      // 舊 sessions 列一刪，ON DELETE CASCADE 會帶走掛在它底下的 subagent_sessions。原始檔還在的 subagent
      // 之後的掃描會補回來，原始檔已被清掉的就再也接不回 parent，還會被當成主 session 列出來。
      // 所以先整列存下，新的 parent 列插好之後原樣放回（照抄所有欄位，日後加欄位也不會漏）
      const keptSubagents = this.db.prepare('SELECT * FROM subagent_sessions WHERE parent_session_id = ?')
        .all(params.sessionId) as Array<Record<string, unknown>>
      this.db.prepare('DELETE FROM sessions WHERE id = ?').run(params.sessionId)
      this.upsertProject(params.projectId, params.projectDisplayName)
      // 計算 token 彙總
      let totalInput = 0
      let totalOutput = 0
      for (const m of params.messages) {
        if (m.inputTokens != null) totalInput += m.inputTokens
        if (m.outputTokens != null) totalOutput += m.outputTokens
      }
      // bridge-session type 貫穿整個 session 生命週期、非逐輪出現，故用「存在與否」
      // 判斷整個 session 是否曾透過 remote-control 連線，而非逐訊息標記
      const hasRemoteControl = params.messages.some(m => m.type === 'bridge-session')
      // 同一 session 的每個 bridge-session entry 帶的都是同一個 bridgeSessionId，取第一個非空即可。
      // 這是那些 entry 唯一有用的資訊（它們沒有 timestamp 也沒有內容），且原檔被 30 天清理後
      // 就再也取不到，所以在索引當下就存進 session 層級。
      const bridgeSessionId = params.messages.find(m => m.bridgeSessionId)?.bridgeSessionId ?? null
      const insertResult = this.db.prepare(`
        INSERT INTO sessions (id, project_id, title, message_count, file_path, file_size, file_mtime, started_at, ended_at,
          summary_text, intent_text, outcome_status, outcome_signals, duration_seconds, active_duration_seconds, summary_version,
          tags, files_touched, tools_used, total_input_tokens, total_output_tokens, has_remote_control, bridge_session_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        params.sessionId, params.projectId, params.title, params.messageCount,
        params.filePath, params.fileSize, params.fileMtime,
        params.startedAt, params.endedAt,
        params.summaryText ?? null, params.intentText ?? null,
        params.outcomeStatus ?? null, params.outcomeSignals ?? null,
        params.durationSeconds ?? null, params.activeDurationSeconds ?? null, params.summaryVersion ?? null,
        params.tags ?? null,
        params.filesTouched ?? null, params.toolsUsed ?? null,
        totalInput || null, totalOutput || null,
        hasRemoteControl ? 1 : 0,
        bridgeSessionId,
      )
      if (keptSubagents.length > 0) {
        const columns = Object.keys(keptSubagents[0])
        const restoreSubagent = this.db.prepare(
          `INSERT INTO subagent_sessions (${columns.join(', ')}) VALUES (${columns.map(c => `@${c}`).join(', ')})`,
        )
        for (const row of keptSubagents) restoreSubagent.run(row)
      }
      // 新增 sessions_fts 條目（用 INSERT 回傳的 rowid 避免多餘查詢）
      this.db.prepare(
        'INSERT INTO sessions_fts(rowid, title, tags, files_touched, summary_text, intent_text) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(insertResult.lastInsertRowid, params.title ?? '', params.tags ?? '', params.filesTouched ?? '', params.summaryText ?? '', params.intentText ?? '')
      // 寫入 session_files
      if (params.sessionFiles && params.sessionFiles.length > 0) {
        const insertFile = this.db.prepare(`
          INSERT INTO session_files (session_id, file_path, operation, count, first_seen_seq, last_seen_seq)
          VALUES (?, ?, ?, ?, ?, ?)
        `)
        for (const f of params.sessionFiles) {
          insertFile.run(params.sessionId, f.filePath, f.operation, f.count, f.firstSeenSeq, f.lastSeenSeq)
        }
      }
      const insertMsg = this.db.prepare(`
        INSERT INTO messages (session_id, type, role, content_text, has_tool_use, has_tool_result, tool_names, timestamp, sequence, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, model, uuid, tool_error_count, has_image, attribution_skill, attribution_plugin, attribution_mcp_server, attribution_mcp_tool, attribution_agent, system_subtype, api_error_status, parent_uuid, is_compact_summary, is_sidechain, is_abandoned_branch, frame_url)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      const insertContent = this.db.prepare(
        'INSERT INTO message_content (message_id, content_json) VALUES (?, ?)',
      )
      const insertArchive = this.db.prepare(
        'INSERT INTO message_archive (message_id, raw_json, version) VALUES (?, ?, ?)',
      )
      for (const m of params.messages) {
        const result = insertMsg.run(
          params.sessionId, m.type, m.role, m.contentText,
          m.hasToolUse ? 1 : 0, m.hasToolResult ? 1 : 0,
          m.toolNames.length > 0 ? m.toolNames.join(',') : null,
          m.timestamp, m.sequence,
          m.inputTokens, m.outputTokens, m.cacheReadTokens, m.cacheCreationTokens, m.model,
          m.uuid,
          m.toolErrorCount ?? 0,
          m.hasImage ? 1 : 0,
          m.attributionSkill, m.attributionPlugin, m.attributionMcpServer, m.attributionMcpTool, m.attributionAgent,
          m.systemSubtype, m.apiErrorStatus,
          m.parentUuid, m.isCompactSummary ? 1 : 0, m.isSidechain ? 1 : 0, m.isAbandonedBranch ? 1 : 0,
          m.frameUrl,
        )
        const msgId = result.lastInsertRowid
        if (m.contentJson != null) {
          insertContent.run(msgId, m.contentJson)
        }
        if (m.rawJson != null) {
          insertArchive.run(msgId, m.rawJson, m.version)
        }
      }
    })

    doIndex()
  }

  // ── Messages ─���

  getMessages(sessionId: string): Message[] {
    const rows = this.db.prepare(
      `${MESSAGE_SELECT} WHERE m.session_id = ? ORDER BY m.sequence`,
    ).all(sessionId) as Array<MessageRow>

    return rows.map(mapMessageRow)
  }

  /** 取得指定訊息及其前後 range 則訊息（搜尋結果上下文預覽） */
  getMessageContext(messageId: number, range = 2): MessageContext {
    const target = this.db.prepare(`${MESSAGE_SELECT} WHERE m.id = ?`).get(messageId) as MessageRow | undefined

    if (!target) {
      return { target: null, before: [], after: [] }
    }

    const beforeRows = this.db.prepare(
      `${MESSAGE_SELECT} WHERE m.session_id = ? AND m.sequence < ? AND m.sequence >= ? ORDER BY m.sequence`,
    ).all(target.session_id, target.sequence, target.sequence - range) as MessageRow[]

    const afterRows = this.db.prepare(
      `${MESSAGE_SELECT} WHERE m.session_id = ? AND m.sequence > ? AND m.sequence <= ? ORDER BY m.sequence`,
    ).all(target.session_id, target.sequence, target.sequence + range) as MessageRow[]

    return {
      target: mapMessageRow(target),
      before: beforeRows.map(mapMessageRow),
      after: afterRows.map(mapMessageRow),
    }
  }

  // ── FTS5 Search ──

  static readonly SEARCH_PAGE_SIZE = 30
  /** 兩種搜尋單次最多回傳的筆數，呼叫端給更大的 limit 也只到這裡 */
  private static readonly MAX_SEARCH_LIMIT = 100

  private static readonly VALID_OUTCOMES = new Set(['committed', 'tested', 'in-progress', 'quick-qa'])
  private static parseOutcomeStatus(v: string | null): OutcomeStatus {
    return v && Database.VALID_OUTCOMES.has(v) ? v as OutcomeStatus : null
  }

  /** FTS5 安全引號包裹：對含分詞符號的查詢包引號，並跳脫內部引號 */
  private static fts5QuoteIfNeeded(query: string): string {
    if (/[/.\\-]/.test(query) && !query.startsWith('"')) {
      return `"${query.replace(/"/g, '""')}"`
    }
    return query
  }

  search(query: string, projectId?: string | null, offset = 0, limit = Database.SEARCH_PAGE_SIZE, options?: SearchOptions): SearchPage {
    limit = Math.min(limit, Database.MAX_SEARCH_LIMIT)
    query = Database.fts5QuoteIfNeeded(query)
    try {
      let sql = `
        SELECT
          m.id AS message_id,
          m.session_id,
          s.title AS session_title,
          s.project_id,
          p.display_name AS project_name,
          snippet(messages_fts, 0, x'EE8080', x'EE8081', '...', 128) AS snippet,
          m.timestamp,
          s.started_at AS session_started_at
        FROM messages_fts
        JOIN messages m ON m.id = messages_fts.rowid
        JOIN sessions s ON s.id = m.session_id
        JOIN projects p ON p.id = s.project_id
        WHERE messages_fts MATCH ?
          AND m.type NOT IN ('last-prompt', 'queue-operation')
          AND s.id ${Database.EXCLUDE_SUBAGENTS}
      `
      const params: (string | number | null)[] = [query]

      if (projectId) {
        sql += ' AND s.project_id = ?'
        params.push(projectId)
      }
      // 日期是電腦目前時區的日期，起訖換成本地午夜的時刻在 JS 算，跟排除規則同一套（buildExclusionWhere）。
      // 不是真的日期就不篩：02-30 會滾到別的月份，格式不對的算不出時刻
      if (options?.dateFrom && isCalendarDate(options.dateFrom)) {
        sql += ' AND julianday(s.started_at) >= julianday(?)'
        params.push(localMidnightIso(options.dateFrom))
      }
      if (options?.dateTo && isCalendarDate(options.dateTo)) {
        sql += ' AND julianday(s.started_at) < julianday(?)'
        params.push(localMidnightIso(options.dateTo, 1))
      }

      sql += options?.sortBy === 'date' ? ' ORDER BY m.timestamp DESC, m.id DESC' : ' ORDER BY rank, m.id DESC'
      sql += ' LIMIT ? OFFSET ?'
      params.push(limit + 1, offset) // 多取 1 筆判斷 hasMore

      const rows = this.db.prepare(sql).all(...params) as Array<{
        message_id: number
        session_id: string
        session_title: string | null
        project_id: string
        project_name: string
        snippet: string
        timestamp: string | null
        session_started_at: string | null
      }>

      const hasMore = rows.length > limit
      if (hasMore) rows.pop()
      const results = rows.map(r => ({
        sessionId: r.session_id,
        sessionTitle: r.session_title,
        projectId: r.project_id,
        projectName: r.project_name,
        messageId: r.message_id,
        snippet: r.snippet,
        timestamp: r.timestamp,
        sessionStartedAt: r.session_started_at,
      }))

      return { results, offset, hasMore }
    } catch {
      // FTS5 查詢失敗（語法錯誤、未關閉的引號等）→ 回傳空頁
      return { results: [], offset, hasMore: false }
    }
  }

  /** 搜尋 session 標題 / 標籤 / 檔案路徑 / 摘要 / 意圖 */
  searchSessions(query: string, projectId?: string | null, offset = 0, limit = Database.SEARCH_PAGE_SIZE, options?: SearchOptions): SessionSearchPage {
    limit = Math.min(limit, Database.MAX_SEARCH_LIMIT)
    query = Database.fts5QuoteIfNeeded(query)
    try {
      let sql = `
        SELECT
          s.id AS session_id,
          s.title AS session_title,
          s.project_id,
          p.display_name AS project_name,
          s.tags,
          s.files_touched,
          snippet(sessions_fts, -1, x'EE8080', x'EE8081', '...', 128) AS snippet,
          s.started_at,
          s.outcome_status
        FROM sessions_fts
        JOIN sessions s ON s.rowid = sessions_fts.rowid
        JOIN projects p ON p.id = s.project_id
        WHERE sessions_fts MATCH ?
          AND s.id ${Database.EXCLUDE_SUBAGENTS}
      `
      const params: (string | number | null)[] = [query]

      if (projectId) {
        sql += ' AND s.project_id = ?'
        params.push(projectId)
      }
      // 同 search()：起訖換成本地午夜的時刻在 JS 算，不是真的日期就不篩
      if (options?.dateFrom && isCalendarDate(options.dateFrom)) {
        sql += ' AND julianday(s.started_at) >= julianday(?)'
        params.push(localMidnightIso(options.dateFrom))
      }
      if (options?.dateTo && isCalendarDate(options.dateTo)) {
        sql += ' AND julianday(s.started_at) < julianday(?)'
        params.push(localMidnightIso(options.dateTo, 1))
      }

      sql += options?.sortBy === 'date' ? ' ORDER BY s.started_at DESC, s.rowid DESC' : ' ORDER BY rank, s.rowid DESC'
      sql += ' LIMIT ? OFFSET ?'
      params.push(limit + 1, offset)

      const rows = this.db.prepare(sql).all(...params) as Array<{
        session_id: string
        session_title: string | null
        project_id: string
        project_name: string
        tags: string | null
        files_touched: string | null
        snippet: string
        started_at: string | null
        outcome_status: string | null
      }>

      const hasMore = rows.length > limit
      if (hasMore) rows.pop()
      const results = rows.map(r => ({
        sessionId: r.session_id,
        sessionTitle: r.session_title,
        projectId: r.project_id,
        projectName: r.project_name,
        tags: r.tags,
        filesTouched: r.files_touched,
        snippet: r.snippet,
        startedAt: r.started_at,
        outcomeStatus: Database.parseOutcomeStatus(r.outcome_status),
      }))

      return { results, offset, hasMore }
    } catch {
      return { results: [], offset, hasMore: false }
    }
  }

  // ── Token Stats ──

  getSessionTokenStats(sessionId: string): SessionTokenStats {
    // input_tokens > 0：`<synthetic>`（Claude Code 本機寫的 thinking）與不回報 usage 的供應商是全 0 的列，
    // 不是 API 呼叫——留著會讓模型欄多一個、圖掉到 0、下一輪被算成「暴增」
    const rows = this.db.prepare(`
      SELECT sequence, timestamp,
             input_tokens, output_tokens,
             cache_read_tokens, cache_creation_tokens, model
      FROM messages
      WHERE session_id = ? AND input_tokens > 0
      ORDER BY sequence
    `).all(sessionId) as Array<{
      sequence: number
      timestamp: string | null
      input_tokens: number
      output_tokens: number
      cache_read_tokens: number
      cache_creation_tokens: number
      model: string | null
    }>
    // 只收合「證明不了索引時做過 requestId 去重」的 session。去重過的再收合只會多出誤判——rewind 後換一句
    // token 數相同的話重送，棄用分支那次呼叫會跟新分支第一次呼叫三欄全等又相鄰。去重過的證據：
    // - 有 parent_uuid：v1.18.0（schema v22）起索引的都有，去重在 v1.7.2 就上線了
    // - 有 NULL 用量列：去重把同一次回應前面的列設成 NULL
    // 兩者都沒有的是 v1.18.0 前索引、原檔已清、不會再重索引的舊資料（2026-09-30 實測 92 個，
    // 其中 47 個帶著全部 5,150 組相鄰全等；這些組之間都沒有夾著新的真人訊息，不是 rewind）。
    const { deduplicated } = this.db.prepare(`
      SELECT EXISTS (
        SELECT 1 FROM messages WHERE session_id = ?
          AND (parent_uuid IS NOT NULL OR (role = 'assistant' AND input_tokens IS NULL))
      ) AS deduplicated
    `).get(sessionId) as { deduplicated: number }
    const calls = deduplicated ? rows : collapseDuplicateUsageRows(rows)

    const toolRows = this.db.prepare(`
      SELECT sequence, tool_names FROM messages
      WHERE session_id = ? AND role = 'assistant'
        AND tool_names IS NOT NULL AND tool_names <> ''
      ORDER BY sequence
    `).all(sessionId) as ToolRow[]
    const toolsPerCall = toolNamesPerCall(calls, toolRows)

    // 舊資料（v22 加旗標前索引、原檔已清）的壓縮摘要沒有旗標，只能靠固定的開頭文字認；
    // 限 user 的真人列，tool_result 裡剛好引用這句話的不算。前綴沒有 LIKE 的萬用字元（% 或 _）。
    const compactions = this.db.prepare(`
      SELECT sequence FROM messages
      WHERE session_id = ? AND type = 'user' AND role = 'user'
        AND (is_compact_summary = 1 OR (has_tool_result = 0 AND content_text LIKE ?))
      ORDER BY sequence
    `).all(sessionId, `${COMPACT_SUMMARY_PREFIX}%`) as Array<{ sequence: number }>

    let totalInput = 0
    let totalOutput = 0
    let totalCacheRead = 0
    let totalCacheCreation = 0
    const modelCounts = new Map<string, number>()

    const turns: SessionTokenStats['turns'] = calls.map((r, i) => {
      totalInput += r.input_tokens
      totalOutput += r.output_tokens
      totalCacheRead += r.cache_read_tokens
      totalCacheCreation += r.cache_creation_tokens
      if (r.model) modelCounts.set(r.model, (modelCounts.get(r.model) ?? 0) + 1)

      return {
        sequence: r.sequence,
        timestamp: r.timestamp,
        inputTokens: r.input_tokens,
        outputTokens: r.output_tokens,
        cacheReadTokens: r.cache_read_tokens,
        cacheCreationTokens: r.cache_creation_tokens,
        contextTotal: r.input_tokens,
        hasToolUse: toolsPerCall[i].length > 0,
        toolNames: toolsPerCall[i],
        model: r.model,
      }
    })

    const models = [...modelCounts.keys()]
    let primaryModel: string | null = null
    let maxCount = 0
    for (const [m, c] of modelCounts) {
      if (c > maxCount) { primaryModel = m; maxCount = c }
    }

    return {
      totalInputTokens: totalInput,
      totalOutputTokens: totalOutput,
      totalCacheReadTokens: totalCacheRead,
      totalCacheCreationTokens: totalCacheCreation,
      cacheHitRate: totalInput > 0 ? totalCacheRead / totalInput : 0,
      models,
      primaryModel,
      turns,
      compactions,
    }
  }

  // ── Session Files (Reverse Index) ──

  /** 反向查詢：某檔案出現在哪些 session（按時間倒序） */
  getFileHistory(filePath: string): FileHistoryEntry[] {
    const rows = this.db.prepare(`
      SELECT sf.session_id, s.title AS session_title, s.project_id, p.display_name AS project_name,
             sf.operation, sf.count, s.started_at
      FROM session_files sf
      JOIN sessions s ON s.id = sf.session_id
      JOIN projects p ON p.id = s.project_id
      WHERE sf.file_path = ?
        AND s.id ${Database.EXCLUDE_SUBAGENTS}
      ORDER BY s.started_at DESC
    `).all(filePath) as Array<{
      session_id: string
      session_title: string | null
      project_id: string
      project_name: string
      operation: FileOperation
      count: number
      started_at: string | null
    }>
    return rows.map(r => ({
      sessionId: r.session_id,
      sessionTitle: r.session_title,
      projectId: r.project_id,
      projectName: r.project_name,
      operation: r.operation,
      count: r.count,
      startedAt: r.started_at,
    }))
  }

  /** 正向查詢：某 session 操作了哪些檔案 */
  getSessionFiles(sessionId: string): SessionFile[] {
    const rows = this.db.prepare(`
      SELECT session_id, file_path, operation, count, first_seen_seq, last_seen_seq
      FROM session_files WHERE session_id = ?
      ORDER BY last_seen_seq DESC
    `).all(sessionId) as Array<{
      session_id: string
      file_path: string
      operation: string
      count: number
      first_seen_seq: number
      last_seen_seq: number
    }>
    return rows.map(r => ({
      sessionId: r.session_id,
      filePath: r.file_path,
      operation: r.operation as FileOperation,
      count: r.count,
      firstSeenSeq: r.first_seen_seq,
      lastSeenSeq: r.last_seen_seq,
    }))
  }

  // ── Phase 3.5: Dashboard Stats ──

  /**
   * 每日使用趨勢（session 數 + token 消耗），日期照本地時間分。
   * session 數只算主對話；token 連 subagent 一起加，那是實際燒掉的量（parent 的總量不含 subagent）。
   */
  getUsageStats(projectId: string | null, days: number, now: Date = new Date()): DailyUsage[] {
    let sql = `
      SELECT ${Database.LOCAL_DATE} AS date,
             SUM(CASE WHEN id ${Database.EXCLUDE_SUBAGENTS} THEN 1 ELSE 0 END) AS session_count,
             COALESCE(SUM(total_input_tokens), 0) + COALESCE(SUM(total_output_tokens), 0) AS total_tokens
      FROM sessions
      WHERE started_at IS NOT NULL
    `
    const params: (string | number)[] = []

    if (days > 0) {
      sql += ' AND started_at >= ?'
      params.push(rangeStart(days, now))
    }
    if (projectId) {
      sql += ' AND project_id = ?'
      params.push(projectId)
    }

    sql += ` GROUP BY ${Database.LOCAL_DATE} ORDER BY ${Database.LOCAL_DATE}`

    const rows = this.db.prepare(sql).all(...params) as Array<{
      date: string
      session_count: number
      total_tokens: number
    }>
    return rows.map(r => ({
      date: r.date,
      sessionCount: r.session_count,
      totalTokens: r.total_tokens,
    }))
  }

  /** 專案統計排名（session 數、token、最後活動） */
  getProjectStats(): ProjectStats[] {
    const rows = this.db.prepare(`
      SELECT s.project_id, p.display_name,
             COUNT(*) AS session_count,
             COALESCE(SUM(s.total_input_tokens), 0) + COALESCE(SUM(s.total_output_tokens), 0) AS total_tokens,
             MAX(s.started_at) AS last_activity
      FROM sessions s
      JOIN projects p ON p.id = s.project_id
      WHERE s.id ${Database.EXCLUDE_SUBAGENTS}
      GROUP BY s.project_id
      ORDER BY session_count DESC
    `).all() as Array<{
      project_id: string
      display_name: string
      session_count: number
      total_tokens: number
      last_activity: string | null
    }>

    return rows.map(r => ({
      projectId: r.project_id,
      displayName: r.display_name,
      sessionCount: r.session_count,
      totalTokens: r.total_tokens,
      lastActivity: r.last_activity,
    }))
  }

  /** 工具分佈（從 tools_used CSV 欄位聚合）；days = 0 為全部期間 */
  getToolDistribution(projectId: string | null, days: number, now: Date = new Date()): DistributionItem[] {
    let sql = `SELECT tools_used FROM sessions WHERE tools_used IS NOT NULL AND id ${Database.EXCLUDE_SUBAGENTS}`
    const params: string[] = []
    if (days > 0) {
      sql += ' AND started_at >= ?'
      params.push(rangeStart(days, now))
    }
    if (projectId) {
      sql += ' AND project_id = ?'
      params.push(projectId)
    }

    const rows = this.db.prepare(sql).all(...params) as Array<{ tools_used: string }>
    const counts = new Map<string, number>()

    for (const row of rows) {
      // 格式：Read:5,Edit:3,Bash:2
      for (const entry of row.tools_used.split(',')) {
        const colonIdx = entry.lastIndexOf(':')
        if (colonIdx > 0) {
          const name = entry.slice(0, colonIdx)
          const count = parseInt(entry.slice(colonIdx + 1), 10)
          if (!isNaN(count)) {
            counts.set(name, (counts.get(name) ?? 0) + count)
          }
        }
      }
    }

    return [...counts.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count)
  }

  /** 標籤分佈（從 tags CSV 欄位聚合）；days = 0 為全部期間 */
  getTagDistribution(projectId: string | null, days: number, now: Date = new Date()): DistributionItem[] {
    let sql = `SELECT tags FROM sessions WHERE tags IS NOT NULL AND id ${Database.EXCLUDE_SUBAGENTS}`
    const params: string[] = []
    if (days > 0) {
      sql += ' AND started_at >= ?'
      params.push(rangeStart(days, now))
    }
    if (projectId) {
      sql += ' AND project_id = ?'
      params.push(projectId)
    }

    const rows = this.db.prepare(sql).all(...params) as Array<{ tags: string }>
    const counts = new Map<string, number>()

    for (const row of rows) {
      for (const tag of row.tags.split(',')) {
        const trimmed = tag.trim()
        if (trimmed) {
          counts.set(trimmed, (counts.get(trimmed) ?? 0) + 1)
        }
      }
    }

    return [...counts.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count)
  }

  /** 工作模式（時段分佈照本地時間 + 平均 session 長度）；days = 0 為全部期間 */
  getWorkPatterns(projectId: string | null, days: number, now: Date = new Date()): WorkPatterns {
    let hourSql = `
      SELECT CAST(strftime('%H', started_at, 'localtime') AS INTEGER) AS hour, COUNT(*) AS count
      FROM sessions
      WHERE started_at IS NOT NULL AND id ${Database.EXCLUDE_SUBAGENTS}
    `
    let durationSql = `
      SELECT AVG(COALESCE(active_duration_seconds, duration_seconds)) AS avg_duration
      FROM sessions
      WHERE started_at IS NOT NULL AND (active_duration_seconds IS NOT NULL OR duration_seconds IS NOT NULL) AND id ${Database.EXCLUDE_SUBAGENTS}
    `
    // 兩條 SQL 共用 params：條件要用同樣的順序加。started_at 兩邊都要：時段分布與平均時長算的是同一群 session
    const params: string[] = []

    if (days > 0) {
      hourSql += ' AND started_at >= ?'
      durationSql += ' AND started_at >= ?'
      params.push(rangeStart(days, now))
    }
    if (projectId) {
      hourSql += ' AND project_id = ?'
      durationSql += ' AND project_id = ?'
      params.push(projectId)
    }

    hourSql += ' GROUP BY hour ORDER BY hour'

    const hourRows = this.db.prepare(hourSql).all(...params) as Array<{ hour: number; count: number }>
    const durationRow = this.db.prepare(durationSql).all(...params) as Array<{ avg_duration: number | null }>

    // 補齊 24 小時
    const hourMap = new Map(hourRows.map(r => [r.hour, r.count]))
    const hourly: WorkPatterns['hourly'] = []
    for (let h = 0; h < 24; h++) {
      hourly.push({ hour: h, count: hourMap.get(h) ?? 0 })
    }

    return {
      hourly,
      avgDurationSeconds: durationRow[0]?.avg_duration != null
        ? Math.round(durationRow[0].avg_duration)
        : null,
    }
  }

  // ── Phase 4: Dashboard 進階功能 ──

  /** 效率趨勢：每日（本地日期）token 總量 ÷ message_count（JSONL 記錄數，非對話輪次；欄位名沿用舊稱） */
  getEfficiencyTrend(projectId: string | null, days: number, now: Date = new Date()): DailyEfficiency[] {
    let sql = `
      SELECT ${Database.LOCAL_DATE} AS date,
             COUNT(*) AS session_count,
             SUM(message_count) AS total_turns,
             CASE WHEN SUM(message_count) > 0
               THEN CAST(
                 (COALESCE(SUM(total_input_tokens), 0) + COALESCE(SUM(total_output_tokens), 0))
                 AS REAL
               ) / SUM(message_count)
               ELSE 0
             END AS avg_tokens_per_turn
      FROM sessions
      WHERE started_at IS NOT NULL AND message_count > 0 AND id ${Database.EXCLUDE_SUBAGENTS}
    `
    const params: (string | number)[] = []

    if (days > 0) {
      sql += ' AND started_at >= ?'
      params.push(rangeStart(days, now))
    }
    if (projectId) {
      sql += ' AND project_id = ?'
      params.push(projectId)
    }

    sql += ` GROUP BY ${Database.LOCAL_DATE} ORDER BY ${Database.LOCAL_DATE}`

    const rows = this.db.prepare(sql).all(...params) as Array<{
      date: string
      session_count: number
      total_turns: number
      avg_tokens_per_turn: number
    }>
    return rows.map(r => ({
      date: r.date,
      sessionCount: r.session_count,
      totalTurns: r.total_turns,
      avgTokensPerTurn: Math.round(r.avg_tokens_per_turn),
    }))
  }

  /** 未收尾的對話：無 commit/test outcome 的 session，依 token 用量由高到低取前 limit 筆（無絕對門檻） */
  getWasteSessions(projectId?: string | null, limit = 20): WasteSession[] {
    let sql = `
      SELECT s.id AS session_id, s.intent_text,
             COALESCE(s.total_input_tokens, 0) + COALESCE(s.total_output_tokens, 0) AS total_tokens,
             s.duration_seconds, s.outcome_status, s.started_at,
             p.id AS project_id, p.display_name AS project_name,
             CASE WHEN s.files_touched IS NOT NULL AND s.files_touched != ''
               THEN LENGTH(s.files_touched) - LENGTH(REPLACE(s.files_touched, ',', '')) + 1
               ELSE 0
             END AS file_count
      FROM sessions s
      JOIN projects p ON p.id = s.project_id
      WHERE s.id ${Database.EXCLUDE_SUBAGENTS}
        AND (s.outcome_status IS NULL OR s.outcome_status NOT IN ('committed', 'tested'))
        AND (COALESCE(s.total_input_tokens, 0) + COALESCE(s.total_output_tokens, 0)) > 0
    `
    const params: (string | number)[] = []

    if (projectId) {
      sql += ' AND s.project_id = ?'
      params.push(projectId)
    }

    sql += ' ORDER BY total_tokens DESC LIMIT ?'
    params.push(limit)

    const rows = this.db.prepare(sql).all(...params) as Array<{
      session_id: string
      intent_text: string | null
      total_tokens: number
      duration_seconds: number | null
      outcome_status: string | null
      started_at: string | null
      project_id: string
      project_name: string
      file_count: number
    }>
    return rows.map(r => ({
      sessionId: r.session_id,
      intentText: r.intent_text,
      totalTokens: r.total_tokens,
      durationSeconds: r.duration_seconds,
      outcomeStatus: r.outcome_status as OutcomeStatus,
      fileCount: r.file_count,
      startedAt: r.started_at,
      projectId: r.project_id,
      projectName: r.project_name,
    }))
  }

  /** 專案健康：outcome 分佈 + 活動趨勢（最近 7 天 vs 前一週的同一段，照本地時間）+ 效率 */
  getProjectHealth(now: Date = new Date()): ProjectHealth[] {
    // 近期＝最近 7 個本地日，含還沒過完的今天；前期從 13 天前的午夜到 7 天前的同一時刻，兩段一樣長。
    // 前期若算到那天午夜，近期少了今天還沒過的部分，活動量沒變的專案也會顯示下降。
    // SQL 的佔位依序是近期起點、前期起點、前期終點
    const recentStart = rangeStart(HEALTH_WINDOW_DAYS, now)
    const previousStart = rangeStart(HEALTH_WINDOW_DAYS * 2, now)
    const previousEnd = sameTimeWeekBefore(now)
    const rows = this.db.prepare(`
      SELECT s.project_id, p.display_name,
             SUM(CASE WHEN s.outcome_status = 'committed' THEN 1 ELSE 0 END) AS committed,
             SUM(CASE WHEN s.outcome_status = 'tested' THEN 1 ELSE 0 END) AS tested,
             SUM(CASE WHEN s.outcome_status = 'in-progress' THEN 1 ELSE 0 END) AS in_progress,
             SUM(CASE WHEN s.outcome_status = 'quick-qa' THEN 1 ELSE 0 END) AS quick_qa,
             SUM(CASE WHEN s.outcome_status IS NULL THEN 1 ELSE 0 END) AS unknown,
             SUM(CASE WHEN s.started_at >= ? THEN 1 ELSE 0 END) AS recent_count,
             SUM(CASE WHEN s.started_at >= ? AND s.started_at < ? THEN 1 ELSE 0 END) AS previous_count,
             CASE WHEN SUM(s.message_count) > 0
               THEN CAST(
                 (COALESCE(SUM(s.total_input_tokens), 0) + COALESCE(SUM(s.total_output_tokens), 0))
                 AS REAL
               ) / SUM(s.message_count)
               ELSE NULL
             END AS avg_tokens_per_turn
      FROM sessions s
      JOIN projects p ON p.id = s.project_id
      WHERE s.id ${Database.EXCLUDE_SUBAGENTS}
      GROUP BY s.project_id
      ORDER BY recent_count DESC, committed + tested DESC
    `).all(recentStart, previousStart, previousEnd) as Array<{
      project_id: string
      display_name: string
      committed: number
      tested: number
      in_progress: number
      quick_qa: number
      unknown: number
      recent_count: number
      previous_count: number
      avg_tokens_per_turn: number | null
    }>

    return rows.map(r => ({
      projectId: r.project_id,
      displayName: r.display_name,
      outcomeDistribution: {
        committed: r.committed,
        tested: r.tested,
        inProgress: r.in_progress,
        quickQa: r.quick_qa,
        unknown: r.unknown,
      },
      recentCount: r.recent_count,
      previousCount: r.previous_count,
      avgTokensPerTurn: r.avg_tokens_per_turn != null ? Math.round(r.avg_tokens_per_turn) : null,
    }))
  }

  /** 相關 Session 推薦（基於檔案 Jaccard 相似度） */
  getRelatedSessions(sessionId: string, limit = 5): RelatedSession[] {
    // 1. 取得目標 session 的檔案集合
    const targetFiles = this.db.prepare(
      'SELECT DISTINCT file_path FROM session_files WHERE session_id = ?',
    ).all(sessionId) as Array<{ file_path: string }>

    if (targetFiles.length === 0) return []

    const targetSet = new Set(targetFiles.map(r => r.file_path))

    // 2. 找出共享至少一個檔案的候選 session
    const placeholders = targetFiles.map(() => '?').join(',')
    const candidates = this.db.prepare(`
      SELECT DISTINCT sf.session_id, s.title, s.intent_text, s.outcome_status, s.started_at,
             p.id AS project_id, p.display_name AS project_name
      FROM session_files sf
      JOIN sessions s ON s.id = sf.session_id
      JOIN projects p ON p.id = s.project_id
      WHERE sf.file_path IN (${placeholders})
        AND sf.session_id != ?
        AND s.id ${Database.EXCLUDE_SUBAGENTS}
    `).all(...targetFiles.map(r => r.file_path), sessionId) as Array<{
      session_id: string
      title: string | null
      intent_text: string | null
      outcome_status: string | null
      started_at: string | null
      project_id: string
      project_name: string
    }>

    if (candidates.length === 0) return []

    // 3. 批量取得所有候選 session 的檔案集合（一次查詢，避免 N+1）
    const candidateIds = [...new Set(candidates.map(c => c.session_id))]
    const candidateMap = new Map(candidates.map(c => [c.session_id, c]))

    const cidPlaceholders = candidateIds.map(() => '?').join(',')
    const allCandidateFiles = this.db.prepare(
      `SELECT session_id, file_path FROM session_files WHERE session_id IN (${cidPlaceholders})`,
    ).all(...candidateIds) as Array<{ session_id: string; file_path: string }>

    // 按 session 分組
    const candidateFileSets = new Map<string, Set<string>>()
    for (const row of allCandidateFiles) {
      let s = candidateFileSets.get(row.session_id)
      if (!s) { s = new Set(); candidateFileSets.set(row.session_id, s) }
      s.add(row.file_path)
    }

    const results: RelatedSession[] = []

    for (const cid of candidateIds) {
      const cSet = candidateFileSets.get(cid) ?? new Set()
      const intersection = [...targetSet].filter(f => cSet.has(f))
      const union = new Set([...targetSet, ...cSet])
      const jaccard = intersection.length / union.size

      if (jaccard > 0) {
        const meta = candidateMap.get(cid)!
        results.push({
          sessionId: cid,
          sessionTitle: meta.title,
          projectId: meta.project_id,
          projectName: meta.project_name,
          intentText: meta.intent_text,
          outcomeStatus: (meta.outcome_status as OutcomeStatus) ?? null,
          jaccard: Math.round(jaccard * 1000) / 1000,
          sharedFiles: intersection,
          startedAt: meta.started_at,
        })
      }
    }

    return results
      .sort((a, b) => b.jaccard - a.jaccard)
      .slice(0, limit)
  }

  // ── 儲存管理（v1.9.0） ──

  /** 切 SQL_IN_CHUNK_SIZE 一批執行 SQL，callback 提供 placeholders 與 chunk 內容 */
  private chunkedIn(ids: readonly string[], fn: (placeholders: string, chunk: readonly string[]) => void): void {
    for (let i = 0; i < ids.length; i += SQL_IN_CHUNK_SIZE) {
      const chunk = ids.slice(i, i + SQL_IN_CHUNK_SIZE)
      fn(chunk.map(() => '?').join(','), chunk)
    }
  }

  /**
   * 將規則 normalize + 嚴格驗證：
   * - 空字串 / 僅空白 → null（空字串的條件會被當成沒有條件，再配上 null projectId 就是全庫）
   * - 日期欄位必須是真的 YYYY-MM-DD 日期：起訖要換成本地午夜的時刻，格式不對算不出時刻，
   *   不存在的日期（02-30）會滾到別的月份，範圍跟使用者選的不一樣
   */
  private normalizeRule(rule: ExclusionRuleInput): ExclusionRuleInput {
    const norm = (v: string | null): string | null => {
      if (v == null) return null
      const t = v.trim()
      return t === '' ? null : t
    }
    const r = { projectId: norm(rule.projectId), dateFrom: norm(rule.dateFrom), dateTo: norm(rule.dateTo) }
    if (!r.projectId && !r.dateFrom && !r.dateTo) {
      throw new Error('Exclusion rule requires at least one non-empty criterion')
    }
    if (r.dateFrom != null && !isCalendarDate(r.dateFrom)) {
      throw new Error(`dateFrom must be a real date in YYYY-MM-DD, got: ${r.dateFrom}`)
    }
    if (r.dateTo != null && !isCalendarDate(r.dateTo)) {
      throw new Error(`dateTo must be a real date in YYYY-MM-DD, got: ${r.dateTo}`)
    }
    return r
  }

  /** 組出規則匹配的 WHERE clause 與 params（動態，不填 NULL 欄位）*/
  private buildExclusionWhere(rule: ExclusionRuleInput): { clause: string; params: string[] } {
    const clauses: string[] = [`id ${Database.EXCLUDE_SUBAGENTS}`]
    const params: string[] = []
    if (rule.projectId != null) {
      clauses.push('project_id = ?')
      params.push(rule.projectId)
    }
    // 規則的日期是電腦目前時區的日期：起日的本地午夜起、迄日隔天的本地午夜前。這兩個時刻在 JS 算，SQL 只比時刻、
    // 不用 'localtime'，跟 indexer 的 matchesExclusionRule 讀同一份時區資料（SQLite 的 'localtime' 走作業系統的
    // 時區資料），預覽、刪除與之後索引時的判斷才不會分岔：分岔的話，這裡刪掉的對話下一輪會被索引回來。
    // julianday 跟 JS 的 Date 一樣，先把帶 offset 的時間戳換成同一時刻再比
    if (rule.dateFrom != null) {
      clauses.push('started_at IS NOT NULL AND julianday(started_at) >= julianday(?)')
      params.push(localMidnightIso(rule.dateFrom))
    }
    if (rule.dateTo != null) {
      clauses.push('started_at IS NOT NULL AND julianday(started_at) < julianday(?)')
      params.push(localMidnightIso(rule.dateTo, 1))
    }
    return { clause: clauses.join(' AND '), params }
  }

  /** DB 磁碟占用：WAL 模式下需同時計 -wal 與 -shm sidecar 檔 */
  getDbBytes(): number {
    if (this.db.name === ':memory:') return 0
    let total = 0
    for (const suffix of ['', '-wal', '-shm']) {
      try { total += statSync(this.db.name + suffix).size } catch { /* sidecar may not exist */ }
    }
    return total
  }

  /**
   * DB 維護資訊：總大小、可回收空間（free pages × page_size）。
   * freelist_count 反映 DELETE 後尚未 VACUUM 的 free pages，可直接算出 compact 能釋放多少。
   */
  getDatabaseMaintenanceStats(): DatabaseMaintenanceStats {
    const freelistPages = this.db.pragma('freelist_count', { simple: true }) as number
    const pageSize = this.db.pragma('page_size', { simple: true }) as number
    return {
      dbBytes: this.getDbBytes(),
      freelistPages,
      pageSize,
      reclaimableBytes: freelistPages * pageSize,
    }
  }

  /**
   * 壓縮 DB：執行 VACUUM。回傳壓縮前後 bytes。
   * 期間拿著寫入鎖，別的連線照樣能讀（WAL）；本連線會卡住，1GB 資料上可能 10-30s，所以 app 執行期間交給子程序（databaseVacuum）。
   * VACUUM 不能在 transaction 內執行（SQLite 限制）。
   */
  compactDatabase(): CompactResult {
    const bytesBefore = this.getDbBytes()
    this.db.exec('VACUUM')
    const bytesAfter = this.getDbBytes()
    return { bytesBefore, bytesAfter, releasedBytes: Math.max(0, bytesBefore - bytesAfter) }
  }

  getStorageStats(): StorageStats {
    const counts = this.db.prepare(`
      SELECT
        (SELECT COUNT(*) FROM sessions WHERE id ${Database.EXCLUDE_SUBAGENTS}) AS session_count,
        (SELECT COUNT(*) FROM messages) AS message_count,
        (SELECT COUNT(*) FROM projects) AS project_count
    `).get() as { session_count: number; message_count: number; project_count: number }
    const range = this.db.prepare(`
      SELECT MIN(started_at) AS earliest, MAX(ended_at) AS latest
      FROM sessions WHERE id ${Database.EXCLUDE_SUBAGENTS}
    `).get() as { earliest: string | null; latest: string | null }
    return {
      dbBytes: this.getDbBytes(),
      sessionCount: counts.session_count,
      messageCount: counts.message_count,
      projectCount: counts.project_count,
      earliestTimestamp: range.earliest,
      latestTimestamp: range.latest,
    }
  }

  getProjectBreakdown(): ProjectBreakdown[] {
    const dbBytes = this.getDbBytes()
    const rows = this.db.prepare(`
      SELECT p.id, p.display_name,
        SUM(CASE WHEN s.id IS NOT NULL AND sub.id IS NULL THEN 1 ELSE 0 END) AS session_count,
        COALESCE(SUM(s.message_count), 0) AS message_count,
        MIN(CASE WHEN sub.id IS NULL THEN s.started_at END) AS earliest,
        MAX(CASE WHEN sub.id IS NULL THEN s.ended_at END) AS latest
      FROM projects p
      LEFT JOIN sessions s ON s.project_id = p.id
      LEFT JOIN subagent_sessions sub ON sub.id = s.id
      GROUP BY p.id
      ORDER BY message_count DESC
    `).all() as Array<{
      id: string
      display_name: string
      session_count: number
      message_count: number
      earliest: string | null
      latest: string | null
    }>
    const totalMsg = rows.reduce((s, r) => s + r.message_count, 0)
    return rows.map(r => ({
      projectId: r.id,
      displayName: r.display_name,
      sessionCount: r.session_count,
      messageCount: r.message_count,
      estimatedBytes: totalMsg > 0 ? Math.round((r.message_count / totalMsg) * dbBytes) : 0,
      earliestTimestamp: r.earliest,
      latestTimestamp: r.latest,
    }))
  }

  getInactiveSessions(thresholdDays: number): InactiveSession[] {
    if (!Number.isInteger(thresholdDays) || thresholdDays < 0) {
      throw new Error(`thresholdDays must be a non-negative integer, got: ${thresholdDays}`)
    }
    const rows = this.db.prepare(`
      SELECT s.id, s.project_id, p.display_name, s.title, s.ended_at, s.message_count
      FROM sessions s JOIN projects p ON p.id = s.project_id
      WHERE s.id ${Database.EXCLUDE_SUBAGENTS}
        AND s.ended_at IS NOT NULL
        AND DATE(s.ended_at) < DATE('now', ? || ' days')
      ORDER BY s.ended_at ASC
    `).all(`-${thresholdDays}`) as Array<{
      id: string
      project_id: string
      display_name: string
      title: string | null
      ended_at: string | null
      message_count: number
    }>
    return rows.map(r => ({
      sessionId: r.id,
      projectId: r.project_id,
      projectName: r.display_name,
      title: r.title,
      lastActivity: r.ended_at,
      messageCount: r.message_count,
    }))
  }

  getExclusionRules(): ExclusionRule[] {
    const rows = this.db.prepare(`
      SELECT id, project_id, date_from, date_to, mode, created_at
      FROM exclusion_rules ORDER BY created_at DESC
    `).all() as ExclusionRuleRow[]
    return rows.map(mapExclusionRuleRow)
  }

  /** 查規則匹配的主 session ID 與 project id（apply 用；preview 走純 aggregate 路徑）*/
  private findMatchingSessionIds(rule: ExclusionRuleInput): Array<{ id: string; project_id: string }> {
    const w = this.buildExclusionWhere(rule)
    return this.db.prepare(`SELECT id, project_id FROM sessions WHERE ${w.clause}`)
      .all(...w.params) as Array<{ id: string; project_id: string }>
  }

  previewExclusion(rawRule: ExclusionRuleInput): ExclusionPreview {
    const rule = this.normalizeRule(rawRule)
    const w = this.buildExclusionWhere(rule)
    const main = this.db.prepare(`
      SELECT COUNT(*) AS session_count, COALESCE(SUM(message_count), 0) AS message_count
      FROM sessions WHERE ${w.clause}
    `).get(...w.params) as { session_count: number; message_count: number }
    if (main.session_count === 0) return { sessionCount: 0, messageCount: 0, estimatedBytes: 0 }

    const subagentMsg = this.db.prepare(`
      SELECT COALESCE(SUM(s.message_count), 0) AS c
      FROM sessions s
      JOIN subagent_sessions sub ON sub.id = s.id
      WHERE sub.parent_session_id IN (SELECT id FROM sessions WHERE ${w.clause})
    `).get(...w.params) as { c: number }

    const totalMsg = (this.db.prepare('SELECT COALESCE(SUM(message_count), 0) AS c FROM sessions').get() as { c: number }).c
    const combinedMsg = main.message_count + subagentMsg.c
    const dbBytes = this.getDbBytes()
    return {
      sessionCount: main.session_count,
      messageCount: combinedMsg,
      estimatedBytes: totalMsg > 0 ? Math.round((combinedMsg / totalMsg) * dbBytes) : 0,
    }
  }

  /**
   * 只建規則、不動既有資料（mode = rule-only）：符合的 session 保留，之後新進來的才被擋。
   * 要連既有資料一起刪請走 applyExclusion。mode 由實際做了什麼決定、不開放呼叫端指定，
   * 否則會出現「標著 delete、資料其實還在」的規則。
   */
  addExclusionRule(rawRule: ExclusionRuleInput): ExclusionRule {
    const rule = this.normalizeRule(rawRule)
    return this.db.transaction(() => {
      const created = this.insertExclusionRule(rule, 'rule-only')
      // 保留範圍＝建立當下 DB 裡的所有主 session。取全部而不只符合的：SQL 的 started_at 比對
      // 與 indexer 的讀檔比對，會對 started_at 為 NULL 的 metadata parent 分岔
      this.db.prepare(`
        INSERT INTO exclusion_rule_kept (session_id, rule_id)
        SELECT id, ? FROM sessions WHERE id ${Database.EXCLUDE_SUBAGENTS}
      `).run(created.id)
      return created
    })()
  }

  /** 哪些 rule-only 規則在建立當下保留了這個 session */
  getRuleIdsKeeping(sessionId: string): Set<number> {
    const rows = this.db.prepare('SELECT rule_id FROM exclusion_rule_kept WHERE session_id = ?')
      .all(sessionId) as Array<{ rule_id: number }>
    return new Set(rows.map(r => r.rule_id))
  }

  /** rule 必須已經過 normalizeRule */
  private insertExclusionRule(rule: ExclusionRuleInput, mode: ExclusionMode): ExclusionRule {
    const row = this.db.prepare(`
      INSERT INTO exclusion_rules (project_id, date_from, date_to, mode) VALUES (?, ?, ?, ?)
      RETURNING id, project_id, date_from, date_to, mode, created_at
    `).get(rule.projectId, rule.dateFrom, rule.dateTo, mode) as ExclusionRuleRow
    return mapExclusionRuleRow(row)
  }

  removeExclusionRule(id: number): void {
    this.db.prepare('DELETE FROM exclusion_rules WHERE id = ?').run(id)
  }

  /**
   * 套用規則：刪除並寫規則（deleteExcluded），再 VACUUM，一次在本連線做完。呼叫端勿將本方法包入另一層 transaction。
   * app 執行期間不走這裡：索引 worker 自己呼叫 deleteExcluded，VACUUM 交給子程序（databaseVacuum）。
   * VACUUM 為「已 commit delete 後」的 best-effort 壓縮；失敗不 throw，避免讓 caller 以為刪除失敗（資料已永久刪除）。
   */
  applyExclusion(rawRule: ExclusionRuleInput): ApplyExclusionResult & { releasedBytes: number; vacuumed: boolean } {
    const { rule, deletedCount, bytesBefore } = this.deleteExcluded(rawRule)
    let vacuumed = false
    if (deletedCount > 0) {
      try { this.db.exec('VACUUM'); vacuumed = true } catch { /* delete already committed */ }
    }
    return { rule, releasedBytes: Math.max(0, bytesBefore - this.getDbBytes()), vacuumed }
  }

  /**
   * 套用規則、不含 VACUUM：找出匹配 session → 刪除（含 subagent、sessions_fts manual delete、CASCADE 連帶）→ 寫規則。
   * 回傳時已 commit。跟 VACUUM 分開，是因為 VACUUM 可能跑幾十秒，索引 worker 要能先回報「已經刪了」。
   */
  deleteExcluded(rawRule: ExclusionRuleInput): ExclusionDeletion {
    const rule = this.normalizeRule(rawRule)
    const bytesBefore = this.getDbBytes()

    let deletedCount = 0
    const created = this.runTransaction(() => {
      const sessions = this.findMatchingSessionIds(rule)
      const sessionIds = sessions.map(s => s.id)
      const subagentIds: string[] = []
      this.chunkedIn(sessionIds, (ph, chunk) => {
        const rows = this.db.prepare(`SELECT id FROM subagent_sessions WHERE parent_session_id IN (${ph})`)
          .all(...chunk) as Array<{ id: string }>
        for (const r of rows) subagentIds.push(r.id)
      })
      const allIds = [...sessionIds, ...subagentIds]
      const affectedProjects = new Set(sessions.map(s => s.project_id))

      this.deleteSessionsBatch(allIds, sessionIds)
      if (sessionIds.length > 0) this.requeueMetadataOnlyParents()
      const createdRule = this.insertExclusionRule(rule, 'delete')
      for (const pid of affectedProjects) this.updateProjectStats(pid)
      deletedCount = allIds.length
      return createdRule
    })
    return { rule: created, deletedCount, bytesBefore }
  }

  /**
   * 把 metadata-only parent（message_count = 0）的 summary_version 歸零，讓下一輪索引重試它們。
   *
   * 這些列的內容不在自己名下：它們是 resume 產生的 session，檔案裡 replay 了前一輪的
   * entries，索引時整批撞上 owner 的 UUID 被去重成空，只留一列把 subagent 接住。owner 剛
   * 被硬刪掉的話那批 UUID 就空出來了，重新索引能把內容收回它自己名下——但它的檔案 mtime
   * 不會因為別人被刪而改變，summary_version 又是當前版，summaryStale 永遠排不到它。
   * 結果是磁碟上檔案還在、DB 卻永久讀不到那段對話。歸零是唯一能把它排回佇列的訊號。
   *
   * 掃全部 metadata-only parent 而不只跟被刪 session 相關的那些：UUID 去重當下沒有留下
   * 「這列的內容歸屬誰」的紀錄，DB 裡查不出精確集合。多標的那些下一輪重試一次、發現仍是
   * 空的就寫回當前版本，成本是一次 parse；漏標的則是永久丟資料，代價不對等。
   * 只在真的刪掉 session 時呼叫，所以這不是每輪索引的常態開銷。
   *
   * 排除 subagent：它們走 subagent_sessions 自己的 mtime 比對重新索引，不看 summary_version。
   */
  private requeueMetadataOnlyParents(): void {
    this.db.prepare(`
      UPDATE sessions SET summary_version = NULL
      WHERE message_count = 0
        AND summary_version IS NOT NULL
        AND id ${Database.EXCLUDE_SUBAGENTS}
    `).run()
  }

  /** 將多個 session 從 sessions_fts 移除（external content FTS5 需手動維護）*/
  private deleteSessionsFromFts(sessionIds: readonly string[]): void {
    if (sessionIds.length === 0) return
    const ftsDelete = this.db.prepare(
      "INSERT INTO sessions_fts(sessions_fts, rowid, title, tags, files_touched, summary_text, intent_text) VALUES ('delete', ?, ?, ?, ?, ?, ?)",
    )
    this.chunkedIn(sessionIds, (ph, chunk) => {
      const rows = this.db.prepare(
        `SELECT rowid, title, tags, files_touched, summary_text, intent_text FROM sessions WHERE id IN (${ph})`,
      ).all(...chunk) as Array<{ rowid: number; title: string | null; tags: string | null; files_touched: string | null; summary_text: string | null; intent_text: string | null }>
      for (const old of rows) {
        ftsDelete.run(old.rowid, old.title ?? '', old.tags ?? '', old.files_touched ?? '', old.summary_text ?? '', old.intent_text ?? '')
      }
    })
  }

  /** 批次刪除 sessions（含 FTS sync、messages、session_files、subagent_sessions）*/
  private deleteSessionsBatch(allSessionIds: string[], parentSessionIds: string[]): void {
    if (allSessionIds.length === 0) return
    this.deleteSessionsFromFts(allSessionIds)
    this.chunkedIn(allSessionIds, (ph, chunk) => {
      this.db.prepare(`DELETE FROM messages WHERE session_id IN (${ph})`).run(...chunk)
      this.db.prepare(`DELETE FROM session_files WHERE session_id IN (${ph})`).run(...chunk)
      this.db.prepare(`DELETE FROM subagent_sessions WHERE id IN (${ph})`).run(...chunk)
      this.db.prepare(`DELETE FROM session_stars WHERE session_id IN (${ph})`).run(...chunk)
    })
    this.chunkedIn(parentSessionIds, (ph, chunk) => {
      this.db.prepare(`DELETE FROM subagent_sessions WHERE parent_session_id IN (${ph})`).run(...chunk)
    })
    this.chunkedIn(allSessionIds, (ph, chunk) => {
      this.db.prepare(`DELETE FROM sessions WHERE id IN (${ph})`).run(...chunk)
    })
  }
}
