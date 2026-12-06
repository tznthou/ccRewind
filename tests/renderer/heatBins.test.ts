import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  MAX_CELLS,
  CELL_MIN_PX,
  CELL_GAP_PX,
  heatCellLimit,
  binTurnIndexes,
} from '../../src/renderer/components/TokenBudget/heatBins'

/**
 * 成本熱力條（CostHeatBar）的格數上限與分箱。
 * 每格最小 CELL_MIN_PX、格間距 CELL_GAP_PX，固定放 200 格時熱力條最少要 599px，窄視窗下整列被撐寬、主區域水平捲動；
 * 改成依熱力條實際寬度決定格數上限（heatCellLimit），分箱（binTurnIndexes）的上限改由參數決定。
 * 分組改成平均分組：組數 g = min(長度, 上限)，第 k 組涵蓋 [floor(k*n/g), floor((k+1)*n/g))，各組大小最多差 1。
 * 舊算法每組固定 ceil(n/上限) 個，n 稍大於上限時組數幾乎減半（200 次呼叫、上限 199 → 只剩 100 格），放得下的格子沒用到。
 */

/** 可重現的 output 序列（不用 Math.random） */
function outputsOf(length: number): number[] {
  return Array.from({ length }, (_, i) => (i * 7919) % 1000)
}

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf-8')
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

describe('heatBins 常數', () => {
  it('MAX_CELLS 是 200，每格最小 2px、間距 1px', () => {
    expect(MAX_CELLS).toBe(200)
    expect(CELL_MIN_PX).toBe(2)
    expect(CELL_GAP_PX).toBe(1)
  })
})

describe('heatCellLimit', () => {
  it.each([
    [599, 200],
    [598, 199],
    [1920, 200],
    [432, 144],
    [3, 1],
    [1, 1],
  ])('寬 %spx 最多放 %i 格', (width, expected) => {
    expect(heatCellLimit(width)).toBe(expected)
  })

  it.each([
    [0],
    [-5],
    [Number.NaN],
    [Number.POSITIVE_INFINITY],
  ])('還沒量到寬度（%s）時回 MAX_CELLS', width => {
    expect(heatCellLimit(width)).toBe(MAX_CELLS)
  })

  it('寬 2..2000 的每個整數：放得下（不裁切），而且是放得下的最大格數或已達 MAX_CELLS', () => {
    const span = (n: number) => n * CELL_MIN_PX + (n - 1) * CELL_GAP_PX
    for (let width = 2; width <= 2000; width++) {
      const limit = heatCellLimit(width)
      expect(Number.isInteger(limit), `寬 ${width}px 回了非整數 ${limit}`).toBe(true)
      expect(limit, `寬 ${width}px 回了 ${limit}`).toBeGreaterThanOrEqual(1)
      expect(limit, `寬 ${width}px 回了 ${limit}`).toBeLessThanOrEqual(MAX_CELLS)
      expect(span(limit), `寬 ${width}px 放 ${limit} 格會超出`).toBeLessThanOrEqual(width)
      if (limit < MAX_CELLS) {
        expect(span(limit + 1), `寬 ${width}px 其實放得下 ${limit + 1} 格`).toBeGreaterThan(width)
      }
    }
  })
})

