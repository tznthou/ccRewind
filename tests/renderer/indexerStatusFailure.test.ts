import { act, createElement, isValidElement, type ReactElement, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import IndexerStatusRow from '../../src/renderer/components/Sidebar/IndexerStatus'
import { IndexerStatusProvider } from '../../src/renderer/context/IndexerStatusContext'
import { translate, type MessageKey, type TranslateParams } from '../../src/renderer/i18n/messages'
import type { IndexerStatus } from '../../src/shared/types'
import { createHookRoot } from '../fixtures/hookRoot'

// 沒有 DOM：把元件當函式在一個回傳 null 的元件裡呼叫，畫面看它回傳的 JSX（做法同 confirmExclusionDialog.test.ts）

const dispatch = vi.hoisted(() => vi.fn())
vi.mock('../../src/renderer/context/AppContext', () => ({ useAppDispatch: () => dispatch }))
vi.mock('../../src/renderer/i18n/useI18n', async () => {
  const { translate } = await import('../../src/renderer/i18n/messages')
  const i18n = { t: (key: MessageKey, params?: TranslateParams) => translate('zh-TW', key, params) }
  return { useI18n: () => i18n }
})

type Props = Record<string, unknown> & { children?: ReactNode }

function elements(node: ReactNode): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  return isValidElement<Props>(node) ? [node, ...elements(node.props.children)] : []
}

function text(node: ReactNode): string {
  if (Array.isArray(node)) return node.map(text).join('')
  if (isValidElement<Props>(node)) return text(node.props.children)
  return typeof node === 'string' || typeof node === 'number' ? String(node) : ''
}

const t = (key: MessageKey, params?: TranslateParams) => translate('zh-TW', key, params)

let root: ReturnType<typeof createHookRoot>
let reindex: ReturnType<typeof vi.fn>
let send: (status: IndexerStatus) => void
let screen: ReactNode

const emit = (status: Partial<IndexerStatus>) => act(async () => {
  send({ phase: 'done', progress: 100, total: 4, current: 4, skipped: 0, lastIndexedAt: null, ...status })
})
const button = () => elements(screen).find(e => e.type === 'button')
const announcedByScreenReader = () => elements(screen).filter(e => e.props.role === 'status').map(text)
const pressSync = () => act(async () => { await (button()!.props.onClick as () => Promise<void>)() })

beforeEach(async () => {
  dispatch.mockReset()
  reindex = vi.fn(async () => {})
  root = createHookRoot({
    reindex,
    onIndexerStatus: (callback: (status: IndexerStatus) => void) => {
      send = callback
      return () => {}
    },
  })
  Object.assign(window, { setInterval, clearInterval })
  const Host = () => {
    screen = IndexerStatusRow()
    return null
  }
  await root.render(createElement(IndexerStatusProvider, null, createElement(Host)))
})

afterEach(() => root.dispose())

describe('a failed index run in the sidebar', () => {
  it('is shown with a way to retry, also when no run has ever succeeded', async () => {
    await emit({ failed: true, lastIndexedAt: null })

    expect(announcedByScreenReader()).toEqual([t('sidebar.indexer.failed')])
    expect(button()?.props.disabled).toBe(false)
  })

  it('keeps the time of the last successful run, and the count of what was skipped before it stopped', async () => {
    await emit({ failed: true, skipped: 3, lastIndexedAt: new Date().toISOString() })

    expect(text(screen)).toContain(t('sidebar.indexer.lastIndexed.justNow'))
    expect(announcedByScreenReader()).toEqual([t('sidebar.indexer.failed'), t('sidebar.indexer.skipped', { count: 3 })])
  })

  it('goes away while the next run is in progress and stays away when it succeeds', async () => {
    await emit({ failed: true })
    await emit({ phase: 'indexing', current: 1 })
    expect(text(screen)).not.toContain(t('sidebar.indexer.failed'))

    await emit({ skipped: 2, lastIndexedAt: new Date().toISOString() })

    expect(announcedByScreenReader()).toEqual([t('sidebar.indexer.skipped', { count: 2 })])
  })
})

describe('the sync button', () => {
  it('is disabled until the run it started ends', async () => {
    await emit({ failed: true })
    let finish = () => {}
    reindex.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve }))

    await act(async () => { void (button()!.props.onClick as () => Promise<void>)() })
    expect(button()?.props.disabled).toBe(true)

    await act(async () => { finish() })
    expect(button()?.props.disabled).toBe(false)
  })

  it('announces how the run it started ended, and can be pressed again after a failure', async () => {
    await emit({ failed: true })
    reindex.mockRejectedValueOnce(new Error('disk is full'))

    await pressSync()

    expect(reindex).toHaveBeenCalledTimes(1)
    expect(button()?.props.disabled).toBe(false)
    expect(dispatch.mock.calls).toEqual([[{ type: 'ANNOUNCE', message: t('a11y.announcement.syncFailed') }]])

    dispatch.mockReset()
    await pressSync()

    expect(dispatch.mock.calls).toEqual([[{ type: 'ANNOUNCE', message: t('a11y.announcement.syncComplete') }]])
  })
})
