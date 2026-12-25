import { describe, it, expect } from 'vitest'
import { appReducer, initialState, type AppAction, type AppState } from '../src/renderer/context/AppContext'
import type { SearchResult, SessionSearchResult } from '../src/shared/types'

const stateWithSearch: AppState = {
  ...initialState,
  selectedProjectId: 'proj-A',
  selectedSessionId: 'sess-old',
  searchQuery: 'hello',
  searchResults: [
    { sessionId: 'x', sessionTitle: null, projectId: 'proj-A', projectName: 'A', messageId: 1, snippet: 's', timestamp: null, sessionStartedAt: null },
  ],
  searchHasMore: true,
  searchProjectId: null,
  targetMessageId: 42,
}

describe('appReducer / NAVIGATE_TO_SESSION', () => {
  it('atomically updates projectId + sessionId', () => {
    const next = appReducer(stateWithSearch, {
      type: 'NAVIGATE_TO_SESSION',
      projectId: 'proj-B',
      sessionId: 'sess-new',
    })
    expect(next.selectedProjectId).toBe('proj-B')
    expect(next.selectedSessionId).toBe('sess-new')
  })

  it('preserves search state across cross-project navigation', () => {
    const next = appReducer(stateWithSearch, {
      type: 'NAVIGATE_TO_SESSION',
      projectId: 'proj-B',
      sessionId: 'sess-new',
    })
    expect(next.searchQuery).toBe('hello')
    expect(next.searchResults).toBe(stateWithSearch.searchResults)
    expect(next.searchHasMore).toBe(true)
  })

  it('sets targetMessageId to null when messageId omitted', () => {
    const next = appReducer(stateWithSearch, {
      type: 'NAVIGATE_TO_SESSION',
      projectId: 'proj-B',
      sessionId: 'sess-new',
    })
    expect(next.targetMessageId).toBeNull()
  })

  it('sets targetMessageId when messageId provided (message-search flow)', () => {
    const next = appReducer(stateWithSearch, {
      type: 'NAVIGATE_TO_SESSION',
      projectId: 'proj-B',
      sessionId: 'sess-new',
      messageId: 999,
    })
    expect(next.targetMessageId).toBe(999)
  })

  it('works for same-project navigation (idempotent on projectId)', () => {
    const next = appReducer(stateWithSearch, {
      type: 'NAVIGATE_TO_SESSION',
      projectId: 'proj-A',
      sessionId: 'sess-other',
    })
    expect(next.selectedProjectId).toBe('proj-A')
    expect(next.selectedSessionId).toBe('sess-other')
    expect(next.searchQuery).toBe('hello')
  })
})

describe('appReducer / ANNOUNCE', () => {
  it('starts with empty message and seq=0', () => {
    expect(initialState.liveAnnouncement).toEqual({ message: '', seq: 0 })
  })

  it('increments seq each ANNOUNCE so same message re-fires', () => {
    const a = appReducer(initialState, { type: 'ANNOUNCE', message: 'found 3 results' })
    expect(a.liveAnnouncement).toEqual({ message: 'found 3 results', seq: 1 })

    const b = appReducer(a, { type: 'ANNOUNCE', message: 'found 3 results' })
    expect(b.liveAnnouncement).toEqual({ message: 'found 3 results', seq: 2 })
  })

  it('preserves liveAnnouncement across SELECT_PROJECT (transient channel)', () => {
    const announced = appReducer(initialState, { type: 'ANNOUNCE', message: 'sync complete' })
    const next = appReducer(announced, { type: 'SELECT_PROJECT', projectId: 'proj-X' })
    expect(next.liveAnnouncement).toEqual({ message: 'sync complete', seq: 1 })
    expect(next.selectedProjectId).toBe('proj-X')
    expect(next.searchResults).toEqual([])
  })
})

