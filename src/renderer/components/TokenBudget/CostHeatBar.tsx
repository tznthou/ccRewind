import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { SessionTokenStats } from '../../../shared/types'
import { formatTokens } from '../../utils/formatTokens'
import { useI18n } from '../../i18n/useI18n'
import { costHeatCellBackground } from './costHeatCell'
import { binTurnIndexes, heatCellLimit } from './heatBins'
import styles from './TokenBudget.module.css'

interface Props {
  turns: SessionTokenStats['turns']
}

export default function CostHeatBar({ turns }: Props) {
  const { t } = useI18n()
  const barRef = useRef<HTMLDivElement>(null)
  // 熱力條的寬度（0 = 還沒量到，先照 MAX_CELLS 畫）。寬度由外層決定、不隨格數變，改格數不會再觸發量測
  const [barWidth, setBarWidth] = useState(0)
  const maxCells = heatCellLimit(barWidth)

  const { cells, maxOutput } = useMemo(() => {
    const max = turns.reduce((m, turn) => Math.max(m, turn.outputTokens), 0)
    const denom = max || 1

    // 格數上限依熱力條寬度（放得下、不裁切），超過就分箱；每箱取 output 最大的那次呼叫（同值取最前面的）
    const bestIndexes = binTurnIndexes(turns.map(turn => turn.outputTokens), maxCells)

    return {
      cells: bestIndexes.map(i => ({
        // 第幾次呼叫（不是 JSONL 的 sequence），照分箱前的位置算才跟圖表對得上
        turn: i + 1,
        output: turns[i].outputTokens,
        intensity: turns[i].outputTokens / denom,
        hasToolUse: turns[i].hasToolUse,
        model: turns[i].model,
      })),
      maxOutput: max,
    }
  }, [turns, maxCells])

  const visible = cells.length > 0 && maxOutput > 0

  // 畫面前量一次，之後跟著寬度變化重量；熱力條沒畫出來時沒有東西可量
  useLayoutEffect(() => {
    const bar = barRef.current
    if (!bar) return
    // 不用 clientWidth：它四捨五入，598.5px 會讀成 599、多算一格，最後一格被裁 0.5px；無條件捨去才保證放得下
    const measure = () => setBarWidth(Math.floor(bar.getBoundingClientRect().width))
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(bar)
    return () => observer.disconnect()
  }, [visible])

  if (!visible) return null

  return (
    <div className={styles.chartContainer}>
      <div className={styles.chartHeader}>
        <span className={styles.chartTitle}>{t('tokenBudget.intensity.title')}</span>
        <span className={styles.chartSubtitle}>{t('tokenBudget.intensity.max', { value: formatTokens(maxOutput) })}</span>
      </div>
      <div ref={barRef} className={styles.heatBar}>
        {cells.map(cell => {
          const base = t('tokenBudget.intensity.cellTitle', {
            turn: cell.turn,
            tokens: formatTokens(cell.output),
          })
          const toolSuffix = cell.hasToolUse ? t('tokenBudget.intensity.toolUseSuffix') : ''
          const modelSuffix = cell.model ? t('tokenBudget.intensity.modelSuffix', { model: cell.model }) : ''
          return (
            <div
              key={cell.turn}
              className={styles.heatCell}
              style={{ backgroundColor: costHeatCellBackground(cell.intensity) }}
              title={`${base}${toolSuffix}${modelSuffix}`}
            />
          )
        })}
      </div>
    </div>
  )
}
