import { useState } from 'react'

interface Page<T> {
  results: T[]
  hasMore: boolean
}

/**
 * 搜尋結果的「載入更多」。onPage 會收到按下當時的那份清單，讓 reducer 認得出這一頁要接在誰後面：
 * 等待期間清單可能已經被新的搜尋換掉。
 */
export function useLoadMore<T>(
  list: T[],
  fetchPage: (offset: number) => Promise<Page<T>>,
  onPage: (page: Page<T>, after: T[]) => void,
) {
  const [loading, setLoading] = useState(false)

  const loadMore = async () => {
    setLoading(true)
    try {
      onPage(await fetchPage(list.length), list)
    } catch {
      // 失敗就維持原清單，按鈕會恢復，可以再按一次
    } finally {
      setLoading(false)
    }
  }

  return { loading, loadMore }
}
