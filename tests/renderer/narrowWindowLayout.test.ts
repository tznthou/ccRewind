import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/**
 * 窄視窗水平捲動（800px 視窗）的 CSS 靜態守衛。
 * - 儀表板：.grid 在 800px 變單欄 1fr，.card 是 grid 子項、min-width 預設 auto，卡片裡不換行的長文字會把整欄撐寬。
 * - 對話頁：Token Budget 面板與右側按鈕列擠在 .toolbar 同一個 flex 列，面板內容（含成本熱力條）把整列撐寬。
 *   面板內容改到工具列下方獨佔一列，按鈕列放不下時換列；熱力條格數依實際寬度由 heatBins.ts 的 heatCellLimit 決定。
 *
 * 這些只守宣告沒被拿掉，不代表真的不會水平捲動：jsdom 不算版面。實際會不會捲動要在 dev app 裡用量測工具量。
 */

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf-8')
const DASHBOARD_CSS = read('../../src/renderer/components/Dashboard/Dashboard.module.css')
const CHAT_CSS = read('../../src/renderer/components/ChatView/ChatView.module.css')
const TOKEN_BUDGET_CSS = read('../../src/renderer/components/TokenBudget/TokenBudget.module.css')

/**
 * 第一個行首 `selector {` 區塊裡的宣告（去掉註解；不處理 @media 與巢狀）；沒有這個區塊時回 null。
 * 複製自 chatViewLayout.test.ts（那邊沒有 export）。
 */
function findDeclarations(css: string, selector: string): Record<string, string> | null {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const block = new RegExp(`^${escaped}\\s*\\{([^}]*)\\}`, 'm').exec(css)
  if (!block) return null
  const body = block[1].replace(/\/\*[\s\S]*?\*\//g, '')
  return Object.fromEntries([...body.matchAll(/([\w-]+)\s*:\s*([^;]+);/g)].map(d => [d[1], d[2].trim()]))
}

describe('窄視窗不水平捲動', () => {
  it('儀表板 .card 有 min-width: 0（單欄時長文字不撐寬整欄）', () => {
    const card = findDeclarations(DASHBOARD_CSS, '.card')
    expect(card, 'Dashboard.module.css 沒有 .card 區塊').not.toBeNull()
    expect(card?.['min-width'], 'grid 子項預設 min-width: auto，800px 單欄時不換行的長文字會把整欄撐寬').toBe('0')
  })

  it('對話頁 .toolbar 有 flex-wrap: wrap（按鈕列放不下時換列）', () => {
    const toolbar = findDeclarations(CHAT_CSS, '.toolbar')
    expect(toolbar, 'ChatView.module.css 沒有 .toolbar 區塊').not.toBeNull()
    expect(toolbar?.['flex-wrap'], '工具列不換列時，按鈕列與面板內容擠在同一列，整列寬度固定、主區域水平捲動').toBe('wrap')
  })

  it('Token Budget 的 .panelContent 有 min-width: 0（面板內容不撐寬工具列）', () => {
    const content = findDeclarations(TOKEN_BUDGET_CSS, '.panelContent')
    expect(content, 'TokenBudget.module.css 沒有 .panelContent 區塊').not.toBeNull()
    expect(content?.['min-width'], '.panelContent 是 .toolbar 的 flex 子項，min-width 預設 auto 會被內容撐寬').toBe('0')
  })
})
