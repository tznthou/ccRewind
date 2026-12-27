import { describe, it, expect } from 'vitest'
import {
  DEFAULT_EXCLUSION_MODE,
  exclusionDialogView,
  isPreviewExpired,
  pendingAfterApply,
  pendingAfterExpiry,
  removalNeedsConfirm,
} from '../src/renderer/components/Storage/exclusionDialog'
import { PREVIEW_EXPIRED_MESSAGE } from '../src/shared/applyToken'
import type { ExclusionPreview, ExclusionRule } from '../src/shared/types'

function preview(sessionCount: number): ExclusionPreview {
  return { sessionCount, messageCount: sessionCount * 10, estimatedBytes: sessionCount * 1024 }
}

describe('exclusion dialog view', () => {
  it('opens on the non-destructive choice by default', () => {
    // 刪除不可逆：使用者什麼都不動直接按確認，結果必須是資料還在
    expect(DEFAULT_EXCLUSION_MODE).toBe('rule-only')
  })

  it('with nothing matching there is nothing to delete, so only keep-data is possible', () => {
    const view = exclusionDialogView(preview(0), 100, 'delete')
    expect(view.canDelete).toBe(false)
    expect(view.mode).toBe('rule-only')
    expect(view.needsAcknowledge).toBe(false)
    expect(view.highImpact).toBe(false)
  })

  it('keep-data never shows the impact ratio or the high-impact warning', () => {
    // 那兩個訊號描述的是「要刪掉多少」，保留資料時它們沒有對象
    const view = exclusionDialogView(preview(80), 100, 'rule-only')
    expect(view.mode).toBe('rule-only')
    expect(view.showImpactRatio).toBe(false)
    expect(view.highImpact).toBe(false)
    expect(view.needsAcknowledge).toBe(false)
  })

  it('delete over half of the data shows the ratio, warns, and asks for acknowledgement', () => {
    const view = exclusionDialogView(preview(60), 100, 'delete')
    expect(view.canDelete).toBe(true)
    expect(view.mode).toBe('delete')
    expect(view.showImpactRatio).toBe(true)
    expect(view.impactRatio).toBeCloseTo(0.6)
    expect(view.highImpact).toBe(true)
    expect(view.needsAcknowledge).toBe(true)
  })

  it('delete of exactly half does not count as high impact (strictly more than half)', () => {
    const view = exclusionDialogView(preview(50), 100, 'delete')
    expect(view.highImpact).toBe(false)
    expect(view.needsAcknowledge).toBe(true)
  })

  it('without a session total there is no ratio to show', () => {
    const view = exclusionDialogView(preview(5), 0, 'delete')
    expect(view.showImpactRatio).toBe(false)
    expect(view.highImpact).toBe(false)
  })
})

describe('after confirming', () => {
  const pending = { title: 'Exclude project: a', preview: { ...preview(2), applyToken: 'first' } }

  it('closes once the rule was applied', () => {
    const rule: ExclusionRule = { id: 1, projectId: 'a', dateFrom: null, dateTo: null, mode: 'delete', createdAt: '' }
    expect(pendingAfterApply(pending, { rule })).toBeNull()
  })

  it('stays open with the new numbers and token when nothing was deleted, also the second time', () => {
    const second = pendingAfterApply(pending, { updatedPreview: { ...preview(3), applyToken: 'second' } })!
    expect(second).toEqual({ title: pending.title, preview: { ...preview(3), applyToken: 'second' }, updated: true })
    // 勾選綁在這個物件上（ConfirmExclusionDialog）：換新數字一定要是新的物件
    expect(second.preview).not.toBe(pending.preview)
    expect(pendingAfterApply(second, { updatedPreview: { ...preview(4), applyToken: 'third' } })!.preview.sessionCount).toBe(4)
  })
})

describe('confirming with an expired preview', () => {
  it('is recognised by the message Electron passes on, and nothing else is', () => {
    const overIpc = (message: string) => new Error(`Error invoking remote method 'storage:apply': Error: ${message}`)
    expect(isPreviewExpired(overIpc(PREVIEW_EXPIRED_MESSAGE))).toBe(true)
    for (const other of ['Invalid apply token', 'Invalid exclusion mode', 'database is locked', 'The token expired', '']) {
      expect(isPreviewExpired(overIpc(other)), other).toBe(false)
    }
    expect(isPreviewExpired(PREVIEW_EXPIRED_MESSAGE)).toBe(false)
    expect(isPreviewExpired(undefined)).toBe(false)
  })

  it('keeps the numbers but drops the "numbers changed" notice, which asks to confirm once more', () => {
    const pending = { title: 'Exclude project: a', preview: { ...preview(3), applyToken: 'second' }, updated: true }
    expect(pendingAfterExpiry(pending)).toEqual({ title: pending.title, preview: pending.preview, expired: true })
  })
})

describe('removing a rule', () => {
  it('asks first only for rules that deleted data', () => {
    // delete 規則移除後，建規則時刪掉的資料不會跟著回來——要先講清楚；
    // rule-only 規則沒動過資料，直接移除即可
    expect(removalNeedsConfirm({ mode: 'delete' })).toBe(true)
    expect(removalNeedsConfirm({ mode: 'rule-only' })).toBe(false)
  })
})
