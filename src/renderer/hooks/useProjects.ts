import { useState, useEffect } from 'react'
import type { Project } from '../../shared/types'
import { useIndexerStatus } from '../context/IndexerStatusContext'

export function useProjects() {
  const [projects, setProjects] = useState<Project[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const { finishedRuns } = useIndexerStatus()
  const [fetchedRuns, setFetchedRuns] = useState(finishedRuns)

  // render-phase 重置：索引每完成一輪就重抓；進行中的狀態不影響清單
  if (finishedRuns !== fetchedRuns) {
    setFetchedRuns(finishedRuns)
    setLoading(true)
    setError(null)
  }

  useEffect(() => {
    let cancelled = false

    window.api.getProjects()
      .then((data) => {
        if (!cancelled) {
          setProjects(data)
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
  }, [finishedRuns])

  return { projects, loading, error }
}
