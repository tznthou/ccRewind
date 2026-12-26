import { useState, useEffect } from 'react'
import type { SessionMeta } from '../../shared/types'
import { useIndexerStatus } from '../context/IndexerStatusContext'

export function useSessions(projectId: string | null) {
  const { finishedRuns } = useIndexerStatus()
  const [sessions, setSessions] = useState<SessionMeta[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [fetchedId, setFetchedId] = useState<string | null>(null)
  const [fetchedRuns, setFetchedRuns] = useState(finishedRuns)

  // 換專案或索引完成一輪時在 render phase 重置；進行中的狀態不影響清單
  if (projectId !== fetchedId) {
    setFetchedId(projectId)
    setSessions([])
    setLoading(projectId !== null)
    setError(null)
    setFetchedRuns(finishedRuns)
  } else if (finishedRuns !== fetchedRuns) {
    setFetchedRuns(finishedRuns)
    setLoading(true)
    setError(null)
  }

  useEffect(() => {
    if (!projectId) return

    let cancelled = false

    window.api.getSessions(projectId)
      .then((data) => {
        if (!cancelled) {
          const sorted = [...data].sort((a, b) => {
            const ta = a.startedAt ?? ''
            const tb = b.startedAt ?? ''
            return tb.localeCompare(ta)
          })
          setSessions(sorted)
          setLoading(false)
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err))
          setLoading(false)
        }
      })

    return () => { cancelled = true }
  }, [projectId, finishedRuns])

  return { sessions, loading, error }
}
