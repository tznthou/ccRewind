import { describe, it, expect, beforeEach, afterEach } from 'vitest'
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
