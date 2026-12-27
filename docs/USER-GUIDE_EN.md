# ccRewind User Guide

> Back to [README](../README_EN.md)

Detailed usage guide for each ccRewind feature. For a quick overview, see the Features table in the README.

---

## Session Summaries & Tags

Each session is analyzed at index time into a structured summary:

- **Intent extraction**: Skips greetings ("hey", "ok") and continuations ("continue", "go ahead") to find the first substantive user message as the session title
- **Activity summary**: Generated from tool usage stats (e.g. `Edit×8, 5 files`) so you can gauge the scope at a glance
- **Outcome inference**: Analyzes tool patterns in the final turns to classify the session — `committed` (git commit invoked), `tested` (test command ran), `in-progress` (still editing), `quick-qa` (brief Q&A)
- **Multi-signal tags**: Three-track inference — text regex (20+ rules), path heuristics (`.css` → ui, `test/` → testing), and tool patterns (heavy Read + light Edit → code-review)
- **Files touched**: Extracted from tool_use, tagged by operation type (read/edit/write vs. discovery), with noise paths like `node_modules/` filtered out automatically
- **Tool stats**: Usage frequency like `Read:15, Edit:8, Bash:5`

Outcome badges, tags, file counts, and session duration surface directly on each session list item — you can grasp the character and result of every session without opening it.

## Search

ccRewind offers two search modes, toggled via radio buttons next to the search bar:

- **Messages** (default): Searches message content. Results are grouped by session. Each result has a ▸ button that expands to show 2 surrounding messages as context preview, so you can judge relevance without navigating away
- **Tags/Files**: Searches session titles, tags, file paths, summaries, and intent. Great for queries like "which session touched auth.ts?" or "show all bug-fix sessions"

Below the search bar, filter controls let you narrow results:

- **Date range**: All / 7 days / 30 days / 90 days for quick temporal filtering. Dates follow the computer's current time zone: 7 days starts at local midnight 7 days ago, so it covers 8 calendar days including today, and 30 and 90 days work the same way (the dashboard's 7D is 7 calendar days, so the two differ)
- **Sort order**: Relevance (FTS5 rank) or Newest first (chronological), auto-re-searches on change

Both modes support "All projects / Current project" scope filtering. Search result groups display the session date, and session search results show outcome status badges.

## Context Budget

Open any session and click **Show Token Budget** at the top of the conversation to expand the panel. From top to bottom:

- **One-sentence summary and number cards**: How long the session ran (first to last call), how many calls it made, how large the context got, and whether it was compacted or the cache broke. The longest context is shown as a share of 1M only when some call went over 200K (which means the window was 1M); otherwise it is just the number, and from 160K up it notes that the window size is unknown
- **Conversation length chart**: The whole conversation sent with each call, with compactions marked and the 5 biggest cache breaks labelled by cause (idle expiry, model switch or unknown). Toggle a None / 200K / 1M reference line, and hover for the details of a call
- **What happened**: Compactions and cache breaks in time order; with more than 6, a summary by kind comes first and expands to the full list
- **Where to save**: Advice that only appears when it applies to this session, such as the cache expiring after an hour or more away, or restarting after a model switch
- **Details** (collapsed by default): Total input, total output, cache hit rate and model, the token breakdown pie chart, and the per-call output intensity heat bar

In the message list, each assistant bubble has a colored gutter on the left: green for good cache hits, red for turns that injected large amounts of new context (budget killers). The Blackboard theme uses sky blue instead of green (cheap) and orange instead of red (expensive). You can spot expensive turns intuitively without expanding the panel.

Each session row in the sidebar shows the total token count (e.g. 1.2M), and clicking the **Tokens** button re-sorts the list by token consumption.

## Dashboard

Click the Dashboard icon (four-square grid) in the title bar to switch to the cross-session analytics view, which offers six panels:

- **Usage / Efficiency Trend**: Dual-axis area chart (session count + token consumption), switchable to efficiency trend (daily average tokens per JSONL record), with 7D / 30D / 90D / All range selection
- **Project Health**: Replaces the old project ranking — each project shows an outcome stacked bar (committed/tested/in-progress/quick-qa/unknown), a 7-day trend arrow, and average tokens per record
- **Unresolved Sessions**: Lists sessions with the highest token consumption but no commit or test outcome, showing intent, token count, duration, file count, and outcome badge. Click any entry to jump straight to its replay
- **Tool Usage / Tags**: Donut charts showing tool usage frequency and tag distribution respectively
- **Work Patterns**: 24-hour heatmap in local time of when sessions start, plus average session duration

The project dropdown in the top-right narrows the usage and efficiency trends, tool usage, tags, work patterns and unresolved sessions to one project; project health is hidden while a project is selected.

