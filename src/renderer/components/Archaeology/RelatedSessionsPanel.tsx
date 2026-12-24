import { useState, useEffect } from 'react'
import type { RelatedSession } from '../../../shared/types'
import { useAppDispatch } from '../../context/AppContext'
import { useI18n } from '../../i18n/useI18n'
import { getDateLocale } from '../../i18n/messages'
import { lastSegment, basename } from '../../utils/pathDisplay'
import styles from './Archaeology.module.css'

/** 最多查幾場相關對話 */
const RELATED_LIMIT = 5
/** 收合時先顯示幾場，其餘按「顯示更多」 */
const RELATED_COLLAPSED_COUNT = 3

interface Props {
  sessionId: string
}

export default function RelatedSessionsPanel({ sessionId }: Props) {
  const [related, setRelated] = useState<RelatedSession[]>([])
  const [loading, setLoading] = useState(true)
  const [expanded, setExpanded] = useState(false)
  const dispatch = useAppDispatch()
  const { t, locale } = useI18n()

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- sessionId 變更時的 reset pattern，改寫成 derived state 風險高，留待後續 refactor
    setLoading(true)
    setExpanded(false)
    setRelated([])
    let cancelled = false
    window.api.getRelatedSessions(sessionId, RELATED_LIMIT)
      .then(data => { if (!cancelled) setRelated(data) })
      .catch(() => { /* IPC error — graceful degrade to hidden */ })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [sessionId])

  if (loading || related.length === 0) return null

  const displayed = expanded ? related : related.slice(0, RELATED_COLLAPSED_COUNT)

  return (
    <div className={styles.relatedPanel}>
      <div className={styles.relatedHeader}>{t('related.title')}</div>
      <div className={styles.relatedList}>
        {displayed.map(r => (
          <div
            key={r.sessionId}
            className={styles.relatedCard}
            onClick={() => dispatch({ type: 'NAVIGATE_TO_SESSION', projectId: r.projectId, sessionId: r.sessionId })}
          >
            <div className={styles.relatedCardBody}>
              <div className={styles.relatedCardTitle}>
                {r.intentText || r.sessionTitle || r.sessionId.slice(0, 8)}
              </div>
              <div className={styles.relatedCardMeta}>
                {lastSegment(r.projectName)}
                {r.startedAt && ` · ${new Date(r.startedAt).toLocaleDateString(getDateLocale(locale))}`}
                {r.outcomeStatus && ` · ${r.outcomeStatus}`}
              </div>
              <div className={styles.sharedFiles}>
                {r.sharedFiles.map(f => basename(f)).join(', ')}
              </div>
            </div>
            <span className={styles.jaccardBadge}>{Math.round(r.jaccard * 100)}%</span>
          </div>
        ))}
      </div>
      {related.length > RELATED_COLLAPSED_COUNT && !expanded && (
        <button
          className={styles.relatedShowMore}
          onClick={() => setExpanded(true)}
        >
          {t('related.showMore', { count: related.length - RELATED_COLLAPSED_COUNT })}
        </button>
      )}
    </div>
  )
}
