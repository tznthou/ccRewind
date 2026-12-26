import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { existsSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { mkdtemp, rm } from 'node:fs/promises'
import BetterSqlite3 from 'better-sqlite3'
import { Database } from '../src/main/database'

let tmpDir: string

beforeEach(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ccrewind-connections-'))
})

afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true })
})

describe('Database connections', () => {
  it('blockWrites makes a stray write fail loudly while reads, search included, keep working', () => {
    const db = new Database(path.join(tmpDir, 'test.db'))
    db.indexSession({
      sessionId: 'a', projectId: '-proj-a', projectDisplayName: 'a', title: 'a', messageCount: 0, filePath: '/a.jsonl',
      fileSize: 1, fileMtime: '2026-01-01T00:00:00.000Z', startedAt: '2026-01-01T00:00:00.000Z', endedAt: null, messages: [],
    })
    db.blockWrites()
    expect(() => db.setSessionStarred('a', true)).toThrow(/readonly/)
    expect(() => db.compactDatabase()).toThrow(/readonly/)
    expect(db.getSessions('-proj-a')).toHaveLength(1)
    expect(db.searchSessions('a').results).toHaveLength(1)
    db.close()
  })

  it('existing: refuses to create a missing database', () => {
    const missing = path.join(tmpDir, 'missing.db')
    expect(() => new Database(missing, { existing: true })).toThrow(/unable to open/)
    expect(existsSync(missing)).toBe(false)
  })

  it('existing: runs neither initSchema nor the migrations', () => {
    const file = path.join(tmpDir, 'bare.db')
    const bare = new BetterSqlite3(file)
    bare.exec('CREATE TABLE marker (id INTEGER)')
    new Database(file, { existing: true }).close()
    expect(bare.prepare('SELECT name FROM sqlite_master').pluck().all()).toEqual(['marker'])
    bare.close()
  })
})

// 主程序預覽、索引 worker 寫入與刪除，用的是兩條連線：另一條在途中 commit 時，沒看過的對話也不能被刪
describe('deleting only what was previewed, with another connection writing', () => {
  const rule = { projectId: '-proj-a', dateFrom: null, dateTo: null }
  let db: Database
  let other: Database

  const add = (target: Database, sessionId: string): void => target.indexSession({
    sessionId, projectId: '-proj-a', projectDisplayName: 'a', title: sessionId, messageCount: 0, filePath: `/${sessionId}.jsonl`,
    fileSize: 1, fileMtime: '2026-01-01T00:00:00.000Z', startedAt: '2026-01-01T00:00:00.000Z', endedAt: null, messages: [],
  })

  beforeEach(() => {
    db = new Database(path.join(tmpDir, 'test.db'))
    other = new Database(path.join(tmpDir, 'test.db'), { existing: true })
    add(db, 'seen')
  })

  afterEach(() => {
    vi.restoreAllMocks()
    other.close()
    db.close()
  })

  it('a session committed between the two preview queries is not on the list', () => {
    const counted = db.previewExclusion.bind(db)
    vi.spyOn(db, 'previewExclusion').mockImplementationOnce((r) => {
      const preview = counted(r)
      add(other, 'late')
      return preview
    })
    const { preview, sessionIds } = db.previewExclusionMatches(rule)
    expect(preview.sessionCount).toBe(1)
    expect(sessionIds).toEqual(['seen'])
    expect(db.previewExclusion(rule).sessionCount).toBe(2) // 真的有寫進去
  })

  it('a session committed right before the delete transaction starts still stops the deletion', () => {
    const { sessionIds } = db.previewExclusionMatches(rule)
    const run = db.runTransaction.bind(db)
    vi.spyOn(db, 'runTransaction').mockImplementationOnce((fn) => {
      add(other, 'late')
      return run(fn)
    })
    expect(db.deleteExcluded(rule, sessionIds)).toBeNull()
    expect(db.getSessions('-proj-a').map(s => s.id).sort()).toEqual(['late', 'seen'])
    expect(db.getExclusionRules()).toEqual([])
  })
})
