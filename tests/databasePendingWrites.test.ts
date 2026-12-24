import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { existsSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { mkdtemp, rm } from 'node:fs/promises'
import { Database } from '../src/main/database'
import { replayPendingWrites, savePendingWrites } from '../src/main/databasePendingWrites'

let tmpDir: string
let dbPath: string
let db: Database

beforeEach(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ccrewind-pending-'))
  dbPath = path.join(tmpDir, 'test.db')
  db = new Database(dbPath)
  for (const id of ['a', 'b']) {
    db.indexSession({
      sessionId: id, projectId: `-proj-${id}`, projectDisplayName: id, title: id, messageCount: 0, filePath: `/${id}.jsonl`,
      fileSize: 1, fileMtime: '2026-01-01T00:00:00.000Z', startedAt: '2026-01-01T00:00:00.000Z', endedAt: null, messages: [],
    })
  }
})

afterEach(async () => {
  vi.restoreAllMocks()
  db.close()
  await rm(tmpDir, { recursive: true, force: true })
})

describe('pending writes', () => {
  it('replays saved commands in order, once; one failing command does not stop the rest', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    savePendingWrites(dbPath, [
      { op: 'setSessionStarred', args: ['missing', true] },
      { op: 'applyExclusion', args: [{ projectId: '-proj-b', dateFrom: null, dateTo: null }] },
      { op: 'setSessionStarred', args: ['a', false] },
      { op: 'setSessionStarred', args: ['a', true] },
    ])
    replayPendingWrites(db, dbPath)
    replayPendingWrites(db, dbPath)
    expect(db.getSessions('-proj-a')[0].starred).toBe(true)
    expect(db.getSessions('-proj-b')).toEqual([])
    expect(db.getExclusionRules()).toHaveLength(1)
    expect(error).toHaveBeenCalledTimes(1)
  })

  it('drops an unreadable file with a log instead of failing the start', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    for (const content of ['{"half":', '{}', '[null, {"op":"rawExec","args":["DROP TABLE sessions"]}]']) {
      writeFileSync(`${dbPath}.pending.json`, content)
      expect(() => replayPendingWrites(db, dbPath)).not.toThrow()
      expect(existsSync(`${dbPath}.pending.json`)).toBe(false)
    }
    expect(error).toHaveBeenCalled()
    expect(db.getSessions('-proj-a')).toHaveLength(1)
  })
})

describe('Database connections', () => {
  it('blockWrites makes a stray write fail loudly while reads, search included, keep working', () => {
    db.blockWrites()
    expect(() => db.setSessionStarred('a', true)).toThrow(/readonly/)
    expect(() => db.compactDatabase()).toThrow(/readonly/)
    expect(db.getSessions('-proj-a')).toHaveLength(1)
    expect(db.searchSessions('a').results).toHaveLength(1)
  })

  it('existing: refuses to create a missing database and leaves the schema alone', () => {
    const missing = path.join(tmpDir, 'missing.db')
    expect(() => new Database(missing, { existing: true })).toThrow(/unable to open/)
    expect(existsSync(missing)).toBe(false)
    const second = new Database(dbPath, { existing: true })
    second.setSessionStarred('a', true)
    second.close()
    expect(db.getSessions('-proj-a')[0].starred).toBe(true)
  })
})
