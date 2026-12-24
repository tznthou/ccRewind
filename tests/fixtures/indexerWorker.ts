// 測試裡開真的索引 worker。正式版的 worker 檔由 electron-vite 的 `?modulePath` 打包，vitest 不認得那個後綴，
// 所以用 node_modules 裡已有的 esbuild 把同一個進入點打包到暫存目錄，再把路徑交給 IndexerClient。
import { createRequire } from 'node:module'
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '../..')
// 打包檔在暫存目錄，從那裡找不到 node_modules：better-sqlite3 換成絕對路徑、不打包（它帶原生模組）
const sqlitePath = createRequire(import.meta.url).resolve('better-sqlite3')

/** 打包 worker 進入點到 dir，回傳檔案路徑 */
export async function buildIndexerWorker(dir: string): Promise<string> {
  const outfile = path.join(dir, 'indexerWorker.cjs')
  await build({
    entryPoints: [path.join(root, 'src/main/indexerWorker.ts')],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    logLevel: 'error',
    plugins: [{
      name: 'native-sqlite',
      setup: (b) => b.onResolve({ filter: /^better-sqlite3$/ }, () => ({ path: sqlitePath, external: true })),
    }],
  })
  return outfile
}

/**
 * 真的 worker 外面包一層，先跑 setup（可用 parentPort、Sqlite、fs、marker）再載入它，用來製造當機或拖慢 VACUUM。
 * marker 是一個還不存在的檔案路徑：重開的 worker 會再跑一次 setup，靠它分辨第幾次；測試也拿它當「已經走到這裡」的訊號。
 */
export function wrapIndexerWorker(workerPath: string, dir: string, setup: string): { workerPath: string; marker: string } {
  const wrapped = path.join(dir, 'wrapped.cjs')
  const marker = path.join(dir, 'marker')
  writeFileSync(wrapped, `
    const { parentPort } = require('node:worker_threads')
    const fs = require('node:fs')
    const Sqlite = require(${JSON.stringify(sqlitePath)})
    const marker = ${JSON.stringify(marker)}
    ${setup}
    require(${JSON.stringify(workerPath)})
  `)
  return { workerPath: wrapped, marker }
}
