import { useState, useEffect, useCallback } from 'react'
import type { StorageOverview, ExclusionRuleInput, ExclusionPreviewResult, ExclusionMode } from '../../../shared/types'
import { useI18n } from '../../i18n/useI18n'
import StorageOverviewCards from './StorageOverviewCards'
import ProjectBreakdownList from './ProjectBreakdown'
import DateRangeExclusionForm from './DateRangeExclusionForm'
import ExclusionRulesList from './ExclusionRulesList'
import ConfirmExclusionDialog from './ConfirmExclusionDialog'
import DatabaseMaintenanceCard from './DatabaseMaintenanceCard'
import styles from './Storage.module.css'

interface PendingExclusion {
  preview: ExclusionPreviewResult
  title: string
  /** 按下刪除後發現多了符合的對話，這是換過數字的預覽 */
  updated?: boolean
}

export default function StoragePage() {
  const { t } = useI18n()
  const [overview, setOverview] = useState<StorageOverview | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState<PendingExclusion | null>(null)
  const [isApplying, setIsApplying] = useState(false)

  const refresh = useCallback(async () => {
    try {
      const data = await window.api.getStorageOverview()
      setOverview(data)
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : t('common.errorLoading'))
    } finally {
      setLoading(false)
    }
  }, [t])

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- mount-fetch: 載入 storage overview
    refresh()
  }, [refresh])

  const openConfirm = useCallback(async (rule: ExclusionRuleInput, title: string) => {
    try {
      // 0 筆也要開對話框：那正是「保留資料，停止之後的索引」的情境。在這裡略過的話，
      // 按下去畫面沒有任何反應（無對話框、無提示、無錯誤）
      const preview = await window.api.previewExclusion(rule)
      setPending({ preview, title })
    } catch (err) {
      setError(err instanceof Error ? err.message : t('common.errorPreview'))
    }
  }, [t])

  const confirmApply = useCallback(async (mode: ExclusionMode) => {
    if (!pending || isApplying) return
    const snapshot = pending
    setIsApplying(true)
    try {
      const result = await window.api.applyExclusion(snapshot.preview.applyToken, mode)
      if ('updatedPreview' in result) {
        // 什麼都沒刪：對話框留著、換成新的數字，等使用者再確認一次。總數也要重讀，比例才對得上新的數字
        await refresh()
        setPending({ ...snapshot, preview: result.updatedPreview, updated: true })
        return
      }
      setPending(null)
      await refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : t('common.errorApply'))
    } finally {
      setIsApplying(false)
    }
  }, [pending, isApplying, refresh, t])

  const removeRule = useCallback(async (id: number) => {
    try {
      await window.api.removeExclusionRule(id)
      await refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : t('common.errorRemove'))
    }
  }, [refresh, t])

  if (loading) {
    return (
      <div className={styles.page}>
        <div className={styles.loading}>{t('common.loading')}</div>
      </div>
    )
  }

  if (error && !overview) {
    return (
      <div className={styles.page}>
        <div className={styles.errorText}>{error}</div>
      </div>
    )
  }

  if (!overview) return null

  return (
    <div className={styles.page}>
      <div className={styles.header}>
        <div className={styles.title}>{t('storage.page.title')}</div>
        <div className={styles.subtitle}>{t('storage.page.subtitle')}</div>
      </div>

      {error && <div className={styles.errorText}>{error}</div>}

      <div className={styles.section}>
        <div className={styles.sectionTitle}>{t('storage.section.overview')}</div>
        <StorageOverviewCards stats={overview.stats} />
      </div>

      <DatabaseMaintenanceCard onAfterCompact={refresh} />

      <div className={styles.section}>
        <div className={styles.sectionTitle}>{t('storage.section.projects')}</div>
        <ProjectBreakdownList
          projects={overview.projects}
          onExcludeProject={(projectId, displayName) => {
            openConfirm(
              { projectId, dateFrom: null, dateTo: null },
              t('storage.projects.excludeTitle', { name: displayName }),
            )
          }}
        />
      </div>

      <DateRangeExclusionForm
        projects={overview.projects}
        onSubmit={rule => openConfirm(rule, t('storage.dateRange.title'))}
      />

      <div className={styles.section}>
        <div className={styles.sectionTitle}>{t('storage.section.rules')}</div>
        <ExclusionRulesList
          rules={overview.rules}
          projects={overview.projects}
          onRemove={removeRule}
        />
      </div>

      {pending && (
        <ConfirmExclusionDialog
          title={pending.title}
          preview={pending.preview}
          updated={pending.updated}
          totalSessions={overview.stats.sessionCount}
          isApplying={isApplying}
          onConfirm={confirmApply}
          onCancel={() => { if (!isApplying) setPending(null) }}
        />
      )}
    </div>
  )
}
