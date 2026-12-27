import { useEffect, useRef, useState } from 'react'
import type { ExclusionMode, ExclusionPreview } from '../../../shared/types'
import { useI18n } from '../../i18n/useI18n'
import ExclusionPreviewSummary from './ExclusionPreviewSummary'
import { DEFAULT_EXCLUSION_MODE, exclusionDialogView } from './exclusionDialog'
import styles from './Storage.module.css'

interface Props {
  title: string
  preview: ExclusionPreview
  /** 上一次確認時多了符合的對話、什麼都沒刪，preview 是新的數字 */
  updated?: boolean
  /** 預覽已經失效：說明原因，不能再確認，只能關掉 */
  expired?: boolean
  totalSessions: number
  isApplying?: boolean
  onConfirm: (mode: ExclusionMode) => void
  onCancel: () => void
}

export default function ConfirmExclusionDialog({ title, preview, updated, expired, totalSessions, isApplying, onConfirm, onCancel }: Props) {
  const { t } = useI18n()
  const [selected, setSelected] = useState<ExclusionMode>(DEFAULT_EXCLUSION_MODE)
  const [acknowledgedPreview, setAcknowledgedPreview] = useState<ExclusionPreview | null>(null)
  // 勾選只算在看到的那份預覽上：數字換新之後要重新勾，連按兩下才不會刪掉還沒看過的數字
  const acknowledged = acknowledgedPreview === preview
  const view = exclusionDialogView(preview, totalSessions, selected)
  const isDelete = view.mode === 'delete'

  const notice = expired ? t('storage.confirm.expiredPreview') : updated ? t('storage.confirm.updatedPreview') : null
  const noticeRef = useRef<HTMLDivElement>(null)
  // 提示在捲動區的上方，按下確認時人多半停在底部的勾選框：不捲過去就看不到
  useEffect(() => {
    noticeRef.current?.scrollIntoView({ block: 'nearest' })
  }, [notice, preview])

  // 換選項時清掉勾選：「我了解不可復原」是對這一次刪除的確認，不能沿用到下一次選擇
  const choose = (mode: ExclusionMode) => {
    setSelected(mode)
    setAcknowledgedPreview(null)
  }

  return (
    <div className={styles.backdrop} onClick={() => { if (!isApplying) onCancel() }}>
      <div className={styles.dialog} onClick={e => e.stopPropagation()}>
        {/* tabIndex：焦點不在裡面的選項上時，也能用方向鍵捲動 */}
        <div className={styles.dialogBody} role="group" aria-label={title} tabIndex={0}>
          <div className={styles.dialogTitle}>{title}</div>

          {notice && (
            <div ref={noticeRef} className={styles.noticeBanner} role="alert">{notice}</div>
          )}

          <fieldset className={styles.modeGroup} disabled={isApplying}>
            <legend className={styles.modeLegend}>{t('storage.confirm.mode.label')}</legend>
            <label className={styles.modeOption}>
              <input
                type="radio"
                name="exclusion-mode"
                checked={view.mode === 'rule-only'}
                onChange={() => choose('rule-only')}
              />
              <span>
                <span className={styles.modeTitle}>{t('storage.confirm.mode.ruleOnly')}</span>
                <span className={styles.modeHint}>{t('storage.confirm.mode.ruleOnlyHint')}</span>
              </span>
            </label>
            <label className={view.canDelete ? styles.modeOption : `${styles.modeOption} ${styles.modeOptionDisabled}`}>
              <input
                type="radio"
                name="exclusion-mode"
                checked={isDelete}
                disabled={!view.canDelete}
                onChange={() => choose('delete')}
              />
              <span>
                <span className={styles.modeTitle}>{t('storage.confirm.mode.delete')}</span>
                <span className={styles.modeHint}>
                  {view.canDelete ? t('storage.confirm.mode.deleteHint') : t('storage.confirm.mode.deleteUnavailable')}
                </span>
              </span>
            </label>
          </fieldset>

          <div className={styles.dialogSummary}>
            {!view.canDelete
              ? <span>{t('storage.confirm.noMatchHint')}</span>
              : isDelete
                ? <>
                    <ExclusionPreviewSummary preview={preview} verb="delete" />
                    {view.showImpactRatio && (
                      <span>{t('storage.confirm.impactRatio', { percent: (view.impactRatio * 100).toFixed(1) })}</span>
                    )}
                  </>
                : <span>{t('storage.confirm.keepSummary', { count: preview.sessionCount })}</span>
            }
          </div>

          {view.highImpact && (
            <div className={styles.warningBanner}>
              {t('storage.confirm.warningHighImpact')}
            </div>
          )}

          {view.needsAcknowledge && (
            <label className={styles.checkboxRow}>
              <input
                type="checkbox"
                checked={acknowledged}
                disabled={isApplying}
                onChange={e => setAcknowledgedPreview(e.target.checked ? preview : null)}
              />
              {t('storage.confirm.acknowledge')}
            </label>
          )}
        </div>

        <div className={styles.dialogActions}>
          <button className={styles.button} onClick={onCancel} disabled={isApplying}>{t('common.cancel')}</button>
          <button
            className={isDelete ? `${styles.button} ${styles.dangerButton}` : styles.button}
            disabled={expired || (view.needsAcknowledge && !acknowledged) || isApplying}
            onClick={() => onConfirm(view.mode)}
          >
            {isApplying
              ? isDelete ? t('storage.confirm.deleting') : t('storage.confirm.creatingRule')
              : isDelete ? t('storage.confirm.deleteAction') : t('storage.confirm.createRuleAction')}
          </button>
        </div>
      </div>
    </div>
  )
}