describe('binTurnIndexes', () => {
  it('空陣列回空陣列', () => {
    expect(binTurnIndexes([], 200)).toEqual([])
    expect(binTurnIndexes([], 0)).toEqual([])
  })

  it('長度 200、上限 200：不分箱，回 0..199', () => {
    const outputs = outputsOf(200)
    expect(binTurnIndexes(outputs, 200)).toEqual(Array.from({ length: 200 }, (_, i) => i))
  })

  it('長度 201、上限 200：共 200 組，前 199 組各 1 個、最後一組 2 個', () => {
    // 偶數位置 5、奇數位置 10：前 199 組 [0..198] 各自只有一個；最後一組 [199, 201) 取 199（10 > 5）
    const outputs = Array.from({ length: 201 }, (_, i) => (i % 2 === 0 ? 5 : 10))
    const expected = Array.from({ length: 200 }, (_, i) => i)
    const result = binTurnIndexes(outputs, 200)
    expect(result).toHaveLength(200)
    expect(result).toEqual(expected)
  })

  it('長度 400、上限 200：每組 2 個共 200 組，全部同值時每組取最前面的', () => {
    const outputs = Array.from({ length: 400 }, () => 7)
    const result = binTurnIndexes(outputs, 200)
    expect(result).toHaveLength(200)
    expect(result).toEqual(Array.from({ length: 200 }, (_, k) => 2 * k))
  })

  it('長度 195、上限 144：共 144 組（舊算法只剩 98 組）', () => {
    // 第 0 組 [0, floor(195/144)) = [0, 1) → 0；最後一組 [floor(143*195/144), 195) = [193, 195) → 193（奇數位置 3 > 1）
    const outputs = Array.from({ length: 195 }, (_, i) => (i % 2 === 0 ? 1 : 3))
    const result = binTurnIndexes(outputs, 144)
    expect(result).toHaveLength(144)
    expect(result[0]).toBe(0)
    expect(result[143]).toBe(193)
  })

  it('長度 200、上限 199：共 199 組（舊算法每組 2 個只剩 100 組）', () => {
    expect(binTurnIndexes(outputsOf(200), 199)).toHaveLength(199)
  })

  it.each([
    [598, 199],
    [599, 200],
  ])('熱力條寬 %ipx、200 次呼叫時放 %i 組', (width, expected) => {
    expect(binTurnIndexes(outputsOf(200), heatCellLimit(width))).toHaveLength(expected)
  })

  it('同一組裡最大值重複時取最前面的', () => {
    expect(binTurnIndexes([5, 5, 5, 5], 2)).toEqual([0, 2])
    expect(binTurnIndexes([1, 7, 7, 3, 7], 1)).toEqual([1])
    expect(binTurnIndexes([2, 9, 4, 9, 9, 1], 2)).toEqual([1, 3])
  })

  it('平均分組：各組大小最多差 1，照樣取各組最大的', () => {
    // n = 5、g = 2：[0, 2)、[2, 5)
    expect(binTurnIndexes([1, 2, 3, 4, 9], 2)).toEqual([1, 4])
    // n = 7、g = 3：[0, 2)、[2, 4)、[4, 7)
    expect(binTurnIndexes([0, 0, 1, 8, 2, 8, 3], 3)).toEqual([0, 3, 5])
  })

  it.each([
    [0],
    [-1],
    [Number.NaN],
    [1.5],
    [Number.POSITIVE_INFINITY],
  ])('maxCells 是 %s（不是 ≥ 1 的有限整數）時當成 1，不丟例外', maxCells => {
    const outputs = [3, 9, 9, 1]
    expect(() => binTurnIndexes(outputs, maxCells)).not.toThrow()
    expect(binTurnIndexes(outputs, maxCells)).toEqual([1])
  })

  it('不變式：長度 1..1000 × 上限 {1, 50, 144, 200}，組數 = min(長度, 上限)，各組大小最多差 1，每個索引是該組 output 最大且最前面的', () => {
    // 約兩百萬次比較，逐一呼叫 expect 會超過 timeout：迴圈裡用 if 收集違反項目，最後只斷言一次（收滿 20 筆就停）
    const MAX_VIOLATIONS = 20
    const violations: string[] = []
    const report = (message: string) => {
      if (violations.length < MAX_VIOLATIONS) violations.push(message)
    }

    for (const maxCells of [1, 50, 144, 200]) {
      for (let length = 1; length <= 1000 && violations.length < MAX_VIOLATIONS; length++) {
        const outputs = outputsOf(length)
        const result = binTurnIndexes(outputs, maxCells)
        const groups = Math.min(length, maxCells)
        const label = `長度 ${length}、上限 ${maxCells}`

        if (result.length !== groups) report(`${label}：組數 ${result.length}，應為 ${groups}`)

        // 第 k 組涵蓋 [floor(k*n/g), floor((k+1)*n/g))
        const rangeOf = (k: number) => [Math.floor((k * length) / groups), Math.floor(((k + 1) * length) / groups)]

        let minSize = Number.POSITIVE_INFINITY
        let maxSize = 0
        for (let k = 0; k < groups; k++) {
          const [start, end] = rangeOf(k)
          minSize = Math.min(minSize, end - start)
          maxSize = Math.max(maxSize, end - start)
        }
        if (maxSize - minSize > 1) report(`${label}：各組大小從 ${minSize} 到 ${maxSize}，差超過 1`)

        for (let k = 0; k < result.length && violations.length < MAX_VIOLATIONS; k++) {
          const index = result[k]
          const [start, end] = rangeOf(k)
          if (!(index >= start && index < end)) {
            report(`${label} 第 ${k} 組：索引 ${index} 不在 [${start}, ${end}) 裡`)
          }
          for (let j = start; j < end; j++) {
            if (j < index) {
              if (!(outputs[j] < outputs[index])) {
                report(`${label} 第 ${k} 組：位置 ${j} 不小於選中的 ${index}，應取最前面的`)
              }
            } else if (!(outputs[j] <= outputs[index])) {
              report(`${label} 第 ${k} 組：位置 ${j} 比選中的 ${index} 大`)
            }
          }
        }
      }
    }

    expect(violations).toEqual([])
  })

  it.each([
    [200],
    [201],
    [399],
    [400],
    [401],
    [600],
  ])('上限 200 時長度 ≥ 200 一律 200 組：長度 %i', length => {
    expect(binTurnIndexes(outputsOf(length), 200)).toHaveLength(200)
  })
})

describe('熱力條 CSS 與常數一致', () => {
  it('熱力條的 .heatCell min-width 與 .heatBar gap 跟 heatBins.ts 的常數一致', () => {
    const cell = findDeclarations(TOKEN_BUDGET_CSS, '.heatCell')
    expect(cell, 'TokenBudget.module.css 沒有 .heatCell 區塊').not.toBeNull()
    expect(cell?.['min-width'], '.heatCell 的 min-width 要等於 CELL_MIN_PX，heatCellLimit 算出的格數才放得下')
      .toBe(`${CELL_MIN_PX}px`)

    const bar = findDeclarations(TOKEN_BUDGET_CSS, '.heatBar')
    expect(bar, 'TokenBudget.module.css 沒有 .heatBar 區塊').not.toBeNull()
    expect(bar?.gap, '.heatBar 的 gap 要等於 CELL_GAP_PX，heatCellLimit 算出的格數才放得下').toBe(`${CELL_GAP_PX}px`)
  })
})
