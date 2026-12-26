import { act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'

/**
 * 在 node 裡跑真的 hook（effect 會執行），不需要 jsdom：測試用的元件都回傳 null，React 不會建任何 DOM 節點，
 * 只碰得到容器的這幾個欄位。元件要是真的輸出標籤，會因為沒有 createElement 而丟錯，不會默默通過。
 */
export function createHookRoot(api: Record<string, unknown>) {
  const globals = globalThis as Record<string, unknown>
  globals.IS_REACT_ACT_ENVIRONMENT = true
  globals.window = { api, HTMLIFrameElement: class {} } // react-dom 每次 commit 都拿 activeElement 跟它比

  const ownerDocument = { nodeType: 9, addEventListener() {} }
  const container = { nodeType: 1, tagName: 'DIV', ownerDocument, addEventListener() {}, textContent: '' }
  const root = createRoot(container as unknown as Element)

  return {
    render: (node: ReactNode) => act(async () => { root.render(node) }),
    async dispose() {
      await act(async () => { root.unmount() })
      delete globals.window
      delete globals.IS_REACT_ACT_ENVIRONMENT
    },
  }
}
