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

const stripComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, '')

/** 從 css[open]（必須是 `{`）往後找配對的 `}`，回傳它的位置；配不到時回 -1 */
function matchingBrace(css: string, open: number): number {
  let depth = 0
  for (let i = open; i < css.length; i++) {
    if (css[i] === '{') depth++
    else if (css[i] === '}') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

/**
 * `@media (max-width: 800px) {` 區塊裡 selector 的宣告；沒有這個 @media 區塊或區塊裡沒有 selector 時回 null。
 * 大括號配對到 @media 區塊結束（不是第一個 `}`），再把每行前導空白去掉，讓 findDeclarations 的行首比對找得到有縮排的選擇器。
 */
function findDeclarationsInMaxWidth800(css: string, selector: string): Record<string, string> | null {
  const src = stripComments(css)
  const head = /@media\s*\(\s*max-width\s*:\s*800px\s*\)\s*\{/.exec(src)
  if (!head) return null
  const open = head.index + head[0].length - 1
  const close = matchingBrace(src, open)
  if (close < 0) return null
  const body = src.slice(open + 1, close).replace(/^[ \t]+/gm, '')
  return findDeclarations(body, selector)
}

/** 拿掉所有 @media 區塊（大括號配對到區塊結束）後的 CSS，用來確定找到的是頂層區塊 */
function withoutMediaBlocks(css: string): string {
  let src = stripComments(css)
  for (;;) {
    const head = /@media\b[^{]*\{/.exec(src)
    if (!head) return src
    const open = head.index + head[0].length - 1
    const close = matchingBrace(src, open)
    if (close < 0) return src.slice(0, head.index)
    src = src.slice(0, head.index) + src.slice(close + 1)
  }
}

describe('窄視窗不水平捲動', () => {
  it('儀表板 @media (max-width: 800px) 裡的 .card 有 min-width: 0（單欄時長文字不撐寬整欄）', () => {
    const card = findDeclarationsInMaxWidth800(DASHBOARD_CSS, '.card')
    expect(card, 'Dashboard.module.css 的 @media (max-width: 800px) 區塊裡沒有 .card').not.toBeNull()
    expect(card?.['min-width'], 'grid 子項預設 min-width: auto，800px 單欄時不換行的長文字會把整欄撐寬、主區域水平捲動').toBe('0')
  })

  it('儀表板頂層（不在 @media 裡）的 .card 沒有 min-width（801px 以上雙欄維持改前行為）', () => {
    const card = findDeclarations(withoutMediaBlocks(DASHBOARD_CSS), '.card')
    expect(card, 'Dashboard.module.css 沒有頂層 .card 區塊').not.toBeNull()
    expect(
      card?.['min-width'],
      '雙欄時卡片的 min-content 要能撐寬自己那一欄；頂層加 min-width: 0 會讓「專案健康度」在黑板主題 801px 溢出卡片',
    ).toBeUndefined()
  })

  it('對話頁 .toolbar 有 flex-wrap: wrap（按鈕列放不下時換列）', () => {
    const toolbar = findDeclarations(CHAT_CSS, '.toolbar')
    expect(toolbar, 'ChatView.module.css 沒有 .toolbar 區塊').not.toBeNull()
    expect(toolbar?.['flex-wrap'], '工具列不換列時，按鈕列與面板內容擠在同一列，整列寬度固定、主區域水平捲動').toBe('wrap')
  })

  it('對話頁 .toolbarActions 有 margin-left: auto（按鈕列靠右）', () => {
    const actions = findDeclarations(CHAT_CSS, '.toolbarActions')
    expect(actions, 'ChatView.module.css 沒有 .toolbarActions 區塊').not.toBeNull()
    expect(actions?.['margin-left'], '拿掉 margin-left: auto，按鈕列不再被推到工具列右側，換列後擠在左邊、排版錯亂').toBe('auto')
  })

  it('Token Budget 的 .panel 是 display: contents（按鈕與面板內容直接當 .toolbar 的 flex 子項）', () => {
    const panel = findDeclarations(TOKEN_BUDGET_CSS, '.panel')
    expect(panel, 'TokenBudget.module.css 沒有 .panel 區塊').not.toBeNull()
    expect(
      panel?.display,
      '拿掉 display: contents，.panel 變成一個 flex 子項把面板內容包在裡面，order 與 flex-basis 100% 失效，面板內容又擠回同一列撐寬工具列',
    ).toBe('contents')
  })

  it('Token Budget 的 .panelContent 有 order: 1 與 flex: 0 0 100%（面板內容在工具列下方獨佔一列）', () => {
    const content = findDeclarations(TOKEN_BUDGET_CSS, '.panelContent')
    expect(content, 'TokenBudget.module.css 沒有 .panelContent 區塊').not.toBeNull()
    expect(content?.order, '拿掉 order: 1，面板內容排在按鈕列前面，把按鈕列擠到下方、版面錯亂').toBe('1')
    expect(content?.flex, '拿掉 flex: 0 0 100%，面板內容不再獨佔一列，跟按鈕列擠在同一列、撐寬工具列造成水平捲動').toBe('0 0 100%')
  })

  it('Token Budget 的 .panelContent 有 min-width: 0（面板內容不撐寬工具列）', () => {
    const content = findDeclarations(TOKEN_BUDGET_CSS, '.panelContent')
    expect(content, 'TokenBudget.module.css 沒有 .panelContent 區塊').not.toBeNull()
    expect(content?.['min-width'], '.panelContent 是 .toolbar 的 flex 子項，min-width 預設 auto 會被內容撐寬').toBe('0')
  })
})
