// Start the packaged app and take it through its life cycle: quit before the page loads, index, star, delete,
// compact, quit, start again. The unit tests mock Electron, so they cannot see how the real one treats a quit: a quit
// before the page had loaded once left the app half closed while every test passed (#193).
//
// Usage: node scripts/packaged-lifecycle-smoke.mjs <path to the packaged executable>
//
// Every start gets a temporary home and its own --user-data-dir, so the real ~/.claude and ~/.ccrewind are never used.
// Not covered: a quit in the middle of a VACUUM (tests/indexerClient.test.ts does that with a real child process; with
// data this small the VACUUM is over before a quit can arrive).

import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openPageSocket } from './cdp-client.mjs'

const START_LIMIT_MS = 30_000
const QUIT_LIMIT_MS = 10_000
const EARLY_QUITS = 3
/** Long enough for a page that is not held to load, so that a switch that stopped working is noticed */
const HELD_PAGE_MS = 1000
/** What the main process and the worker log when a shutdown or a write goes wrong; the exit code is 0 all the same */
const LOGGED_FAILURE = /Failed to shut down cleanly|\[indexer\]|Indexer failed|Focus reindex failed/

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

const running = new Set()

/** Connect to the browser-level debugging socket */
async function connect(url) {
  const socket = new WebSocket(url)
  let timer
  try {
    await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer from the debugging port in ${START_LIMIT_MS} ms`)), START_LIMIT_MS)
      socket.addEventListener('open', resolve)
      socket.addEventListener('error', () => reject(new Error('cannot connect to the debugging port')))
    })
  } catch (err) {
    socket.close()
    throw err
  } finally {
    clearTimeout(timer)
  }
  return socket
}

async function start(home, ...switches) {
  const userData = path.join(home, 'userdata')
  // The app picks a free port and writes it here. Reading it from our own directory, instead of choosing a port
  // beforehand, means we can only ever reach the app started below and never another ccRewind with real data.
  const portFile = path.join(userData, 'DevToolsActivePort')
  rmSync(portFile, { force: true })
  // os.homedir() reads HOME on macOS and USERPROFILE on Windows
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  delete env.ELECTRON_RUN_AS_NODE
  const app = spawn(executable, [`--user-data-dir=${userData}`, '--remote-debugging-port=0', ...switches], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  running.add(app)
  let log = ''
  app.stdout.on('data', (chunk) => { log += chunk })
  app.stderr.on('data', (chunk) => { log += chunk })
  let ended = null
  const exited = new Promise((resolve) => {
    app.once('error', (err) => { running.delete(app); ended = { error: err.message }; resolve() })
    app.once('exit', (code, signal) => { running.delete(app); ended = { code, signal }; resolve() })
  })
  const outputClosed = new Promise((resolve) => { app.once('close', resolve) })

  const [, port, browserPath] = await waitFor('the debugging port', () => {
    assert(!ended, `the app ended while starting: ${JSON.stringify(ended)}\n${log}`)
    try {
      return /^(\d+)\r?\n(\/devtools\/browser\/[\w-]+)/.exec(readFileSync(portFile, 'utf8'))
    } catch {
      return null // not written yet
    }
  }, START_LIMIT_MS, 5)
  const browser = await connect(`ws://127.0.0.1:${port}${browserPath}`)

  return {
    port,
    /** Titles of the open pages: '' until a page has something loaded, its file name or <title> afterwards */
    pageTitles() {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('the app did not list its pages')), START_LIMIT_MS)
        browser.addEventListener('message', function answer({ data }) {
          const { id, result } = JSON.parse(data)
          if (id !== 1) return
          clearTimeout(timer)
          browser.removeEventListener('message', answer)
          resolve(result.targetInfos.filter(t => t.type === 'page').map(t => t.title))
        })
        browser.send(JSON.stringify({ id: 1, method: 'Target.getTargets' }))
      })
    },
    /** One normal quit request, the way the Quit menu item does it; a signal would kill the app outright on Windows */
    async quit() {
      const startedAt = Date.now()
      browser.send(JSON.stringify({ id: 2, method: 'Browser.close' }))
      await Promise.race([exited, sleep(QUIT_LIMIT_MS)])
      const quitMs = Date.now() - startedAt
      assert(ended, `still running ${QUIT_LIMIT_MS} ms after one quit request\n${log}`)
      await Promise.race([outputClosed, sleep(2000)]) // the last lines can arrive after the exit
      assert(ended.code === 0, `ended with ${JSON.stringify(ended)} instead of exit code 0\n${log}`)
      assert(!LOGGED_FAILURE.test(log), `the app logged a failure\n${log}`)
      return quitMs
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
  const texts = Array.from({ length: messages }, (_, i) => `message ${i} of ${id} ${'x'.repeat(bytes)}`)
  const lines = texts.map((text, i) => JSON.stringify({
    type: 'user', uuid: `${id}-${i}`, sessionId: id, version: '2.0.1',
    timestamp: new Date(Date.UTC(2024, 5, 1, 10, 0, i)).toISOString(),
    message: { role: 'user', content: text },
  }))
  const file = path.join(dir, `${id}.jsonl`)
  const content = lines.join('\n')
  writeFileSync(file, content)
  return { file, content, texts }
}

