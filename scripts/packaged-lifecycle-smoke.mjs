// Start the packaged app and take it through its life cycle: quit right after start, index, star, delete, compact,
// quit, start again. The unit tests mock Electron, so they cannot see how the real one treats a quit: a quit before
// the page had loaded once left the app half closed while every test passed (#193).
//
// Usage: node scripts/packaged-lifecycle-smoke.mjs <path to the packaged executable>
//
// Every start gets a temporary home and its own --user-data-dir, so the real ~/.claude and ~/.ccrewind are never used.
// Not covered: a quit in the middle of a VACUUM (tests/indexerClient.test.ts does that with a real child process; with
// data this small the VACUUM is over before a quit can arrive).

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { openPageSocket } from './cdp-client.mjs'

const START_LIMIT_MS = 30_000
const QUIT_LIMIT_MS = 10_000
const EARLY_QUITS = 3

const executable = process.argv[2]
if (!executable || !existsSync(executable)) {
  console.error('usage: node scripts/packaged-lifecycle-smoke.mjs <path to the packaged executable>')
  process.exit(2)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

async function waitFor(what, probe, limitMs = START_LIMIT_MS, intervalMs = 50) {
  const deadline = Date.now() + limitMs
  for (;;) {
    const value = await probe()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`timed out after ${limitMs} ms waiting for ${what}`)
    await sleep(intervalMs)
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

const running = new Set()

async function start(home) {
  const port = await freePort()
  // os.homedir() reads HOME on macOS and USERPROFILE on Windows
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  delete env.ELECTRON_RUN_AS_NODE
  const app = spawn(executable, [`--user-data-dir=${path.join(home, 'userdata')}`, `--remote-debugging-port=${port}`], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  running.add(app)
  let log = ''
  app.stdout.on('data', (chunk) => { log += chunk })
  app.stderr.on('data', (chunk) => { log += chunk })
  let ended = null
  const exited = new Promise((resolve) => {
    app.once('error', (err) => { ended = { error: err.message }; resolve() })
    app.once('exit', (code, signal) => { running.delete(app); ended = { code, signal }; resolve() })
  })

  const { webSocketDebuggerUrl } = await waitFor('the debugging port', async () => {
    assert(!ended, `the app ended while starting: ${JSON.stringify(ended)}\n${log}`)
    return fetch(`http://127.0.0.1:${port}/json/version`).then((res) => res.json(), () => null)
  }, START_LIMIT_MS, 10)
  const browser = new WebSocket(webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    browser.addEventListener('open', resolve)
    browser.addEventListener('error', () => reject(new Error('cannot connect to the debugging port')))
  })

  return {
    port,
    /** One normal quit request, the way the Quit menu item does it; a signal would kill the app outright on Windows */
    async quit() {
      const startedAt = Date.now()
      browser.send(JSON.stringify({ id: 1, method: 'Browser.close' }))
      await Promise.race([exited, sleep(QUIT_LIMIT_MS)])
      assert(ended, `still running ${QUIT_LIMIT_MS} ms after one quit request\n${log}`)
      assert(ended.code === 0, `ended with ${JSON.stringify(ended)} instead of exit code 0\n${log}`)
      return Date.now() - startedAt
    },
  }
}

const homes = []
function makeHome() {
  const home = mkdtempSync(path.join(os.tmpdir(), 'ccrewind-lifecycle-'))
  homes.push(home)
  return { home, db: path.join(home, '.ccrewind', 'index.db') }
}

function writeSession(home, project, id, messages, bytes) {
  const dir = path.join(home, '.claude', 'projects', project)
  mkdirSync(dir, { recursive: true })
  const lines = Array.from({ length: messages }, (_, i) => JSON.stringify({
    type: 'user', uuid: `${id}-${i}`, sessionId: id, version: '2.0.1',
    timestamp: new Date(Date.UTC(2024, 5, 1, 10, 0, i)).toISOString(),
    message: { role: 'user', content: `message ${i} of ${id} ${'x'.repeat(bytes)}` },
  }))
  writeFileSync(path.join(dir, `${id}.jsonl`), lines.join('\n'))
}

/** Before the page has loaded there is no indexer worker yet, so nothing slows the shutdown down */
async function quitRightAfterStart() {
  const { home, db } = makeHome()
  const app = await start(home)
  await waitFor('the database file', () => existsSync(db), START_LIMIT_MS, 5)
  return app.quit()
}

async function indexWriteAndReopen() {
  const { home, db } = makeHome()
  writeSession(home, '-keep', 'keep-1', 5, 100)
  writeSession(home, '-drop', 'drop-1', 200, 10_000)

  let app = await start(home)
  let page = await openWhenLoaded(app.port)
  const result = await page.evaluate(`(async () => {
    await window.api.reindex()
    const before = (await window.api.getProjects()).map(p => p.id).sort()
    await window.api.setSessionStarred('keep-1', true)
    const { applyToken } = await window.api.previewExclusion({ projectId: '-drop', dateFrom: null, dateTo: null })
    await window.api.applyExclusion(applyToken, 'delete')
    await window.api.compactDatabase()
    return { before, stats: await window.api.getDatabaseStats() }
  })()`)
  assert(result.before.join() === '-drop,-keep', `indexed projects: ${result.before.join() || 'none'}`)
  assert(result.stats.freelistPages === 0, `${result.stats.freelistPages} free pages left after compacting`)
  const wal = existsSync(`${db}-wal`) ? statSync(`${db}-wal`).size : 0
  assert(wal === 0, `the WAL still holds ${wal} bytes after compacting`)
  page.close()
  const quitMs = await app.quit()

  app = await start(home)
  page = await openWhenLoaded(app.port)
  const kept = await page.evaluate(`(async () => {
    await window.api.reindex()
    const sessions = async id => (await window.api.getSessions(id)).map(s => [s.id, s.starred])
    return { keep: await sessions('-keep'), drop: await sessions('-drop') }
  })()`)
  assert(JSON.stringify(kept) === JSON.stringify({ keep: [['keep-1', true]], drop: [] }), `after reopening: ${JSON.stringify(kept)}`)
  page.close()
  return [quitMs, await app.quit()]
}

async function openWhenLoaded(port) {
  const page = await waitFor('the page', () => openPageSocket({ port, expectUrlPrefix: 'file://', timeoutMs: START_LIMIT_MS }).catch(() => null))
  await waitFor('the preload API', () => page.evaluate('Boolean(window.api) && document.readyState === "complete"'))
  return page
}

let failed = false
try {
  for (let i = 1; i <= EARLY_QUITS; i++) console.log(`ok  quit right after start, ${i} of ${EARLY_QUITS}: ${await quitRightAfterStart()} ms`)
  console.log(`ok  index, star, delete, compact, quit, reopen, quit: quits took ${(await indexWriteAndReopen()).join(' and ')} ms`)
} catch (err) {
  failed = true
  console.error(`FAIL ${err.message}`)
} finally {
  for (const app of running) app.kill('SIGKILL')
  await sleep(500) // helper processes let go of their files a moment later
  for (const home of homes) {
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    } catch (err) {
      console.warn(`could not remove ${home}: ${err.message}`)
    }
  }
}
process.exit(failed ? 1 : 0)
