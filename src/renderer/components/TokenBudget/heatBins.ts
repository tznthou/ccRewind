/** 成本熱力條最多畫幾格（限制 DOM 節點數；超過就平均分組） */
export const MAX_CELLS = 200

/** 每格最小寬（px），必須等於 TokenBudget.module.css 的 .heatCell min-width */
export const CELL_MIN_PX = 2

/** 格間距（px），必須等於 TokenBudget.module.css 的 .heatBar gap */
export const CELL_GAP_PX = 1

/**
 * 寬 widthPx 的熱力條最多放幾格而不被裁切：n 格要 n × CELL_MIN_PX + (n - 1) × CELL_GAP_PX。
 * 還沒量到寬度（不是有限數或 ≤ 0）時回 MAX_CELLS；再窄也至少 1 格。
 */
export function heatCellLimit(widthPx: number): number {
  if (!Number.isFinite(widthPx) || widthPx <= 0) return MAX_CELLS
  const fit = Math.floor((widthPx + CELL_GAP_PX) / (CELL_MIN_PX + CELL_GAP_PX))
  return Math.min(MAX_CELLS, Math.max(1, fit))
}

/**
 * 把每次呼叫的 output token 數平均分成 min(長度, maxCells) 組，回傳每組代表那次呼叫的索引（分組前的位置，0 起算）。
 * 第 k 組涵蓋索引 [floor(k × 長度 / 組數), floor((k + 1) × 長度 / 組數))，各組大小最多差 1；每組取 output 最大的，同值取最前面的。
 * 不用固定每組 ceil(長度 / maxCells) 個：長度稍大於 maxCells 時組數幾乎減半（200 次呼叫、上限 199 → 只剩 100 格），放得下的格子沒用到。
 * maxCells 不是 ≥ 1 的有限整數時當成 1。
 */
export function binTurnIndexes(outputs: readonly number[], maxCells: number): number[] {
  const cap = Number.isInteger(maxCells) && maxCells >= 1 ? maxCells : 1
  const n = outputs.length
  const groups = Math.min(n, cap)
  const bestIndexes: number[] = []
  for (let k = 0; k < groups; k++) {
    const start = Math.floor((k * n) / groups)
    const end = Math.floor(((k + 1) * n) / groups)
    let best = start
    for (let i = start + 1; i < end; i++) {
      if (outputs[i] > outputs[best]) best = i
    }
    bestIndexes.push(best)
  }
  return bestIndexes
}