/**
 * The indexer worker starts once the page has loaded. Without one nothing slows the shutdown down, and it is over before
 * Electron is done with the quit event. Being quick is not enough to get there (the page is already loading by the time
 * the app answers on the debugging port), so Chromium is told to stop every page process at its start.
 */
async function quitBeforeThePageLoads() {
  const app = await start(makeHome().home, '--wait-for-debugger-children=renderer')
  await waitFor('the window', async () => (await app.pageTitles()).length > 0)
  await sleep(HELD_PAGE_MS)
  const titles = await app.pageTitles()
  assert(titles.length === 1 && titles[0] === '', `expected one page that has not loaded, got ${JSON.stringify(titles)}: this would not be a quit without a worker`)
  return app.quit()
}

async function indexWriteAndReopen() {
  const { home, db } = makeHome()
  const tag = randomBytes(6).toString('hex')
  const [keep, drop] = [`-keep-${tag}`, `-drop-${tag}`]
  const kept = writeSession(home, keep, 'keep-1', 5, 100)
  const dropped = writeSession(home, drop, 'drop-1', 200, 10_000)

  let app = await start(home)
  let page = await openWhenLoaded(app.port)
  await waitForSession(page, keep, 'keep-1')
  await waitForSession(page, drop, 'drop-1')
  const { projects, preview } = await page.evaluate(`(async () => {
    await window.api.reindex() // joins the round that is still running
    const projects = (await window.api.getProjects()).map(p => p.id).sort()
    return { projects, preview: await window.api.previewExclusion({ projectId: '${drop}', dateFrom: null, dateTo: null }) }
  })()`)
  // Before anything is written or deleted: this has to be the data made above, and all of it
  assert(projects.join() === [drop, keep].join(), `indexed projects: ${projects.join() || 'none'}`)
  assert(preview.sessionCount === 1 && preview.messageCount === 200, `about to delete ${preview.sessionCount} sessions, ${preview.messageCount} messages`)
  const stats = await page.evaluate(`(async () => {
    await window.api.setSessionStarred('keep-1', true)
    await window.api.applyExclusion('${preview.applyToken}', 'delete')
    await window.api.compactDatabase()
    return window.api.getDatabaseStats()
  })()`)
  assert(stats.freelistPages === 0, `${stats.freelistPages} free pages left after compacting`)
  const wal = existsSync(`${db}-wal`) ? statSync(`${db}-wal`).size : 0
  assert(wal === 0, `the WAL still holds ${wal} bytes after compacting`)
  page.close()
  const quitMs = await app.quit()

  const added = writeSession(home, keep, 'keep-2', 3, 100)
  app = await start(home)
  page = await openWhenLoaded(app.port)
  await waitForSession(page, keep, 'keep-2')
  const reopened = await page.evaluate(`(async () => {
    await window.api.reindex()
    const sessions = async id => (await window.api.getSessions(id)).map(s => [s.id, s.starred]).sort()
    const texts = async id => (await window.api.loadSession(id)).map(m => m.contentText)
    return { keep: await sessions('${keep}'), drop: await sessions('${drop}'), keptTexts: await texts('keep-1'), droppedTexts: await texts('drop-1') }
  })()`)
  const expected = { keep: [['keep-1', true], ['keep-2', false]], drop: [], keptTexts: kept.texts, droppedTexts: [] }
  assert(JSON.stringify(reopened) === JSON.stringify(expected), `after reopening: ${JSON.stringify(reopened).slice(0, 2000)}`)
  page.close()
  const quits = [quitMs, await app.quit()]
  // The app only reads ~/.claude: deleting a conversation from its index must leave the file alone
  for (const { file, content } of [kept, dropped, added]) {
    assert(existsSync(file) && readFileSync(file, 'utf8') === content, `the app removed or changed ${path.basename(file)}`)
  }
  return quits
}

/** The app indexes by itself once the page has loaded. Asking for it here would hide that it does not */
function waitForSession(page, project, id) {
  return waitFor(`the app to index ${id} on its own`, () => page.evaluate(`window.api.getSessions('${project}').then(all => all.some(s => s.id === '${id}'))`))
}

async function openWhenLoaded(port) {
  const page = await waitFor('the page', () => openPageSocket({ port, expectUrlPrefix: 'file://', timeoutMs: START_LIMIT_MS }).catch(() => null))
  // <main>: the preload API is there even when the page's own script failed and the window stayed blank
  await waitFor('the interface', () => page.evaluate('Boolean(window.api && document.querySelector("#root main"))'))
  return page
}

let failed = false
try {
  for (let i = 1; i <= EARLY_QUITS; i++) console.log(`ok  quit before the page loads, ${i} of ${EARLY_QUITS}: ${await quitBeforeThePageLoads()} ms`)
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
