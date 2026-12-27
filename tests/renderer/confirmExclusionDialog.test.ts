import { act, createElement, isValidElement, type ReactElement, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ConfirmExclusionDialog from '../../src/renderer/components/Storage/ConfirmExclusionDialog'
import StoragePage from '../../src/renderer/components/Storage/StoragePage'
import ProjectBreakdownList from '../../src/renderer/components/Storage/ProjectBreakdown'
import { translate, type MessageKey, type TranslateParams } from '../../src/renderer/i18n/messages'
import { PREVIEW_EXPIRED_MESSAGE } from '../../src/shared/applyToken'
import type { ExclusionPreviewResult } from '../../src/shared/types'
import { createHookRoot } from '../fixtures/hookRoot'

// 沒有 DOM：把元件當函式在一個回傳 null 的元件裡呼叫，state 與事件處理都是真的，畫面看它回傳的 JSX。
// 版面（捲動、按鈕在不在畫面內）這裡看不到，要在打包版裡量。

// I18nProvider 要 document；沒有它時 t 每次重畫都是新的，StoragePage 會一直重新載入
vi.mock('../../src/renderer/i18n/useI18n', async () => {
  const { translate } = await import('../../src/renderer/i18n/messages')
  const i18n = { locale: 'zh-TW', setLocale() {}, t: (key: MessageKey, params?: TranslateParams) => translate('zh-TW', key, params) }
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

const t = (key: MessageKey) => translate('zh-TW', key)

let root: ReturnType<typeof createHookRoot>
let api: { getStorageOverview: ReturnType<typeof vi.fn>; previewExclusion: ReturnType<typeof vi.fn>; applyExclusion: ReturnType<typeof vi.fn> }
let screen: ReactNode

const show = <P extends object>(component: (props: P) => ReactNode, props: P) => {
  const Host = () => {
    screen = component(props)
    return null
  }
  return root.render(createElement(Host))
}

const all = () => elements(screen)
const inputs = (type: string) => all().filter(e => e.type === 'input' && e.props.type === type)
const alerts = () => all().filter(e => e.props.role === 'alert').map(text)
const buttons = () => {
  const [cancel, confirm] = all().filter(e => e.type === 'button')
  return { cancel, confirm }
}
const fire = (element: ReactElement<Props>, handler: 'onChange' | 'onClick', event: unknown = {}) =>
  act(async () => { (element.props[handler] as (event: unknown) => void)(event) })

const preview = (applyToken: string, sessionCount: number): ExclusionPreviewResult =>
  ({ applyToken, sessionCount, messageCount: sessionCount * 10, estimatedBytes: 1024 })

beforeEach(() => {
  api = {
    getStorageOverview: vi.fn(async () => ({ stats: { sessionCount: 4 }, projects: [], rules: [] })),
    previewExclusion: vi.fn(async () => preview('first', 2)),
    applyExclusion: vi.fn(),
  }
  root = createHookRoot(api)
})

afterEach(() => root.dispose())

describe('confirm dialog', () => {
  const props = { title: 'a', totalSessions: 4, onConfirm: vi.fn(), onCancel: vi.fn() }
  // 同一個元件換 props：show 每次都建新的 Host，會整個重新掛載
  let setProps: (next: Partial<Parameters<typeof ConfirmExclusionDialog>[0]>) => Promise<void>

  beforeEach(async () => {
    const current = { ...props, preview: preview('first', 2) }
    const Host = ({ dialog }: { dialog: Parameters<typeof ConfirmExclusionDialog>[0] }) => {
      screen = ConfirmExclusionDialog(dialog)
      return null
    }
    setProps = next => root.render(createElement(Host, { dialog: Object.assign(current, next) }))
    await setProps({})
  })

  it('has to be ticked again when the numbers were replaced', async () => {
    await fire(inputs('radio')[1], 'onChange')
    await fire(inputs('checkbox')[0], 'onChange', { target: { checked: true } })
    expect(inputs('checkbox')[0].props.checked).toBe(true)
    expect(buttons().confirm.props.disabled).toBeFalsy()

    await setProps({ preview: preview('second', 3), updated: true })

    expect(alerts()).toEqual([t('storage.confirm.updatedPreview')])
    expect(inputs('radio')[1].props.checked).toBe(true)
    expect(inputs('checkbox')[0].props.checked).toBe(false)
    expect(buttons().confirm.props.disabled).toBe(true)

    await fire(inputs('checkbox')[0], 'onChange', { target: { checked: true } })
    expect(buttons().confirm.props.disabled).toBeFalsy()
  })

  it('says so when the preview expired, and can only be cancelled, whatever is chosen', async () => {
    expect(alerts()).toEqual([])
    expect(buttons().confirm.props.disabled).toBeFalsy()

    await setProps({ expired: true })

    expect(alerts()).toEqual([t('storage.confirm.expiredPreview')])
    expect(buttons().confirm.props.disabled).toBe(true)
    expect(buttons().cancel.props.disabled).toBeFalsy()

    await fire(inputs('radio')[1], 'onChange')
    await fire(inputs('checkbox')[0], 'onChange', { target: { checked: true } })
    expect(buttons().confirm.props.disabled).toBe(true)
  })
})

describe('storage page after a failed confirmation', () => {
  const dialog = () => all().find(e => e.type === ConfirmExclusionDialog)?.props
  const overIpc = (message: string) => new Error(`Error invoking remote method 'storage:apply': Error: ${message}`)
  const open = async () => {
    const list = all().find(e => e.type === ProjectBreakdownList)!
    await act(async () => { (list.props.onExcludeProject as (id: string, name: string) => void)('p', 'p') })
  }
  const confirm = (mode: string) => act(async () => { (dialog()!.onConfirm as (mode: string) => void)(mode) })

  beforeEach(async () => {
    await show(StoragePage, {})
    await open()
    expect(dialog()).toMatchObject({ preview: { applyToken: 'first' }, isApplying: false })
    expect(dialog()!.expired).toBeFalsy()
  })

  it.each(['delete', 'rule-only'])('explains an expired preview in the dialog, not on the page (%s)', async (mode) => {
    api.applyExclusion.mockRejectedValueOnce(overIpc(PREVIEW_EXPIRED_MESSAGE))
    await confirm(mode)

    expect(dialog()).toMatchObject({ expired: true, isApplying: false, preview: { applyToken: 'first' } })
    expect(text(screen)).not.toContain('token')

    // 關掉重開：新的預覽，沒有失效的提示
    await act(async () => { (dialog()!.onCancel as () => void)() })
    expect(dialog()).toBeUndefined()
    api.previewExclusion.mockResolvedValueOnce(preview('second', 2))
    await open()
    expect(dialog()).toMatchObject({ preview: { applyToken: 'second' } })
    expect(dialog()!.expired).toBeFalsy()
  })

  it('shows any other failure on the page as before and does not call the preview expired', async () => {
    api.applyExclusion.mockRejectedValueOnce(overIpc('database is locked'))
    await confirm('delete')

    expect(text(screen)).toContain('database is locked')
    expect(dialog()!.expired).toBeFalsy()
  })
})