const message = (messageId: number): SearchResult => ({
  sessionId: `s${messageId}`, sessionTitle: null, projectId: 'proj-A', projectName: 'A', messageId, snippet: 's', timestamp: null, sessionStartedAt: null,
})
const session = (n: number): SessionSearchResult => ({
  sessionId: `s${n}`, sessionTitle: null, projectId: 'proj-A', projectName: 'A', tags: null, filesTouched: null, snippet: 's', startedAt: null, outcomeStatus: null,
})

const setMessages = (query: string, ids: number[], options?: { dateFrom?: string; sortBy?: 'rank' | 'date' }): AppAction =>
  ({ type: 'SET_SEARCH', query, results: ids.map(message), hasMore: true, projectId: null, options })
const setSessions = (query: string, ids: number[], options?: { dateFrom?: string; sortBy?: 'rank' | 'date' }): AppAction =>
  ({ type: 'SET_SESSION_SEARCH', query, results: ids.map(session), hasMore: true, projectId: null, options })

// 兩種搜尋共用同一組案例；append 的 after 是按下「載入更多」當時畫面上的清單
const scopes = [
  {
    name: 'APPEND_SEARCH_RESULTS',
    set: setMessages,
    setOther: setSessions,
    append: (state: AppState, ids: number[], hasMore: boolean): AppAction =>
      ({ type: 'APPEND_SEARCH_RESULTS', after: state.searchResults, results: ids.map(message), hasMore }),
    ids: (state: AppState) => state.searchResults.map(r => r.sessionId),
  },
  {
    name: 'APPEND_SESSION_SEARCH_RESULTS',
    set: setSessions,
    setOther: setMessages,
    append: (state: AppState, ids: number[], hasMore: boolean): AppAction =>
      ({ type: 'APPEND_SESSION_SEARCH_RESULTS', after: state.sessionSearchResults, results: ids.map(session), hasMore }),
    ids: (state: AppState) => state.sessionSearchResults.map(r => r.sessionId),
  },
]

describe.each(scopes)('appReducer / $name', ({ set, setOther, append, ids }) => {
  const first = appReducer(initialState, set('old', [1, 2]))

  it('appends consecutive pages and takes hasMore from the last one', () => {
    const second = appReducer(first, append(first, [3, 4], true))
    expect(ids(second)).toEqual(['s1', 's2', 's3', 's4'])
    expect(second.searchHasMore).toBe(true)

    const third = appReducer(second, append(second, [5], false))
    expect(ids(third)).toEqual(['s1', 's2', 's3', 's4', 's5'])
    expect(third.searchHasMore).toBe(false)
  })

  it('still appends after navigating to a result', () => {
    const navigated = appReducer(first, { type: 'NAVIGATE_TO_SESSION', projectId: 'proj-B', sessionId: 's1' })
    expect(ids(appReducer(navigated, append(first, [3], false)))).toEqual(['s1', 's2', 's3'])
  })

  // toBe：整個 state 原封不動，清單與 searchHasMore 都沒變
  it.each<[string, AppAction]>([
    ['another query', set('new', [8, 9])],
    ['another date range', set('old', [1], { dateFrom: '2026-01-01' })],
    ['another sort order', set('old', [2, 1], { sortBy: 'date' })],
    ['the other search type', setOther('old', [1, 2])],
    ['clearing the search', { type: 'CLEAR_SEARCH' }],
    ['selecting a project', { type: 'SELECT_PROJECT', projectId: 'proj-B' }],
  ])('drops a late page after %s', (_name, replaceList) => {
    const replaced = appReducer(first, replaceList)
    expect(appReducer(replaced, append(first, [3, 4], !replaced.searchHasMore))).toBe(replaced)
  })

  it('drops page three of the old list after the same search ran again', () => {
    const second = appReducer(first, append(first, [3, 4], true))
    const again = appReducer(second, set('old', [1, 2]))
    expect(appReducer(again, append(second, [5, 6], false))).toBe(again)
  })
})
