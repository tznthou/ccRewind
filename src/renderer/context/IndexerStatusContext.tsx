import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react'
import type { IndexerStatus } from '../../shared/types'

interface IndexerStatusContextValue {
  /** 這次開啟後收到的最後一個狀態；還沒收到過是 null */
  status: IndexerStatus | null
  /** 收到過幾次 done。清單用它決定要不要重抓：看 phase 分不出「又完成一輪」和「切頁回來時本來就是 done」 */
  finishedRuns: number
  triggerSync: () => Promise<void>
}

const IndexerStatusContext = createContext<IndexerStatusContextValue | null>(null)

/**
 * 包在整個畫面外面（App.tsx）而不是側欄裡：切到儀表板或儲存管理時側欄會卸載，main process 只在索引時才送狀態，
 * 狀態跟著側欄丟掉的話，要等下一輪索引才會回來。
 */
export function IndexerStatusProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<{ status: IndexerStatus | null; finishedRuns: number }>({ status: null, finishedRuns: 0 })

  useEffect(() => window.api.onIndexerStatus((status) => {
    setState(prev => ({ status, finishedRuns: prev.finishedRuns + (status.phase === 'done' ? 1 : 0) }))
  }), [])

  const triggerSync = useCallback(async () => {
    await window.api.reindex()
  }, [])

  return (
    <IndexerStatusContext.Provider value={{ ...state, triggerSync }}>
      {children}
    </IndexerStatusContext.Provider>
  )
}

export function useIndexerStatus(): IndexerStatusContextValue {
  const ctx = useContext(IndexerStatusContext)
  if (!ctx) throw new Error('useIndexerStatus must be used within IndexerStatusProvider')
  return ctx
}
