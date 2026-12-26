import { act, createElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IndexerStatusProvider, useIndexerStatus } from '../../src/renderer/context/IndexerStatusContext'
import { useProjects } from '../../src/renderer/hooks/useProjects'
import { useSessions } from '../../src/renderer/hooks/useSessions'
import type { IndexerStatus } from '../../src/shared/types'
import { createHookRoot } from '../fixtures/hookRoot'

// 切到儀表板或儲存管理時 App 會把整個側欄卸載，切回來再掛一個新的。這裡用同樣的方式掛／卸側欄用到的三個 hook。

type Phase = IndexerStatus['phase']
const LAST = '2026-12-26T08:00:00.000Z'

let listeners: Set<(status: IndexerStatus) => void>
let api: { getProjects: ReturnType<typeof vi.fn>; getSessions: ReturnType<typeof vi.fn> }
let root: ReturnType<typeof createHookRoot>
/** 側欄最後一次畫出來的內容 */
interface Seen { status: IndexerStatus | null; projects: string[]; sessions: string[]; loading: boolean[] }
let seen: Seen
/** 資料庫目前的內容：清單有沒有重抓，看它有沒有跟上 */
let revision: string

function FakeSidebar({ projectId, onRender }: { projectId: string; onRender: (seen: Seen) => void }) {
  const { status } = useIndexerStatus()
  const projects = useProjects()
  const sessions = useSessions(projectId)
  onRender({
    status,
    projects: projects.projects.map(p => p.id),
    sessions: sessions.sessions.map(s => s.id),
    loading: [projects.loading, sessions.loading],
  })
  return null
}

const sidebar = () => createElement(FakeSidebar, { projectId: 'p', onRender: (now) => { seen = now } })
const show = (page: 'sidebar' | 'other') => root.render(createElement(IndexerStatusProvider, null, page === 'sidebar' ? sidebar() : null))

const emit = (phase: Phase, skipped = 0) => act(async () => {
  const status: IndexerStatus = { phase, progress: 0, total: 4, current: 2, skipped, lastIndexedAt: phase === 'done' ? LAST : null }
  for (const listener of listeners) listener(status)
})

const fetches = () => [api.getProjects.mock.calls.length, api.getSessions.mock.calls.length]

beforeEach(() => {
  listeners = new Set()
  revision = 'v1'
  api = {
    getProjects: vi.fn(async () => [{ id: `project ${revision}` }]),
    getSessions: vi.fn(async (projectId: string) => [{ id: `${projectId} ${revision}`, startedAt: null }]),
  }
  root = createHookRoot({
    ...api,
    onIndexerStatus: (callback: (status: IndexerStatus) => void) => {
      listeners.add(callback)
      return () => { listeners.delete(callback) }
    },
  })
})

afterEach(() => root.dispose())

describe('indexer status across page switches', () => {
  it('is still there when the sidebar comes back, and the lists are fetched once, not twice', async () => {
    await show('sidebar')
    await emit('scanning')
    await emit('done', 3)
    await show('other')
    const before = fetches()

    await show('sidebar')

    expect(seen.status).toMatchObject({ phase: 'done', lastIndexedAt: LAST, skipped: 3 })
    expect(fetches()).toEqual(before.map(n => n + 1))
    expect(seen.loading).toEqual([false, false])
  })

  it('keeps up with an index run that finishes while another page is open', async () => {
    await show('sidebar')
    await emit('indexing')
    await show('other')
    revision = 'v2'
    await emit('done', 1)

    await show('sidebar')

    expect(seen.status).toMatchObject({ phase: 'done', skipped: 1 })
    expect(seen).toMatchObject({ projects: ['project v2'], sessions: ['p v2'], loading: [false, false] })
  })

  it('shows the lists at once when the sidebar comes back in the middle of an index run', async () => {
    await show('sidebar')
    await emit('scanning')
    await show('other')
    await show('sidebar')

    expect(seen.status).toMatchObject({ phase: 'scanning' })
    expect(seen).toMatchObject({ projects: ['project v1'], sessions: ['p v1'], loading: [false, false] })
  })
})

describe('lists after an index run', () => {
  it('are fetched again once per finished run, also after the sidebar came back', async () => {
    await show('sidebar')
    await emit('scanning')
    await emit('done')
    await show('other')
    await show('sidebar')
    expect(seen.status?.phase).toBe('done')
    const before = fetches()

    revision = 'v2'
    await emit('scanning')
    await emit('indexing')
    expect(fetches()).toEqual(before)
    await emit('done')

    expect(fetches()).toEqual(before.map(n => n + 1))
    expect(seen).toMatchObject({ projects: ['project v2'], sessions: ['p v2'], loading: [false, false] })
  })
})
