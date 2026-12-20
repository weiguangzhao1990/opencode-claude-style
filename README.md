# Claude-style OpenCode UI

A charcoal + soft-orange theme and a small TUI sidebar for **OpenCode V2**. Tested against **OpenCode 2.5.1** (`@opencode/plugin/tui` 2.5.1).

> Unofficial community project, not affiliated with OpenCode or Anthropic. "OpenCode" and "Claude" are trademarks of their respective owners.

## What you get

- **`themes/claude-style.json`** — a complete V2 dark theme: charcoal surfaces, `#D97757` orange, `#6A9FB5` cold blue, warm low-saturation syntax, muted brick-red/amber feedback.
- **`src/tui.tsx`** — a TUI plugin (`claude-style-ui`) with:
  - task panel, max 5, Claude-style checkbox markers `[✓]` `[•]` `[-]` `[ ]`; cancelled tasks are struck through
  - live task progress: a 10-cell bar, `done/total · %` in the header, bold active row, and the visible window follows the active task when a list is longer than 5. It updates live on tool/execution events when the agent plans first, then makes one `todowrite` call per task transition (finished task `completed`, next `in_progress`) plus one when the last task finishes; the server part injects a compact workflow rule only when the request exposes a task-capable tool, so agents actually keep the panel moving without paying for the prompt when the tool is unavailable
  - hidden automatically when OpenCode's own Todo panel is showing a native todo list, so tasks are never listed twice
  - active-file panel with filename, colored `A/M/D/R` status, last-modified time, plus total `+added/-removed` line counts in the header
  - click a file row to preview that file in the review dialog; `+N more` opens the changed-file picker
  - optional sidebar extras that only appear when they have data: **Agents** (subagent sessions, click to open, max 4 with `+N more`), **Background** (running non-subagent jobs, max 3 with `+N more`), **Activity** (recent non-file tool calls, newest first, 3 shown with `+N more` and a total count)
  - one unified **Review changes** action (`Ctrl+Shift+O`) → OpenCode's built-in diff viewer when `session.diff()` has data, otherwise the local review dialog, plus command-palette entries
  - Claude Code-style execution status under the prompt (`✻ Thinking… (esc to interrupt · 3s)` / `✻ Worked for 3s`) **with OpenCode's original animated blocks spinner preserved beside it**; the running phrase names what the active tool is working on (`Editing src/tui.tsx…`, `Reading package.json…`, `Running bun run check…`); while a task is in progress it adds `· Task 2/5 <activeForm or title>`
  - **stall detection that is not a time-only heuristic** — it classifies status, observable activity heartbeats, the active tool kind, pending permission/form/question input, retries, compaction, and idle sessions that still claim a running tool. Real stalls get `[Restart]` / `[Retry]` (and optional opt-in `[Auto:on]`), slow shell/agent/web tools stay informational, and waiting-for-you/retrying/completed output never raise an alarm
  - the native blocky **pixel `opencode` wordmark** ("open" in muted gray, "code" in base white, faint gray inner fills) above a **masthead row** spanning the same 37 columns: the calendar date with weekday (`YYYY-MM-DD · Www`, e.g. `2026-12-18 · Fri`) left-aligned in `text.faint` and the live **`HH:MM:SS` clock** right-aligned in `text.muted`, drawn as terminal blocks at the top of the sidebar content (prepended before the host's MCP/Context panels), with its timer cleaned up on unmount. The 39-column mark is drawn in 37 columns by narrowing four letter gaps to half a cell, so every letter keeps its 4×5 block shape
  - **five colour-coded activity sweep lines** under the header, each with its own colour family: 1 thinking orange (reasoning stream + planning), 2 answering cold blue (reply text stream + interactive questions), 3 command green (shell tool), 4 files amber (file or search tools), 5 network coral red (web, subagent or other tools). Only the line(s) for the current activity carry a comet — there are **no grey ambient comets**; untouched lines stay clean hairlines. An executing activity outside those five mappings (model latency before the first token, gaps between steps, retry waits, compaction, or an undetected tool) is assigned the **next line in cyclic order** 1→2→3→4→5→1, so extra states sweep across the whole staff instead of stopping or always using line 1. While an activity persists it loops repeatedly on that same line (long thinking keeps sweeping line 1); when the activity changes, the old line drains its current pass before resting and the new line enters from the left. When the run stops all five lines rest clean, and the timer is cleaned up on state changes and unmount
  - mouse actions fire on mouse up, so clicking **Review changes** (or a file/agent row) cannot be swallowed by the host dialog overlay's backdrop close
  - first-load failures never leave the sidebar stuck on “Loading…”: the loader catches host-store errors and keeps the last good view
  - opens the sidebar by default on the first session view, even on narrow windows
  - no Context clutter: `-Activate` adds `"plugins": ["-opencode.sidebar.context"]` to `cli.json` to hide the built-in **Context** panel; the sidebar footer shows only the **Review changes** row (no token, `% used` or spend lines)
  - loading toast, empty states, thin separators, semantic theme colors
  - performance under long sessions: latest-turn loading stops at the newest user prompt (usually one 200-message page); `extractTasks`, `extractActivityOverview`, `mergeFiles`, and `messageListSignature` are memoized per message-array reference with an O(1)-ish tail fingerprint (streaming text deltas hit the cache instead of rescanning the transcript); Tasks/Files/Activity/diff signals skip updates when data is unchanged; the 1 s sidebar watcher stats the task file before reading it and only advances the health clock while a run or unfinished tool is active; the prompt status task memo is event-driven instead of re-reading the store on the 500 ms timer; the fallback diff cache is keyed by content signatures, per-file diff cache skips unchanged files, the activity scan allocates only the newest three entries while counting the rest, and the Review patch viewport renders only visible rows
  - low model-token overhead: the server part's model-facing text is kept terse — a one-sentence `todowrite` description, no redundant schema property descriptions or strictness boilerplate, a ~330–375-character workflow instruction, and one-line tool results (`Saved N tasks.` / `Cleared.`). The instruction is skipped entirely when a populated tool map exposes neither `todowrite` nor Code Mode's `execute`, and its Code Mode calling hint is only included where `todowrite` is not exposed directly. The agent is asked for **one `todowrite` call per task transition** (finished task `completed` and next `in_progress` in the same call) instead of two calls per task; since every call sends the full list and stays in the transcript, this matters more than wording: for a 5-task run tool traffic drops from about **880 → 480 tokens** (11 → 6 calls at ~71 tokens of input each), and the five dropped calls no longer sit in later requests' context. Per-request overhead with `gpt-tokenizer` (o200k_base estimate): instruction + tool description + schema is **166 tokens** in Code Mode and **155** with a direct `todowrite` tool, down from **388** originally (~57–60% less); each `todowrite` result is **9 tokens**, down from **28**
  - cleanup for every listener, timer, slot, and dialog
- **OS launch scripts** for Windows, Linux, and macOS. These are OS-level integrations, not plugin code.
- Install scripts and a theme validator.

## Reality check (important)

The original request contained three assumptions that do not match OpenCode V2. The implementation uses the real V2 APIs and does **not** pretend otherwise:

| Assumption | Reality in V2 |
| --- | --- |
| `~/.config/opencode/tui.json` | V1. V2 uses `~/.config/opencode/cli.json` with `theme.name` / `theme.mode`. |
| There is a session todo API / built-in `todowrite` | There is no public session-todo API. V2's `todowrite` tool is experimental and off by default, so this package registers its own `todowrite` tool, saves the latest list per session, and also reads compatible todo tool calls. If a native todo list is present, OpenCode's own Todo panel shows it and this plugin hides its Tasks section. |
| A plugin can open an external editor | `context.client` is an HTTP client, not a shell. A TUI plugin cannot launch an editor. The OS right-click scripts handle launching. |

Also:

- **Review changes uses OpenCode's built-in diff viewer when `session.diff()` has data** (`diff.open`, the same panel as `/diff`, git-backed workspaces with snapshots). It follows the charcoal theme, runs the host's syntax highlighter (keywords, strings, comments, numbers are colored from `theme.syntax`), and does not black-screen on OpenTUI 0.9.x.
- **A specific file row never delegates to the built-in viewer** (which only shows the whole session): it opens the plugin's two-pane review dialog directly on that file, using `session.diff()` when available or the reconstructed latest-turn patches otherwise. `+N more` / **Jump to a changed file** open the picker first.
- **When `session.diff()` is empty** — for example in a plain folder that is not a git repository, where OpenCode records no snapshots and the built-in viewer only says “No changes to show” — the plugin reconstructs the **latest turn's cumulative per-file patches from edit/write tool calls** and opens a full, scrollable, syntax-colored review dialog labeled `Latest turn`. Sidebar Files and its `+/-` totals use the same fallback.
- `opencode-diff-review` is a separate legacy plugin whose page was built for OpenTUI <0.8 and uses hardcoded GitHub-dark colors; it can black-screen here. It is no longer installed or preferred by default — only tried if the built-in viewer is missing.

## Install

### Windows (PowerShell)

From this folder:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1 -Activate -ContextMenu -TerminalSize
```

What that does:

- copies the theme to `%USERPROFILE%\.config\opencode\themes\claude-style.json`
- copies the plugin to `%USERPROFILE%\.config\opencode\plugins\claude-style-ui\`
- copies the Windows launchers to `%USERPROFILE%\.config\opencode\launch\` (`opencode-here.cmd` + `open-opencode.ps1`)
- with `-Activate`, backs up and updates `cli.json`: selects the theme, keeps your keybinds, defaults `diffs.source` to `"turn"` (Last turn) so Review changes opens the session's own changes, and adds `"-opencode.sidebar.context"` to `plugins` so the host's Context block stops rendering at the top; the sidebar footer shows only the Review changes row, with no token/usage/spend lines
- with `-ContextMenu`, adds **Open in OpenCode** to the Explorer right-click menu
- with `-TerminalSize`, sets Windows Terminal's default window to **170x48** (the launcher also passes `wt --size 170,48` and centers the new window on the screen's working area)

Omit the switches if you only want the files. `-DiffReview` still copies the vendored `opencode-diff-review` plugin as an optional legacy fallback, but it is **not recommended** and not installed by default (it can black-screen on OpenTUI 0.9.x). If it is currently installed, move `%USERPROFILE%\.config\opencode\plugins\opencode-diff-review` out of `plugins\` (for example into `plugins-disabled\`) so it stops loading.

Restart OpenCode after installing a theme or plugin, and open a **new terminal window** for a changed default size to apply.

### Linux / macOS

```bash
./scripts/install.sh --activate
```

Or install only the files:

```bash
./scripts/install.sh
```

Add `--context-menu` to install the Linux `.desktop`/Nautilus entries (Linux only; on macOS it prints the Automator steps). `--diff-review` still copies the vendored `opencode-diff-review` as a legacy fallback, but it is not needed for Review changes. With `--activate`, `install.sh` uses `jq` to back up `cli.json`, select the theme, default `diffs.source` to `"turn"`, add the two keybinds, and append `"-opencode.sidebar.context"` to `plugins`; without `jq` it prints the JSON to add by hand.

### Manual install

```bash
mkdir -p ~/.config/opencode/themes
mkdir -p ~/.config/opencode/plugins/claude-style-ui/src
cp themes/claude-style.json ~/.config/opencode/themes/
cp index.ts tui.ts ~/.config/opencode/plugins/claude-style-ui/
cp src/server.ts src/task-store.ts src/tui.tsx ~/.config/opencode/plugins/claude-style-ui/src/
```

Then set the theme in `~/.config/opencode/cli.json`:

```json
{
  "$schema": "https://opencode.ai/v2/cli.json",
  "theme": {
    "name": "claude-style",
    "mode": "dark"
  },
  "diffs": {
    "source": "turn",
    "wrap": "word"
  },
  "session": {
    "sidebar": "auto"
  },
  "keybinds": {
    "claude-style.diff.open": "ctrl+shift+o",
    "session.sidebar.toggle": ["<leader>b", "ctrl+shift+b"]
  }
}
```

The theme filename becomes the theme name. Theme files are loaded at startup, so restart OpenCode; after that, `/themes` also works.

The plugin is discovered from `~/.config/opencode/plugins/claude-style-ui/tui.ts`. No `opencode.json` entry is needed for a locally discovered plugin.

## Use

### Sidebar

The sidebar is prepended to `sidebar.content` (so it starts right below the host's session title, above the host's MCP and other native panels) and contains, from top to bottom:

- **Brand + clock** — the native OpenCode home-screen wordmark redrawn in terminal blocks: `open` in muted warm gray (`text.muted`), `code` in base white (`text.base`), subtle inner fills one step above the sidebar surface (`background.raised.base` for `open`, `background.raised.high` for `code`), above a 37-column masthead row: `formatClockDate` renders the local calendar date plus weekday (`YYYY-MM-DD · Www`, `text.faint`) flush left and `formatClock` renders the live `HH:MM:SS` time (`text.muted`) flush right, both ticking together so the date rolls over at midnight. The mark uses four rows of half-block / quadrant characters plus one stamp row. The sidebar content slot is 37 columns wide while the native mark is 39, so four one-column gaps are narrowed to half a cell (split cells use quadrant blocks and, in three cells, drop a half-pixel of inner fill) instead of dropping pixels, keeping every 4×5 letter shape. The clock interval is cleared on unmount.
- **Activity sweep** — five thin `─` lines (`border.base`, 35 columns × 5 rows) under the header with three-tone colour families from theme tokens (`sweepColor`): 1 `thinking` orange (`text.action.primary` hovered/base/pressed) for reasoning deltas and `plan`/todo tools, 2 `answering` cold blue (`text.action.secondary` hovered/base/pressed) for reply text deltas and `interactive` questions, 3 `command` green (`text.feedback.success.base` → `.muted` → `diff.highlight.added`) for an active `shell` tool, 4 `files` amber (`syntax.number` → `text.feedback.warning.base` → `.muted`) for an active `file`/`search` tool, 5 `network` coral red (`text.action.destructive` hovered/base/pressed) for an active `web`, `agent` or `unknown` tool. Only the active line(s) carry a 9-cell comet; untouched lines stay plain hairlines — there are **no grey/ambient comets** at all. Executing states outside those five mappings (model latency before the first token, gaps between steps, retry waits, compaction, undetected tools) pick the **next line in cyclic order** via `sweepFallbackChannel` (1→2→3→4→5→1), advancing only when a new activity/event arrives; while that activity persists the comet keeps looping on the same line, and a persistent mapped state such as long thinking keeps looping on its own line (line 1). The comet moves at 40 ms per column (~25 fps, matching the prompt spinner): head `●` plus two heavy `━` cells, three heavy/mid cells, and a fading tail `─ ─ ╌`. Each active track loops through the 43-step cycle (head 0→34, tail exits at 42, wrap straight to 0 with no dead rest). Switching activities never cuts a pass short: the old line keeps draining its CURRENT pass until step 42 (tracked with an explicit `stopAt` deadline, so a line that has already looped many times still finishes cleanly and then stops), while the new line enters from column 0; reactivating a draining line continues its pass. Stream activity expires after `SWEEP_STREAM_WINDOW_MS` (1.8 s) without a delta and is reset on execution start/end/idle. The ticker follows only the running boolean, so transitions between executing sub-states never restart the timer. Stopped runs (idle, done, awaiting-user, suspect, stalled, orphaned, failed) list no channels, return no timer from `sweepTimerMs`, and draw all five lines as clean plain hairlines. The interval is cleared on state changes/unmount.
- **Run health** (only when something needs attention) — hidden for idle, done, retrying, compacting, and waiting-for-input states. A slow long-running tool shows an informational line with `[Restart]` only; a quiet run past the grace window shows a warning with `[Restart]`; a confirmed stall or an idle session still claiming a running tool shows `[Restart]` and `[Retry]`; a failed turn shows `[Retry]`. The `[Auto:off]` / `[Auto:on]` toggle restarts only confirmed stalls/orphans, at most twice with a 15s cooldown, and is off by default (persisted through `storage.store`).
- **Tasks** — from the latest `todowrite`-style tool call. The server part registers a small `todowrite` tool, saves the latest list per session under `~/.local/share/opencode/claude-style-ui/tasks/` (or `$XDG_DATA_HOME/opencode/claude-style-ui/tasks/`), and injects a concise workflow rule into session requests that expose `todowrite` or Code Mode's `execute`: publish the complete plan first, then make one call per task transition (mark the finished task `completed` and the next `in_progress` together) and one when the last task finishes. The schema, description and one-line result (`Saved N tasks.` / `Cleared.`) are intentionally minimal so the tool adds little token overhead; requests without a task-capable tool skip the instruction entirely, and the Code Mode calling hint is only added where `todowrite` is not exposed directly. Because lists are saved per call, the panel also updates when the tool runs through Code Mode (recorded as `execute`), and the sidebar refreshes on tool/execution events. The TUI also reads `todos`, `items`, `tasks`, or `task_list` arrays from other todo tools (and optional `activeForm` / `active_form` phrases). It shows at most 5 rows with checkbox markers `[✓]` done, `[•]` active, `[-]` cancelled (struck through), and `[ ]` pending; the active row is bold. The header shows live progress as `done/total · percent%` (cancelled tasks are excluded from the total), with a 10-cell `■`/`⬝` progress bar underneath in the accent and border colors. When a list has more than 5 tasks the window scrolls to keep the active task visible, with clickable `+N earlier · Show all` / `+N more · Show all` counts; clicking expands every task in the list (the host sidebar scrolls if needed), and `Show fewer` collapses back to the 5-row window. If OpenCode's own **Todo** panel is showing a native `todowrite` list for the session, this Tasks section hides itself so the list is never shown twice. If no task list has been written yet, it shows `No tasks in this session`. **Auto-finish:** when a run ends successfully (`done`), any task the agent left `pending` or `active` is closed automatically and saved back to the task store, so a forgotten final `todowrite` can never leave stale open rows behind; once every counted task is done the panel shows the `4/4 · 100%` summary, keeps the checked task rows visible, and adds the green `✓ All tasks completed` line. When a fresh run starts before the agent has published a new list, those completed rows stay visible dimmed under `Previous turn` with `Waiting for new task list…` (so the panel never blanks out), and are replaced as soon as the new `todowrite` arrives. A still-running or failed run never triggers auto-finish.
- **Files** — files touched by `read`/`view`/`edit`/`write`/`patch`-style tool calls, merged with `session.diff()`. Each row starts with its colored status letter:
  - `A` added (green)
  - `M` modified (orange)
  - `D` deleted (red)
  - `R` read-only (faint)
  - Time is the tool completion time, or the session's last-updated time for diff-only files.
- The Files header shows the file count plus session totals in diff colors: `✻ Files  5  +42 -17` (`+` green, `-` red).
- Click a file row to preview that file in the review dialog (even when the built-in viewer is available). `+N more` opens the changed-file picker.

All clickable rows (Review changes, file rows, Files `+N more`, agent rows) run their action on **mouse up**. OpenCode's dialog overlay closes on a backdrop mouse up; opening a dialog from mouse down let the matching release land on the freshly mounted backdrop and immediately dismiss the dialog, which looked like a flash-close. There is a regression test for this in `test/sidebar-mouse.test.tsx`.

Section headers use `✻` in the soft-orange accent (`✻ Tasks`, `✻ Files`, …), matching the rest of the charcoal theme.

#### Extras in the remaining sidebar space

Three compact sections fill the leftover vertical space. Each one is **hidden completely when it has nothing to show**, so the sidebar stays clean:

- **Agents** — child/subagent sessions from `data.session.family(sessionID)`. Shows running children plus those updated in the last 10 minutes, running first then newest, max 4 with `+N more`. Markers: `●` running (orange), `✓` succeeded (green), `✗` failed (red), `○` idle (faint); right side shows running/total (or total) and the last-updated time. Click a row to navigate to that session.
- **Background** — running jobs from `data.job.list(sessionID)` other than subagents (subagents live in Agents). Shell jobs show their title or the first line of the command; other kinds show title or a friendly kind name (`Code mode`, `Image`, `Video`). Max 3 with `+N more`.
- **Activity** — the 3 most recent tool calls that are **not** file tools (Files covers those) and **not** todo calls (Tasks covers those): shell commands, searches, web fetches, agents, questions, code-mode scripts. The header shows the total count for the session and overflow appears as `+N more`. Markers `✓` done, `●` running, `✗` error; shows a short tool name and target (command / pattern / query / URL / description / `script`). Updates on `session.tool.called/success/failed`.

Total lines are bounded to keep the panel compact in a 170x48 window: Tasks ≤5 single-line rows, Files ≤5, Agents ≤4, Background ≤3, Activity ≤3. With Tasks, Files and Activity populated (the common case) everything fits without scrolling; if every optional section is populated at once, the host's sidebar scrolls.

#### Showing and hiding the sidebar

**Opens by default.** OpenCode's own `session.sidebar` setting only has `auto` and `hide`; `auto` shows the sidebar only above **120 columns** (minus the vertical tab strip), and toggling it closed persists `hide`. To make it default-open without those two traps:

- on the first session view of each TUI launch, the plugin checks the host's `session.sidebar.toggle` command title. If it says **Show sidebar**, it dispatches one toggle, which restores `auto` and force-opens the sidebar even on a narrow window. If it already says **Hide sidebar** (the host auto-opened its native sidebar before the plugin loaded), it closes and reopens the sidebar once after 150 ms so the content slot remounts with this plugin's sidebar instead of staying on the host's native panel. The attempt is remembered in ephemeral storage, so closing the sidebar afterwards sticks for the rest of the run and survives plugin hot reloads.
- the Windows Terminal default window is now **170x48** (set by `scripts\install.ps1 -TerminalSize` / `os\windows\set-terminal-size.ps1`), and the right-click launcher (`opencode-here.cmd` → `open-opencode.ps1`) launches `wt --size 170,48` and **centers the new window** in the monitor's work area (clamping it if the screen is smaller). Open a new window for the size to apply.

Use the toggle to close or reopen it:

| Action | Keys |
| --- | --- |
| Toggle sidebar (default) | `Ctrl+X` then `B` (`<leader>b`) |
| Toggle sidebar (installer adds this) | `Ctrl+Shift+B` |
| Toggle from command palette | search “Show sidebar” / “Hide sidebar” |

On a narrow terminal, `Esc` closes the forced-open sidebar again.

To confirm the TUI part loaded, inspect `~/.local/share/opencode/claude-style-ui/tui.json`. It is rewritten on each plugin load and records the OpenCode version, PID, slots, and commands. The server log only covers the server part.

### Keybind and palette

| Action | Default |
| --- | --- |
| Review changes | `Ctrl+Shift+O` |
| Restart / resume stalled run | `Ctrl+Shift+R` |
| Toggle sidebar | `Ctrl+Shift+B` or `Ctrl+X B` |
| Command palette: **Review changes** | search “Claude Style” |
| Command palette: **Jump to a changed file** | search “Claude Style” |
| Command palette: **Claude Style: restart stalled run** | search “Claude Style” |
| Command palette: **Claude Style: toggle auto-restart on confirmed stalls** | search “Claude Style” |
| Command palette: **Claude Style: capabilities and limits** | search “Claude Style” |

Change the keybind in `cli.json`:

```json
{
  "keybinds": {
    "claude-style.diff.open": "ctrl+shift+y"
  }
}
```

`Ctrl+Shift+D` is **not** used because it is OpenCode's `input.delete.line` binding.

### Stall detection and recovery

Elapsed run time alone never raises an alarm. The classifier combines session status (`running` / `idle`), the last observable activity heartbeat from session/tool/stream events, the active tool kind, pending permission/form/question/inbox input, host retry and compaction state, and idle transcripts that still contain an unfinished tool:

| Situation | State | Sidebar / actions |
| --- | --- | --- |
| Permission, form, question, or interactive tool waiting on you | `awaiting-user` | Quiet; no alarm, no duplicate row |
| Provider retry backoff | `retrying` | Quiet; host owns retries |
| Compaction in progress | `compacting` | Quiet; only reported as suspect if stale for 5 minutes |
| Active streaming deltas | `working` | Quiet |
| Quiet shell / agent / web / other tool (≥60s quiet) | `long-tool` | Informational `Command still running · 2m 5s`, detail `Running bun run check`; `[Restart]` only, never auto-restarted |
| Quiet file/search/plan tool or model step (≥60s quiet) | `suspect` | Warning `No activity for 1m 5s · still working?`; `[Restart]` only |
| Still quiet at ≥120s | `stalled` | Error `Stalled: no activity for 2m 5s`; `[Restart]`, `[Retry]`, optional auto-restart |
| Host says idle but transcript still has a running tool beyond 8s grace | `orphaned` | Error `Session stopped mid-tool`; `[Restart]`, `[Retry]`, optional auto-restart |
| Latest turn ended in an error | `failed` | Error `Last run failed` with a clipped error; `[Retry]` / `[Restart]`, never auto-restarted |
| Idle or latest turn succeeded | `idle` / `done` | Quiet even if it has been idle for hours |

Manual recovery actions:

- **Restart** (`Ctrl+Shift+R` or `[Restart]`): interrupts the run if it is still active, waits a bounded time for it to stop, then sends `Continue from where you left off.`. Invoked on a clean idle session it reports “Session is idle — nothing to restart.” instead of inventing a prompt.
- **Retry** (`[Retry]`): interrupts if needed and replays the latest user prompt (falling back to the continuation prompt).
- **Auto-restart** (`[Auto:off]` / `[Auto:on]` or command palette): off by default and persisted; only confirmed `stalled`/`orphaned` states qualify, never `long-tool`/`suspect`/`failed`; max 2 attempts, 15s cooldown, reset on session switch, manual recovery, completion, or idle. Long-running tools can still be restarted manually at any time.

**The built-in Context block stays hidden.** `cli.json` disables OpenCode's built-in Context block with `"plugins": ["-opencode.sidebar.context"]`. The earlier context-warning row, its `[Compact]` button, usage polling, and token/cost display remain removed: the plugin never calls `experimental.session.contextUsage()` and does not render tokens, `% used` or `$ spent` in the sidebar footer.

### Review changes (what used to be `review` and `diff`)

There is now **one** action, **Review changes**, shown once at the bottom of the sidebar (`✻ Review changes  <shortcut>`). The old separate `diff` row in the sidebar body and `review` row in the footer were the same action under two names; both are gone.

Clicking it, running the command, or pressing `Ctrl+Shift+O` resolves in this order:

1. **OpenCode's built-in diff viewer (when `session.diff()` has data)** — dispatches `diff.open` (the same panel as `/diff`). It follows the active charcoal theme (`theme.diff.*` backgrounds and markers), uses the host's tree-sitter syntax highlighting (`theme.syntax.*`) so **keywords, strings, comments, functions and numbers are colored**, and includes split/unified view (`v`), file tree (`b`), next/previous file and hunk, mark reviewed (`m`), full screen (`f`), and source switching (`d`: All / Committed / Uncommitted / Last turn). `cli.json` defaults `diffs.source` to `"turn"` so it opens on the session's latest turn.
2. **Reconstructed review dialog (non-git / empty `session.diff()`)** — in folders without git snapshots, `session.diff()` returns `[]` and the built-in viewer would only show “No changes to show”. The plugin then reads the session transcript (paginated, up to 5,000 messages), takes the **latest turn** (messages from the most recent user prompt), and rebuilds cumulative per-file patches from completed `edit` / `write` / patch tool calls:
   - edits are reversed in reverse chronological order against the current file on disk and re-diffed with a line-level unified diff, so multiple edits to one file become one clean cumulative patch;
   - files created with `write` become `added` patches; overwritten files show their current content;
   - if an edit cannot be reversed safely (external changes, duplicate text, deletions without a marker) the exact raw `metadata.files[].patch` from the tool call is used instead.
   
   The dialog is a framed **two-pane review page** whose subtitle names the source — `Latest turn · cumulative edit/write patches` for reconstructed changes, or `Session changes · from session.diff()` when `session.diff()` data is shown in the local dialog (file row, picker, or missing `diff.open` command): a soft-orange rounded frame whose top border embeds the title and file count (`╭─ ✻ Review changes · 2 files ───╮`), colored stat pills (`+added` on dark green, `-removed` on dark red) beside the two-tone subtitle (cold-blue source label + muted description), dark rounded cards for the panes (the active card's border turns bright orange), a clickable **Files** menu on the left (tinted header bar, selection marker `▸`, colored `A/M/D` status, current `n/total` counter, active-row highlight) and the selected file's padded, wrapped, syntax-colored patch on the right with a tinted path header, status letter, `+added -removed` stats, subtle green/red line backgrounds and a **line-number gutter** (old-file numbers for removed lines, new-file numbers for context/added lines, right-aligned with a `│` separator; wrapped continuation rows keep the gutter aligned). Long lines wrap instead of truncating, and the pane height adapts to the terminal.
   
   **The page documents its own controls** in a persistent legend row (keys in orange, labels in muted text): `↑↓ select/scroll · Tab ←→ pane · Enter open · PgUp PgDn page · wheel scroll · Esc close`, with an accurate source footer (`Source: latest-turn edit/write tool calls · not a git snapshot` or `Source: session.diff() · local preview`) and `Close (esc)` underneath. Clicking a specific file row in the sidebar opens the dialog directly on that file.
3. **Built-in picker / local preview** — if the built-in viewer command is missing but server diffs exist, the same two-pane review dialog shows them with the `Session changes` label. `opencode-diff-review` is only tried when `diff.open` does not exist.

**Jump to a changed file** (and Files `+N more`) opens the file picker and then the selected file in the two-pane syntax-colored review dialog, whether the diffs come from `session.diff()` or the latest-turn fallback.

### Sidebar footer

At the bottom of the sidebar, the plugin's footer shows only the unified **Review changes** row under a thin rule (the host's location line stays above it):

```
──────────────────────────
✻ Review changes  Ctrl+Shift+O
```

There are deliberately **no** `tokens`, `% used` or `$ spent` lines. OpenCode's own Context block is still disabled in `cli.json` (`"plugins": ["-opencode.sidebar.context"]`) when installed with `-Activate` / `--activate`. The plugin does not call `experimental.session.contextUsage()` and does not poll for usage. The only other slot it claims is `prompt.footer.status` (replaced with the Claude Code-style execution line below); the host's usage/shortcut footer items on `prompt.footer` stay untouched.

### Execution status (under the prompt)

`prompt.footer.status` is replaced with a Claude Code-style line:

```
■■■⬝⬝⬝⬝⬝  ✻ Thinking… (esc to interrupt · 12s)
```

- **OpenCode's original execution spinner is kept**: the 8-cell `■`/`⬝` blocks trail sweeps left → hold → right → hold using the same geometry as the host's internal spinner (width 8, trail 6, hold end 9, hold start 30 → 54 frames at 40 ms, about 25 fps), colored with `theme.hue.accent[200..800]` (soft orange steps, dim `⬝` dots). It animates only while the session is running and is cleaned up when the turn ends.
- While the session is running, `✻` is orange, the activity word is the current tool's verb when one is running (`Reading`, `Editing`, `Writing`, `Patching`, `Running`, `Searching`, `Searching the web`, `Planning`, `Delegating`, `Waiting`), otherwise it rotates through Claude Code-style words (`Thinking`, `Pondering`, `Brewing`, `Percolating`, `Tinkering`, `Mulling`, `Crafting`, `Hatching`, `Cogitating`, `Ruminating`, `Synthesizing`, `Whirring`, `Noodling`, `Simmering`, `Wrangling`, `Crunching`) every 5 seconds.
- **Task progress in the status line**: while the session is running and the task list has an in-progress item, the line adds `· Task 2/5` in orange followed by the task's `activeForm` (or its title), for example `■■■⬝⬝⬝⬝⬝  ✻ Editing… · Task 2/5 Adding task progress (esc to interrupt · 12s)`. With no active item it shows `· done/total tasks`; with no tasks the line is unchanged.
- Elapsed time updates every half second and formats as `12s`, `1m 5s`, `1h 2m`. Pressing `Esc` still triggers OpenCode's own interrupt command.
- When a turn finishes, it shows `✻ Worked for 12s`. Before any run in the session, the idle location hint (`folder:branch`) is preserved.
- It uses only public plugin APIs (`data.session.status`, message list, `ui.format.path`, `location.vcs.info`) and theme semantic tokens.

### Empty states and toast

The task and file panels each have an empty state. The plugin shows a one-time `Loading task and file activity…` toast per TUI session. A capability/limitations dialog is available from the command palette.

## Theme

The theme is a complete V2 document (`base` + `dark`) validated with `@opencode/theme@2.5.1`:

| Role | Color |
| --- | --- |
| Background | `#1B1A18` charcoal (not pure black) |
| Raised surfaces | `#35312B` / `#504B43` / `#6C665C` |
| Primary text | `#F0ECE5` |
| Muted text | `#A69F94` |
| Soft orange | `#D97757` |
| Cold blue | `#6A9FB5` |
| Diff added text | `#A1BA9B` |
| Diff removed text | `#D18C81` |
| Warning | `#E2B56A` |
| Error | `#D18C81` |

The plugin uses only semantic tokens (`theme.text.*`, `theme.background.*`, `theme.border.base`, `theme.diff.*`, `theme.text.feedback.*`) — no hardcoded colors — so it follows the active theme.

Validate the theme after edits:

```bash
bun run check:theme
```

## Fallback themes

### Built-in `tokyonight`

`tokyonight` is built into OpenCode. Set it in `cli.json`:

```json
{
  "theme": {
    "name": "tokyonight",
    "mode": "dark"
  }
}
```

Or restart and run `/themes`.

### Community `sakura-shinobi`

`sakura-shinobi` is **not** built in. It is published as part of the `oc-cho` npm package. That file uses the old V1 theme format, which OpenCode V2 does not parse directly, so convert it once:

```bash
mkdir -p /tmp/oc-cho && cd /tmp/oc-cho
npm pack oc-cho@1.3.1
tar -xf oc-cho-1.3.1.tgz

cd ~/opencode-claude-style
bun run scripts/migrate-theme.ts \
  /tmp/oc-cho/package/sakura-shinobi.json \
  ~/.config/opencode/themes/sakura-shinobi.json
```

Restart OpenCode, then `/themes` → `sakura-shinobi`.

## Legacy diff-review plugin (not used by default)

> **Status: legacy / not recommended.** OpenTUI is 0.9.13 here while `opencode-diff-review` 2.1.0 targets `<0.8.0`; its page uses hardcoded GitHub-dark colors and could open as a black screen. It was moved from `plugins\` to `plugins-disabled\opencode-diff-review-20261215-202328`. **Review changes (`Ctrl+Shift+O` / `/diff`) uses OpenCode's built-in syntax-highlighted diff viewer instead.** The copy below is kept only for reference or manual rollback.

This project vendors `opencode-diff-review` 2.1.0 under `vendor/opencode-diff-review/` (MIT, see its `LICENSE`). To install it anyway:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1 -DiffReview
opencode plugin list      # should list opencode.diff.tracker
```

Manual install:

```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.config\opencode\plugins\opencode-diff-review" | Out-Null
Copy-Item .\vendor\opencode-diff-review\* "$env:USERPROFILE\.config\opencode\plugins\opencode-diff-review" -Recurse -Force
```

`opencode plugin add opencode-diff-review` is the upstream method, but on this machine it stalled while npm resolved its OpenTUI peer dependencies.

Legacy defaults:

- `Ctrl+Shift+R`
- `/diff-review`
- command palette label “查看 / 撤回 AI 文件变更”
- `contextLines: 3`, `maxLines: 600`

If the legacy plugin is loaded **and** OpenCode's built-in `diff.open` command is missing, the sidebar falls back to `opencode.diff.panel`. While `diff.open` exists, Review changes never dispatches diff-review.

Options such as `keybind`, `slash`, `contextLines`, and `trackTools` are only configurable when the plugin is installed through a local package reference in `opencode.json`; the auto-discovered local copy uses defaults. See the plugin's own docs.

## OS right-click launch

These scripts launch OpenCode in a folder (or in the folder of a selected file). They do not add anything to the TUI.

### Windows

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1 -ContextMenu
```

Or import `os/windows/opencode-claude.reg`. The `.reg` version requires `opencode` to be on `PATH` and uses Explorer's `%W` / `%V` paths. The installer version points at `opencode-here.cmd` → `open-opencode.ps1`, which launches Windows Terminal (`wt --size 170,48`, falling back to `cmd`), then moves the new window to the center of the monitor's working area so it does not open at a bad/offscreen position.

Remove the menu later with:

```powershell
Remove-Item 'HKCU:\Software\Classes\*\shell\OpenCode' -Recurse -ErrorAction SilentlyContinue
Remove-Item 'HKCU:\Software\Classes\Directory\shell\OpenCode' -Recurse -ErrorAction SilentlyContinue
Remove-Item 'HKCU:\Software\Classes\Directory\Background\shell\OpenCode' -Recurse -ErrorAction SilentlyContinue
```

### Linux

```bash
mkdir -p ~/.local/bin ~/.local/share/applications ~/.local/share/nautilus/scripts
install -m 755 os/linux/opencode-here ~/.local/bin/
install -m 644 os/linux/opencode.desktop ~/.local/share/applications/
install -m 755 os/linux/nautilus-opencode ~/.local/share/nautilus/scripts/'Open in OpenCode'
update-desktop-database ~/.local/share/applications 2>/dev/null || true
```

- **GNOME Files / Nautilus**: right-click → Scripts → **Open in OpenCode**.
- **Other desktop environments**: the `.desktop` entry appears as an application for folders (`inode/directory`).
- **KDE Dolphin**: optionally copy `os/linux/opencode-servicemenu.desktop` to `~/.local/share/kio/servicemenus/`.

### macOS

Create a Finder Quick Action with Automator:

1. Automator → **New** → **Quick Action**.
2. Set “Workflow receives current” to **files or folders** in **Finder**.
3. Add **Run Shell Script**.
4. Set **Shell** to `/bin/zsh` and **Pass input** to **as arguments**.
5. Paste the contents of `os/macos/automator-quick-action.zsh`.
6. Save as **Open in OpenCode**.

It opens Terminal in the selected folder and runs `opencode`. The standalone `os/macos/opencode-here.sh` does the same from a shell.

## Files

```
themes/claude-style.json              the V2 theme
src/tui.tsx                           complete TUI plugin source
tui.ts                                discovery entry that re-exports src/tui.tsx
config/cli.example.json               config snippet
vendor/opencode-diff-review/          vendored MIT diff-review plugin (2.1.0)
scripts/check-theme.ts                validates the theme with @opencode/theme
scripts/migrate-theme.ts              V1 → V2 theme converter
scripts/install.ps1                   Windows installer
scripts/install.sh                    Linux/macOS installer
src/server.ts                         todowrite tool (server part)
src/task-store.ts                     per-session task list shared with the TUI
index.ts                              server entrypoint
test/setup.test.ts                    plugin registration smoke test
test/server.test.ts                   todowrite registration, summary, persistence test
test/tui.test.ts                      task/file parsing, task progress, stored-task tests
test/review-render.test.tsx           headless TUI render test for Review layout/overflow
test/prompt-render.test.tsx           headless render test for the running status + task chip
test/sidebar-mouse.test.tsx           mouse-click regression test for Review changes
os/windows/opencode-here.cmd          Windows launcher wrapper (used by Explorer)
os/windows/open-opencode.ps1          launches a 170x48 window centered on screen
os/windows/opencode-claude.reg        portable Explorer registry file
os/windows/install-context-menu.ps1   Explorer menu installer
os/linux/opencode-here                 folder launcher
os/linux/opencode.desktop             application entry
os/linux/nautilus-opencode            Nautilus script
os/linux/opencode-servicemenu.desktop KDE Dolphin service menu
os/macos/opencode-here.sh             Terminal launcher
os/macos/automator-quick-action.zsh   script to paste into Automator
```

## Limitations, stated plainly

- **Tasks**: no native V2 task API. The included `todowrite` tool (server part) feeds the panel and a concise session-context hook tells agents to update the full list first and then make one call per task transition (mark the finished task `completed` and the next `in_progress` together), which keeps the number of full-list calls per run about half of two-calls-per-task; the hook is skipped when the request exposes no task-capable tool, and the tool schema, description and result are kept minimal to limit token overhead. Other todo tools with a compatible input are also read. When a run finishes successfully, leftover `pending`/`active` tasks are auto-closed and persisted, and the completed rows stay visible with a green `✓ All tasks completed` line; on the next run they stay dimmed as `Previous turn` / `Waiting for new task list…` until a new list replaces them, so the panel never blanks out. Overflow counts beyond the 5-row window are clickable (`Show all` / `Show fewer`) so no task stays hidden. When OpenCode's built-in Todo sidebar panel is displaying a native `todowrite` list, this plugin's Tasks section hides to avoid showing the same list twice. Until a task list is written, the panel is intentionally empty.
- **Task storage**: task titles are saved locally in `~/.local/share/opencode/claude-style-ui/tasks/` so the TUI can read Code Mode calls. Delete that folder to clear the saved lists.
- **Review in non-git folders**: OpenCode's own `session.diff()` is empty without snapshots, so the built-in viewer has nothing to show. The fallback reconstructs the **latest turn** from `edit`/`write` tool calls; changes made by shell commands (for example `Set-Content`) or edits from previous turns are not reconstructed. Run `git init` in the project if you want OpenCode's full native branch/turn diff viewer.
- **External editor**: the plugin cannot launch one. Use the OS scripts in this repo.
- **Diff scope**: `session.diff()` reports AI changes for the session, not the repository's full git history. Read-only files have no patch.
- **Context usage**: OpenCode's own sidebar Context block is disabled via `cli.json` (`"plugins": ["-opencode.sidebar.context"]`), and the plugin does not add token, `% used` or `$ spent` lines to the sidebar footer; only **Review changes** is shown there. Re-enable the host panel by removing that directive if you want context figures back.
- **Times**: file times are tool completion times, or the session update time for diff-only files. They are not filesystem mtimes.
- **Windows menu**: the `.reg` file relies on `opencode` being on `PATH`; the PowerShell installer uses an absolute launcher path.
- **diff-review peer range / black screen**: `opencode-diff-review` 2.1.0 declares `@opentui/* >=0.6.6 <0.8.0`, while the host here is OpenTUI 0.9.13. Its hardcoded dark page could open to a black screen or plain uncolored text. It has been moved out of active plugins (`plugins-disabled\`) and is no longer dispatched while OpenCode's built-in `diff.open` exists.
- **Local plugins**: `claude-style-ui` is a local folder plugin, not an npm package. The vendored `opencode-diff-review` remains in `vendor/` only as an optional legacy copy.

## Uninstall

```powershell
# Windows
Remove-Item "$env:USERPROFILE\.config\opencode\plugins\claude-style-ui" -Recurse -Force
Remove-Item "$env:USERPROFILE\.config\opencode\themes\claude-style.json" -Force
Remove-Item "$env:USERPROFILE\.local\share\opencode\claude-style-ui" -Recurse -Force
# then remove the theme/keybind entries from cli.json
```

```bash
# Linux / macOS
rm -rf ~/.config/opencode/plugins/claude-style-ui
rm -f ~/.config/opencode/themes/claude-style.json
rm -rf ~/.local/share/opencode/claude-style-ui
# then remove the theme/keybind entries from cli.json
```

Remove the OS menu entries with the commands in the right-click section.

## License

This project is released under the [MIT License](LICENSE).

The vendored `vendor/opencode-diff-review` is a separate MIT-licensed project by wuwei-apc; its original license is kept in [`vendor/opencode-diff-review/LICENSE`](vendor/opencode-diff-review/LICENSE).
