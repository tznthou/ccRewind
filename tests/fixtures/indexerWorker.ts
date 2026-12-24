// 測試裡開真的索引 worker 與真的 VACUUM 子程序。正式版的檔案由 electron-vite 的 `?modulePath` 打包，vitest 不認得
// 那個後綴，所以用 node_modules 裡已有的 esbuild 把同樣的進入點打包到暫存目錄，再把路徑交給 IndexerClient。
import { createRequire } from 'node:module'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '../..')
// 打包檔在暫存目錄，從那裡找不到 node_modules：better-sqlite3 換成絕對路徑、不打包（它帶原生模組）
const sqlitePath = createRequire(import.meta.url).resolve('better-sqlite3')

export interface BuiltFiles {
  workerPath: string
  vacuumPath: string
}

/** 打包兩個進入點到 dir */
export async function buildIndexerFiles(dir: string): Promise<BuiltFiles> {
  await build({
    entryPoints: ['indexerWorker', 'databaseVacuum'].map(name => path.join(root, `src/main/${name}.ts`)),
    outdir: dir,
    outExtension: { '.js': '.cjs' },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    logLevel: 'error',
    plugins: [{
      name: 'native-sqlite',
      setup: (b) => b.onResolve({ filter: /^better-sqlite3$/ }, () => ({ path: sqlitePath, external: true })),
    }],
  })
  return { workerPath: path.join(dir, 'indexerWorker.cjs'), vacuumPath: path.join(dir, 'databaseVacuum.cjs') }
}

/**
 * 真的 worker 外面包一層，先跑 setup（可用 parentPort、Sqlite、fs、marker）再載入它，用來製造當機。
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

export interface HeldVacuum {
  vacuumPath: string
  /** 正在拿著寫入鎖的子程序；還沒走到就是 undefined */
  pid: () => number | undefined
  /** 已經開過幾個子程序 */
  starts: () => number
  /** 放行：子程序放開鎖，接著跑真的 VACUUM */
  release: () => void
}

/** 真的 VACUUM 子程序，但先拿著寫入鎖停住，直到 release 或被砍：小 DB 的 VACUUM 太快，來不及在途中做事 */
export function holdVacuum(vacuumPath: string, dir: string): HeldVacuum {
  const held = path.join(dir, 'heldVacuum.cjs')
  const log = path.join(dir, 'vacuum-pids')
  const releaseFile = path.join(dir, 'vacuum-release')
  writeFileSync(held, `
    const fs = require('node:fs')
    const Sqlite = require(${JSON.stringify(sqlitePath)})
    const db = new Sqlite(process.argv[2])
    db.exec('BEGIN IMMEDIATE')
    fs.appendFileSync(${JSON.stringify(log)}, process.pid + '\\n')
    const cell = new Int32Array(new SharedArrayBuffer(4))
    // 測試失敗時也不會永遠留著
    for (let i = 0; i < 2000 && !fs.existsSync(${JSON.stringify(releaseFile)}); i++) Atomics.wait(cell, 0, 0, 5)
    db.exec('COMMIT')
    db.close()
    require(${JSON.stringify(vacuumPath)})
  `)
  const pids = (): number[] => existsSync(log) ? readFileSync(log, 'utf-8').split('\n').filter(Boolean).map(Number) : []
  return {
    vacuumPath: held,
    pid: () => pids().at(-1),
    starts: () => pids().length,
    release: () => writeFileSync(releaseFile, ''),
  }
}
