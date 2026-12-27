# Changelog

[中文](CHANGELOG.md)

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.31.3] - 2026-12-27

### Fixed

- **The confirm dialog for exclusion rules no longer runs off a small window** ([#208](https://github.com/tznthou/ccRewind/pull/208)): before, with a small window, large text and a warning or notice showing, the dialog could be taller than the window, leaving "Cancel" and "Confirm delete" off screen where the mouse could not reach them. Now whatever does not fit scrolls inside the dialog and both buttons stay on screen; when everything fits, the dialog looks the same as before
  - In the Timeline theme, a long project name without spaces now wraps inside the dialog instead of running out of it (the Blackboard theme already wrapped it)
- **Confirming after the preview is no longer valid is now explained in the dialog** ([#208](https://github.com/tznthou/ccRewind/pull/208)): before, pressing "Confirm delete" or "Create rule" more than 60 seconds after the preview only showed an error in English on the page behind the dialog, so it looked as if nothing had happened. Now the dialog says, in the language of the interface, that the preview is no longer valid, and the confirm button is disabled; press "Cancel", open the preview again, and you can confirm as usual. As before, a preview that is no longer valid deletes nothing and creates no rule

## [1.31.2] - 2026-12-27

### Fixed

- **Deleting data now deletes only conversations that were in the preview** ([#206](https://github.com/tznthou/ccRewind/pull/206)): before, pressing "Confirm delete" in Storage matched the conditions again, so conversations indexed after the preview were deleted too, without having been shown. Now, if the matching conversations include any that were not in the preview, nothing is deleted and no rule is created; the dialog says why and shows the new numbers, and you tick the box and press the button again to delete
  - Previewed conversations that gained messages or subagents since are still deleted, together with what was added; if a few are gone since the preview, the rest are deleted as usual
  - While indexing is still adding matching conversations, you may be asked to confirm again several times; you can wait until indexing is done. A preview expires after 60 seconds, and you then need to open it again

## [1.31.1] - 2026-12-26

### Changed

- **Deleting data now deletes the tasks together with the conversations** ([#197](https://github.com/tznthou/ccRewind/pull/197)): before, choosing "Delete data" in Storage left the tasks in the database, with no way to delete them separately
  - Removing the rule and re-indexing can bring a conversation back only while its JSONL is still on disk; a task also needs its own file to still be there
  - Known limit: tasks left behind by deletions in older versions are not cleaned up by this version

### Fixed

- **The sync row in the sidebar no longer disappears after visiting the dashboard or Storage** ([#203](https://github.com/tznthou/ccRewind/pull/203)): it now follows the current state of the index; before, the "Sync now" button and the last sync time were gone until the next index run finished, and the "not indexed" count went with them
  - When you come back or choose another project while indexing is running, the lists the sidebar has to reload no longer wait for indexing to end; before, they could stay empty until then
- **A conversation's task folder that cannot be read now adds to "not indexed"** ([#200](https://github.com/tznthou/ccRewind/pull/200)): before, this was only written to the developer console and the sidebar did not show it. Only main conversations whose JSONL is found in this run and that are in the database are checked; a folder that does not exist is not counted. If the check finds that the whole `~/.claude/tasks` folder cannot be entered, it counts once per run
- **Pressing "Load more" while a new search is still running no longer mixes results of the old search into the new ones** ([#199](https://github.com/tznthou/ccRewind/pull/199))

## [1.31.0] - 2026-12-26

### Changed

- **The window no longer freezes while the index catches up** ([#193](https://github.com/tznthou/ccRewind/pull/193)): indexing now runs in a background thread. On a 3 GB copy of the maintainer's database, the longest main-process stall while indexing went from about 620 ms to 11 ms; total indexing time did not get shorter
- **Applying a "delete" exclusion rule reports back as soon as the data is deleted** ([#193](https://github.com/tznthou/ccRewind/pull/193)): previously, the app waited for the compaction attempt to finish, whether or not it succeeded, before reporting back and was unresponsive during compaction. The app now schedules background database compaction to reclaim space after deletion
  - Known limit: the storage page does not update the size by itself when the background compaction finishes; open the page again after that to see the new size
- **You can keep browsing while the database is compacted** ([#193](https://github.com/tznthou/ccRewind/pull/193)): a star shows at once but is saved to the database only when compaction ends; exclusion rule changes and syncs also wait until then. If a sync is running, compaction starts after it. Quitting the app normally partway cancels the compaction and does not affect the conversations in the database
- **Looking up duplicate messages across sessions now uses a covering index** ([#189](https://github.com/tznthou/ccRewind/pull/189)): the database moves to schema v29. Upgrading from any version between v1.26.1 and v1.30.0 only rebuilds this one index and does not rewrite conversation data; upgrading from an older version first runs the upgrades of the versions in between
  - ⚠️ **If you already have an index, the first launch of this version rebuilds this database index first, so the window appears later**; how long depends on the amount of data and the machine. On the maintainer's index (3.2 GB, about 3 million messages) it took 9–13 seconds
  - The new index usually takes more space than the old one: the maintainer's database file grew by about 103 MiB. SQLite's temporary `-wal` file can also grow during the upgrade (to about 211 MiB for the maintainer) and usually goes away once you quit the app normally
  - Known limit: if this upgrade fails because the disk is too full, no window appears and this upgrade's changes are rolled back; free up some space and open the app again to retry
- **The token pie, and the dashboard's tool and tag pies, are drawn at once** ([#180](https://github.com/tznthou/ccRewind/pull/180)): the entry animation of about 2 seconds is gone
- **Dependency updates**: Electron from 44.10.2 to 44.13.3 ([#181](https://github.com/tznthou/ccRewind/pull/181), [#183](https://github.com/tznthou/ccRewind/pull/183), [#188](https://github.com/tznthou/ccRewind/pull/188), [#191](https://github.com/tznthou/ccRewind/pull/191)); `@tanstack/react-virtual` from 3.14.26 to 3.14.34, and vite, used for development, from 6.4.5 to 6.4.6 ([#190](https://github.com/tznthou/ccRewind/pull/190)); `@types/react`, used for development, from 19.3.0 to 19.3.3 ([#184](https://github.com/tznthou/ccRewind/pull/184)); Node, used in CI, from 22.23.4 to 22.23.5 ([#185](https://github.com/tznthou/ccRewind/pull/185))
- **Documentation**: the README explains that the "Longest context" percentage uses an inferred full window and the chart offers 200K and 1M reference lines. Neither uses the auto-compact threshold, so the figures may differ from Claude Code's status line ([#186](https://github.com/tznthou/ccRewind/pull/186))

### Fixed

- **No more sideways scrolling in narrow windows** ([#187](https://github.com/tznthou/ccRewind/pull/187)): in a conversation with the Token Budget details open, and on the dashboard with the window at its narrowest (800px)
  - Trade-off: when a narrow window has no room for every cell, the output intensity heat bar merges adjacent calls into one cell that shows only the call with the most output; the others cannot be hovered

## [1.30.0] - 2026-11-09

### Added

- **A new theme: Blackboard** ([#178](https://github.com/tznthou/ccRewind/pull/178)): a dark theme that draws the whole app as a blackboard
  - Chalk-white text on a dark green board, with highlights in chalk yellow; the selected session in the sidebar is circled in yellow chalk, and page titles and chart curves have a rough chalk edge
  - In a conversation, the jump-to-top and jump-to-bottom buttons are drawn as two erasers; where the conversation was compacted, the summary sits in a yellow chalk frame with the note "The board was wiped here" on its edge
  - Links in messages are in sky-blue chalk
  - **Fonts**: the app bundles no extra fonts for Blackboard. Titles use the chalk font Chalkduster, built into macOS; Chinese text uses Kaiti TC, a font macOS has to download separately, so a Mac that has not downloaded it falls back to a system font; English text uses the system interface font, and code uses Fira Code, which the app already bundles
  - ⚠️ The Blackboard theme has only been checked on macOS so far: on Windows, titles and Chinese text are set to Segoe Print and DFKai-SB, and how they look there has not been checked

### Changed

- **The thinking, tool call and tool result icons are now line icons** ([#178](https://github.com/tznthou/ccRewind/pull/178)): 🧠🔧📋 are replaced with line icons in the colour of the text, on both Timeline and Blackboard
- **Dependency updates**: Electron from 44.10.0 to 44.10.2 ([#174](https://github.com/tznthou/ccRewind/pull/174)); `@tanstack/react-virtual` from 3.14.24 to 3.14.26 ([#176](https://github.com/tznthou/ccRewind/pull/176)); pnpm, used for development, from 11.28.9 to 11.28.11 ([#175](https://github.com/tznthou/ccRewind/pull/175)); ESLint, used for development, from 10.13.0 to 10.14.0 and globals from 17.13.0 to 17.14.0 ([#177](https://github.com/tznthou/ccRewind/pull/177))
- **Development**: new tests: on Blackboard, text and badge colours reach 4.5:1 on the backgrounds they appear on (the brightest chalk smudge included), and chart colours 3.5:1 on the board and 3:1 on a smudge; Blackboard must write out every chart colour; chart lines with the chalk texture still draw when the data is flat; a short conversation does not scroll by the chalk trough's height, and the jump buttons sit above the trough; old theme settings map to the new themes (the two copies of the table agree); the renderer uses no `data:` images (the CSP does not allow them, so they would not draw); the chat view uses no emoji icons; the y-axis widths also allow for Blackboard's system font (measured on macOS only); code comments and every highlight colour are checked against each theme's code background, and every element that renders Markdown must carry the code block styles ([#173](https://github.com/tznthou/ccRewind/pull/173)). Development only

### Removed

- **The archive and terminal themes are removed** ([#178](https://github.com/tznthou/ccRewind/pull/178)): the themes are now Timeline and Blackboard. If you used archive, the new version opens in Timeline; if you used terminal, in Blackboard. The fonts only those two themes used (IBM Plex Sans, IBM Plex Mono in two weights, JetBrains Mono) are removed along with their license files, so the app now bundles 3 font files instead of 7

### Fixed

- **Code comments are readable on the code block background** ([#173](https://github.com/tznthou/ccRewind/pull/173)): highlight.js's atom-one-dark style colours comments #5c6370, made for its own background; message code blocks use the theme's code background instead, where comments were 2.42:1 on Timeline. Comments are now #94A3B8: 5.71:1 on Timeline and 5.67:1 on Blackboard, still italic
- **Code in thinking blocks is drawn as a code block, as in messages** ([#173](https://github.com/tznthou/ccRewind/pull/173)): the message code block styles did not reach thinking blocks, so code tagged with a language kept atom-one-dark's own dark background (comments at 2.32:1) and untagged code was plain monospace text on the page. They now take the theme's code background, text colour and comment colour, and untagged code becomes a code block too; inline code is unchanged

## [1.29.1] - 2026-11-05

### Fixed

- **No more white flash at launch: the window opens in your saved theme and font size** ([#167](https://github.com/tznthou/ccRewind/pull/167), [#169](https://github.com/tznthou/ccRewind/pull/169))
  - The window used to be shown as soon as it was created, so until the page first painted it showed Electron's default white background: with the dark terminal theme, every launch began with a white window. The window is now shown once the page has painted its first frame (Electron's `ready-to-show` event), or 3 seconds after it was created if that event has not come by then
  - The two small scripts that apply the saved theme and font size before the interface loads were never included in the packaged app (the theme script since v0.5.0, the font size script since v1.10.0), so the saved settings were only applied once the interface had loaded; the development build reads the source folder directly and was not affected. The page's first frame now uses the saved theme and font size
  - Checked on macOS only: the maintainer recorded three launches of each packaged build in the terminal theme; before, the window first showed 2–3 white frames (34–51 ms), now none. The recording ran at 60 fps, so a white frame shorter than about 17 ms would not show; Windows was not recorded
- **On macOS, a window reopened from the Dock now indexes too** ([#170](https://github.com/tznthou/ccRewind/pull/170)): on macOS the app keeps running after its last window is closed, and clicking the Dock icon opens a new window. The two indexing triggers (index once the page has loaded, reindex when the window gains focus) were attached only to the window made at start-up, so a reopened window never started an index; unless a scan begun by the earlier window was still running, it received no indexer status either, and the sidebar's sync row (the time of the last sync and "Sync now") did not appear. New sessions showed up only after quitting and reopening the app
- **Chart y-axis ticks are no longer cut off on the timeline theme** ([#171](https://github.com/tznthou/ccRewind/pull/171)): v1.29.0 enlarged chart tick labels from 11px to 12px but kept the y-axis widths. The Token Budget's "Conversation length (by call)" chart cut off the left edge of its ticks ("500.0K" is 45px wide, and the axis left 40px for text), and on the dashboard's "Usage Trend", daily token ticks such as "1000.0M" or "2000.0M" would be cut too. The timeline font's digits differ in width ("1" is 4.5px, "0" 8.8px), so how wide a tick is depends on its digits. The y-axes are wider, on all three themes: "Conversation length" 48 → 56px, "Usage Trend" sessions 36 → 40px and tokens 52 → 60px, "Efficiency Trend" 52 → 56px; the widths allow for up to 800 sessions and 8 billion tokens a day, and beyond that a tick gains a digit and may be cut again

### Changed

- **The bundled fonts now ship with their license texts, and IBM Plex is IBM's own release** ([#166](https://github.com/tznthou/ccRewind/pull/166)): since v0.8.0 the app has bundled 7 font files, all under the SIL Open Font License 1.1, as Google Fonts web builds
  - **License texts**: OFL-FAQ 1.10 allows fonts bundled within a program to go without the license text, while clause 2 and FAQ 1.20 ask for the copyright notice and the license text. This release follows the stricter reading and puts each font's copyright notice and the full OFL in the app: on macOS in `ccRewind.app/Contents/Resources/licenses/fonts`, on Windows in `resources\licenses\fonts` in the install folder
  - **IBM Plex**: IBM Plex reserves the font name "Plex". The bundled files were modified builds (hinting removed; Sans also without its width axis) still named IBM Plex, which OFL clause 3 does not allow without IBM's written permission. They are replaced with IBM's own files, used by the archive and terminal themes: on macOS the measured screens are unchanged; the new files carry TrueType hinting, so text may look slightly different on Windows (not checked on Windows)
  - The new IBM Plex Mono covers 53 more characters (Cyrillic, Unicode spaces such as the U+3000 ideographic space, and U+FFFD). In the terminal theme, session titles use IBM Plex Mono, so these characters are now drawn with it instead of a fallback font, and an ideographic space in a title becomes 0.6em wide instead of 1em
- **Dependency updates**: Electron from 44.9.3 to 44.10.0 ([#161](https://github.com/tznthou/ccRewind/pull/161)); `@tanstack/react-virtual` 3.14.24 ([#162](https://github.com/tznthou/ccRewind/pull/162), which also moved the version ranges of ESLint, React, React DOM, typescript-eslint and Vite to the versions already installed; their installed versions did not change); pnpm, used for development, from 11.27.0 to 11.28.9 ([#164](https://github.com/tznthou/ccRewind/pull/164)); routine lockfile maintenance, touching only indirect dependencies ([#165](https://github.com/tznthou/ccRewind/pull/165))
- **Development**: the dashboard and Token Budget chart colours are now CSS custom properties (`--chart-*`), with every theme keeping its colours; the "Work Patterns" heatmap cells, the "Output Intensity" cells and the tinted items under the Token Budget's "What happened" and "Where to save" now use `color-mix()`, which keeps the declared transparency, so a colour can differ from 1.29.0 by one level out of 255 ([#168](https://github.com/tznthou/ccRewind/pull/168)); new tests: the message Markdown pipeline filters out dangerous content and still renders tables and code highlighting ([#163](https://github.com/tznthou/ccRewind/pull/163)), the window's creation and `index.ts`'s wiring ([#170](https://github.com/tznthou/ccRewind/pull/170))

## [1.29.0] - 2026-11-02

### Changed

- **Text is one size larger, and on the timeline theme its contrast now meets WCAG AA (4.5:1)** ([#160](https://github.com/tznthou/ccRewind/pull/160)): on the timeline theme (the default), a good deal of secondary text, badges and button labels fell short of the 4.5:1 that normal-size text needs; the "in progress" status in the tasks panel was at 1.6:1. Disabled buttons and options still look faded, as WCAG allows
  - **Font sizes**: body text at "Normal" goes from 14px to 16px, with the whole scale moving up one step (12 / 14 / 16 / 18 / 20px); "Large" and "Extra large" grow in proportion, the same on all three themes. Text that was fixed at 10–11px (the subagent message count, the status badges in the dashboard's "Unresolved Sessions", the language buttons, the archive theme's message role labels), and the note beside the Token Budget's "Details" that had no size of its own (about 10.8px at "Normal"), now follows the scale; chart ticks, the limit line's label and tooltips do not follow it (the ticks and the limit line's label go from 11px to 12px; tooltips were already 12px), nor do the three "A" buttons of the font size switcher (from 10 / 13 / 16px to 12 / 15 / 18px). There is no size below "Normal"
  - **Darker secondary and muted text** (#64748B / #6B7994 → #505F76 / #515E78): at least 4.5:1 on every background it appears on, up from 3.1–3.9:1 on hovered or selected items. The line for an omitted thinking block and abandoned branches no longer fade with transparency; an abandoned branch's text uses the secondary text colour instead, and the dashed left border stays
  - **Hard-coded text colours now follow the theme**: the sidebar's outcome tags and "Remote" badge, the operation badges in the file history (edit / write / read / discovery), the similarity in related sessions, the statuses in the tasks panel, the subagent type and the rise or fall in project health used the same colour on every theme, at worst 1.6–3.9:1 on the timeline theme. The timeline versions are only made darker, to at least 4.5:1 on every background they appear on (including tinted backgrounds and hovered and selected rows); archive and terminal keep their colours
  - **"Copied" after copying a session id**: the word shows for only 1.5 seconds, and its green was 3.2:1 on the timeline theme; a darker green now gives 4.6:1 even with the pointer still over it; archive and terminal keep their colours
  - **The accent colour is no longer used for text** (the timeline accent is cyan, 3.0–3.6:1 as text): links ("Load more" in search results, "Back to parent" for a subagent, "List all N in time order" under "What happened", "Show N more" under related sessions) become primary text with an underline, and their background darkens on hover ("Show N more" used to give no feedback on hover); "Export Markdown" and the Token Budget toggle use primary text, and on hover they and "Jump to top" / "Jump to bottom" get a light background instead of a solid accent one; the session id, file and subagent chips no longer switch to accent or purple text on hover, their background darkens instead; the ★ in the session list uses primary text (★ / ☆ tell starred from unstarred by shape); "Download" in the update banner changes from a solid accent background to the page background with an accent border (the terminal theme already used an outline and is unchanged)
  - **Selected toggles get an accent inner ring**: theme, font size, language, Dashboard / Storage, session sorting, search filters, the Token Budget's window limit and the dashboard's ranges show the selected button with a light background, primary text and a 2px accent inset ring (the search filters use a 1px accent border plus a 1px inset ring). Before, selected and unselected differed only by a slight background change (about 1.1:1 on the timeline theme) or by accent text; the selected search filters were white text on a solid accent background (3.7:1 on the timeline theme). The grey background around the window limit and the dashboard ranges is gone
  - **Status badges in the dashboard's "Unresolved Sessions"**: still white text on a solid colour; on the timeline theme the colours are darkened until the white text is at least 4.5:1 ("In progress" was 2.15:1)
  - **The logo at the top left is now a vector image that follows the theme's colours**
  - ⚠️ **Only the timeline colours were adjusted**: the font sizes, buttons and selection rings are shared by all three themes, but archive and terminal keep their colours and their contrast was not adjusted. On archive, for example, an abandoned branch's text is now 3.94 / 4.20:1 (user / assistant bubbles) with the secondary text colour, against 4.99 / 5.21:1 when the whole message was faded; the gold selection ring is 2.6–2.9:1 against its surroundings
  - ⚠️ **Narrow windows still scroll sideways**: with the Token Budget's "Details" open in a conversation with many calls, the conversation area may scroll sideways when the window is not wide enough, more so in narrower windows and at larger font sizes (a known limit noted in [#134](https://github.com/tznthou/ccRewind/pull/134)). In one conversation we measured, it still scrolls at 1200px wide at "Normal" and at 1300px at "Extra large", and at 1350px it scrolls at none of the three sizes. At 800px wide (the smallest window the app allows) the dashboard's cards are wider than the window as well. Earlier versions do the same; the larger text widens the scroll, and this release does not fix it
- **Development**: new tests: every theme colour added in this release must be written out in each theme's block, and for the text and badge colours archive and terminal must equal their previous colours; on the timeline theme, the grey text, the colours above and the badges must reach 4.5:1 on the backgrounds they actually appear on; a scan of the renderer's CSS `color:` declarations and quoted TS/TSX text colours rejects colours written as hex, a colour function (rgb, hsl, hwb, lab, lch, oklab, oklch, color) or a colour name (keywords such as transparent and currentColor aside), allows `var(--color-accent)` only in the terminal theme's update banner, and fails on a token used there directly as `var(--…)` that is not on a list (JS expressions and tokens inside `color-mix()` are not followed); a CSS font size written as a px or rem number may not be under 12px (`calc()` and other units are not evaluated), and a rule scoped to one theme may not fix a font size. Development only

### Fixed

- **Each row of the session list now takes the height its content needs** ([#160](https://github.com/tznthou/ccRewind/pull/160)): rows used to be a fixed 92px. When a long message count or token count wrapped the second line onto two or three lines (more likely at larger font sizes), the content did not fit and the title was pushed above the top of its row. Each row now measures its own height
- **In Storage, "Project usage" no longer runs under "Exclude this project"** ([#160](https://github.com/tznthou/ccRewind/pull/160)): the usage column (size and session count) was a fixed 110px, so at "Extra large" a longer value ran past it to the button's edge, and with this release's larger text it would have run under the button. The column is now as wide as the longest row needs, and the bars and buttons still line up
- **In the exclusion dialog, the reason an option is unavailable is no longer faded** ([#160](https://github.com/tznthou/ccRewind/pull/160)): when a rule matches no sessions, "Delete data and stop indexing new sessions" cannot be chosen. The whole option used to fade, leaving the reason ("No sessions match right now, so there is nothing to delete.") at 2.1:1; now only the option itself fades
- **Screen readers no longer read out the "|" separator in the search filters** ([#160](https://github.com/tznthou/ccRewind/pull/160))

## [1.28.1] - 2026-10-30

### Security

- **Vite, used for development, updated from 6.4.4 to 6.4.5** ([#155](https://github.com/tznthou/ccRewind/pull/155)): fixes [GHSA-8g5g-mxqh-grgj](https://github.com/advisories/GHSA-8g5g-mxqh-grgj) (CVE-2026-118662, medium), where query parameters could bypass `server.fs.deny` on the Vite dev server and return the contents of files it should block. It can only be reached when the dev server is exposed to the network (`--host` or `server.host`), which ccRewind's development setup does not do; the packaged app does not contain Vite. Development only

### Fixed

- **Messages no longer go blank when you scroll after expanding something above the conversation** ([#159](https://github.com/tznthou/ccRewind/pull/159)): the conversation's message list draws only the messages in view, and to know which ones those are it needs to know where the list starts on the page. When a block above the list changed height (the Token Budget panel and its Details, the toolbar's file list, and so on), that start was not measured again. In a conversation longer than the window, after expanding one of these blocks and scrolling down, the list kept calculating from the old start, and messages that belonged at the top of the visible area were not drawn, leaving a blank area. This has been the case since v1.20.0, when the message list started drawing only the messages in view
  - It only shows when the shift is large enough: the list always draws a few messages beyond the visible area, and while the shift stays within them the start is still stale but nothing goes blank. For example, in one of the maintainer's conversations, expanding the Token Budget panel together with its Details moved the start of the list down by about 1,260px and left a blank area at the top while scrolling; opening the file list alone (78px) did not
  - At the end of a long conversation there is now 24px of space below the last content: the conversation area always had this bottom padding, but it did not take effect in conversations longer than the window. Scrolled to the very end, the "Jump to top" and "Jump to bottom" buttons sit 24px higher as well

### Changed

- **Dependency updates**: `@tanstack/react-virtual` 3.14.23, and for development ESLint 10.13.0 and typescript-eslint 8.72.1 ([#157](https://github.com/tznthou/ccRewind/pull/157)); globals' version range, for development, moved to ^17.13.0, the version already installed was 17.13.0 ([#151](https://github.com/tznthou/ccRewind/pull/151))
- **Development**: Node.js for CI and the release workflow ([#152](https://github.com/tznthou/ccRewind/pull/152)) and `.node-version` ([#153](https://github.com/tznthou/ccRewind/pull/153)) updated to 22.23.4; Renovate's general minor rule now comes first, so minor updates of the Electron native stack (better-sqlite3, electron-builder, electron-vite) and the TypeScript ecosystem are no longer pulled into the general minor group ([#156](https://github.com/tznthou/ccRewind/pull/156)); security update PRs are no longer merged automatically ([#158](https://github.com/tznthou/ccRewind/pull/158)). Development and build only

## [1.28.0] - 2026-10-30

⚠️ **This release requires macOS 13 or later**: Electron 44 no longer supports macOS 12. On macOS 12, stay on 1.27.3; the app's update notice does not check the operating system, so it appears on macOS 12 too. 1.27.3 has neither fix under Security below, and the Electron 41 it runs is no longer supported; the only way to get the fixes is to move to macOS 13 or later. Windows requirements are unchanged

### Security

- **Electron updated from 41.10.7 to 44.9.3** ([#150](https://github.com/tznthou/ccRewind/pull/150)): the 41 line reached end of support on 2026-08-24, with 41.10.7 as its last release, and gets no more security fixes; the 44 line is supported until 2027-03-02
  - **Fixes [GHSA-jr5w-w6x2-84p9](https://github.com/advisories/GHSA-jr5w-w6x2-84p9) (high), whose conditions ccRewind meets**: a set of eMudhra intermediate certificates was compromised, and 44.9.3 blocks them in both Chromium networking and Node.js `tls`, `https` and `fetch`. On earlier versions, someone holding a certificate issued through these intermediates and able to intercept network traffic could impersonate a TLS server. ccRewind checks api.github.com for a new version with `fetch` when it opens; on such a network, they could fake the response to that check, so that ccRewind shows a fake update notice whose "Download" button opens an address of their choosing (from 1.28.0 it only opens ccRewind's release pages; see the update notice item below)
  - The other seven Electron advisories affecting 41.10.7 **depend on conditions ccRewind does not have**: a permission handler (`setPermissionCheckHandler` / `setPermissionRequestHandler`), iframes, offscreen rendering, `beginFrameSubscription`, loaded extensions, or new windows opened by page content (`setWindowOpenHandler` denies every new window)
- **The update notice's "Download" button only opens ccRewind's release pages on GitHub** ([#150](https://github.com/tznthou/ccRewind/pull/150)): it used to open whatever address the update check's response gave, with no check at all, so anyone able to fake that response (for example through the certificate issue above) could make ccRewind open any address: another website, someone else's files on GitHub, or an address such as `file:` that is handed to another program on the computer. Now the address from the response is opened only when it is exactly that version's release page (`https://github.com/tznthou/ccRewind/releases/tag/v<version>`); anything else opens the releases page, and a response with no address still opens the latest release, as before

### Changed

- **better-sqlite3 updated from 12.11.1 to 13.0.3** ([#150](https://github.com/tznthou/ccRewind/pull/150)): no 12.x release on npm has a prebuilt binary for Electron 44. 13 uses N-API and ships its prebuilt binaries inside the package; the bundled SQLite moves from 3.53.2 to 3.53.4
  - ⚠️ The app is larger: the installed macOS (arm64) app grows from about 313 MB to about 352 MB (1.28.0 measured on a local build). Electron 44's framework is about 25 MB larger than 41's, and better-sqlite3 13 packages the prebuilt binaries for all eight platforms (about 16 MB together)
- **Development** ([#150](https://github.com/tznthou/ccRewind/pull/150)): the lower bound of `engines.node` is now 22 (better-sqlite3 13 needs it); Electron 42 and later no longer download themselves on install, so `pnpm dev` runs `install-electron` first; CI's Electron Smoke gains a step that loads better-sqlite3 in the packaged app on macOS and Windows and requires the native file to come from `prebuilds/` inside `app.asar.unpacked`; Renovate opens PRs for Electron minor and patch updates without Dependency Dashboard approval (no automerge), ahead of other updates once the schedule, the 3-day wait and the PR limits allow (`prPriority: 5`), while majors still need approval. Development only
- **Build**: after packaging for macOS, the ad-hoc signature is checked with `codesign --verify --deep --strict` ([#154](https://github.com/tznthou/ccRewind/pull/154)); a plain `--verify` does not notice modified resources inside a framework embedded in the app. Build only

## [1.27.3] - 2026-10-21

### Fixed

- **Excluding by date range uses local dates** ([#148](https://github.com/tznthou/ccRewind/pull/148)): the storage page's "exclude by date range" compared the UTC date of each session's start time, so "Delete data and stop indexing new sessions" deleted sessions outside the range whose UTC date fell inside it, and kept sessions inside the range whose UTC date fell outside — the known limitation listed in v1.27.2. Start and end dates now follow the computer's current time zone: the range starts at local midnight of the first day and runs to the end of the last day, and the preview, the deletion and later indexing all go by this, converting dates the same way. The v1.27.2 advice to choose "Keep data" until this was fixed no longer applies
  - **Existing rules are read as local dates too**: the dates a rule stores do not change; their meaning changes from UTC dates to local dates. On the first index run after upgrading:
    - Sessions deleted under the UTC comparison whose local date is actually outside the range come back into the index if their original files are still there. East of UTC, these started within as many hours after midnight on the day after the range as the offset (before 8 a.m. in Taiwan); west of UTC, within that many hours before midnight on the day before the range starts. For a resumed conversation, the content may come back under the resumed session rather than the original one; if the original file is gone, the content can only come back when the resumed session's file still holds a copy and that session is re-indexed, and without a copy it cannot be recovered
    - Sessions inside the range that the UTC comparison did not delete stay and keep updating; upgrading does not delete them. East of UTC, these started within as many hours after midnight on the range's first day as the offset; west of UTC, within that many hours before midnight on its last day. To delete them, create a "Delete data" rule with the same range again; its preview shows how many there are. Once the new rule exists, the old one can stay or be removed
    - "Keep data" rules: sessions present when the rule was created stay kept as before; new sessions the UTC comparison blocked whose local date is actually outside the range are indexed on the next run; sessions whose local date is inside the range, which the UTC comparison did not block and which entered the index after the rule was created, stay and keep updating
  - **Indexing keeps sessions a rule covered but did not delete up to date**: the indexer checks the rules once more before writing, and used to block sessions already in the index that matched a rule, leaving their content stale, re-parsing them on every index run, and possibly marking their subagents archived. Now a fully indexed session whose copy in the index was already inside the rule's range keeps updating; the "inside the range, not deleted before" sessions above are in exactly this state, and changing time zones can put others there too. Sessions not in the index at that moment (including one deleted while indexing is running), sessions not fully indexed yet, and sessions whose newly parsed content brings them into the range or moves their start earlier (for example a resumed conversation that brings back the content of the original session after that one was deleted) are still blocked
  - ⚠️ "Local" means the computer's current time zone; a rule does not record the time zone it was created in. After changing time zones, the sessions a rule covers change with it: deleted sessions whose original files are still there and that now fall outside the range come back on the next index run, and new sessions a "Keep data" rule blocked that now fall outside the range are indexed then too. These sessions then stay in the index and keep updating, also after changing back to the original time zone: they are not deleted or blocked again. To delete them, create a delete rule with the same range again. Sessions already in the index are not deleted because of a time zone change
  - ⚠️ After excluding by date range with "Delete data", if a deleted session had been resumed and the resumed session is still in the index, re-indexing it can bring back the deleted content (when no other session still holds that content), which moves its start earlier and into the range, and the write is blocked: in ccRewind it stays as it was when last indexed, its new messages do not appear, it is re-parsed on every index run, and its subagents may be marked archived. Earlier versions behave the same; this release does not change it
  - ⚠️ The preview still shows only totals (sessions, messages, size), not a list of the sessions
- **The sidebar search's 7 / 30 / 90-day filter uses local dates** ([#148](https://github.com/tznthou/ccRewind/pull/148)): it used to compare UTC dates, so a session whose local date differs from its UTC date counted as the previous or the next day. It now starts at local midnight N days ago, covering N+1 calendar days including today; how many days it covers has not changed (the dashboard's 7D is 7 calendar days, so the two differ)
- **The date-range exclusion form no longer treats an incomplete or invalid date as empty** ([#148](https://github.com/tznthou/ccRewind/pull/148)): when a date field was only partly filled in (its value was empty) or its value did not match YYYY-MM-DD (such as a year longer than four digits), the form treated that end as not set: if another date or a project remained, the range quietly widened, and the preview and any deletion the user then performed used the wider range; with nothing else set, it could not be submitted. Now a date that is incomplete or does not exist shows "A date is incomplete or does not exist" and the exclude button is disabled; for a date typed into an empty field and left unfinished, the hint appears once the field loses focus, and clicking the exclude button while such a date is in the field does not run the exclusion
- **The storage page's "Time range" card shows local dates** ([#148](https://github.com/tznthou/ccRewind/pull/148)): it took the date portion of the timestamp as it was. For UTC timestamps, east of UTC a moment within as many hours after midnight as the offset showed as the previous day, and west of UTC a moment within that many hours before midnight showed as the next day

### Changed

- **Dependency updates**: Electron 41.10.7, React and React DOM 19.3.1, `@tanstack/react-virtual` 3.14.20, and for development ESLint 10.12.0, vite 6.4.4 and globals 17.13.0 ([#132](https://github.com/tznthou/ccRewind/pull/132)); vitest and `@vitest/coverage-v8` 4.1.12 ([#144](https://github.com/tznthou/ccRewind/pull/144)); typescript-eslint's version range moved to ^8.71.2, the version already installed ([#143](https://github.com/tznthou/ccRewind/pull/143))
- **Development**: pnpm no longer resolves versions published less than 3 days ago (`minimumReleaseAge`, [#146](https://github.com/tznthou/ccRewind/pull/146)); Renovate's lock file maintenance now merges automatically, and Electron, better-sqlite3, electron-builder and electron-vite are pinned to exact versions that only move through manually approved group updates ([#147](https://github.com/tznthou/ccRewind/pull/147)); typescript-eslint patches join the automatically merged group ([#145](https://github.com/tznthou/ccRewind/pull/145)). Development only
- **Development**: local-date conversion lives in `src/shared/localDate.ts`, shared by main and renderer; the sidebar search's date calculation moved to `searchOptions.ts` and the date-range form's rule to `dateRangeRule.ts`, both tested in node. The SQL for exclusion rules and search does not use SQLite's `'localtime'`; the start and end instants are computed in JavaScript. In tests SQLite and JavaScript share one time zone, so behaviour tests cannot tell the two approaches apart, and `tests/dateFilterTimeZoneSource.test.ts` checks the source instead. Seven existing exclusion-rule tests whose expectations were written in UTC now run pinned to UTC, and the one that tested the UTC behaviour itself was rewritten for local dates ([#148](https://github.com/tznthou/ccRewind/pull/148))

## [1.27.2] - 2026-10-18

### Fixed

- **The dashboard uses local time** ([#142](https://github.com/tznthou/ccRewind/pull/142)): sessions' start times are stored in UTC, and the dashboard used them as they were to group hours and dates — the known limitation v1.27.1 said would be fixed in the next release. Hours, dates and ranges now follow the computer's current time zone, matching the times shown in the conversation view and in related sessions
  - **Work patterns heatmap**: hours are local. They used to be UTC hours, off from local time by your time zone's offset (8 hours earlier in Taiwan)
  - **Dates in the usage and efficiency trends**: days change at local midnight. They used to change at UTC midnight, so sessions started during part of the day were counted on the previous or the next day (in Taiwan, sessions started before 8 a.m. went to the previous day)
  - **7D / 30D / 90D start at local midnight, and 7D means 7 calendar days**: a range is today plus the N−1 days before it, from local midnight. It used to start at UTC midnight N days back, so 7D covered today plus the 7 days before it, 8 calendar days in all, and 30D and 90D each had an extra day
  - **Project health's trend arrow compares the same stretch a week earlier**: "recent" is the last 7 local days, including today so far; "previous" runs from local midnight 13 days ago to the same time of day 7 days ago. Each is six whole days plus one more day from midnight up to that time; around a daylight-saving change, the end point and the lengths can be off by an hour. Recent used to be 8 calendar days against 7 previous days, which tilted the arrow upward. The number beside the arrow is still the recent count
  - **What changes after upgrading**: the heatmap moves to local hours (8 hours later in Taiwan); some sessions move to the previous or the next day; 7D / 30D / 90D start later, so sessions and tokens from the stretch they no longer cover drop out; project health arrows may point a different way. This release does not change the database
  - ⚠️ Past sessions are shown in your current time zone: ccRewind only has each session's time in UTC, not the time zone you were in, so after travelling or changing time zones, earlier sessions are also grouped by hour and date in the computer's current time zone
  - ⚠️ The sidebar search's 7 / 30 / 90-day filter and the storage page's "exclude by date range" still compare UTC dates; this release does not change them. A session whose local date differs from its UTC date counts as the previous or the next day there: east of UTC, one started within as many hours after midnight as the offset (before 8 a.m. in Taiwan); west of UTC, one started within that many hours before midnight
  - ⚠️ Excluding by date range with "Delete data and stop indexing new sessions" deletes the sessions whose UTC date is in the range: sessions outside the range whose UTC date falls inside it are deleted, and sessions inside it whose UTC date falls outside are kept (in Taiwan, sessions started before 8 a.m. on the day after the range are deleted, and those started before 8 a.m. on its first day are kept). A deleted session whose original file is gone cannot be recovered; until this is fixed, choose "Keep data, stop indexing new sessions" when excluding by date range

### Changed

- **Development**: the dashboard queries take an optional `now`, which tests use to pin the current time, because SQLite's `'now'` reads the OS clock and a test's fake timers cannot reach it; the app itself does not pass it and uses the current time. Tests switch the time zone per test with `tests/fixtures/timeZone.ts`, which fails the test unless both SQLite and JavaScript followed. Three existing dashboard test groups whose expectations were written in UTC now run pinned to UTC ([#142](https://github.com/tznthou/ccRewind/pull/142))

## [1.27.1] - 2026-10-17

### Fixed

- **The dashboard and related sessions now include sessions whose original files are gone** ([#140](https://github.com/tznthou/ccRewind/pull/140)): Claude Code deletes conversation files older than 30 days by default. ccRewind marks a session whose file is gone as "Archived"; its content stays in the index and the sidebar still lists it. Every dashboard card, and the related sessions at the bottom of a conversation, used to skip archived sessions, so with the default setting they only reflected about the last month: 191 of the 1,889 main sessions in the maintainer's index. They are all counted now
  - **Session counts no longer count a subagent as a session**: the usage trend, project health and the order of the project dropdown used to count subagents as sessions (in the maintainer's index, 317 of the 508 sessions in the usage trend's 30 days were subagents). They now count main sessions only. The usage trend's tokens still add what subagents used, because a main session's totals do not include its subagents; the efficiency trend counts main sessions only, as before
  - **"All" on the usage trend only covered yesterday and today**: the number of days was limited to 1–365, so the 0 that "All" sends became 1, and the query counted from yesterday's UTC midnight. Now 0 means all time, and the five range-based statistics share one rule
  - **Tool usage, tags and work patterns follow the range**: these three cards always said "in the selected range" but never looked at it. They now take 7D / 30D / 90D / All like the usage and efficiency trends. Unresolved sessions and project health still cover all time, and their subtitles now say so
  - **The project dropdown shows project names**: with every project listed, the dropdown grew as wide as the longest project path, and a long enough path wrapped the "Dashboard" title and the "All" button. Options used to be full paths; they now show the shortest tail no other project shares, which is usually the last segment, extended where names collide (27 of the maintainer's 133 projects share a last segment), and the full path is in the `title` of the dropdown and of each option. The dropdown is at most 320px wide
  - **What changes after upgrading** (figures in parentheses are from the maintainer's index): "All" really shows everything for the first time (1,885 sessions over 228 days); projects whose sessions are all archived appear in the project dropdown too (26 → 133 projects); tokens per record now cover all-time main sessions; the 30-day session count and project health's trend arrows no longer count subagents and now include archived main sessions (30 days: 508 → 193). These are corrections; no data went missing
  - ⚠️ Archived sessions stay as they were when last read: their original files are gone, so they cannot be re-indexed when a later version changes the rules. If you started using ccRewind with v1.12.0 (May 2026) or later, neither of the two cases below applies to you:
    - **Sessions indexed before v1.7.2 whose files were cleaned up before re-indexing** were never deduplicated by requestId: where one response was split into several rows, each row carried the same input and cache usage and was counted again, so they store more tokens than were used, and any dashboard token figure that counts them is too high, such as the usage trend on their dates. Where a stretch of rows appears again later in the same session, the Token Budget panel, which only merges adjacent repeated rows, cannot remove the repetition, and the excess is larger. From v1.7.2, indexing keeps the usage of only the last row of each requestId, so a response that has a requestId counts once however many rows it was split into and however often it reappears. These totals have not been recalculated in this release. For example, in the maintainer's index ("real" here is an estimate: the Token Budget panel's collapsing rule, plus dropping rows with the same time, content and usage; the original files are gone, so the true usage cannot be confirmed): 46 sessions from March 1–11, 2026; 45 of them together are about 1.65 times the real amount; the one on March 7 also has whole stretches written more than once (cause not yet known; the only such session in that index) and stores about 710M tokens against about 100M real (the "about 1.65 times" in v1.26.0 does not hold for it); with "All", March 7 shows a spike of about 730M (about 120M real), the other 10 days are about 1.1–2.2 times, and the 46 sessions together overstate main-session tokens by about 2.3%; all of them are from March, so 7D / 30D / 90D are not affected
    - **Sessions indexed before v1.12.0 whose files were cleaned up before re-indexing** were judged by the older wrap-up rules and more often have no wrap-up verdict, which affects unresolved sessions and project health. For example, in the maintainer's index: 237 sessions from March to early April 2026, 60.3% of them without a verdict (current unarchived sessions: 15.2%); measured effect: none of them is in the top 20 unresolved sessions, and the top 10 projects in project health differ by an estimated 5 sessions
  - ⚠️ When a session's intent text starts with a tag, related-session recommendations show the tag as is. There are two sources: system tags that v1.7.3 and later remove (such as `<local-command-caveat>`) are still in sessions indexed before v1.7.3 whose files were cleaned up before re-indexing, and from this release those sessions are among the candidates for related-session recommendations; and some tags are not removed by the current version either, such as the `<pasted_content>` that Claude Code wraps around pasted content. In the maintainer's index, 48 main sessions have an intent or title starting with a tag, 31 of them the first kind; the 4 starting with `<pasted_content>` are all from September
  - ⚠️ The dashboard's hours and dates are in UTC (this predates this release): the work patterns heatmap shows UTC hours, off from local time by your time zone's offset (8 hours earlier in Taiwan), and daily bars change day at UTC midnight. Planned to be fixed in the next release
  - ⚠️ On a day when only subagents ran, the usage trend shows 0 sessions with more than 0 tokens
- **The heat bar beside messages in the conversation view no longer marks the wrong message as hottest** ([#138](https://github.com/tznthou/ccRewind/pull/138)): v1.26.0 noted this had not been changed yet. A row whose usage was all zero (a `<synthetic>` reply) was used as the baseline, so the next real reply counted its whole context as growth and took the session's hottest marker. These rows are now skipped, as the Token Budget panel already does. In the maintainer's index this put the hottest marker on the wrong message in 78 main sessions and 10 subagents
- **`<html lang>` follows the UI language** ([#138](https://github.com/tznthou/ccRewind/pull/138)): it was always `zh-TW`, so screen readers read the English UI with a Chinese voice
- **The danger button on the storage page** ([#138](https://github.com/tznthou/ccRewind/pull/138)): it referenced an undefined `--color-danger` and now uses the theme's `--color-error`; its hover text uses the background colour (white on the terminal theme's light red was 2.77:1)
- **Chart tooltips are readable** ([#139](https://github.com/tznthou/ccRewind/pull/139)): recharts coloured each tooltip item with its series colour by default, and the Token Budget pie's light cyan was 1.28:1 on the archive theme and 1.40:1 on timeline. The four components that use the default tooltip now draw item text in the theme's text colour. With colour no longer telling series apart, the distribution pie's tooltip names the tool or tag again, and the usage trend gets a legend
- **A darker error colour on the timeline theme** ([#139](https://github.com/tznthou/ccRewind/pull/139)): `--color-error` goes from `#dc3545` to `#c82333`, the same hue darker, from 4.07–4.37:1 to 5.04–5.41:1 on the page, sidebar and error-screen surfaces; the storage page's danger button goes from 4.37:1 to 5.41:1

### Changed

- **Development**: ESLint no longer scans the untracked `.claude/` and `.draft/` ([#138](https://github.com/tznthou/ccRewind/pull/138)). If you have these folders locally, `pnpm lint` used to scan the files in them too (93 errors in the maintainer's local tooling). Development only; nothing in the app changes

## [1.27.0] - 2026-10-17

### Changed

- **The Token Budget panel now tells the session's story along a timeline** ([#134](https://github.com/tznthou/ccRewind/pull/134)): the panel used to open with a few totals, two charts and a list of insights. It now reads top to bottom as what happened in the conversation:
  - **One sentence** with how long it ran, how many calls, how far the context grew, whether it was compacted, whether the cache broke and how much was rewritten, with the key numbers in bold. Below it, five number cards: Duration, Calls, Longest context, Compactions and Cache breaks. Duration runs from the first to the last call and includes time away (the sidebar leads with active time, which leaves idle gaps out). A session that never read or wrote the cache says it didn't use prompt caching, instead of saying the cache never broke
  - **"Conversation length (by call)" chart**: calls along the bottom, every compaction marked, and the 5 cache breaks that rewrote the most marked by cause, with a plain-language legend below. Resting the mouse on a call lists everything that happened at it, including events not drawn as markers. The limit line switches between None, 200K and 1M: it defaults to 1M when some call went past 200K, and to none otherwise; switching moves only the reference line, never the sentence or the cards
  - **"What happened"**: every compaction and cache break in time order, summarised by kind above 6 events, with a button to list them all. A compaction after the last call also counts; it comes last, marked as having no measurable before and after
  - **"Where to save"**: only what actually happened in this session (away for an hour or more, a model switch, breaks with no known cause), each with this session's numbers. When the session didn't use prompt caching, it says none of these cache suggestions apply
  - The totals, the token breakdown pie and the output intensity bar moved into a collapsed "Details" section
  - Opening the panel on one of the maintainer's sessions with 4,084 calls went from 323 ms to 186 ms (median of five)
  - ⚠️ In a long session with more calls than the chart is wide in pixels, the mouse can rest on only some of the calls, and pointing at a marker can show the call next to it; every event is still in the list below the chart. Of the 1,801 sessions in the maintainer's index, 5 have more than 450 calls
  - ⚠️ Reading a call over 200K as proof of a 1M window assumes that a window is either 200K or 1M, and the code does not look at the model: a model with a window in between would read as 1M once one of its calls passed 200K. In the maintainer's index, all 65,892 calls over 200K are Claude models
- **The panel's event icons are SVG instead of emoji** ([#135](https://github.com/tznthou/ccRewind/pull/135)): the four kinds of event (compaction, away too long, model switch, unknown cause) were marked with emoji, which ignore the theme and look different on every platform. They are now line icons drawn the same way as the theme switcher's, in the theme's text colour; the kind's colour stays on the list's left bar and the chart's dot. A cache break with no known cause is now a circled question mark, because it is informational rather than a warning. Icons in the lists and the legend grow with the font size setting
- **Development dependency updates**: typescript-eslint 8.71.2 ([#130](https://github.com/tznthou/ccRewind/pull/130)), and the `.node-version` file used for local development set to Node.js 22.23.3 ([#131](https://github.com/tznthou/ccRewind/pull/131)), matching CI and the release builds. Both are used only for development, testing and building, and neither is packaged into the app

### Removed

- **Four insights, and guessing the window size from the model name** ([#134](https://github.com/tznthou/ccRewind/pull/134)): the context spike, output hotspot, growth trend and context limit insights are gone. Measured on the maintainer's index (1,801 main sessions with token data): the output hotspot appeared in 81.5% of sessions with three or more calls and repeated the output intensity bar, and "growth slowed" was presented as the cache working better, which it does not measure. The window size is now read only from evidence, a call over 200K for a 1M window. The same model in the same month had sessions that went past 200K and sessions compacted at 170K, so the name says nothing about the window

### Fixed

- **"The cache only lasts 5 minutes" now says "by default"** ([#135](https://github.com/tznthou/ccRewind/pull/135)): a cache break with no known cause, 5 minutes or more after the previous call, came with the note "with an API key or over your plan's usage, the cache only lasts 5 minutes". Five minutes is the default there; Claude Code's `promptCacheTtl` setting or `CLAUDE_CODE_PROMPT_CACHE_TTL` environment variable can raise it to an hour

## [1.26.1] - 2026-10-15

### Fixed

- **Request records added in Claude Code 2.1.300 are no longer treated as conversation** ([#133](https://github.com/tznthou/ccRewind/pull/133)): since 2.1.300, Claude Code writes three record types into transcripts so that an API request can be reproduced: `api-request-blob` (a copy of a message as it was sent), `api-request` (the parameters of each request) and `api-request-shape` (the system prompt and tool definitions sent with each request). ccRewind indexed all three as messages. Blobs carry the message content, so messages, thinking and tool calls were duplicated in the chat view, search returned the copies, and per-session tool-use and file-operation counts were inflated. The parser now skips all three. Shapes are not kept either: nothing in the UI shows them, and in the maintainer's four main sessions one record is 85–94 KB, about 90% of it tool definitions, which were identical in three of the four sessions
  - **The first launch after upgrading removes the records already indexed** (database migration v28): rows of the three types are deleted and other message rows are left alone; message counts of the affected sessions and subagents are recalculated, and their indexing timestamps are cleared so that the next index run processes them again: once a main session is reindexed successfully, its summary, tool statistics and file list are recomputed, and a subagent gets its messages rebuilt. Only databases that indexed Claude Code 2.1.300 or later transcripts with 1.26.0 or earlier have such rows
  - ⚠️ **Deleted rows cannot be restored in ccRewind**: from 1.26.1 on, these records are no longer indexed. What gets deleted is the copies of sent messages, the request parameters, and the system prompt and tool definitions sent with each request. To keep them, quit ccRewind and back up `~/.ccrewind/index.db` before opening 1.26.1 for the first time
  - **The first launch takes a little longer**: v28 scans the whole message table to find these rows. On the maintainer's index of about 1.6 GB (no rows to delete, file already in the system cache), opening the database took about 1.6 seconds, and later launches are unaffected. If sessions are affected, rebuilding them adds to that. To reclaim the space freed by the deletion, use **Compact database** on the Storage page
  - ⚠️ Sessions whose transcript was already deleted by Claude Code's automatic cleanup cannot be rebuilt: their copies are deleted and their message counts corrected, but their summaries, tool statistics and file lists are not recomputed, so existing duplicates may remain
- **Reindexing a session no longer detaches its subagents** ([#133](https://github.com/tznthou/ccRewind/pull/133)): reindexing deletes a session's row and writes it back, and the database's foreign keys deleted the subagent records under it at the same time. Subagents whose transcript was still on disk were added back in the same index run; a subagent whose transcript had already been cleaned up was not linked back to the session and appeared in the session list as a session of its own. Any reindex could hit this, and the migration above rebuilds the affected sessions on purpose, so it is fixed here as well: reindexing now keeps those subagent records, and the ones whose transcript is gone are archived under the same rules as any other missing subagent. The maintainer's index has no detached subagents (0 of 2,090); this release adds no step that repairs subagents earlier versions already detached

## [1.26.0] - 2026-10-01

### Added

- **Token Budget insights now point out compactions and prompt cache breaks** ([#128](https://github.com/tznthou/ccRewind/pull/128)): the panel never said that a conversation had been compacted, or which call lost the cache and had to write the whole conversation into it again. Two new kinds of insight:
  - **Compactions**: how many times the conversation was compacted, and for the most recent one, at which call it happened and how far the context dropped. The count is of gaps between two calls that contain a compaction, so a summary carried over from a previous conversation at the start of the session does not count. Rows carrying the compaction flag are recognised by it; older rows without the flag are recognised by the fixed opening line of the summary in a user message (not a tool result)
  - **Cache breaks**: a call counts as a break when it read less than half of the previous prompt from the cache even though the prompt did not shrink (it is still at least 80% of the previous one), provided the previous call used the cache, this call wrote to it, and the call is not the first one after a compaction. Breaks are split into model switch, idle expiry (60 minutes or more since the previous call) and unknown cause, and the three largest idle expiries by rewritten size are also listed on their own. "Rewritten" counts only the part of the previous prompt that the call did not read, so a large paste on your return is not blamed on the break. How long the cache lasts depends on how you are billed — an hour within a subscription plan's usage, five minutes with an API key or beyond the plan's usage — so when a break of unknown cause comes 5 minutes or more after the previous call, the insight says so instead of guessing a cause

  The panel shows the first three insights by default. These two kinds, things that happened in the conversation, now rank ahead of observations such as context spikes, output hotspots and growth trends, so a run of spikes no longer pushes a long session's compaction behind "Show more"

### Removed

- **The two cache hit rate verdicts** ([#128](https://github.com/tznthou/ccRewind/pull/128)): "prompt caching working well" above 70%, and "Cache hit rate only N%" below 30%. The hit rate follows conversation length and cannot tell whether anything went wrong with the cache: in the maintainer's index, 93.3% of 1,707 sessions were rated as working well, including sessions whose whole prompt had been rewritten, and 27 of the 28 rated low had only one or two calls. The summary card still shows the hit rate

### Fixed

- **Several numbers in the Token Budget panel were wrong** ([#128](https://github.com/tznthou/ccRewind/pull/128)):
  - Rows without usage (`<synthetic>`, and chunks from providers that report no usage) no longer count as calls. They put `<synthetic>` in the model list, dropped the chart to zero and made the next call look like a context spike
  - Calls are numbered in order everywhere (chart axis and tooltip, heat bar, insights) instead of by JSONL sequence, which had a 218-call session talking about "Turn 3332"
  - A context spike is now attributed to the tools of the previous response: a call's input is sent before its own tools run, so those tools cannot be why it grew. When a response is split across several rows, its tools are collected from all of them, not just the last
  - A drop caused by compaction is no longer read as slowing growth (one session showed "Context growth slowed in second half (-0.2x)")
  - **Duplicate rows in old sessions are now collapsed when read**: Claude Code writes one row per content block of a response, each carrying the same usage. Indexing has deduplicated these by requestId since v1.7.2, but sessions indexed before then whose source files Claude Code's 30-day cleanup removed before they could be re-indexed still hold the duplicates. The maintainer's index has 47 such sessions, showing about 1.65 times the usage they really had. Adjacent rows with identical input, cache read and cache creation, and with some cache use (read plus creation above zero), are now collapsed into one call when the stats are read; the database is not modified and there is no migration
    - ⚠️ The collapse is a rule, not a proof: the database does not store requestId, and resending a message of the same token length after a rewind also produces two adjacent real calls with identical usage. So it only applies to sessions with no sign of index-time deduplication — no `parent_uuid` (every session indexed since v1.18.0 has one) and no rows with NULL usage (deduplication blanks the usage of a response's earlier rows). In the maintainer's index, 92 sessions qualify and none still has its source file; all the duplicates are in 47 of them, and no duplicate pair has a new user message between its two rows
    - ⚠️ Only the Token Budget panel collapses them: the session list's token counts and sorting, and the dashboard's statistics, use per-session totals, which for those 47 sessions still include the duplicates (about 1.7% of all input in the maintainer's index)
  - ⚠️ The token heat bar beside messages in the conversation view has not been changed yet: the message after a row without usage, such as `<synthetic>`, can still be marked as expensive

### Security

- **Electron updated to 41.10.6** ([#127](https://github.com/tznthou/ccRewind/pull/127)): patches five advisories — [CVE-2026-102676](https://nvd.nist.gov/vuln/detail/CVE-2026-102676) (CVSS 8.3: `<webview>` can enable Node.js integration in Web Workers despite the embedder's restrictions), [CVE-2026-102673](https://nvd.nist.gov/vuln/detail/CVE-2026-102673) (8.2: popups opened through a link from a sandboxed iframe do not inherit the iframe's sandbox restrictions), [CVE-2026-102674](https://nvd.nist.gov/vuln/detail/CVE-2026-102674) (8.2: windows opened from a sandboxed top-level document do not inherit its sandbox restrictions), [CVE-2026-102675](https://nvd.nist.gov/vuln/detail/CVE-2026-102675) (7.4: file and HTTP protocol handlers allow cross-origin reads without `corsEnabled`) and [CVE-2026-102672](https://nvd.nist.gov/vuln/detail/CVE-2026-102672) (6.7: a local race condition in Squirrel.Mac update installation on macOS). **This application meets none of their conditions**: it embeds no iframe or webview, its window runs with `sandbox: true`, `setWindowOpenHandler` denies every new window (`src/main/index.ts:36`), it registers no custom protocol, and it does not use auto-updates. The update ships anyway, for the same reason as last time: "not affected" describes the code as it stands today, not a guarantee that holds forever

### Changed

- **Development and CI dependency updates**: typescript-eslint 8.71.0 ([#126](https://github.com/tznthou/ccRewind/pull/126)), and Node.js 22.23.3 for CI and release builds ([#125](https://github.com/tznthou/ccRewind/pull/125)). Both are used only for development, testing and building, and neither is packaged into the app

## [1.25.0] - 2026-09-25

### Added

- **Jump-to-top and jump-to-bottom buttons in the conversation view** ([#122](https://github.com/tznthou/ccRewind/pull/122)): previously there were no dedicated jump-to-top or jump-to-bottom buttons. Two buttons in the bottom-right corner of the conversation now jump to the very top, or to the very end (below the related-sessions panel when one is shown); one click reaches the end even while message heights are still being measured (tested on one of the maintainer's sessions, with 1,257 displayed messages). The buttons stay hidden so they do not cover what you are reading: they appear when you scroll or move the mouse over the conversation and fade out after 2 seconds of inactivity, and they stay visible while the pointer rests on one or while one has keyboard focus

## [1.24.0] - 2026-09-25

### Changed

- **Image and PDF blocks and thinking signatures are now stored with markers in place of their payloads, and upgrading does the same for existing data** ([#119](https://github.com/tznthou/ccRewind/pull/119)): the app never renders this data as images or PDFs and never shows signatures, yet it took up a large share of the index. The previous version stripped only images at the top level of a message; images inside tool results, PDFs and thinking signatures were stored in full, and older indexes may still hold top-level image data as well (the maintainer's had 286 such images, all in sessions started between March and May 2026). In the maintainer's own 1,894 MB index, signatures and base64 together took 577 MB — 47% of all stored message content (1,218 MB). Image and PDF blocks at the top level of a message and inside tool result content now keep their other fields (type, media type and so on), and only their base64 data is replaced by `[base64-stripped]`; thinking text stays as it was, a non-empty signature becomes `[signature-stripped]` (an empty one stays empty), and thinking the API omitted is still labelled as omitted. The stripping leaves tool call arguments, and blocks the parser does not recognise, alone; during the upgrade, rows that cannot be parsed as JSON or re-serialized are kept unchanged, and a failed database write rolls the whole upgrade back so it can retry on the next launch (on the maintainer's index, no base64 data or signatures were left afterwards)
  - ⚠️ **Replaced data cannot be restored from the markers**: for sessions whose original JSONL is gone, the index may be the only copy you have. If you want to keep those images, copy `~/.ccrewind/index.db` somewhere safe, with the app closed, before upgrading
  - **The first launch after upgrading waits for this processing**: it runs before the window appears, and how long it takes depends on the data and the machine — about 8 seconds of processing on the maintainer's 1.9 GB index. Once it has succeeded, it does not run again
  - **Upgrading does not shrink the database file by itself**: to reclaim the space, press "Compact database" on the Storage page; after compacting, the maintainer's index went from 1,894 MB to 1,274 MB

### Fixed

- **Base64 images inside tool results now show a marker instead of a long run of base64 text** ([#119](https://github.com/tznthou/ccRewind/pull/119)): the previous version did not strip image blocks inside tool result content (for example from reading an image file or from MCP screenshots), so expanding a tool output containing such an image showed the entire base64 string. Their base64 data now gets the same marker as top-level images

## [1.23.0] - 2026-09-25

### Added

- **Exclusion rules can now keep existing data and only stop indexing new sessions** ([#117](https://github.com/tznthou/ccRewind/pull/117)): an exclusion rule used to do two things at once — delete the matching sessions and block them from being indexed again — with no alternative. "Stop indexing this project from now on, but keep what is already indexed" was impossible: confirming always deleted. The confirm dialog now asks what to do with existing data:
  - **Keep data, stop indexing new sessions** (the default): sessions already in the index when the rule is created are kept and keep updating (a conversation that continues, or a re-index, works as before); sessions that appear later are no longer indexed. Removing the rule lifts its block — sessions it blocked are picked up on the next index run as long as their original JSONL still exists and no other rule excludes them
  - **Delete data and stop indexing new sessions**: the previous behaviour. The impact ratio, the red warning above 50% and the "I understand this is irreversible" checkbox now appear only for this option

  A keep-data rule records which sessions were in the index when it was created, and only sessions outside that list are affected by it — this is recorded at creation, not inferred afterwards, so when a deletion elsewhere triggers a kept session to be re-indexed, it is not wrongly blocked. The rules list shows which kind each rule is; removing a "Data deleted" rule first explains that deleted sessions only come back if their original JSONL is still on disk. The main process requires an explicit mode when applying a rule; a missing or unknown value is rejected instead of defaulting to delete. ⚠️ **Rules created before this upgrade are all marked "Data deleted"**: until now the only way to create a rule was to delete, so this is a fact, not a guess

### Changed

- **A date-range exclusion can be created even when no sessions match** ([#117](https://github.com/tznthou/ccRewind/pull/117)): the button used to be disabled in that case. It can now be submitted, and the dialog offers only "Keep data" — useful for blocking, ahead of time, sessions whose dates fall in a range and that appear later. The form's live preview now says "matches" instead of "will delete", since whether to delete is chosen in the dialog
- **Dependency update**: `@tanstack/react-virtual` to 3.14.13 ([#116](https://github.com/tznthou/ccRewind/pull/116))

## [1.22.1] - 2026-09-19

A maintenance release. No new features — the changes are dependency updates and one fix to the release process.

### Security

- **Vitest upgraded to 4.1.11** ([#115](https://github.com/tznthou/ccRewind/pull/115)): patches [CVE-2026-84373](https://github.com/advisories/GHSA-82fw-gwwq-j7x9) (CVSS 5.9), where `@vitest/mocker`'s redirect mock never validated paths against Vite's file-serving allowlist, letting anyone who can reach the dev server's unprotected HMR WebSocket read files outside the project root. The affected range is `>= 2.1.0 < 4.1.11`; this project had been on 3.2.7. ⚠️ **This is a development dependency and does not affect an installed application** — vitest is never bundled, so this matters only to people building from source or running the tests. `@vitest/coverage-v8` had to move in lockstep: its peer is an exact version rather than a range, so bumping vitest alone breaks `pnpm test:coverage`, and since CI does not run coverage, that mismatch is invisible there

### Fixed

- **Release notes are now generated from the CHANGELOG instead of a fixed template** ([#105](https://github.com/tznthou/ccRewind/pull/105)): every release previously shipped the same boilerplate, unrelated to what that version actually changed. The fix landed in main after v1.22.0 was tagged, **so v1.22.1 is the first release where it takes effect** — and generating the notes for real is what surfaced a missing blank line in the generator, which let the closing link be absorbed into the last list item as a lazy continuation rather than standing as its own paragraph; fixed here ([#115](https://github.com/tznthou/ccRewind/pull/115))

### Changed

- **Dependency updates**: React and React DOM to 19.3.0, `@tanstack/react-virtual` to 3.14.12, plus routine updates to eslint and type definitions ([#106](https://github.com/tznthou/ccRewind/pull/106), [#107](https://github.com/tznthou/ccRewind/pull/107), [#108](https://github.com/tznthou/ccRewind/pull/108), [#109](https://github.com/tznthou/ccRewind/pull/109), [#112](https://github.com/tznthou/ccRewind/pull/112), [#113](https://github.com/tznthou/ccRewind/pull/113), [#114](https://github.com/tznthou/ccRewind/pull/114)). The behavioural changes in React 19.3.0 concern transition scheduling and form reset events; this project uses none of those APIs, so the interface behaves exactly as before
- **Renovate config: the vitest family is now grouped** ([#111](https://github.com/tznthou/ccRewind/pull/111)): `@vitest/coverage-v8` pins its peer to an exact version, so letting the versions drift apart breaks the local coverage command while CI notices nothing — they now move together

## [1.22.0] - 2026-08-14

### Added

- **The session list now marks conversations that used remote control, and links to claude.ai where an id is available** ([#103](https://github.com/tznthou/ccRewind/pull/103)): the `has_remote_control` column landed in v1.19.0 and v1.21.3 backfilled it for older data, but the interface had never read it — the data was there, the outlet was not. Sessions are now marked in the list, and those carrying a bridge session id render as links that open the corresponding claude.ai session URL in the system browser. ⚠️ **The marker means only "this session used remote control at some point" — it does not imply a link is available.** Most older sessions have none; the reason is in the Fixed entry below. The link deliberately stays out of the tab order: this list uses the `aria-activedescendant` keyboard model, where a focusable element inside an option disables arrow-key navigation, so pressing `O` with the list focused opens the currently selected session instead.

### Fixed

- **The parser now captures the bridge session id, so remote-control conversations can link back to claude.ai**: the field had never been parsed, leaving every existing database row empty prior to migration v25. This differs from the remote control backfill in v1.21.3 — there the evidence had never left the database, here the only source is the original JSONL, recoverable only by re-indexing, which reaches only sessions whose source file still exists. Measured on this machine's index, of 143 sessions marked as having used remote control, just 4 could still recover an id. ⚠️ **That ratio describes existing historical data, not what happens from here on**: Claude Code clears conversation records after 30 days by default, and sessions past that window have no recovery path — but from this release onward, new sessions capture the id as they are indexed. The actual ratio varies per user with their retention settings and how long they have been using the tool
- **Session tags were squeezed down to an unreadable sliver**: list rows are fixed-height flex containers, and when the metadata line wraps to two lines the content no longer fits — measured at `font-scale` 1.25, three lines need 91px against the 80px the container allowed. In that layout, running out of room does not present as overflow — child items are compressed instead, so measuring scroll height reveals nothing. Row height is now 92px, and the tag line no longer shrinks

### Changed

- **Three CDP tools added for verifying the interface during development** (`scripts/cdp-client.mjs`, `cdp-eval.mjs`, `cdp-screenshot.mjs`): they query the real DOM of a running window and capture screenshots. Development-only; none reach the shipped runtime (the build packages `out/` alone). Writes carry two hard guards — refusing to write under `~/.claude/`, and refusing via `O_EXCL` to overwrite any existing file; connections default to accepting only targets served by the local dev server, overridable with `CDP_EXPECT_URL`

## [1.21.3] - 2026-08-14

### Security

- **Electron updated to 41.10.3** ([#97](https://github.com/tznthou/ccRewind/pull/97)): patches [CVE-2026-70608](https://nvd.nist.gov/vuln/detail/CVE-2026-70608) (CVSS 7.2), where a sandboxed iframe could open a new window through the OpenURL navigation path even without the `allow-popups` keyword. **This application does not reach that path** — it embeds no iframe or webview, and `setWindowOpenHandler` unconditionally returns `{ action: 'deny' }` (`src/main/index.ts:36`), which is precisely the mitigation the upstream advisory lists. The update ships regardless, because "not affected" is a statement about the code as it stands today, not a guarantee that holds forever

### Fixed

- **Thinking sections rendered as an empty box**: Claude's reasoning can be omitted by the API, in which case the JSONL holds `thinking: ""` alongside a complete signature. The UI rendered that faithfully, so users got a box that expanded onto nothing — indistinguishable from a broken feature. Measured across the index, every empty thinking block carries a signature, without exception (5,034 of them at the time of writing; that count grows daily, the ratio is the point). This content was not lost by this application and there is nowhere to recover it from (the signature is an opaque string by API specification, not something that can be decoded), so the only honest option is to say so. A single line of explanation now states that reasoning was present here and why it is not shown. ⚠️ Classifying a block as API-omitted requires the signature to be a genuinely non-empty string — the parser is deliberately lenient, so malformed source JSON can leave that field holding an object or a number, and a plain truthy check would have the UI assert a reason it has no basis for ([#100](https://github.com/tznthou/ccRewind/pull/100))
- **Remote control usage always read as "never used" on older data**: when `has_remote_control` was introduced in v1.19.0, it was populated by clearing file timestamps to force a re-index. That path cannot reach archived sessions — their source JSONL has usually been removed by Claude Code's 30-day cleanup, leaving no file to read and the column sitting at its default of 0. Measured on this machine's index, all 139 sessions that had used remote control had lost their source file (139 of 139), while the 3,316 markers those sessions produced were still intact in the database. The evidence needed for the flag never left the database — only the files did — so it is now backfilled from those existing records (migration v24). ⚠️ Those markers carry no content of their own; the backfill recovers the fact that a session once used remote control, not any conversation ([#101](https://github.com/tznthou/ccRewind/pull/101))

### Changed

- **Development dependency updates** ([#98](https://github.com/tznthou/ccRewind/pull/98)): pnpm 11.20.0, ESLint 10.8, typescript-eslint 8.66, globals 17.9. All four are used only during development and build; none reach the shipped runtime

## [1.21.2] - 2026-08-05

### Fixed

- **The efficiency trend was labelled "Tokens/Turn", but turns are not what it counts**: the divisor is the count of JSONL records the session retained after indexing, and fully half of those records are `attachment`, `progress`, `permission-mode` and similar state entries rather than conversation. Measured across 674,569 indexed rows, actual user messages number only 17,501 — treating record count as turn count inflates the divisor 38.5x. The efficiency chart's tooltip now reads "Tokens/Message", the project health card's unit reads `/msg`, and the docs spell out "average tokens per JSONL record". **The number itself has not changed.** Nor is the new label exact — the divisor still counts JSONL records rather than conversation messages; it has merely stopped calling them turns
- **The name "Waste Detection" lingered in the docs**: it was once this feature's official name, renamed to Unresolved Sessions back in v1.12.0 ([#19](https://github.com/tznthou/ccRewind/pull/19)) — but that rename was frontend-only, deliberately leaving the `stats:waste` IPC channel and the `WasteSession` type at the boundary. That release's notes stated the two-name asymmetry "lives only at the IPC seam"; that understated its reach. Five documents — both READMEs, both user guides and the getting-started doc — kept the old name as well, for nearly three months. Separately, the feature applies no "high token" threshold of any kind: it takes sessions with no commit/test outcome, ranks them by token spend, and the panel shows the top 10. The docs now match the UI
- **The file index docs omitted a fourth operation**: Glob and Grep are recorded as `discovery`, where the docs listed only read/edit/write. The file index also does not extract file paths from Bash command contents, which had gone unmentioned
- **The Tasks Panel docs described overwriting as accumulation**: a task moving from in-progress to completed keeps only its final state, not a snapshot of every step

## [1.21.1] - 2026-08-03

### Fixed

- **A single orphaned subagent aborted the entire indexing run**: when a subagent's parent was absent from the sessions table, the foreign key constraint threw outright — taking down not that one session but the whole run. Two paths leave that state behind: a resumed session whose messages were all deduplicated away by UUID, and a main file that failed to parse. In both cases the subagent's JSONL is an independent file that was never deduplicated, and its content does not lose value because the parent's main file was a duplicate or was damaged. A metadata-only parent row is now written to catch it, rather than dropping it along the way. User-set exclusion rules still win: a parent covered by a rule is not restored, and its subagents stay out with it
- **A vanished scan root marked the whole index as archived**: an unmounted external drive or a dropped mount point produces a scan result identical to "the user deleted every conversation", yet the correct response is the opposite. When the scan returns nothing but the database holds records, the root directory is now checked first; if it is gone, archiving is skipped and the reason is logged
- **Content of a replayed session became permanently unreadable once exclusion deleted its owner**: a resumed session replays the previous run's entries into its own file, so indexing deduplicates them all against the original session's UUIDs and only a metadata row remains. Once the original is hard-deleted by an exclusion rule, those messages could in fact be re-indexed under the resumed session — but its file mtime does not change because something else was deleted, and its summary version is already current, so it never re-enters the queue. The file stays on disk while the database can no longer reach that conversation
- **Type checking was doing nothing**: `tsc --noEmit` against a solution-style tsconfig does not follow project references at all — zero checks. On top of that, `tests/` and the root build config files fell outside every tsconfig's coverage. Confirmed by planting a type error in `vitest.config.ts`: before this change it still exited 0. The three configs are now each checked independently
- **Orphaned subagent records were never archived**: subagents whose source file no longer exists stayed marked active indefinitely

### Changed

- **Database migrations extracted into their own module**, separate from the main database code
- **Daily traffic snapshots**: GitHub keeps traffic data for a rolling 14 days and anything not captured is gone for good, so it is now snapshotted daily onto a dedicated branch. Referrer and path snapshots are keyed by full timestamp rather than date — they are the top 10 of a rolling 14-day aggregate, so two runs on the same day are not the same measurement and the later one is not a superset of the earlier
- **The README now leads with tracing decisions back to their origin**, replacing the theme showcase
- **Dependency updates**: Node.js 22.23.2, the TypeScript toolchain, and other safe patches

## [1.21.0] - 2026-08-01

### Added

- **Skipped items are now reported in the sidebar**: when a session, subagent or task file failed to parse, indexing moved on without a word. That data never reached the database, the user had no idea, and neither did we. For a tool whose pitch is that not one byte is touched, quietly losing a whole session is the wrong kind of quiet. Every skip now records which item it was, and the count appears next to the sync status in the error colour rather than something softer. Covers session parsing, subagent scanning and parsing, task scanning, oversized task files and unparsable ones

### Fixed

- **One malformed message could abort the entire indexing run**: the summarizer checked that `contentJson` was valid JSON but not that it parsed into an array. Values like `{}` or a bare number pass the parse and then throw a `TypeError` on iteration, taking down the whole run before it finished — not just that message, but every session still queued behind it
- **Colliding list option ids**: sanitizing ids for the DOM replaced every illegal character with an underscore, so `a b`, `a#b` and `a_b` all collapsed into the same id. `aria-activedescendant` could then point at the wrong row, leaving screen readers announcing something other than the actual selection. The encoding is now injective — distinct inputs always produce distinct ids
- **Keyboard navigation had no lower bound on its index**: `setActiveIndex` is public API, and a negative value made the item lookup return `undefined`, which threw as soon as anything asked for its id
- **Scanner failures are no longer invisible**: the file scanner converted `readdir` and `stat` errors into empty arrays internally, so permission problems, disappearing mounts and unreadable files never surfaced — the error handling above it was waiting for exceptions that could not arrive. Everything except the routine "directory does not exist" case is now logged
- **Untranslated strings in the interface**: the role labels on message bubbles (`User` / `Assistant`), the sort buttons and file count in the session list (`Time` / `Tokens`), and the empty state on the project ranking all stayed English when the UI was switched to Chinese. A scan now runs as part of the test suite, so a string that skips the message catalogue fails the build

### Security

- **Log injection**: indexing logs interpolated filenames and paths directly, and a filename on macOS or Linux may legally contain newlines and terminal escape sequences. Anything able to write into the user's home directory could use that to forge a log line attributed to the program — plausibly one claiming nothing was skipped — or to emit control sequences at the terminal, which has escalated to remote code execution on vulnerable emulators. Filesystem-derived values are now escaped before they reach a log
- **Path traversal**: a session id is the filename minus its extension, so a file called `...jsonl` yields exactly `..`, and task scanning joined that straight onto a path. Anything able to drop a file into `~/.claude/projects/` could therefore redirect the indexer to read `~/.claude/*.json` — where `settings.json` lives — and copy it into the index database. The app still writes nothing under `~/.claude/`; what changed is the boundary on what it is willing to read

### Changed

- **Test infrastructure**: the keyboard navigation state machine was extracted into pure functions and given tests, which is how the two defects above surfaced; coverage reporting was enabled (currently 46.33% overall, 87.18% for the main process); and indexing tests now use isolated temporary directories instead of reading the real `~/.claude/tasks/`. The suite grew from 583 tests to 641

## [1.20.0] - 2026-08-01

### Added

- **Error boundaries**: two layers, one around the app shell and one around every individual message. Previously any component throwing during render unmounted the whole tree and left a blank window. The parser deliberately accepts JSONL of unknown shape, so malformed data does reach the view layer — the local index holds 5,646 unknown-type messages, every one of which is also present in the `messages` table and therefore actually rendered. A single message that fails to render now shows an inline notice in place, the rest of the session stays readable, and the error details go to the console for reporting

### Changed

- **The ChatView message list is now virtualized**: it previously rendered every message regardless of count, and any change to `searchQuery` re-ran a full markdown AST parse for each one. The largest session measured locally holds 36,533 messages, and 429 sessions (15.8%) exceed 500. Only the visible range is rendered now, taking that session from a full render down to a few dozen rows
  - Messages that render nothing (`last-prompt` and pure bookkeeping records) no longer occupy space in the list. They account for 65% of that largest session, and each was holding a size estimate — inflating the scrollbar and forcing repeated position corrections while scrolling
  - Search-to-message was rewritten alongside it: it used to locate its target with `querySelector`, which cannot work once the target may not be in the DOM. It now scrolls to the target's index and waits for the row to render before highlighting and focusing it
- **Tool block parsing in message bubbles is now memoized**, matching the neighbouring thinking block parsing

## [1.19.2] - 2026-07-22

### Fixed

- **Token Budget context plan misdetection**: `detectContextPlan()` previously relied solely on whether any turn exceeded 200K to infer the context window size. Claude 4+/5+ models with 1M context were misclassified as 200K plan when token usage stayed below 200K (showing "84% of 200K limit"). Added model-based inference: Claude 3.x / Haiku → 200K, Claude 4+/5+ → 1M
- **JSONL whitelist: add `file-history-delta`**: new file undo tracking type from CC v2.1.215+, no longer stored as unknown type with `raw_json`

## [1.19.1] - 2026-07-20

### Changed

- Dependency updates: eslint 10.7.0, typescript-eslint 8.64.0, globals 17.7.0, pnpm 11.13.1, Node.js 22.23.1, @tanstack/react-virtual 3.14.6, and other patch fixes

## [1.19.0] - 2026-07-08

### Added

- **JSONL whitelist completion + remote-control detection (migration v23)**:
  - **4 new whitelisted types**: `mode`, `agent-setting`, `bridge-session`, `frame-link`. The first two carry no extractable content (`mode` is always "normal" in real data, `agent-setting` only ever "general-purpose"); the signals of the latter two are captured by the new columns below. None of them dump `raw_json` into `message_archive` as unknown types anymore
  - **frame-link Artifact URLs land in the DB**: the `frameUrl` of a `frame-link` attachment is parsed into `messages.frame_url` (≤4096 char guard, matching the `editedFilePath` precedent)
  - **Remote-control session flag**: new `sessions.has_remote_control`. `bridge-session` is Claude Code's remote-control session bridge marker; verified against real sessions, it spans the whole session lifecycle rather than appearing per turn, so it is derived as a session-level existence check instead of per-message tracking

### Changed

- Migration v23 forces a full reparse (`file_mtime` reset); existing sessions get `frame_url` and `has_remote_control` backfilled
- Package manager upgraded pnpm 10.x → 11.8.0 (includes security fixes; build-script approval migrated to `allowBuilds` in `pnpm-workspace.yaml`); GitHub Actions dependencies updated

## [1.18.0] - 2026-07-07

### Added

- **JSONL tree structure integrity (migration v22)**. Fixes three gaps flagged by a dev.to reader's technical review (Skillselion, 2026-07-06):
  - **parentUuid lands in the DB**. `parser.ts` already parsed it, but `indexer.ts` never copied it into `MessageInput`. `messages` now has a `parent_uuid` column + index. This is metadata for downstream fork detection — UI rendering order still uses the existing `sequence`, no tree-based reordering.
  - **Compaction/sidechain subtype flags**. Parses top-level `isCompactSummary`/`isSidechain` from JSONL into new `messages` columns; ChatView renders a badge for each.
  - **Same-file rewind abandoned-branch marking**. New `markAbandonedBranches`: identifies a fork (2+ real human-authored branches sharing a `parentUuid`) where one branch's reachable depth along the parentUuid chain is far shorter (< 10%) than the group's longest branch, and flags it `is_abandoned_branch`. ChatView renders it with a dashed border + an "Abandoned branch (rewind)" badge. The original "does it have any direct child" (1-hop) check missed real cases during verification against production data — an abandoned branch typically has exactly one trailing bookkeeping entry (e.g. an attachment) before it truly dies. Switched to comparing each branch's relative reach depth, which correctly caught real examples (e.g. a "continue" branch superseded after a rewind).
  - **`message_archive` now stores `version`**. Unknown-type entries being archived often lack a top-level JSONL `version` field themselves (that entry type simply doesn't carry one); backfilled from the nearest entry in the same file (`resolveNearestVersions`) so archived rows can answer "which schema version introduced this shape."

### Changed

- Migration v22 forces a full reparse (`file_mtime` reset) so existing sessions backfill `parent_uuid`/`is_compact_summary`/`is_sidechain`/`is_abandoned_branch`/`message_archive.version`.
- README caught up on two user-visible features it had missed: v1.17.0's thinking-block collapsing and this release's rewind abandoned-branch marking. Also fixed two inconsistent test counts in the tech stack table and project structure tree (496/469 → the actual 534), and bumped the TypeScript badge/version to the one actually in use (5.9).

## [1.17.0] - 2026-06-28

### Added

- **Render thinking blocks in the conversation view**. Assistant thinking (reasoning) has always been preserved verbatim in `message_content.content_json` (the parser keeps the full content array), but the UI only rendered content_text and tool blocks, so thinking was invisible. Adds `extractThinkingBlocks` (lenient parse) and a collapsible `ThinkingBlock` component (reusing `MarkdownRenderer`), shown as a collapsible block above the assistant's output text. Default-collapsed and lazy-mounted (a single block can run tens of thousands of chars; collapsed blocks aren't parsed); `contentJson` extraction is memoized to avoid re-parsing on search re-renders. No parser or schema change, no re-index. i18n zh-TW and en.

## [1.16.0] - 2026-06-07

### Added

- **Attribution tracking (migration v21)**. Parser extracts `attributionSkill`, `attributionPlugin`, `attributionMcpServer`, `attributionMcpTool`, and `attributionAgent` from JSONL top-level fields into the `messages` table. Enables tracing which skill, plugin, or MCP tool generated each AI response — archaeological context like "this answer was produced using context7 MCP + Explore agent." All fields guarded to ≤512 chars, consistent with existing uuid/requestId bounds.
- **Image block detection + base64 stripping**. `parseContent` now handles `type: "image"` blocks, setting `hasImage` to true. Before storing `contentJson`, base64 image data (`source.type === "base64"`) is precisely stripped (replaced with `[base64-stripped]`), preserving block structure (type, media_type) for future UI placeholders. Prevents screenshots and pasted images from bloating the SQLite DB.
- **Structured API error parsing**. System messages now store `system_subtype` (≤128 char guard); when `subtype === "api_error"`, the parser extracts `error.status` (HTTP status code, e.g., 529 overloaded) into `api_error_status`. Provides first-party data for degradation detection: SQL-queryable "how many 529 errors in the past 7 days."
- **Edited file tracking (attachment parsing)**. Parser extracts `filename` from `attachment.type === "edited_text_file"` entries (≤4096 char guard); the summarizer's `extractFileEvents` integrates these as `operation: "edit"` events, automatically feeding into `session_files` and `filesTouched`. Known behavior: the same file may appear in both a tool_use Edit and an edited_text_file attachment, incrementing the aggregated count — does not affect functional correctness.

### Changed

- **`SUMMARY_VERSION` 3 → 4** (rides on migration v21). **The first Sync after upgrading will reparse every session** to populate new fields (attribution, hasImage, systemSubtype, apiErrorStatus) and append edited_text_file session_files events. One-time cost; subsequent syncs return to normal incremental behavior.
- **`extractFileEvents` structural refactor**. Changed from `continue` early-return to `if` block so the new `editedFilePath` check isn't skipped by the tool_use guard. Logically equivalent refactor with no behavioral change (other than the new editedFilePath events).

## [1.15.0] - 2026-05-26

### Added

- **Session star/bookmark** (`2e2d5dd`). Session list now supports star bookmarks: hover to reveal ☆, click to toggle ★, and use the ★ filter button to show only starred sessions. Backed by an independent `session_stars` table (migration v20, no FK) that survives reindex; optimistic update with rollback for instant UI feedback. Full a11y (`aria-pressed`, `aria-label`) and i18n (zh-TW + en).

## [1.14.0] - 2026-05-21

### Added

- **Session ID chip with one-click copy** (`a0e0b3e`). ChatView toolbar now has a sessionId chip: shows the 8-char prefix, copies the full UUID on click, 1.5s visual flash, screen-reader announcement. Carrying the sessionId out to external tools (grep, `claude --resume`, issue reports) used to mean digging through devtools selectors — now it's a single click.
- **Tool-error detection infrastructure (migration v19)** (`7c862e3`, `f804ce1`). New `tool_error_count` column on `messages` (NOT NULL DEFAULT 0); the parser counts `is_error: true` tool_result blocks per message during ingest, feeding the downstream degradation-detection work (Phase D). **No UI in this release** — pure plumbing. Cross-project scans show 34.2% of sessions contain at least one `is_error`, which is the most direct signal of "Claude Code recovered on the next try vs. got stuck in a loop" — but we're holding off on surface design until real data from Phase D tells us what users actually need to see.
- **Renovate + Electron smoke workflow** (`bf7e8f8`, PR #20). `.github/renovate.json` configured with ADR-003's five packageRules (Electron-stack dashboard / TypeScript carve-out / safe-patch automerge / minor manual / GitHub Actions); new mac+win matrix `electron-smoke.yml` runs `pnpm dist` to validate native bindings (better-sqlite3 ABI). `packageManager` pinned to `pnpm@10.20.0`; the `with: version` field removed from `pnpm/action-setup` calls in CI to resolve the double-pin conflict. See `docs/ADR-003-dependency-upgrade-tool.md`.

### Fixed

- **Search result group headers now show the date** (`f7fb897`). `SearchResults` / `SessionSearchResults` group headers switched from `formatTime` (HH:MM) to `formatDateTime` (MM/DD HH:MM), so cross-day search results no longer leave you guessing which day a match came from. Individual match timestamps stay HH:MM because the group header already covers the date, keeping the row layout tight.
- **Summarizer now skips slash-command wrapper messages** (`20a8c91`). When the user types `/command args`, the JSONL first records a wrapper user message (content is a `<command-name>` XML stub), with the actual prompt in the next entry. The intent extractor used to grab the first user message and end up with the empty wrapper. It now detects and skips those wrappers, falling through to the real intent.

### Changed

- **`SUMMARY_VERSION` 2 → 3** (rides on migration v19). **The first Sync after upgrading to v1.14.0 will reparse every session** (measured at ~30–60s for 1,104 sessions / ~550k messages) to backfill the new `tool_error_count` column. This is a one-time cost; subsequent syncs return to normal incremental behavior.

### Docs

- **ADR-003 + PLAN.md Task 11** (`908de19`). Captures the Renovate-vs-Dependabot decision, the rationale behind each of the five packageRules, and why Electron smoke matters, all written up as ADR-003; PLAN.md adds Task 11 tracking the rollout.

## [1.13.0] - 2026-05-14

### Added

- **Tasks Panel: per-session TODO history surfaced in ChatView** (`8c9b44b`). Claude Code's `TaskCreate` / `TaskUpdate` writes per-session todos to `~/.claude/tasks/{sessionId}/*.json` — the most direct evidence of what the AI planned for this conversation and where it got stuck — yet there was no way to see them from the UI. A new Tasks Panel renders inline beneath `SubagentPanel` in ChatView: subject text, three-state status badge (pending / in_progress / completed), and `blockedBy` dependency chips.
  - Backend pipeline: `migration v18` adds the `session_tasks` table with a `(session_id, task_id)` composite PK and **deliberately no FK** — decoupling task history from the session reindex's delete/reinsert cycle, so an exclusion-rule cleanup followed by a rebuild doesn't wipe the session's task rows along with it
  - `scanner.scanTasks` reads `~/.claude/tasks/{sessionId}/*.json` (skipping `.lock`); `task-parser.parseTaskFile` validates id/subject/status and coerces arrays; `indexer.runTaskScanning` runs after the subagent phase using per-file mtime diff in append-mode (snapshot-only, no edit history)
  - IPC `session:tasks` + `getSessionTasks` ElectronAPI, with zh-TW + en i18n in lockstep
  - Code review + security audit pass caught two follow-ups: high (Codex) — `runTaskScanning` now skips sessions absent from the DB so exclusion-rule deletions don't accrue orphan task rows; medium (security) — 1MB file-size cap on task JSON to prevent OOM via symlink or oversized-file attacks
  - 16 new regression tests (parser + scanner); total 445/445 green

## [1.12.2] - 2026-05-07

### Fixed

- **JSONL parser normalizes lone UTF-16 surrogates at every exit point** (`dd357c8`, `cb81b84`). Claude Code <2.1.132's tool-error truncation could cut into emoji codepoints, leaving unpaired UTF-16 surrogates (lone high or low surrogate code units) in the JSONL strings. Newer Claude Code versions sanitize in-memory on `--resume`, but the on-disk files remain affected. ccRewind is a read-only consumer of those files: better-sqlite3 silently substitutes U+FFFD on INSERT (no crash) and `JSON.stringify` emits ASCII escapes like `\uD83D`, but downstream `JSON.parse(contentJson)` restores the lone surrogate — React rendering and the exporter then rely on V8's fallback behavior, leaving the contract implicit. A new `ensureWellFormed(s)` helper wraps `String.prototype.toWellFormed()` (ES2024, native in Node 20+) and is applied at the four parser exit points: `parseContent`'s string path, its array text-block path, `parseLine`'s top-level `obj.content` branch (queue-operation etc.), and inside the `JSON.stringify(message.content, replacer)` call so every string leaf — including nested `tool_result.content` — gets normalized before persistence; downstream `JSON.parse` then yields well-formed strings. Downstream summarizer / FTS5 / UI / exports never need to know about this legacy dirty data. Adds 9 regression tests (429/429 green). OWASP A03 (input validation).

## [1.12.1] - 2026-05-05

### Added

- **Token Budget panel internationalization** (`492bf2b`). The Token Budget surface — six chart components (`TokenSummaryCard`, `ContextGrowthChart`, `TokenBreakdown`, `CostHeatBar`, `InsightsPanel`, `TokenBudgetPanel`) plus the `insightEngine` rule set — was the last hardcoded-bilingual hold-out: every Insight title and body was a static zh-TW string sliced by a runtime locale switch. The engine now returns `Insight` with a discriminated-union `data: InsightData` (7 insight types, plus a `SpikeCause` sub-union) and stays i18n-agnostic; the UI carries a small `insightMessages.ts` mapping layer that converts `InsightData → MessageKey`. 43 new `tokenBudget.*` keys, zh-TW and en in lockstep via the `satisfies MessageCatalog` typecheck. A new `insightMessages.test.ts` adds 14 sample × 2 locale smoke tests plus 14 explicit mapping-correctness assertions, so adding a new insight type without wiring its message key now fails the test suite instead of silently rendering an empty string.

### Fixed

- **Token Budget plan detection — 226K context no longer misreported as "113% of 200K"** (`768d95e`). `assessContextLimit` was a cascade of `if`-statements with no plan detection: any `contextTotal` between 200K and 800K fell into the 200K branch and rendered "Context at 113% of 200K limit (226.8K)" — physically impossible, since a 200K-context model rejects > 200K requests in the first place. Reaching 226K is itself proof the session ran on a 1M-context model. A new `detectContextPlan(turns)` returns `'1m'` if any observed `contextTotal` exceeds 200K and `'200k'` otherwise; `assessContextLimit` picks the matching threshold band; `ContextGrowthChart`'s reference-line toggle defaults to the detected plan so the chart and the Insights panel stay consistent. Pre-condition (assumes one plan-class per session — holds in current architecture because subagent turns live in separate JSONL files and cross-plan `/model` switches mid-session are unusual) is documented inline. Adds 5 regression tests including the original screenshot case.

- **Token Budget panel no longer leaks raw exception text to the UI** (`7f014fa`). `TokenBudgetPanel`'s catch path forwarded the raw `e.message` from the IPC failure straight into the visible `setError` state, which could surface internal wording (file paths, native module errors, SQLite reasons) to end users on a panel whose visible promise is just "couldn't load token stats". Now fails closed: a generic i18n `tokenBudget.error.loadFailed` message is shown to users, while the underlying error is logged via `console.error` only in DEV builds. OWASP A09 + A10.

## [1.12.0] - 2026-05-04

### Added

- **Dashboard internationalization across all 7 cards** ([#19](https://github.com/tznthou/ccRewind/pull/19)). The Dashboard page — previously the last hardcoded-zh-TW surface — now drives every visible string through the `MessageKey` catalog: card titles, range buttons (7d / 30d / 90d / all), trend toggle, project filter, empty states, chart aria-labels, and ~50 new `dashboard.*` keys. zh-TW and en stay lockstep via the `satisfies MessageCatalog` typecheck. Combined with the v1.10.0 sidebar/dialog/title-bar i18n, the entire UI surface is now bilingual.

- **Visually-hidden chart data summaries for screen readers** ([#19](https://github.com/tznthou/ccRewind/pull/19)). Recharts components (Pie, AreaChart, heatmap) wrapped in `role="img"` previously hid their visible legend and data values from assistive tech — SR users only heard generic labels like "Tool usage distribution pie chart" with no actual values. Each chart now exposes a visually-hidden description via `aria-describedby`: `DistributionPieChart` lists every `{name}: {value} {unit}` item, the trend charts summarize totals across the date range, and `WorkPatternHeatmap` enumerates active hours. Adds three `dashboard.aria.*` summary keys (zh-TW + en lockstep) and a `.visuallyHidden` CSS helper.

- **Inline visible legend for Project Health** ([#19](https://github.com/tznthou/ccRewind/pull/19)). The stacked bar previously rendered five outcome colors with no key — readers had to hover each segment to learn what `#22c55e` meant. The card now shows a horizontal legend (committed / tested / in-progress / quick-qa / unknown) above the list, sourced from the same `outcomeColors.ts` module that drives the bar segments and the `UnresolvedSessions` badges so colors can never silently drift apart.

- **Descriptive subtitles on six Dashboard cards** ([#19](https://github.com/tznthou/ccRewind/pull/19)). Each card title is now followed by a one-line muted subtitle explaining what the card measures (e.g., "Token consumption and session volume over time" under Usage Trend). Helps first-time users understand which question each card answers without needing a tour.

### Changed

- **Outcome inference upgraded — "in-progress" status now visible** ([#18](https://github.com/tznthou/ccRewind/pull/18)). The summarizer's outcome classifier was leaving 53% of sessions tagged `unknown` because it only inspected the last 5 raw messages and used narrow regexes for commit/test detection. v2 widens the regex set (more git-commit and test-runner patterns), adds an `ACTIVE_WORK_RE` for sessions actively editing without committing, and — most importantly — slices the last 5 messages **that contain tool use** instead of the trailing 5 messages of any kind (which were often thinking/explanation tail). Real-world impact on the local index: NULL drops from 53.0% → **15.3%**, `in-progress` becomes a visible category at 37.3% (was 0%), and Project Health's stacked bars now actually show the work-in-progress segment they were designed for. Bumps `SUMMARY_VERSION` 1 → 2 so existing sessions auto-backfill on next index scan; no schema change required.

- **"Waste Detection" renamed to "Unresolved Sessions"** ([#19](https://github.com/tznthou/ccRewind/pull/19)). The original name implied user judgment ("you wasted time on this"); the new name describes the data ("sessions that didn't reach a clear outcome"). Rename is frontend-only — the IPC channel `stats:waste` and the `WasteSession` type at the boundary are intentionally retained to avoid a risky cross-process migration. The two-name asymmetry is documented and lives only at the IPC seam.

### Fixed

- **Project filter aria-label now describes the control, not its default option** ([#19](https://github.com/tznthou/ccRewind/pull/19)). The `<select>` previously used `aria-label={t('dashboard.filter.allProjects')}` (rendering as "All projects" / 「全部專案」), which is the option text — so screen readers announced "All projects, combo box, All projects" with no indication of what the control does. New `dashboard.filter.label` key ("Filter by project" / 「依專案篩選」) describes the purpose; the option text key is unchanged.

- **Outcome colors centralized to prevent silent drift** ([#19](https://github.com/tznthou/ccRewind/pull/19)). `ProjectHealth` and `UnresolvedSessions` previously each defined their own `OUTCOME_COLORS` map — and the values were already slightly inconsistent (`UnresolvedSessions` was missing `committed` and `tested`). Both now import from a single `src/renderer/components/Dashboard/outcomeColors.ts` source, alongside the canonical `OUTCOME_KEYS` order, the `DISTRIBUTION_KEY ↔ OutcomeKey` bidirectional mapping, and the `resolveOutcomeColor` fallback helper. Adds 10 invariant unit tests guarding the contracts.

## [1.11.0] - 2026-05-03

### Added

- **FTS5 search syntax hints on empty results** ([#13](https://github.com/tznthou/ccRewind/pull/13)). When a search query returns zero results, a new `SearchSyntaxHints` component renders four FTS5 syntax chips (exact phrase, prefix, `OR`, `NOT`) inside both `SearchResults` and `SessionSearchResults` empty states. Surfaces what the query language can do at the moment users need it, instead of leaving them at a dead-end empty page.

- **Live region for screen reader announcements** ([#15](https://github.com/tznthou/ccRewind/pull/15)). A global polite live region announces dynamic results to screen readers: search completion (with result count and session group count), empty results, and manual "Sync now" completion. The new `LiveRegion` component uses `<span key={seq}>` to force remount so identical messages re-announce on repeat triggers (otherwise SR ignores duplicate text). `AppContext` gains an `ANNOUNCE` action with a monotonic `searchSeqRef` guard preventing stale async resolutions from announcing wrong counts when filter buttons are clicked rapidly.

### Changed

- **BREAKING — License relicensed from AGPL-3.0 to GPL-3.0-or-later.** GPL fits a read-only desktop app better; AGPL's network clause has no practical effect on a non-SaaS application and risked misleading users about the deployment model. `LICENSE` replaced with GPL v3 text; `package.json` now declares the SPDX identifier; license badge and section in both READMEs updated.

- **README features restructured.** 27 individual feature rows grouped into 5 collapsible `<details>` blocks (Browsing & Search and Token & Context open by default; Statistics & Archaeology, Data & Storage, UI & Interaction collapsed). Project Structure tree wrapped in `<details>` to reduce visual weight. DB Compaction (the 1.9.1 feature) added to Features — was missing from both language versions.

- **English README parity with Chinese.** Core Concept expanded with structured rule engine details (intent + action + outcome) and three-signal tag inference. Features gained the missing File Reverse Index, Token Insights, and Token Heat Indicators rows. Architecture mermaid added the Summary Engine node. Test count synced 342 → 345 across tech stack table and project structure tree.

### Fixed

- **Tooltip completeness on icon-only / badge UI** ([#14](https://github.com/tznthou/ccRewind/pull/14)). Two missing accessible labels: `FileHistoryDrawer` close button now uses `aria-label` + `title` from the existing `common.close` key; `SubagentPanel` agentType breadcrumb badge gains a new `chatView.subagent.typeBadgeTitle` key (zh-TW + en) so screen readers and hover tooltips both announce what the badge represents.

- **Distinguish searchError from searchEmpty in screen reader announcements** ([#16](https://github.com/tznthou/ccRewind/pull/16)). The catch path in `SearchBar.executeSearch` was reusing `announceResult(type, 0, 0, q)`, which routes through the `count===0` branch to announce "No results found" — indistinguishable from a genuine empty result. SR users had no signal whether to rephrase the query (no match) or retry (transient IPC error). A new `a11y.announcement.searchError` key (zh-TW + en) is now dispatched directly from the catch path.

- **ThemeSwitcher ARIA radio keyboard pattern** ([#17](https://github.com/tznthou/ccRewind/pull/17)). `ThemeSwitcher` used `role="radiogroup"` + `role="radio"` but had no keyboard support — arrow keys did nothing and only Tab+Enter/Space worked. Inconsistent with the sibling `FontScaleSwitcher` (added in v1.10.0) which fully implements the WAI-ARIA radio keyboard pattern. `ThemeSwitcher` now mirrors that pattern: ArrowRight/Down → next, ArrowLeft/Up → prev, Home → first, End → last; roving tabIndex (only the active radio is `tabIndex=0`); focus moves with selection.

## [1.10.0] - 2026-05-02

### Added

- **Internationalization — Traditional Chinese (zh-TW) and English (en) UI localization** ([#9](https://github.com/tznthou/ccRewind/pull/9)). The entire UI surface — sidebar headers, titlebar tooltips, dialogs, error messages, ARIA labels, dashboard copy — is now driven by a type-safe `MessageKey` catalog instead of hard-coded zh-TW strings. A new `LanguageSwitcher` in the title bar toggles the locale; the choice persists to `localStorage` and `<html lang>` updates accordingly. Defaults to `zh-TW`; falls back to `zh-TW` when `localStorage` is unavailable. The catalog uses `satisfies Record<MessageKey, string>` so missing or stale keys fail the strict `tsconfig.web.json` typecheck.

- **Sidebar sync UX — focus-driven auto-reindex, manual "Sync now", and staleness label** ([#10](https://github.com/tznthou/ccRewind/pull/10)). Previously, ccRewind only indexed at startup; new sessions written to `~/.claude/projects/` after launch went unseen until the next restart. The renderer now reindexes when the BrowserWindow regains focus (in-flight Promises de-duplicate so rapid focus-blur cycles don't thrash the indexer), exposes a manual "Sync now" button on the sidebar header, and shows a "Last indexed Xs ago" label so users know how stale the view is. Internally, `IndexerProgress` (used by `runIndexer` while the job is running) is split from `IndexerStatus` (the IPC contract that adds `lastIndexedAt`) so the indexer's internal events stay free of UI-layer concerns.

- **Arrow key navigation across sidebar lists** ([#11](https://github.com/tznthou/ccRewind/pull/11)). Project list, session list, message search results, and session search results now support `ArrowUp` / `ArrowDown` keyboard navigation; pressing `ArrowDown` from the search bar hands off focus to the first result. `ProjectList` and `SessionList` dispatch selection on each arrow press; `SearchResults` and `SessionSearchResults` move only the active highlight on arrows, with `Enter` performing the cross-context navigate (which is heavier and shouldn't fire on every keystroke). Implementation uses `aria-activedescendant` rather than roving `tabIndex` so virtualized lists don't lose focus when the active row unmounts during scroll.

- **Font scale switcher in the title bar** ([#12](https://github.com/tznthou/ccRewind/pull/12)). Three tiers — normal (1.0×), large (1.1×), and xlarge (1.25×) — scale the entire UI's font-size tokens via a `--font-scale` CSS variable on `:root`. The choice persists to `localStorage` and a synchronous `font-scale-init.js` reads the value before React mounts, preventing FOUC. Tiers are scale-up only; a smaller `0.9×` tier was rejected because `0.9 × 11px = 9.9px` would push the smallest font tokens below comfortable readability for the accessibility audience this feature targets. Includes the full ARIA radio keyboard pattern (ArrowLeft/Right/Up/Down + Home/End + roving tabIndex + focus moves with selection).

## [1.9.3] - 2026-04-29

### Added

- **Search keyword highlight inside Assistant Markdown and Tool blocks** ([#6](https://github.com/tznthou/ccRewind/issues/6)). Previously only User messages got `<mark>` highlighting on the matched term; clicking a search result that landed in an Assistant message or a `tool_result` (which can run to thousands of lines for grep/Read output) would scroll to the bubble but leave the reader hunting for the keyword. A new `rehypeSearchHighlight` plugin wraps matches in Markdown text nodes — including inline `code` for function names / file paths — while intentionally skipping fenced `<pre><code>` blocks to preserve highlight.js token structure. `ToolBlock` now memoizes `highlightText` over its `<pre>` content. When the matched mark sits inside a collapsed `<details>` (typical for `tool_result`), the block auto-opens and the viewport scrolls precisely to the first match.

### Fixed

- **Search-result clicks no longer randomly fail to scroll to the matched message.** A `useEffect` race condition in `ChatView` made first-time clicks frequently leave the viewport pinned at the top: the search effect dispatched `CLEAR_TARGET_MESSAGE`, which retriggered a sibling "scroll-to-top" effect (which had `targetMessageId` in its dependency array) and overrode the search scroll. The reset effect now uses `prevSessionIdRef` to fire only on actual session changes, and both outer/inner `requestAnimationFrame` callbacks are cancelled in cleanup to avoid stale callbacks under rapid clicks.

## [1.9.2] - 2026-04-21

### Fixed

- **Cross-project navigation now syncs the Sidebar project context** ([#3](https://github.com/tznthou/ccRewind/issues/3)). Clicking a Related Session, File History entry, session/message search result, or Waste Detection card that belongs to a different project used to load the new session in the main view but leave the Sidebar stuck on the old project — users lost their sense of which project the current session actually belonged to. `NAVIGATE_TO_RESULT` has been renamed to `NAVIGATE_TO_SESSION` and extended with required `projectId` + optional `messageId`; the reducer atomically updates `selectedProjectId` + `selectedSessionId` + `targetMessageId` while preserving search state (no more reset-and-rebuild via `SELECT_PROJECT`). All five cross-project callsites migrated. Backend `getRelatedSessions` / `getWasteSessions` queries now return `project_id`; `RelatedSession` / `WasteSession` types gained `projectId`.

## [1.9.1] - 2026-04-21

### Added

- **Database maintenance card** on the Storage page — shows live DB size and reclaimable space (`freelist_count × page_size` from live PRAGMA reads, never hard-coded) with a one-click "Compact database" button that runs `VACUUM` on demand. Copy on the card and inside the confirm banner spells out that compaction only reorganizes file structure and never deletes conversations, sessions, or messages.
- Two IPC handlers (`storage:db-stats` / `storage:compact`) exposing the maintenance surface to the renderer via invoke/handle + preload.

### Changed

- **Parser no longer unconditionally archives every JSONL line.** A `KNOWN_MESSAGE_TYPES` whitelist now decides whether `raw_json` survives: known types drop it (the parsed `content_json` is sufficient), unknown types keep it as a debug / future-re-parse fallback. This matches CLAUDE.md's "lenient parser: preserve raw JSON for unknown structures" intent — the previous implementation preserved everything, accumulating hundreds of megabytes of redundant rows on a typical install.
- Migration v17 clears legacy `message_archive` rows scoped by the v17 whitelist snapshot, so any unknown-type `raw_json` the old parser wrote survives the upgrade. The DB file itself does not shrink until the user triggers the new compact flow (pure SQLite semantics — DELETE frees pages, `VACUUM` reclaims them).
- **Removed automatic `VACUUM` at the end of `runMigrations`.** Startup `VACUUM` conflicted with the new user-triggered compaction UX and could block app launch 10-30 seconds on a 1 GB+ DB. Free pages now surface in the Storage maintenance card; compaction is a deliberate user action.

## [1.9.0] - 2026-04-21

### Added

- **Storage Management** — User-controlled disk usage for the local index database (`~/.ccrewind/index.db`). Reach it from the new database icon in the title bar.
  - Overview cards: DB size (including WAL / SHM sidecars), session / message / project counts, earliest-to-latest activity span.
  - Per-project breakdown with a size bar and a one-click "exclude this project" button, sorted by estimated bytes descending.
  - Collapsed advanced panel for date-range exclusion: project picker + two native date inputs with a debounced live preview of the affected counts.
  - Existing rules list with a per-rule remove button.
  - Unified confirm dialog: no typed confirmation, just an "I understand this is irreversible" checkbox (disabled until ticked). A red banner warns when the hit ratio exceeds 50 %. Backdrop / buttons / checkbox freeze during apply and the button label swaps to "刪除中..." — prevents double-submit.
  - Four new IPC handlers (`storage:overview` / `preview` / `apply` / `remove-rule`) expose the DB layer to the renderer via invoke/handle + preload. `storage:overview` aggregates stats + project breakdown + inactive sessions + rules in a single round-trip.

- **Indexer skip for rule-matched sessions** — The indexer now reads active exclusion rules once per run and skips new sessions that match. Prevents re-importing the JSONL-backed sessions that `applyExclusion` just hard-deleted. Skip only applies to new (unindexed) sessions — already-indexed rows keep their normal mtime-driven update behaviour.
  - `readFirstTimestamp` scans the full JSONL to find the first timestamped line, matching `parser.parseSession.startedAt` semantics so the skip decision lines up with what `applyExclusion` used to delete. Files over 64 MiB are treated as "timestamp unknown" (DoS guard) and fall back to the full parse path.
  - `matchesExclusionRule` normalises timestamps to UTC via `new Date → toISOString().substring(0,10)` so offset-bearing inputs (e.g. `2024-07-01T00:30:00+08:00`) agree with SQLite's `DATE()` normalisation; invalid timestamps conservatively return false.

- **Storage Management DB layer** (infrastructure for the above): `exclusion_rules` table (migration v16) with composite project + date range rules, nullable columns, and `CHECK` ensuring at least one non-null criterion. Database methods cover storage stats, per-project breakdown, inactive session detection, exclusion rule CRUD, preview (aggregate-only, no ID materialization), and apply (hard delete + FTS sync + CASCADE + best-effort `VACUUM` within a single atomic transaction). Session-to-date mapping uses first message timestamp (conservative: cross-day sessions stay with their start day). `applyExclusion` returns `vacuumed: boolean` so a post-commit `VACUUM` failure does not mislead callers into retrying an already-deleted operation.

### Security

- **IPC apply-token handshake** — `storage:apply` no longer accepts an exclusion rule directly. Each `storage:preview` issues a one-time UUID bound to the parsed rule (60-second TTL, single-slot, one-time consume); `apply` requires that token and rejects unknown / expired / re-used values. Closes a renderer trust-boundary gap where a compromised renderer (XSS, injected devtools script) could otherwise bypass the UI checkbox and hard-delete arbitrary rules.

### Changed

- **DB schema**: migration v16 adds `exclusion_rules` table with `project_id` FK and `idx_exclusion_project` index.
- `getDbBytes` now sums `-wal` and `-shm` sidecar files for accurate WAL-mode disk usage reporting.
- Exclusion rule input hardening: rejects empty/whitespace criteria, enforces `YYYY-MM-DD` date format, and validates `thresholdDays` as a non-negative integer — preventing SQL comparison bypasses (`DATE(started_at) >= ''` or `DATE('bad-input')` returning `NULL`) that could cause mass accidental deletion.
- Internal: `chunkedIn` helper centralises 500-row `IN (...)` batching across exclusion-related queries; FTS5 `sessions_fts` rowid deletion extracted to `deleteSessionsFromFts` helper.
- Renderer API: `applyExclusion` signature changes from `(rule)` to `(applyToken)` to match the handshake.

## [1.8.0] - 2026-04-11

### Added

- **Subagent UI** — Sessions that spawned subagents now display clickable chips (agent type + message count) above the conversation. Clicking a chip navigates into the subagent's conversation, where a breadcrumb bar (`← Back to parent` + agent type badge) provides reliable navigation back. Breadcrumb persists across loading/error/empty states to prevent navigation dead-ends.

## [1.7.4] - 2026-04-11

### Fixed

- **Token heat gutter invisible in Timeline/Terminal themes** — Heat gutter used hardcoded `rgba()` values with low opacity (0.3), failing WCAG 1.4.11 non-text contrast (3:1) on dark and light backgrounds. Fix: replaced with per-theme CSS variables (`--color-heat-positive` / `--color-heat-negative`) driven by `color-mix(in srgb)`, minimum intensity raised from 30% to 65%. Changed from `inset box-shadow 3px` to `border-left 4px` for better visual weight.
- **Timeline double-border conflict** — Timeline theme's accent `border-left` and heat gutter `box-shadow` stacked into a confusing 6px dual-color band. Fix: accent border now uses `:not([data-heat])` selector, showing only when no heat indicator is present.

### Added

- **Terminal heat glow** — Terminal theme adds `box-shadow` glow effect on heat-indicated messages for depth on transparent bubbles, matching the retro-future aesthetic.

## [1.7.3] - 2026-04-11

### Fixed

- **System XML noise in titles and messages** — Claude Code injects system XML tags (`<local-command-caveat>`, `<task-notification>`, `<ide_opened_file>`, `<system-reminder>`) into user message content. These were stored verbatim in `contentText`, polluting session titles and message display. Fix: `stripSystemXml()` strips known system tags (whitelist-only) during JSONL parsing, while preserving command metadata (`<command-name>`, `<command-args>`) as unwrapped plain text. Original data fully preserved in `raw_json` and `content_json`.
- **UNWRAP_RE cross-tag mismatch** — Regex for unwrapping command tags now uses backreference (`\1`) to enforce open/close tag name symmetry, preventing incorrect matches on malformed XML.

### Changed

- **DB schema**: migration v15 forces full re-index of sessions and subagent_sessions to apply system XML stripping to all existing `contentText`

## [1.7.2] - 2026-04-10

### Fixed

- **Token statistics ~2.3x inflation** — Claude Code JSONL splits a single API response into multiple `type:"assistant"` entries (one per content block), each carrying identical `usage` data. ccRewind was summing all entries independently, inflating input token counts by ~2.3x. Fix: `deduplicateTokensByRequestId()` in the indexer nulls token fields on all but the last entry per `requestId`, so each API call is counted exactly once. All downstream statistics (Dashboard usage trend, efficiency trend, waste detection, project health, Token Budget panel) are automatically corrected.
- **Subagent token counts not re-indexed** — Migration v14 now also invalidates `subagent_sessions.file_mtime`, ensuring subagent transcripts are re-indexed with the corrected token dedup logic.
- **`requestId` length guard** — Added `length <= 128` boundary validation to `requestId` extraction, matching the existing `uuid` guard pattern.

### Changed

- **DB schema**: migration v14 forces full re-index of both sessions and subagent_sessions for token dedup correction
- `ParsedLine` type extended with `requestId: string | null` field for API request identification

## [1.7.1] - 2026-04-10

### Fixed

- **Critical: UUID self-dedup bug** — `getExistingUuids` was matching a session's own previously-indexed messages during re-index, causing all user/assistant messages to be silently dropped. Only messages without UUID (file-history-snapshot, queue-operation, permission-mode) survived. Root cause: the dedup query ran before `indexSession` deleted old messages, so the session's own UUIDs matched itself. Fix: exclude current session from the dedup query (`session_id != ?`). Migration v13 forces a full re-index to rebuild all affected sessions.

## [1.7.0] - 2026-04-09

### Added

- **Active Time Calculation**: session duration now shows active time (excluding idle periods >5 minutes) alongside wall-clock time, providing a more meaningful measure of actual work time
  - Sidebar session list prioritizes active time display, with wall-clock time shown in parentheses when different
  - Dashboard work patterns and heatmap use active time for average calculations (`COALESCE(active_duration_seconds, duration_seconds)`)
- **Subagent File Scanning**: automatically discovers and indexes subagent transcripts from `<session>/subagents/*.jsonl` directories
  - Reads `*.meta.json` for agent type metadata when available
  - Subagent sessions stored in dedicated `subagent_sessions` table with parent-child linkage
  - Subagent messages queryable through existing messages API
  - Incremental indexing: unchanged subagent files are skipped on re-index
  - Stale cleanup: subagent entries are removed from DB when files are deleted from disk
  - New IPC channel `session:subagents` for frontend access

### Changed

- **DB schema**: migration v11 adds `active_duration_seconds` column to sessions (INTEGER); migration v12 creates `subagent_sessions` table with FK to sessions
- All user-facing queries (search, file history, analytics, waste detection, related sessions) exclude subagent sessions via centralized `EXCLUDE_SUBAGENTS` predicate
- Subagent IDs namespaced by parent session (`parentSessionId/bareFilename`) to prevent cross-session collision
- Subagent metadata + content writes wrapped in single transaction for atomicity
- `stats:usage` handler now clamps `days` parameter to [1, 365] range for input safety

## [1.6.1] - 2026-04-09

### Fixed

- **Resumed session dedup**: sessions resumed via Claude Code's `/resume` no longer produce duplicate messages — entries replayed into the new JSONL file are detected by UUID and skipped
- **Dedup ordering**: sessions are indexed by file modification time (ascending) to ensure the original session always claims UUID ownership before any resumed copy
- **Empty replay sessions**: pure-replay JSONL files (all messages already indexed from the original) are skipped entirely instead of creating ghost session entries
- **UUID format guard**: malformed UUIDs (empty, whitespace-only, or >128 chars) from corrupted JSONL are normalized to null before dedup

### Changed

- **DB schema**: migration v10 adds `uuid` column to `messages` table with index, enabling cross-session dedup; existing sessions are force re-indexed on upgrade
- Dedup logic runs in the indexer layer (before summary/session_files generation) so all session-level derivatives reflect only the actual stored messages
- `docs/SPEC.md` expanded with JSONL format notes: UUID semantics, assistant requestId chunking, user entry subtypes, and subagent directory structure

## [1.6.0] - 2026-04-09

### Added

- **Date Range Filter**: search results can be filtered by time range (all / 7 days / 30 days / 90 days) via quick-select buttons in the search bar
- **Sort Toggle**: switch between relevance-based (FTS5 rank) and chronological (newest first) ordering for search results
- **Intent Text Search**: session-level FTS5 index now includes `intent_text` column (Migration v9), enabling search by session intent/purpose
- **Session Date in Search Results**: message search result group headers and session search results now display the session start date
- **Outcome Status Badge**: session search results show outcome status (committed / tested / in-progress / quick-qa) as a badge

### Changed

- FTS5 snippet length increased from 64 to 128 characters for richer search result previews
- Search API (`search` / `searchSessions`) extended with `SearchOptions` parameter for date filtering and sort control
- Date range and sort filter changes automatically re-execute the current search query (no need to press Enter again)
- `renderSnippet` extracted to shared utility (`utils/renderSnippet.tsx`), eliminating duplication between `SearchResults` and `SessionSearchResults`
- IPC boundary adds ISO date format validation (`/^\d{4}-\d{2}-\d{2}$/`) for `dateFrom`/`dateTo` parameters
- `OutcomeStatus` values validated at runtime via `Set.has()` instead of bare type assertion
- Pagination sort order includes stable secondary key (`m.id DESC` / `s.rowid DESC`) to prevent duplicate/missing results
- Date comparison uses SQLite `date()` function for consistent timezone handling

## [1.5.0] - 2026-04-02

### Added

- **Efficiency Trend Chart** (Phase 4): daily tokens-per-turn trend line on the dashboard, togglable with Usage Trend via Usage/Efficiency switch
  - `getEfficiencyTrend()` API: aggregates `(total_input_tokens + total_output_tokens) / message_count` per day with project filter and date range
- **Waste Detection** (Phase 4): ranked list of sessions with high token consumption but no productive outcome (no commit/test)
  - `getWasteSessions()` API: filters sessions where `outcome_status NOT IN ('committed', 'tested')`, sorted by total tokens descending
  - Click-to-navigate: clicking a waste entry dispatches `SELECT_SESSION` + `SET_VIEW_MODE` to jump directly to session replay
- **Project Health Dashboard** (Phase 4): replaces Project Activity ranking with richer per-project health cards
  - Outcome distribution stacked bar (committed/tested/in-progress/quick-qa/unknown) with color coding
  - 7-day trend arrow comparing recent vs previous period session count
  - Average tokens-per-turn efficiency metric per project
  - `getProjectHealth()` API: single SQL query with `SUM(CASE WHEN ...)` for all metrics
- IPC handles for new APIs: `stats:efficiency`, `stats:waste`, `stats:project-health`
- IPC input validation uses `Number.isFinite()` for numeric parameters (rejects NaN/Infinity)

### Changed

- Dashboard data fetching uses `Promise.allSettled` instead of `Promise.all` — individual API failures no longer cascade to other dashboard cards
- `loadData` refactored from `useCallback` + separate `useEffect` to single `useEffect` with proper cancellation cleanup (fixes race condition on rapid filter changes)
- `WasteDetection` component imports shared `formatDuration()` from `utils/formatTime.ts` instead of local duplicate
- Initial project load split into independent calls (`getProjectStats` + `getProjectHealth`) to prevent mutual blocking

## [1.4.0] - 2026-04-01

### Added

- **Statistics Dashboard** (Phase 3.5-A): cross-session analytics accessible via title bar toggle button
  - **Usage Trend**: dual-axis area chart showing daily session count and token consumption, with 7D/30D/90D/All range selector
  - **Project Activity**: ranked list of projects by session count and token usage, with proportional bar indicator
  - **Tool Distribution**: donut pie chart aggregating tool usage (Read, Edit, Bash, etc.) across all sessions
  - **Tag Distribution**: donut pie chart showing tag frequency (bug-fix, refactor, testing, etc.)
  - **Work Pattern Heatmap**: 24-hour activity heatmap with average session duration display
  - Project filter dropdown: all charts respond to project selection (except Project Activity which hides when filtered)
- **Cross-Session Archaeology UI** (Phase 3.5-B): file-centric navigation and session discovery
  - **File History Drawer**: slide-in timeline showing every session that touched a file, with operation type badges (edit/write/read/discovery) and click-to-navigate
  - **Related Sessions Panel**: Jaccard similarity-based recommendations at the bottom of ChatView, showing shared files and match percentage
  - **File Chips**: expandable file list in ChatView toolbar — click any file to open its cross-session history
- `getUsageStats()` API: daily session count and token aggregation with project filter and date range
- `getProjectStats()` API: project ranking by session count and total tokens
- `getToolDistribution()` API: tool usage aggregation from CSV-encoded `tools_used` field
- `getTagDistribution()` API: tag frequency aggregation from CSV-encoded `tags` field
- `getWorkPatterns()` API: hourly session histogram and average duration
- `getRelatedSessions()` API: Jaccard coefficient similarity based on `session_files` reverse index, batched query (no N+1)
- IPC handles for all new APIs: `files:history`, `files:session`, `session:related`, `stats:usage`, `stats:projects`, `stats:tools`, `stats:tags`, `stats:patterns`
- `DistributionPieChart` reusable component for donut charts with configurable colors and labels
- `pathDisplay.ts` utility: cross-platform `basename()` and `lastSegment()` for renderer-safe path display
- `ViewMode` state (`sessions` | `dashboard`) in AppContext with title bar toggle
- `fileHistoryPath` state in AppContext for app-level FileHistoryDrawer management

### Changed

- ChatView toolbar restructured: export button wrapped in `toolbarActions` container alongside new files toggle
- All async `useEffect` hooks now include cancellation flags and `.catch()` error handling for graceful degradation
- `getFileHistory()` return type unified to `FileHistoryEntry` interface (was inline anonymous type)
- IPC optional parameter parsing extracted to `parseOptionalString()` helper (4 duplications removed)

## [1.3.0] - 2026-03-31

### Added

- **Structured summary engine** (Phase 3-A): session summaries upgraded from raw text truncation to template-based generation with three components:
  - **Intent extraction**: skips greetings/continuations ("hey", "ok", "continue"), finds the first substantive user message as session intent
  - **Activity summary**: generated from tool usage stats (e.g., "Edit×8, 5 files")
  - **Outcome inference**: two-layer system — observed signals (`gitCommitInvoked`, `testCommandRan`, `endedWithEdits`) feed into inferred status (`committed`/`tested`/`in-progress`/`quick-qa`); conservative: only labels on high confidence
- **Multi-signal tag engine**: expanded from 8 regex rules to 20+ text patterns, plus path-based inference (`.css` → ui, `test/` → testing), tool-pattern inference (heavy Read + low Edit → code-review), and outcome tags
- **Session files reverse index** (Phase 3-B): `session_files(session_id, file_path, operation, count, first_seen_seq, last_seen_seq)` table with mutation vs discovery operation types (read/edit/write vs discovery for grep/glob)
- `getFileHistory(filePath)` API: reverse lookup — which sessions touched a given file, ordered by time
- `getSessionFiles(sessionId)` API: forward lookup — which files a session operated on, with operation type
- Noise path filtering: `node_modules/`, `.git/`, `dist/`, `build/`, `.next/`, `.cache/`, `.vite/`, `coverage/` excluded from file index
- Session duration display in sidebar (`12m`, `1h30m`)
- Outcome status badge in sidebar with color-coded tags (committed=green, tested=blue, in-progress=yellow, quick-qa=purple)
- `summary_version` field for safe rule iteration and backfill tracking
- `formatDuration()` utility for human-readable duration formatting

### Changed

- **DB schema**: migration v8 adds `intent_text`, `outcome_status`, `outcome_signals`, `duration_seconds`, `summary_version` to `sessions` table; creates `session_files` table with composite primary key and path/session indexes
- Session list title now shows `intentText` (smart extraction) instead of raw `title` (naive truncation), falling back to `title` when intent is empty
- Existing sessions are force re-indexed on upgrade (migration v8 clears `file_mtime`) to populate new fields
- `summarizeSession()` return type changed from flat `SessionSummary` to `{ summary, sessionFiles }` to co-produce reverse index data
- `filesTouched` cap increased from 20 to 30 entries
- Outcome inference evaluates concrete signals (commit/test) before quick-qa check, preventing short but productive sessions from being misclassified

## [1.2.0] - 2026-03-31

### Added

- **Token Insights Engine** (Phase 2.6): heuristic rules that automatically interpret Token Budget charts, turning raw data into actionable insights
- `insightEngine.ts`: 5 insight rules — Context Spike detection, Context Limit warning, Cache Efficiency assessment, Output Hot Spot detection, Growth Rate analysis
- `InsightsPanel` component: severity-coded insight list (critical/warning/info/good) with expand/collapse for 3+ insights
- Insights integrated into TokenBudgetPanel below CostHeatBar

### Changed

- **Roadmap restructured** (PHASE-2-3.md): Phase 4 (cross-session archaeology) split and pulled forward into v1.3.0–v1.4.0; auto-updater deferred to v1.5.0+ pending code signing

## [1.1.0] - 2026-03-31

### Added

- **Context Budget visualization** (Phase 2.5): token usage tracking and charts for every session
- Parser extracts `message.usage` fields from JSONL (input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens, model)
- `getSessionTokenStats` IPC API returning per-turn token breakdown with cache hit rate and model distribution
- TokenBudgetPanel: expandable panel in ChatView toolbar with toggle button
- TokenSummaryCard: 4-cell grid showing Total Input, Total Output, Cache Hit Rate, and Model(s) with multi-model percentage display
- ContextGrowthChart: recharts stacked area chart (New Input / Cache Creation / Cache Read) with 200K/1M context limit reference line toggle
- TokenBreakdown: donut pie chart showing Cache Read / Cache Creation / New Input / Output token type proportions
- CostHeatBar: horizontal heat bar visualizing per-turn output token intensity with automatic binning for sessions >200 turns
- TokenHeatGutter: inset box-shadow heat indicator on assistant message bubbles — green for good cache hits, red for high context delta
- Session list token badge: total token count (input + output) displayed next to message count
- Session list sort toggle: switch between Time (default) and Tokens ordering
- Shared `formatTokens()` utility for consistent token number formatting across components
- Shared `TOKEN_COLORS` and `CHART_TOOLTIP_STYLE` constants for chart visual consistency

### Changed

- **DB schema**: migration v7 adds `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_creation_tokens`, `model` columns to `messages` table; adds `total_input_tokens`, `total_output_tokens` to `sessions` table
- Existing sessions are force re-indexed on upgrade (migration v7 clears `file_mtime`) to populate token fields
- ChatView toolbar layout changed from `flex-end` to `space-between` to accommodate Token Budget button
- Extracted `MessageRow` type and `mapMessageRow()` helper in database.ts to reduce duplication across `getMessages()` and `getMessageContext()`
- TokenBudgetPanel layout: ContextGrowthChart and TokenBreakdown displayed side-by-side in grid, CostHeatBar below
- MessageBubble receives resolved `HeatInfo` instead of full Map for better `memo` stability

### Fixed

- FTS5 search query injection: internal double quotes now escaped before wrapping (`fts5QuoteIfNeeded`), applied consistently to both `search()` and `searchSessions()`
- IPC `message:context` range parameter clamped to [0, 10] to prevent unbounded DB scans
- TokenBudgetPanel handles IPC errors gracefully with error state display instead of blank expanded panel
- CostHeatBar: no longer shows fake `max: 1` when all turns have zero output tokens
- Token heat gutter uses inset `box-shadow` instead of `border-left` to avoid overriding theme-specific assistant borders (timeline/terminal)
- `Math.max(...spread)` replaced with `reduce` in TokenHeatGutter and CostHeatBar to prevent stack overflow on large sessions

## [1.0.0] - 2026-03-30

### Added

- **Session auto-summary** (Phase 2-1): heuristic-based session summaries generated at index time — intent/conclusion text, auto-tags (bug-fix, refactor, testing, deployment, auth, ui, docs, config), files touched, and tool usage stats
- **Search context preview** (Phase 2-2): expandable ▸ button on each search result showing 2 messages before/after the match, loaded on demand via `getMessageContext()` API
- **Session-level search** (Phase 2-3): new "標籤/檔案" search mode that queries session title, tags, file paths, and summary text via dedicated `sessions_fts` FTS5 index
- Search type toggle in SearchBar: switch between "對話" (message content) and "標籤/檔案" (session metadata)
- `SessionSearchResults` component for session-level search display with tag badges
- Session list now shows auto-tags (up to 3) and file count per session

### Changed

- **DB schema**: migration v5 adds `summary_text`, `tags`, `files_touched`, `tools_used` columns to `sessions` table; migration v6 adds `sessions_fts` FTS5 virtual table
- Session list item height increased from 56px to 80px to accommodate tag row
- Existing sessions are force re-indexed on upgrade (migration v5 clears `file_mtime`) to populate summary fields
- FTS5 session search auto-quotes queries containing `/`, `.`, `-`, `\` for tokenizer compatibility

### Fixed

- Search results context preview uses `useRef` for cache to avoid unnecessary re-renders
- `indexSession()` uses `lastInsertRowid` instead of redundant SELECT for FTS5 sync
- File count badge shows "20+" when `filesTouched` is capped at 20 entries
- Session tags and file count display even when only one is present (not gated on tags alone)

## [0.9.1] - 2026-03-30

### Added

- Windows build support: NSIS installer + ZIP in release pipeline
- Auto VACUUM after DB migration to reclaim disk space
- Platform-specific artifact naming (`mac-`/`win-` prefix)

## [0.9.0] - 2026-03-30

### Added

- DB migration system: `schema_version` table with automatic migration runner
- Search pagination: 30 results per page with "Load More" button
- Search results grouped by session: collapsible session groups with match count badges
- Archived sessions: JSONL files deleted from disk are preserved in DB as "已封存" instead of being permanently deleted
- `message_content` and `message_archive` side tables for data preservation

### Changed

- **Breaking (DB schema)**: `messages` table split into 3 tables for search performance — `content_json` moved to `message_content`, `raw_json` moved to `message_archive`. Existing DBs auto-migrate on startup (~60-90s for large DBs)
- FTS5 snippet context expanded from 32 to 64 tokens
- FTS5 snippet delimiters changed from `<mark>` HTML to Unicode Private Use Area sentinels (U+E000/U+E001) to prevent UI glitch when indexed content contains literal `<mark>` text
- `removeStaleSessionsExcept()` renamed to `archiveStaleSessionsExcept()` — sets `archived=1` instead of deleting
- Search API returns `SearchPage` (with `results`, `offset`, `hasMore`) instead of flat `SearchResult[]`
- Search scope preserved across pagination (fixes bug where "Load More" used wrong project filter)

### Fixed

- Archived sessions re-index correctly when JSONL file reappears (even if mtime unchanged)
- Migration v1 uses `INSERT OR IGNORE` to prevent UNIQUE conflict on partial migration recovery
- Search `limit` hard-capped at 100 as defense-in-depth
- IPC search query length limited to 500 characters
- Collapsed search groups reset on new search query

## [0.8.0] - 2026-03-29

### Added

- Syntax highlighting for code blocks via highlight.js `atom-one-dark` theme
- Local font bundling: all 6 font families (7 woff2 files, ~402 KB) shipped with the app — fully offline, no Google Fonts CDN dependency

### Changed

- CSP tightened: removed `fonts.googleapis.com` and `fonts.gstatic.com` from `style-src` and `font-src`
- Removed phantom `Geist Mono` from Timeline theme font stack (was never bundled)
- `highlight.js` promoted from transitive to direct dependency

## [0.6.0] - 2026-03-29

### Added

- GitHub Release update checker: detects new versions on app launch and shows a notification banner in the sidebar
- Update banner with "下載" (opens GitHub Release page) and "略過" (dismisses for current session) buttons
- Terminal theme-specific styling for update banner (outline-style buttons for better contrast)
- Version comparison utility with numeric (not lexical) semver parsing
- Runtime type validation for GitHub API responses

## [0.5.2] - 2026-03-29

### Fixed

- Color contrast WCAG AA compliance for all three themes:
  - Timeline: `--color-text-muted` #94A3B8 → #6B7994 (2.47:1 → 4.67:1)
  - Archive: `--color-text-muted` #9A8E7D → #706658 (2.8:1 → 4.97:1)
  - Terminal: `--color-text-muted` #4A5068 → #9298AC (2.15:1 → 6.11:1)
  - Terminal: `--color-text-secondary` #7A8194 → #8D95A8
  - Terminal: `--color-border` #2E3140 → #3D4255 (dashed separators more visible)
- Focus management: search jump now moves focus to target message (`tabIndex={-1}` + `el.focus()`)
- Path hardcoding in `ProjectList.tsx`: replaced `/Users/` prefix with cross-platform regex
- Search bar missing loading state: input disables with "搜尋中..." placeholder during query

## [0.4.0] - 2026-03-29

### Added

- Full-text search UI: SearchBar with Enter-to-search, scope toggle (all/current project)
- SearchResults with FTS5 snippet preview, click-to-jump with scroll + pulse animation
- MessageBubble search highlight (`<mark>`) for user messages
- Markdown export: session → `.md` file with metadata table, user/assistant messages, tool `<details>` blocks
- Export button in ChatView toolbar with native save dialog
- Dynamic backtick fence (`makeFence`) for safe code block export
- Title bar drag region for macOS `hiddenInset` window

### Fixed

- Same-session search jump: effect now triggers on `targetMessageId` change (not just `loading`)
- Search excludes non-rendered message types (`last-prompt`, `queue-operation`)
- Removed redundant `pendingScrollRef` in favor of direct `targetMessageId` usage

### Changed

- Exporter extracts tool blocks once per message (was parsed twice: filter + render)

## [0.3.0] - 2026-03-29

### Added

- Sidebar semantic markup (`<header>`, `<section>`, `<h1>`/`<h2>`, `aria-labelledby`)
- ToolBlock keyboard focus style (`:focus-visible`)
- ToolBlock emoji `aria-hidden` for screen readers
- Placeholder empty state with chat bubble SVG icon
- Production CSP via `session.webRequest.onHeadersReceived` (main process)
- `postinstall` hook for automatic `electron-rebuild`
- `rollupOptions.external` for `better-sqlite3` in electron-vite config
- `asarUnpack` for `better-sqlite3` in electron-builder config

### Fixed

- System message color contrast (`#856404` → `#664d03`, 7.04:1 ratio, WCAG AA)
- CSP `script-src 'self'` blocking Vite dev server inline scripts
- `better-sqlite3` native module ABI version mismatch (NODE_MODULE_VERSION 127 vs 130)

### Changed

- `useSession` hook refactored from 4x `setState` to single `useReducer` dispatch

## [0.2.0] - 2026-03-28

### Added

- Sidebar component with project list, session list, and indexer status (Task 5-6)
- ChatView with MessageBubble, ToolBlock, and markdown rendering (Task 5-6)
- AppContext with `useReducer` for global state management
- `useSession` and `useIndexerStatus` custom hooks
- CSS module styling with design token system (`global.css`)
- Rehype plugin pipeline for syntax highlighting and sanitization

### Fixed

- Rehype plugin order: `rehypeSanitize` before `rehypeHighlight`
- Indexer refetch optimization
- 3 high-severity security issues
- Render-phase derived state for loading reset

## [0.1.0] - 2026-03-27

### Added

- Electron + React + TypeScript + Vite project skeleton (Task 1)
- Scanner + Parser modules for JSONL conversation files (Task 2)
- Database + Indexer modules with better-sqlite3 (Task 3)
- IPC communication layer with invoke/handle pattern (Task 4)
- Content Security Policy and window security hardening