The 7D / 30D / 90D / All range applies to the usage and efficiency trends, tool usage, tags and work patterns; project health and unresolved sessions always cover all time. 7D is today and the 6 days before it — 7 calendar days, starting at local midnight — and 30D and 90D work the same way. Hours and dates follow the computer's current time zone: the heatmap shows local hours, and the daily data points change day at local midnight. Project health's trend arrow compares the last 7 days (including today so far) with the same stretch a week earlier (from midnight 13 days ago to the same time of day 7 days ago): each is six whole days plus one more day from midnight up to that time; around a daylight-saving change, the end point and the lengths can be off by an hour. ccRewind only has each session's time in UTC, not the time zone you were in, so after travelling or changing time zones, past sessions are shown in your current time zone too.

The statistics include sessions whose original JSONL Claude Code has already cleaned up (the ones marked "Archived" in the sidebar). Session counts cover main sessions only, not subagents; the usage trend's tokens add what subagents used, and the efficiency trend counts main sessions only.

## Cross-Session Archaeology

Open any session and the toolbar shows a file-count button (e.g. `12 files ▾`). Expanding it lists every file this session operated on, color-coded by operation type (yellow = edit, green = write, blue = read, purple = discovery).

Click any file to slide out the **File History** drawer from the right, which timelines every session that touched that file. Click any entry to jump directly to that session.

At the bottom of the conversation, **Related Sessions** recommendations appear automatically — based on Jaccard similarity over file overlap, surfacing other sessions that modified the same files, with shared filenames and similarity percentages. Sessions whose original files have been cleaned up are included too.

## Storage Management

Claude Code has its own periodic cleanup for the raw JSONL under `~/.claude/projects/`, so you don't need to worry about those — ccRewind is a strictly read-only tool and never touches your source data. What this page manages is ccRewind's **own index database** at `~/.ccrewind/index.db`, which grows with your Claude Code usage.

Click the cylindrical database icon in the title bar to open the storage page:

- **Overview cards**: DB size (including WAL/SHM sidecars), counts of sessions / messages / projects, earliest-to-latest activity span (dates in the computer's current time zone)
- **Project breakdown**: each project shown with a visual size bar sorted by bytes descending, with a one-click "Exclude this project" button per row
- **Date-range exclusion**: a collapsed advanced panel with a project picker plus two native date inputs (dates in the computer's current time zone, both days included); a debounced live preview shows the matching session and message counts and their estimated size as you pick conditions. You can submit even when nothing matches, to block future sessions ahead of time. A rule does not record the time zone it was created in: after a time zone change it covers different sessions, and sessions indexed while in another time zone stay after changing back
- **Existing rules**: listed with each rule's type (Data kept / Data deleted) and a remove button — after removal, matching sessions whose original JSONL is still on disk are rebuilt on the next index run; removing a "Data deleted" rule explains this first
- **Unified confirm dialog**: excluding first asks what to do with existing data — "Keep data, stop indexing new sessions" (the default: indexed sessions stay and keep updating, only new ones are blocked) or "Delete data and stop indexing new sessions". Only deleting requires the "I understand this is irreversible" checkbox and shows the hit ratio plus a red banner above 50%; when nothing matches, only keeping is available. Nothing to type; backdrop, buttons, options and checkbox are all frozen during apply to prevent double-submit. The match is checked again right before deleting: if the matching main sessions include any that were not in the preview (for example, indexed after it), nothing is deleted and no rule is created: the dialog says that more conversations match now and shows the new numbers, and you tick the box and press the button again to delete. Previewed sessions that gained messages or subagents, or a few that are gone, do not trigger this. A preview expires after 60 seconds: confirming then, whether to delete or only to create the rule, does nothing, and the dialog says that the preview is no longer valid; close it (for example with "Cancel") and open the preview again to confirm. When the window is too small for the whole dialog, its content scrolls while "Cancel" and the confirm button stay on screen
- **Database compaction** (v1.9.1): SQLite does not shrink the file on DELETE — removed rows become free pages inside the same file. When reclaimable space (live `freelist_count × page_size`) crosses 10 MB, a "Compact database" card appears on the storage page. Confirming runs `VACUUM` to reorganize the file layout (typically 10-30 s). You can keep browsing meanwhile; stars, rule changes and syncs take effect once it ends, and a sync already running finishes first. The UI is emphatic that this operation **only reorganizes file structure and never deletes any conversation, session, or message** — closing the common misread of "reclaimable" as "about to be erased"

**Security**: `storage:apply` does not accept a rule directly. Each `storage:preview` issues a one-time UUID bound to the rule (60-second TTL, single-slot); `apply` can only consume that token. A compromised renderer (XSS, injected devtools script) cannot forge an apply call — it must first go through a preview issued by the main process, and can only delete main sessions that were in that preview, together with the messages and subagents they have at that moment. `apply` also requires an explicit mode; a missing or unknown one is rejected rather than defaulting to delete.

The indexer reads active rules once per run and silently skips new sessions that match, so a hard-deleted session is not re-imported while its JSONL still sits on disk. Skip applies to new sessions only; already-indexed rows keep their normal mtime-driven update path.
