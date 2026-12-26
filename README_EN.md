# ccRewind

[![License: GPL-3.0](https://img.shields.io/badge/License-GPL--3.0-blue.svg)](https://www.gnu.org/licenses/gpl-3.0)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9+-3178C6.svg)](https://www.typescriptlang.org/)
[![React](https://img.shields.io/badge/React-19+-61DAFB.svg)](https://reactjs.org/)
[![Electron](https://img.shields.io/badge/Electron-44-47848F.svg)](https://www.electronjs.org/)

[中文](README.md)

Retrace every decision you made with Claude Code. Lightweight, read-only, offline-first — your `~/.claude/` stays untouched.

<p align="center">
  <img src="docs/icon-github.png" alt="ccRewind" width="128" />
</p>

<p align="center">
  <img src="docs/preview-app.webp" alt="ccRewind App Preview" width="480" />
  <img src="docs/preview-brand.webp" alt="ccRewind Branding" width="480" />
</p>

### Work Back From the Result to the Decision

Your conversations hold the reasoning behind how decisions were reached, but the raw JSONL files won't hand it to you. ccRewind digs it out:

- **File history** — click a file to see which main sessions touched it, and whether they read or changed it
- **Related sessions** — Jaccard similarity over shared files surfaces other conversations that touched the same set
- **Tasks panel** — what steps the AI planned in this conversation, their status, and the blockedBy dependencies they declare
- **Subagent conversations** — a subagent's full transcript is there to open, not one summary line in the parent

Claude Code clears out session JSONL after 30 days by default. Past that line, the copy in your index is where that conversation still lives.

---

## Core Concept

ccRewind reads JSONL conversation logs from `~/.claude/projects/`, builds a SQLite + FTS5 index, and provides browsing, searching, and exporting capabilities.

Session summaries are produced by a structured rule engine — intent extraction (skipping greetings), action breakdown (e.g. `Edit×8, 5 files`), and outcome inference (committed / tested / in-progress) — all at zero API cost. Tags are cross-inferred from three signals: message text, file paths, and tool usage patterns. ccRewind is part of the ccFamily trio whose overall philosophy is rule-based + zero API cost — **no LLM track is planned**. Deeper cross-session ADR inference is handled by the planned sibling plugin **ccReason** (reads the ccRecall schema, ships as a separate npm package).

Everything is read-only. ccRewind never modifies any file under `~/.claude/`. Your conversations, memory files, and settings remain untouched. Not a single byte.

When Claude Code deletes a session, ccRewind automatically archives that conversation. All messages, tags, and summaries stay in SQLite and won't disappear with the JSONL file.

---

## Why ccRewind

Built for depth, not breadth.

<p align="center">
  <img src="docs/why-ccrewind-en.webp" alt="Why ccRewind — File Evolution History, Dedicated Subagent Panel, Multi-Chart Deep Dashboard, Zero-Write Guarantee" width="720" />
</p>

---

## Features

<details open>
<summary><b>Statistics & Archaeology</b></summary>

| Feature | Description |
|---------|-------------|
| **Statistics Dashboard** | Cross-session analytics: usage trend (dual-axis area chart), efficiency trend (average tokens per JSONL record), unresolved sessions (those without a commit/test outcome, ranked by token spend, with click-to-navigate), project health (outcome stacked bar + trend arrows), tool/tag distribution, work pattern heatmap |
| **Cross-Session Archaeology** | File history drawer (click a file to see every session that touched it), related session recommendations (Jaccard similarity), expandable file chips |
| **File Reverse Index** | For every session, which files were touched and how (Read·Edit·Write map to read/edit/write; Glob·Grep map to discovery); click any file to trace its history across sessions. Also integrates attachment-level file edit records, covering file changes beyond tool calls. File operations performed inside Bash commands are not indexed |
| **Attribution Tracking** | Records which Skill, Plugin, MCP Server/Tool, or Agent produced each AI response — trace "how was this answer generated" and reconstruct the decision path from output back to tooling |
| **Session Auto-Summary** | Structured rule engine: intent extraction (skipping greetings), action breakdown (e.g. `Edit×8, 5 files`), outcome inference (committed/tested/in-progress), and 20+ multi-signal tags |
| **Subagent Browser** | Automatically scans and indexes `subagents/*.jsonl` transcripts. Sessions with subagents display clickable chips (agent type + message count; a generic label is shown when the JSONL records no agent type); clicking navigates into the subagent conversation with a breadcrumb bar for parent navigation |
| **Tasks Panel** | Scans `~/.claude/tasks/{sessionId}/*.json` and renders per-session TODO snapshots inline in ChatView — subject, three-state status badge, blockedBy chips — so you can see what steps the AI planned in this conversation and which ones got stuck. The `(session_id, task_id)` PK is independent of session reindex, so re-indexing never wipes task data; choosing "Delete data" in Storage Management deletes the tasks too; each task is overwritten with its latest state, so the progression between states is not retained |

</details>

<details open>
<summary><b>Browsing & Search</b></summary>

| Feature | Description |
|---------|-------------|
| **Conversation Browser** | User/assistant bubble UI with Markdown rendering + syntax highlighting |
| **Thinking Block Collapsing** | Assistant's thinking (reasoning) rendered as a collapsible block, collapsed by default with lazy mounting so large reasoning traces don't affect performance |
| **Rewind Branch Detection** | Detects forks created by mid-conversation rewinds within the same session, marking the superseded branch with a dashed border + badge instead of leaving it looking like an unanswered orphan message |
| **Tool Collapsing** | tool_use / tool_result blocks collapsed by default, click to expand |
| **Markdown Export** | One-click export session to `.md` with metadata table + tool `<details>` blocks |
| **Full-Text Search** | FTS5 index with pagination, results grouped by session. Two modes: "Messages" (content) and "Tags/Files" (session metadata). Filter by date range (7d/30d/90d) and toggle between relevance or chronological sort |
| **Search Context Preview** | Expand any search result to see 2 surrounding messages without navigating away. Results show session date and outcome status badge |
| **Session Star/Bookmark** | Hover to reveal ☆, click to toggle ★, and use the ★ filter to show only starred sessions. Independent `session_stars` table survives reindex; optimistic update for instant feedback |

</details>

<details>
<summary><b>Token & Context</b></summary>

| Feature | Description |
|---------|-------------|
| **Token Budget charts** | Conversation length chart (by call, with compactions and cache breaks marked), token breakdown pie, output intensity heat bar; see [The Token Budget panel](#the-token-budget-panel) below for screenshots and how to read them |
| **Plain-language summary** | One sentence on the session (how long, how many calls, how large the context got), compactions and cache breaks in time order (idle expiry, model switch or unknown), and token-saving advice only when it applies — so the charts aren't just pretty, they're readable |
| **Token Heat Indicators** | Color bar on the left of assistant messages (green = good cache hit, red = high cost; on Blackboard, sky blue = cheap, orange = expensive). Session list shows total tokens and supports token-based sorting |
| **Accurate Token Stats** | Detects when a single API response is split into multiple JSONL entries and deduplicates via requestId, fixing ~2.3x token inflation |

</details>

<details>
<summary><b>Data & Storage</b></summary>

| Feature | Description |
|---------|-------------|
| **Data Preservation** | Automatically archives conversations when JSONL files are deleted — text, tool calls and results, and thinking all stay in the index; the base64 data in image and PDF blocks and thinking signatures are replaced with markers |
| **Storage Management** | Inspect index DB footprint (size, session/message counts, per-project breakdown with visual bars) and manage what gets indexed via exclusion rules — exclude an entire project in one click or a date range, choosing either to keep existing data and only stop indexing new sessions, or to delete it and reclaim space. A deletion reports back as soon as it is done, without waiting for background compaction to reclaim space. Deleting requires a checkbox acknowledgement (plus a red banner above 50% impact), with an apply-token IPC handshake: the renderer has to go through a preview issued by the main process first, and can only apply the rule from that preview |
| **DB Compaction** | Storage page surfaces reclaimable space (`freelist × page_size` from live PRAGMA reads) with a one-click VACUUM button that releases pages left behind by SQLite DELETE. The confirm dialog spells out that compaction only reorganizes file structure and never deletes conversations. It runs in the background: keep browsing while stars, rule changes and syncs wait their turn |
| **Image & Signature Slimming** | Flags messages that include an image directly, such as a pasted screenshot. The app never renders the base64 data of image and PDF blocks (including screenshots inside tool results) as images or documents, and never shows the encrypted signatures on thinking blocks, so that data is stored as a marker while the other fields stay, cutting the space it used to take. The v1.24.0 upgrade applies this to existing data too |
| **Incremental Indexing** | Scans all JSONL on first launch, processes only new/modified files afterwards. Indexing runs in a background thread. Resumed sessions are automatically UUID-deduplicated, preventing duplicate messages |
| **Auto DB Migration** | Schema changes applied automatically on startup. Upgrades that rewrite existing data make the first launch take longer, depending on the data and the machine (v1.24.0: about 8 seconds of processing on the maintainer's 1.9 GB index). The v1.31.0 upgrade rebuilds one database index: 9–13 seconds on the maintainer's 3.2 GB index |

</details>

<details>
<summary><b>UI & Interaction</b></summary>

| Feature | Description |
|---------|-------------|
| **Two Themes** | Timeline and Blackboard, one-click toggle |
| **Active Time** | Session duration prioritizes active time (excluding >5min idle periods), with wall-clock time shown in parentheses. Dashboard averages use active time |
| **Update Notification** | Detects new GitHub releases on launch, one-click to open download page |
| **Virtual Scrolling** | Handles large session lists smoothly (@tanstack/react-virtual) |
| **Internationalization** | Traditional Chinese (zh-TW) and English UI, toggled from the title bar. All UI strings flow through a type-safe `MessageKey` catalog (zh-TW default), persisted in localStorage |
| **Font Scale** | Three-tier font zoom (normal 1.0× / large 1.1× / xlarge 1.25×) driven by a `--font-scale` CSS variable on `:root`, with a synchronous boot-time script preventing FOUC |
| **Sync Awareness** | Auto-reindex when the window regains focus (in-flight Promises de-duplicate to prevent indexer thrashing), manual "Sync now" button, and a "Last indexed Xs ago" staleness label |
| **Sidebar Keyboard Navigation** | Project list, session list, message search, and session search all support ↑↓ arrow navigation. ArrowDown from the search bar hands focus to the first result. Virtualized lists use `aria-activedescendant` so focus stays stable as the active row scrolls in and out of the viewport |
| **Accessibility** | WCAG 2.1 AA contrast, ARIA labels (incl. radio keyboard pattern), focus management |

</details>

### The Token Budget panel

In the conversation view, press "Show Token Budget" and the panel reads top to bottom as what happened in the session. The three screenshots below use synthetic demo data (see the note at the end of this section).

<p align="center">
  <img src="docs/token-budget-story-en.webp" alt="The sentence and the five number cards: this session ran 6 h 22 min over 84 calls, and the context peaked at 342.8K tokens, 34% of a 1M window; compacted once, the cache broke 3 times" width="720" />
</p>

**The sentence and the five number cards**

- One sentence on the session: how long it ran, how many calls, how far the context grew, whether it was compacted, whether the cache broke and how much was rewritten. A "call" is one request to the model; every tool round trip that a single prompt sets off counts as its own call
- **Duration** runs from the first to the last call and includes time away; the sidebar leads with active time, which leaves idle gaps out
- **Longest context** is turned into a share of a 1M window only with evidence: a call over 200K. Without evidence, when the context reached 160K or more, it says the window could be 200K or 1M; it never guesses from the model name
- A session that never read or wrote the cache (a provider without prompt caching, for example) shows a dash on the cache-break card, and the sentence says it didn't use prompt caching instead of saying the cache never broke

<p align="center">
  <img src="docs/token-budget-chart-en.webp" alt="The conversation length chart: calls along the bottom, dashed lines at compactions, dots and icons at three cache breaks, and the 1M limit line at the top" width="720" />
</p>

**The conversation length chart**

- The area is the whole conversation sent with each call, with calls along the bottom
- Dashed lines mark compactions that happened between two calls (several summaries in the same gap share one line); with 5 compactions or fewer the lines also get an icon, and above 20 they turn faint and solid
- Dots mark **the 5 cache breaks that rewrote the most**, with an icon for the cause: a clock for away too long (the cache expired), opposite arrows for a model switch, and a question mark for an unknown cause. The other breaks are in the list below
- **A cache break** is a call that read less than half of the previous prompt from the cache even though the prompt did not shrink (it is still at least 80% of the previous one), provided the previous call used the cache, this call wrote to it, and the call is not the first one after a compaction. Two known, different models on the two calls count as a model switch; otherwise, 60 minutes or more since the previous call counts as away too long; anything else is an unknown cause. **Rewritten** counts only the part of the previous prompt this call didn't read, so new content pasted after coming back is not counted
- The limit line switches between None, 200K and 1M: it defaults to 1M when there is evidence of a 1M window, and to none otherwise; switching moves only the reference line, never the sentence or the cards
- Resting the mouse on a call lists everything that happened at it, including events not drawn as dots

<p align="center">
  <img src="docs/token-budget-events-en.webp" alt="What happened lists the model switch, the time away, the compaction and the unexplained break in time order; Where to save lists three suggestions; the collapsed Details section is at the bottom" width="720" />
</p>

**What happened, and where to save**

- "What happened" lists every compaction and cache break in time order, summarised by kind above 6 events, with a button to list them all. A compaction after the last call also counts; it comes last, marked as having no measurable before and after
- "Where to save" lists only what actually happened in this session, each with this session's numbers: away for an hour or more (run `/compact` before stepping away, so only the summary needs rewriting when you return), a model switch (pick the model and effort at the start when you can), and breaks with no clear cause (in a live conversation, Claude Code's `/usage` can show the likely cause of the most recent cache miss, when it can identify one)
- "Details" is collapsed by default: totals, the token breakdown pie and the output intensity bar

**Known limits**

- In a long session with more calls than the chart is wide in pixels, the mouse can rest on only some of the calls, and pointing at a marker can show the call next to it; every event is still in the list
- Reading a call over 200K as proof of a 1M window assumes that a window is either 200K or 1M; the code does not look at the model
- The percentage and the limit line are measured against the model's full context window. When Claude Code compacts automatically is up to its own settings, and the JSONL does not record that threshold, so a compaction can happen well below the limit line. Claude Code's status line may also compute its percentage against something else (such as the auto-compact threshold), so it is normal for the two not to match
- How long the cache lasts depends on billing: one hour for the main conversation within a subscription's usage, five minutes by default with an API key or over the plan's usage. The 60-minute threshold for away too long was calibrated on one user's data (a subscription)

> **About the screenshots**: they were taken in the app, but the data is synthetic: the projects, the conversations and the token counts are all made up, shaped so that one session shows a compaction, all three causes of a cache break and a context over 200K. It is nobody's real usage. The data comes from [`scripts/readme-fixture.mjs`](scripts/readme-fixture.mjs), and the same data reproduces these screenshots.

### Two Themes

Switch between two visual themes with one click: **Timeline** is a light, cool-toned layout; **Blackboard** is a dark theme that draws the whole app as a blackboard:

- Chalk-white text on a dark green board, with highlights in chalk yellow; the selected session in the sidebar is circled in yellow chalk, and page titles and chart curves have a rough chalk edge
- Titles use the chalk font Chalkduster (built into macOS) and Chinese text uses Kaiti TC; the app does not bundle these fonts, so a computer without them falls back to system fonts
- In a conversation, the jump-to-top and jump-to-bottom buttons are drawn as two erasers; where the conversation was compacted, the summary sits in a yellow chalk frame with the note "The board was wiped here" on its edge
- The Blackboard theme has only been checked on macOS so far

Below is the same demo session's Token Budget panel (the sentence, the number cards and the conversation length chart) in each theme.

<table>
  <tr>
    <td align="center"><strong>🕐 Timeline</strong></td>
    <td align="center"><strong>🖍️ Blackboard</strong></td>
  </tr>
  <tr>
    <td><img src="docs/theme-timeline-en.webp" alt="The Token Budget panel in the Timeline theme (cool-toned timeline style): the sentence, the number cards and the conversation length chart" width="400" /></td>
    <td><img src="docs/theme-board-en.webp" alt="The Token Budget panel in the Blackboard theme (dark green board, chalk text): the sentence, the number cards and the conversation length chart" width="400" /></td>
  </tr>
</table>


---

## Usage Guide

See **[docs/USER-GUIDE_EN.md](docs/USER-GUIDE_EN.md)** for detailed usage — Session Summaries & Tags, Search, Context Budget, Dashboard, Cross-Session Archaeology, Storage Management.

---

## Architecture

```mermaid
graph TB
    subgraph Indexer Worker
        IW[Index scheduling + all writes<br>stars · exclusion rules · deletions] --> FS[File Scanner<br>~/.claude/projects/]
        FS --> JP[JSONL Parser]
        JP --> SM[Summary Engine<br>intent + outcome + tags]
    end

    VC[VACUUM child process]
    DB[(SQLite + FTS5<br>+ session_files<br>+ exclusion_rules)]

    subgraph Main Process
        IPC[IPC Handlers<br>sessions · search · stats · files<br>related · export · storage]
        EX[Markdown Exporter] --> IPC
        AT[Apply-Token Handshake<br>one-time UUID · 60s TTL] --> IPC
    end

    JP --> DB
    SM --> DB
    IW --> DB
    IW --> VC
    VC --> DB
    DB -->|read-only| IPC
    IPC -->|index · write · compact| IW

    subgraph Renderer Process
        SB[Sidebar<br>Project List + Session List + Search]
        CV[ChatView<br>Conversation Reader + Token Budget<br>+ File Chips + Related Sessions]
        DB_UI[Dashboard<br>Usage/Efficiency Trends · Project Health<br>Unresolved Sessions · Tool/Tag Distribution · Work Patterns]
        FH[FileHistoryDrawer<br>Cross-Session File History Timeline]
        SP[StoragePage<br>Overview cards · Project bars<br>Exclusion rules · Confirm Dialog]
    end

    IPC <-->|invoke / handle| SB
    IPC <-->|invoke / handle| CV
    IPC <-->|invoke / handle| DB_UI
    IPC <-->|invoke / handle| FH
    IPC <-->|invoke / handle| SP
```

---

## Tech Stack

| Technology | Purpose | Notes |
|------------|---------|-------|
| Electron 44 | Desktop app framework | macOS hiddenInset title bar |
| React 19 | UI framework | Function components + hooks |
| TypeScript 5.9 | Type safety | Strict mode |
| better-sqlite3 13 | SQLite binding | With FTS5 full-text search |
| electron-vite 5 | Build tool | Triple build: main + preload + renderer |
| recharts 3 | Chart library | Area, pie, donut charts (Context Budget + Dashboard) |
| Vitest 4 | Test framework | 1406 tests, run through Electron |

---

## Installation

Download the pre-built binary for your platform from [Releases](https://github.com/tznthou/ccRewind/releases):

- **macOS** (arm64): DMG (drag into Applications) or ZIP (extract and run)
- **Windows** (x64): NSIS installer or ZIP

System requirements: macOS 13+ / Windows 10+

### First-launch warning

ccRewind is not yet signed with an Apple Developer ID or Microsoft code-signing certificate, so your OS will show the standard warning for unsigned apps on first launch:

- **macOS**: If you see "cannot verify developer", open **System Settings → Privacy & Security**, find ccRewind, and click **Open Anyway**
- **Windows**: If SmartScreen shows "Windows protected your PC", click **More info** → **Run anyway**

---

## Quick Start

### Prerequisites

- Node.js 22 (the version used in development and CI is in `.node-version`)
- pnpm 11 (the exact version is `packageManager` in `package.json`)

### Install & Run

```bash
git clone https://github.com/tznthou/ccRewind.git
cd ccRewind
pnpm install
pnpm dev
```

### Build for Distribution

```bash
pnpm build
pnpm dist
```

### Other Commands

```bash
pnpm test        # Run tests (Vitest via Electron)
pnpm typecheck   # TypeScript type check
pnpm lint        # ESLint auto-fix
```

---

## Project Structure

<details>
<summary>Expand the full directory tree</summary>

```
ccRewind/
├── src/
│   ├── main/                  # Electron main process
│   │   ├── index.ts           # App entry point
│   │   ├── scanner.ts         # Project / session file scanner
│   │   ├── parser.ts          # JSONL parser
│   │   ├── database.ts        # SQLite + FTS5 management (incl. sessions_fts)
│   │   ├── indexer.ts         # Incremental indexer
│   │   ├── indexerWorker.ts   # Worker thread: indexing and every database write after startup
│   │   ├── indexerClient.ts   # Main-process interface to the worker
│   │   ├── indexerProtocol.ts # Message format between the main process and the worker
│   │   ├── databaseVacuum.ts  # Child process that runs VACUUM
│   │   ├── migrations.ts      # Database schema upgrades
│   │   ├── tokenStats.ts      # Token statistics
│   │   ├── mainWindow.ts      # Main window creation and external links
│   │   ├── showWhenReady.ts   # Shows the window when drawn, with a 3-second fallback timer
│   │   ├── summarizer.ts      # Session auto-summary (heuristic)
│   │   ├── task-parser.ts     # Tasks JSON parser (~/.claude/tasks/)
│   │   ├── exporter.ts        # Markdown export
│   │   ├── updater.ts         # GitHub Release update checker
│   │   ├── logSafe.ts         # Log escaping (filenames may carry newlines and terminal escapes)
│   │   └── ipc-handlers.ts    # IPC communication handlers
│   ├── preload/               # contextBridge security bridge
│   │   └── index.ts
│   ├── renderer/              # React frontend
│   │   ├── App.tsx            # Root component
│   │   ├── components/
│   │   │   ├── Sidebar/       # Project list + session list + search
│   │   │   ├── ChatView/      # Conversation reader + Token heat indicators + File Chips + Subagent navigation + Tasks Panel + export
│   │   │   ├── Dashboard/     # Statistics dashboard: usage/efficiency trends, project health, unresolved sessions, tool/tag distribution, work patterns
│   │   │   ├── Archaeology/   # Cross-session archaeology: FileHistoryDrawer, RelatedSessionsPanel
│   │   │   ├── Storage/       # Storage management: overview cards, project breakdown bars, exclusion rules, unified Confirm Dialog
│   │   │   ├── TokenBudget/   # Context Budget panel: summary, conversation length chart, events and advice, pie chart, heat bar
│   │   │   ├── ThemeSwitcher/ # Theme toggle (Timeline / Blackboard)
│   │   │   ├── FontScaleSwitcher/ # Three-tier font zoom with ARIA radio keyboard pattern
│   │   │   ├── LiveRegion/    # Global aria-live announcements (search results, sync status)
│   │   │   ├── ErrorBoundary/ # Two layers: app shell and every individual message
│   │   │   └── UpdateBanner/  # Update notification banner
│   │   ├── hooks/             # useSession, useSessions, useProjects, useListboxKeyNav (state machine lives in listboxKeyNav.ts)
│   │   ├── i18n/              # LanguageSwitcher + message catalog + useI18n (zh-TW + en)
│   │   ├── utils/             # formatTokens, formatTime, formatDuration, pathDisplay, renderSnippet
│   │   └── context/           # AppContext + IndexerStatusContext + ThemeContext + FontScaleContext (locale / theme / font scale all persisted to localStorage)
│   └── shared/
│       └── types.ts           # Shared types between main and renderer
├── tests/                     # Vitest tests (1406)
├── docs/                      # PRD / SPEC / PLAN
├── electron-builder.yml
└── package.json
```

</details>

---

## Reflections

### Why This Exists

Conversations with Claude Code are scattered across `~/.claude/projects/` as JSONL files. Want to revisit a design decision from three days ago? You'd need to remember which session it was, manually `cat` the JSONL, and hunt through walls of JSON to find that exchange.

Existing solutions are either too heavy (RAG, vector search) or solving a different problem (memory injection, context management). I just wanted to quietly revisit past conversations, like flipping through an archaeologist's field notebook.

So I built ccRewind. At first, it was just that — an indexed field notebook.

### What Came Next

"Depth over breadth" was the starting principle — but what does "depth" actually mean? Talking with people at AI meetups, an answer slowly formed: not piling on more features, but reading more layers out of the same JSONL. What got changed. Where planning stalled. Whether the conversation went smoothly. How the subagent forked off.

Then it outgrew archaeology.

I'd been browsing old sessions to revisit past design decisions — plain archaeology. When I hit a bug, I'd copy-paste chunks of conversation into the next session as context. At some point I realized: just grab the session ID. Paste it into a new conversation and you jump straight back to that context — faster, sharper, no wall of text.

Archaeology turned into traceability. You think you're browsing history; really you're chasing a decision trail — which conversation buried this bug, where that design pivot happened. Nobody planned that workflow. It emerged from use.

Then the trail went cold. Session JSONL files expire after 30 days by default — `--resume` breaks, the session ID points to nothing. But ccRewind's SQLite is still there. Query `~/.ccrewind/index.db` with Python's built-in `sqlite3` — summaries, tags, file history, all retrievable. Paste it into a new session and the thread picks up again. Traceability, revived. This too wasn't planned.

As for which conversations are worth keeping, and how to file them away — that question outgrew this scope and became another tool: ccRecall, the second piece of ccFamily. But that's a story for another day.

### Non-goals

ccRewind deliberately does not:

- **No context injection**: We don't interfere with future conversations, only look back at past ones
- **No cloud sync**: All data comes from local `~/.claude/`, nothing gets uploaded
- **No file modification**: Pure read-only app; we don't even touch the mtime of `~/.claude/`. Read-only is not the same as reading anything it likes — indexing covers the conversation logs under `projects/` and their matching tasks, and stops there. Config files sitting alongside them are out of scope
- **No live monitoring**: This isn't `tail -f`, it's archaeology
- **No LLM track**: The ccFamily trio sticks to rule-based + zero API cost; deeper ADR-inference scenarios are handled by the planned ccReason plugin

If what you need is "make Claude remember what was said before," look at memory systems like claude-mem. ccRewind solves a different problem: letting humans review their collaboration history with AI.

### Roadmap

See [docs/ROADMAP.md](docs/ROADMAP.md) for details.

---

## License

This project is licensed under [GPL-3.0-or-later](LICENSE).

The fonts bundled with the app are licensed separately, under the SIL Open Font License 1.1. Their license texts and sources are in [`src/renderer/assets/fonts/licenses/`](src/renderer/assets/fonts/licenses/), and the installed app carries a copy (macOS: `ccRewind.app/Contents/Resources/licenses/fonts/`; Windows: `resources\licenses\fonts\` in the install folder).

---

## Author

tznthou / [tznthou.com](https://tznthou.com)
