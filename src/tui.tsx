/** @jsxImportSource @opentui/solid */
/**
 * claude-style-ui
 *
 * A small, deliberately boring sidebar for OpenCode V2:
 *   - tasks for Code Mode sessions, or the host's own Todo panel for native ones
 *   - recent file activity, merged with the session's AI diff
 *   - one unified Review changes action in the sidebar footer
 *   - a Claude Code-style execution status under the prompt
 *   - opens the sidebar by default on the first session view
 *   - two keybinds and five command-palette entries
 *
 * It uses only public TUI plugin API and semantic theme tokens. Tasks come
 * from `todowrite`-style tool calls in the session; this package's server part
 * registers a small `todowrite` tool and saves the latest list per session, so
 * the panel also works when the tool runs through Code Mode. If nothing has
 * emitted a task list yet, it shows an honest empty state.
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { isAbsolute, join, relative } from "node:path"

import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js"

import { Plugin } from "@opencode/plugin/tui"
import type { FileDiffInfo, SessionMessageInfo } from "@opencode/client"
import type { ScrollBoxRenderable } from "@opentui/core"

import {
  claudeStyleDataDir,
  readTaskList as readStoredTaskList,
  taskStoreStamp as storedTaskStamp,
  writeTaskList as writeStoredTaskList,
} from "./task-store.ts"

type Context = Plugin.Context
type Theme = Context["theme"]

type TaskStatus = "pending" | "active" | "done" | "cancelled"

type Task = {
  readonly id: string
  readonly title: string
  readonly status: TaskStatus
  readonly activeForm?: string
}

type FileEntry = {
  readonly path: string
  readonly status: string
  readonly time: number
  readonly additions?: number
  readonly deletions?: number
}

export type ActivityStatus = "running" | "done" | "error"

export type ActivityEntry = {
  readonly id: string
  readonly name: string
  readonly target: string
  readonly status: ActivityStatus
  readonly time: number
}

export type AgentState = "running" | "done" | "error" | "idle"

export type AgentEntry = {
  readonly id: string
  readonly title: string
  readonly state: AgentState
  readonly updatedAt: number
}

export type AgentSource = {
  readonly id: string
  readonly title?: string
  readonly outcome?: string
  readonly time: { readonly updated: number }
}

export type JobLike = {
  readonly kind: string
  readonly title?: string
  readonly command?: string
}

const PLUGIN_ID = "claude-style-ui"
const DIFF_COMMAND = "claude-style.diff.open"
const PICK_COMMAND = "claude-style.diff.pick"
const ABOUT_COMMAND = "claude-style.about"
const RECOVER_COMMAND = "claude-style.run.recover"
const AUTO_RESTART_COMMAND = "claude-style.run.auto"
const REVIEW_COMMAND = "opencode.diff.panel"
const HOST_DIFF_COMMAND = "diff.open"
const MAX_TASKS = 5
const PROGRESS_BAR_CELLS = 10
const MAX_FILES = 5
const MAX_ACTIVITY = 3
const MAX_AGENTS = 4
const MAX_JOBS = 3
const AGENT_RECENT_MS = 10 * 60_000
const DEFAULT_DIFF_BIND = "ctrl+shift+o"
const DEFAULT_RECOVER_BIND = "ctrl+shift+r"
const SIDEBAR_COMMAND = "session.sidebar.toggle"
const SIDEBAR_AUTO_OPEN_POLL_MS = 350
// Stop polling the host command title after ~21 s on a session view if the
// host never reports Show/Hide (for example a build without the command).
const SIDEBAR_AUTO_OPEN_MAX_POLLS = 60
// When the host already auto-opened the sidebar before the TUI plugin loaded,
// its native sidebar content is mounted once and does not pick up the plugin's
// prepended slot. One close/reopen pair remounts it with the plugin content.
const SIDEBAR_REMOUNT_MS = 150
const RECOVERY_STORAGE_KEY = "claude-style-ui.recovery"

// Stall detection never uses total run time. It combines session status,
// observable activity events, the active tool kind, pending user interactions,
// retries and compaction, plus an idle-with-unfinished-tool mismatch. A slow
// shell/subagent/web/unknown tool is a false positive and is never alarmed on.
export const STALL_QUIET_WARN_MS = 60_000
export const STALL_QUIET_CONFIRM_MS = 120_000
export const ORPHAN_GRACE_MS = 8_000
export const RETRY_STALE_MS = 5 * 60_000
export const COMPACTION_STALE_MS = 5 * 60_000
export const AUTO_RESTART_MAX = 2
export const AUTO_RESTART_COOLDOWN_MS = 15_000
export const CONTINUE_PROMPT = "Continue from where you left off."
export const CLOCK_TICK_MS = 1_000
const LOW_TIMESTAMP_MS = 1_000_000_000_000
// OpenTUI's TextAttributes.BOLD / STRIKETHROUGH bits. Kept as literals so the
// plugin has no runtime import beyond the host-provided TUI/Solid modules.
const BOLD = 1
const STRIKETHROUGH = 128

// Claude Code's spinner vocabulary. Rotated while the model is working and no
// specific tool is active yet.
export const CLAUDE_WORDS = [
  "Thinking",
  "Pondering",
  "Brewing",
  "Percolating",
  "Tinkering",
  "Mulling",
  "Crafting",
  "Hatching",
  "Cogitating",
  "Ruminating",
  "Synthesizing",
  "Whirring",
  "Noodling",
  "Simmering",
  "Wrangling",
  "Crunching",
] as const
const WORD_ROTATE_MS = 5_000

// OpenCode's original "blocks" execution spinner: an 8-cell trail that sweeps
// left, holds, sweeps right, and holds. Same geometry as the host's internal
// spinner (width 8, trail 6, hold end 9, hold start 30 => 54 frames at 40 ms).
export const BLOCKS_SPINNER_WIDTH = 8
export const BLOCKS_SPINNER_TRAIL = 6
export const BLOCKS_SPINNER_HOLD_END = 9
export const BLOCKS_SPINNER_HOLD_START = 30
export const BLOCKS_SPINNER_FRAME_MS = 40
export const BLOCKS_SPINNER_FRAMES =
  BLOCKS_SPINNER_WIDTH +
  BLOCKS_SPINNER_HOLD_END +
  (BLOCKS_SPINNER_WIDTH - 1) +
  BLOCKS_SPINNER_HOLD_START

export const CODE_KEYWORDS = new Set([
  "abstract", "and", "as", "async", "await", "break", "case", "catch", "class",
  "const", "continue", "debugger", "def", "default", "del", "delete", "do",
  "elif", "else", "enum", "except", "export", "extends", "false", "False",
  "final", "finally", "fn", "for", "from", "func", "function", "global", "go",
  "if", "impl", "implements", "import", "in", "instanceof", "interface", "is",
  "lambda", "let", "match", "mod", "mut", "new", "nil", "None", "nonlocal",
  "not", "null", "or", "package", "pass", "private", "protected", "pub",
  "public", "raise", "range", "return", "self", "Self", "static", "struct",
  "super", "switch", "this", "throw", "trait", "true", "True", "try", "type",
  "typeof", "undefined", "use", "var", "void", "where", "while", "with",
  "yield",
])

const ABOUT = [
  "What is real in this plugin:",
  "",
  "• Tasks come from `todowrite`-style tool calls. The server part asks agents",
  "  to publish the plan before starting work and to update the full list",
  "  before and after each step; it also saves the latest list per session so",
  "  the panel works when the tool runs inside Code Mode. Other todo tools are",
  "  read from the session messages. The Tasks section shows a live progress",
  "  bar, done/total percentage, and keeps the active task in view when the",
  "  list is longer than five rows. Click '+N earlier · Show all' / '+N more ·",
  "  Show all' to expand every task, and 'Show fewer' to collapse back to five.",
  "  When a run finishes successfully, any task the agent left open is closed",
  "  automatically and the completed rows stay visible with a green",
  "  'All tasks completed' summary. On the next run they stay dimmed as",
  "  'Previous turn' with 'Waiting for new task list…' until replaced, so the",
  "  panel never blanks out.",
  "• File activity comes from read/edit/write/patch tool calls plus",
  "  `session.diff()`. Click a file row to preview that file in the review",
  "  dialog; `+N more` opens the changed-file picker.",
  "• Review changes opens OpenCode's built-in diff viewer (`/diff`) when",
  "  `session.diff()` has data (git-backed workspaces): theme-aware,",
  "  syntax-highlighted, split/unified, file tree, mark reviewed.",
  "• In workspaces without git snapshots `session.diff()` is empty (the",
  "  built-in viewer would say 'No changes to show'). The plugin instead",
  "  reconstructs the latest turn's cumulative per-file patches from edit/write",
  "  tool calls and opens a two-pane review dialog: a clickable file menu on",
  "  the left and wrapped, syntax-colored patch lines on the right.",
  "  Sidebar Files uses these patches too, including +added/-removed totals.",
  "• The status under the prompt mirrors Claude Code: '✻ Thinking… (esc to",
  "  interrupt · 3s)' while running, and '✻ Worked for 3s' when finished.",
  "  OpenCode's animated blocks spinner still sweeps beside it while running.",
  "  While a tool is active it names the target, e.g. 'Editing src/tui.tsx…',",
  "  'Running bun run check…', or 'Reading package.json…'.",
  "  When a task list has an in-progress item it adds '· Task 2/5' and the",
  "  task's activeForm (or title) beside the running phrase.",
  "• Sidebar extras appear only when they have data: Agents (subagent",
  "  sessions, click to open), Background (running jobs), and Activity",
  "  (recent non-file tool calls). Files shows total +added/-removed lines.",
  "• The sidebar opens by default on the first session view. The Windows",
  "  launcher asks Windows Terminal for a 170x48 window.",
  "• The native blocky 'opencode' pixel wordmark ('open' muted gray, 'code'",
  "  base white, faint inner fills) sits above a 37-column masthead row: the",
  "  date with weekday (YYYY-MM-DD · Www) on the left and the live HH:MM:SS",
  "  clock on the right, both flush with the wordmark edges. The timer is",
  "  cleaned up on unmount.",
  "• Five thin activity lines sit under the header, each in its own colour:",
  "  1 thinking orange (reasoning stream + plan/todo), 2 answering cold blue",
  "  (reply stream + interactive questions), 3 command green (shell tool),",
  "  4 files amber (file or search tools), 5 network coral red (web, subagent",
  "  or unknown tools). Only the current activity's line(s) carry a comet -",
  "  no grey ambient comets; other lines stay clean hairlines. Executing states",
  "  outside those mappings (latency before the first token, gaps between",
  "  steps, retries, compaction, undetected tools) take the next line in cyclic",
  "  order 1→2→3→4→5→1, so extra states sweep across the staff instead of",
  "  stopping or always using line 1. A persistent activity loops on the same",
  "  line (long thinking keeps repeating on line 1). Comets glide at 40 ms per",
  "  column (~25 fps) with no rest pause; switching activities lets the old",
  "  line finish its current pass while the new one enters from the left.",
  "  When the run stops, all five lines rest clean. The timer runs only while",
  "  executing.",
  "• Stall detection is not based on elapsed time. It looks at session status,",
  "  the last observable activity heartbeat, the active tool kind, pending",
  "  permission/form/question input, retry/compaction state, and an idle",
  "  session that still claims a tool is running. Long shell/agent/web/other",
  "  tools, waiting for you, retries and completed output never raise a false",
  "  alarm. A quiet run shows a 'still working?' row with [Restart]; a",
  "  confirmed stall shows [Restart] and [Retry]. Ctrl+Shift+R restarts or",
  "  resumes the current session. Optional [Auto:on] restarts only confirmed",
  "  stalls (max 2, with cooldown) and is off by default.",
  "• The host's own Context block is disabled through cli.json",
  "  (plugins: [\"-opencode.sidebar.context\"]). The sidebar footer keeps only",
  "  the location and Review changes row - no token, usage or spend lines.",
  "  Tasks still hides when a native todo list is present, so nothing is",
  "  listed twice.",
].join("\n")

/**
 * Records that this TUI generation actually loaded. The server log cannot show
 * TUI plugins, so this file is the quickest way to confirm a reload:
 *
 *   ~/.local/share/opencode/claude-style-ui/tui.json
 */
function writeLoadMarker(context: Context) {
  if (typeof context.app?.version !== "string") return
  let sidebarShortcuts: readonly string[] = []
  try {
    sidebarShortcuts = context.keymap.shortcuts("session.sidebar.toggle")
  } catch {
    // The host command may not exist in a future build.
  }
  let diffReview = false
  let hostDiff = false
  try {
    const ids = new Set(context.keymap.commands().map((command) => command.id))
    diffReview = ids.has(REVIEW_COMMAND)
    hostDiff = ids.has(HOST_DIFF_COMMAND)
  } catch {
    // Command discovery is diagnostic only.
  }
  try {
    const dir = claudeStyleDataDir()
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, "tui.json"),
      `${JSON.stringify(
        {
          writtenAt: new Date().toISOString(),
          plugin: PLUGIN_ID,
          opencode: context.app.version,
          themeMode: context.themeMode,
          pid: process.pid,
          sidebarShortcuts,
          diffReview,
          hostDiff,
          slots: ["sidebar.content", "sidebar.footer", "prompt.footer.status"],
          commands: [DIFF_COMMAND, PICK_COMMAND, ABOUT_COMMAND, RECOVER_COMMAND, AUTO_RESTART_COMMAND],
        },
        null,
        2,
      )}\n`,
      "utf8",
    )
  } catch {
    // Diagnostics must never break the plugin.
  }
}

export default Plugin.define({
  id: PLUGIN_ID,
  setup(context) {
    writeLoadMarker(context)
    const noop = () => {}
    const offContent = safeRegister(
      () =>
        context.ui.slot({
          prepend: "sidebar.content",
          render: (input) => <Sidebar context={context} sessionID={() => input.sessionID} />,
        }),
      noop,
    )

    const offFooter = safeRegister(
      () =>
        context.ui.slot({
          append: "sidebar.footer",
          render: (input) => <SidebarFooter context={context} sessionID={() => input.sessionID} />,
        }),
      noop,
    )

    const offStatus = safeRegister(
      () =>
        context.ui.slot({
          replace: "prompt.footer.status",
          render: (input) => <PromptStatus context={context} sessionID={() => input.sessionID} />,
        }),
      noop,
    )

    const stopAutoOpen = safeRegister(() => startSidebarAutoOpen(context), noop)

    const offLayer = safeRegister<() => void>(() => {
      context.keymap.layer(() => ({
      mode: "global",
      priority: 10,
      commands: [
        {
          id: DIFF_COMMAND,
          title: "Review changes",
          description:
            "Open this session's AI diff in OpenCode's built-in viewer when available, otherwise in the local review dialog.",
          group: "Claude Style",
          bind: DEFAULT_DIFF_BIND,
          palette: true,
          suggested: true,
          run: () => {
            try {
              const sessionID = currentSessionID(context)
              void openDiff(context, sessionID)
            } catch {
              // Never let a command callback throw into the host keymap.
            }
          },
        },
        {
          id: PICK_COMMAND,
          title: "Jump to a changed file",
          description: "Pick one changed file and preview its patch in the local review dialog.",
          group: "Claude Style",
          palette: true,
          run: () => {
            try {
              const sessionID = currentSessionID(context)
              void openDiff(context, sessionID, undefined, true)
            } catch {
              // Never let a command callback throw into the host keymap.
            }
          },
        },
        {
          id: ABOUT_COMMAND,
          title: "Claude Style: capabilities and limits",
          description: "Show what the sidebar can and cannot do in OpenCode V2.",
          group: "Claude Style",
          palette: true,
          run: () => {
            try {
              void Promise.resolve(
                context.ui.dialog.alert({ title: "Claude Style UI", message: ABOUT }),
              ).catch(() => {})
            } catch {
              // Dialog may be unavailable on a future host build.
            }
          },
        },
        {
          id: RECOVER_COMMAND,
          title: "Claude Style: restart stalled run",
          description:
            "Interrupt the active run if needed, wait for it to stop, then resume with a continuation prompt.",
          group: "Claude Style",
          bind: DEFAULT_RECOVER_BIND,
          palette: true,
          run: async () => {
            try {
              const sessionID = currentSessionID(context)
              if (!sessionID) return
              safeToast(context, "Restarting / resuming the session…", "info")
              const result = await restartSession(context, sessionID)
              safeToast(
                context,
                result.message,
                result.ok ? "success" : result.action === "idle" ? "info" : "error",
              )
            } catch (error) {
              safeToast(
                context,
                `Restart failed: ${error instanceof Error ? error.message : String(error)}`,
                "error",
              )
            }
          },
        },
        {
          id: AUTO_RESTART_COMMAND,
          title: "Claude Style: toggle auto-restart on confirmed stalls",
          description:
            "Auto-restart only confirmed stalls (never slow tools, waiting input, retries or completed output). Off by default.",
          group: "Claude Style",
          palette: true,
          run: () => {
            try {
              const result = toggleAutoRestart(context)
              safeToast(context, result.message, "info")
            } catch {
              // Keep the command callback total.
            }
          },
        },
      ],
      bindings: [DIFF_COMMAND, RECOVER_COMMAND],
      }))
      return noop
    }, noop)

    const [greeted, setGreeted] = safeMemory(context, "claude-style-ui.greeted", {
      shown: false,
    })
    if (!greeted.shown) {
      try {
        context.ui.toast.show({
          title: "Claude Style",
          message: "Loading task and file activity…",
          variant: "info",
          duration: 1800,
        })
      } catch {
        // Toasts are best-effort during startup.
      }
      setGreeted((draft) => {
        draft.shown = true
      })
    }

    return () => {
      offContent()
      offFooter()
      offStatus()
      stopAutoOpen()
      offLayer()
    }
  },
})

/* -------------------------------------------------------------------------- */
/* Default-open sidebar                                                        */
/* -------------------------------------------------------------------------- */

export function sidebarToggleIntent(
  title: string | undefined,
): "open" | "already-open" | "wait" {
  if (title === "Show sidebar") return "open"
  if (title === "Hide sidebar") return "already-open"
  return "wait"
}

/**
 * OpenCode only auto-shows the sidebar when the terminal is wider than 120
 * columns, and a single toggle from a closed sidebar persists `hide` in
 * cli.json. This one-shot helper runs on the first session route of each TUI
 * generation: if the sidebar is hidden, it dispatches the host's own toggle
 * once (which restores `auto` and force-opens it even on narrow terminals).
 * If the host already auto-opened the sidebar before the TUI plugin loaded,
 * the sidebar was mounted with native content only; closing and reopening once
 * remounts the slot with this plugin's sidebar. After that the user is free to
 * close it again; hot reloads remember the attempt via ephemeral storage, and
 * a fresh TUI launch tries again.
 */
export function startSidebarAutoOpen(context: Context): () => void {
  const [state, setState] = safeMemory(context, "claude-style-ui.sidebar", { tried: false })
  if (state.tried) return () => {}

  let disposed = false
  let sessionPolls = 0
  let timer: ReturnType<typeof setInterval> | undefined
  let reopenTimer: ReturnType<typeof setTimeout> | undefined
  let reopenPending = false

  const dispatchToggle = () => {
    try {
      context.keymap.dispatch(SIDEBAR_COMMAND)
    } catch {
      // Toggling is a convenience; never break the TUI for it.
    }
  }
  const clearPoll = () => {
    if (timer === undefined) return
    clearInterval(timer)
    timer = undefined
  }
  const stop = () => {
    if (disposed) return
    disposed = true
    clearPoll()
    if (reopenTimer !== undefined) {
      clearTimeout(reopenTimer)
      reopenTimer = undefined
    }
    if (reopenPending) {
      reopenPending = false
      dispatchToggle()
    }
  }

  timer = setInterval(() => {
    if (disposed || state.tried) {
      stop()
      return
    }
    try {
      if (context.ui.router.current().type !== "session") return
      if (++sessionPolls > SIDEBAR_AUTO_OPEN_MAX_POLLS) {
        stop()
        return
      }
      const toggle = context.keymap.commands().find((command) => command.id === SIDEBAR_COMMAND)
      const intent = sidebarToggleIntent(toggle?.title)
      if (intent === "wait") return
      setState((draft) => {
        draft.tried = true
      })
      if (intent === "open") {
        dispatchToggle()
      } else {
        // The host auto-opened its native sidebar before our slot registered.
        // Close and reopen it once so the sidebar remounts with our content.
        dispatchToggle()
        reopenPending = true
        reopenTimer = setTimeout(() => {
          reopenTimer = undefined
          if (!reopenPending) return
          reopenPending = false
          dispatchToggle()
        }, SIDEBAR_REMOUNT_MS)
      }
      clearPoll()
    } catch {
      // Auto-open is a convenience; never break the TUI for it.
      stop()
    }
  }, SIDEBAR_AUTO_OPEN_POLL_MS)

  return stop
}

/* -------------------------------------------------------------------------- */
/* Sidebar                                                                     */
/* -------------------------------------------------------------------------- */

export function Sidebar(props: { context: Context; sessionID: () => string }) {
  const context = props.context
  const theme = context.theme

  const [tasks, setTasks] = createSignal<Task[]>([])
  const [taskSeen, setTaskSeen] = createSignal(false)
  const [tasksExpanded, setTasksExpanded] = createSignal(false)
  const [carriedTasks, setCarriedTasks] = createSignal(false)
  const [nativeTodo, setNativeTodo] = createSignal(false)
  const [files, setFiles] = createSignal<FileEntry[]>([])
  const [diffs, setDiffs] = createSignal<FileDiffInfo[]>([])
  const [activity, setActivity] = createSignal<ActivityEntry[]>([])
  const [activityTotal, setActivityTotal] = createSignal(0)
  const [loading, setLoading] = createSignal(true)
  const [now, setNow] = createSignal(Date.now())
  const [retryState, setRetryState] = createSignal<{ at: number; attempt?: number } | undefined>(
    undefined,
  )
  const [compactionState, setCompactionState] = createSignal<{ at: number } | undefined>(undefined)
  const [eventOutcome, setEventOutcome] = createSignal<
    { outcome?: "succeeded" | "failed" | "interrupted"; error?: string } | undefined
  >(undefined)
  const [recovering, setRecovering] = createSignal(false)
  const [autoAttempts, setAutoAttempts] = createSignal(0)
  const [autoTick, setAutoTick] = createSignal(0)
  const [revision, setRevision] = createSignal(0)
  const [reasoningAt, setReasoningAt] = createSignal(0)
  const [answerAt, setAnswerAt] = createSignal(0)
  const [sweepFallbackTurn, setSweepFallbackTurn] = createSignal(0)

  let generation = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let lastSession = ""
  let lastEventAt = Date.now()
  let lastDeltaAt = 0
  let lastAutoAt = 0
  let lastStoredAt = 0
  let lastStoredStamp = ""
  let lastTaskSignature = ""
  let lastSweepFallbackKey = ""

  const sessionID = () => props.sessionID()

  function markActivity(at = Date.now()) {
    lastEventAt = at
    setNow(at)
    setRevision((value) => value + 1)
  }

  function markDelta(at = Date.now()) {
    lastDeltaAt = at
    markActivity(at)
  }

  function resetRunState(at = Date.now()) {
    lastEventAt = at
    lastDeltaAt = 0
    lastAutoAt = 0
    setNow(at)
    setRetryState(undefined)
    setCompactionState(undefined)
    setEventOutcome(undefined)
    setAutoAttempts(0)
    setReasoningAt(0)
    setAnswerAt(0)
    setRevision((value) => value + 1)
  }

  function apply(messages: readonly SessionMessageInfo[], nextDiffs: readonly FileDiffInfo[]) {
    const sid = sessionID()
    const stored = storedTasks(sid)
    lastStoredAt = stored?.updatedAt ?? 0
    lastStoredStamp = sid ? storedTaskStamp(sid) : ""
    const taskState = resolveTasks(messages, stored)
    const native = hasNativeTodo(messages)
    setNativeTodo(native)
    if (native) {
      // The host's own Todo panel renders the last completed native `todowrite`
      // call. Showing that same list here as well was the duplicate section.
      setTasks((previous) => (previous.length === 0 ? previous : []))
      setTaskSeen(true)
      setCarriedTasks(false)
      lastTaskSignature = ""
    } else {
      const signature = taskListSignature(taskState.tasks)
      if (carriedTasks() && signature !== lastTaskSignature) setCarriedTasks(false)
      lastTaskSignature = signature
      setTasks((previous) => (sameTaskList(previous, taskState.tasks) ? previous : taskState.tasks))
      setTaskSeen(taskState.seen)
    }
    const nextFiles = mergeFiles(
      messages,
      nextDiffs,
      sid ? (safeSession(context, sid)?.time?.updated ?? Date.now()) : Date.now(),
    )
    setFiles((previous) => (sameFileEntries(previous, nextFiles) ? previous : nextFiles))
    const overview = extractActivityOverview(messages)
    setActivity((previous) => (sameActivityEntries(previous, overview.entries) ? previous : overview.entries))
    setActivityTotal(overview.total)
  }

  async function load(full: boolean) {
    const sid = sessionID()
    if (!sid) return
    const mine = ++generation
    if (full) setLoading(true)
    try {
      if (full) {
        try {
          await context.data.session.message.sync(sid)
        } catch {
          // The store may be unavailable mid-navigation; load what is cached.
        }
      }
      const apiDiffs = await context.client.session
        .diff({ sessionID: sid })
        .catch(() => [] as FileDiffInfo[])
      if (mine !== generation || sessionID() !== sid) return
      let effectiveDiffs = apiDiffs
      if (apiDiffs.length === 0) {
        const turnMessages = await fetchTurnMessages(context, sid)
        if (mine !== generation || sessionID() !== sid) return
        effectiveDiffs = cachedFallbackDiffs(context, sid, turnMessages)
      }
      setDiffs((previous) => (sameDiffs(previous, effectiveDiffs) ? previous : effectiveDiffs))
      apply(safeMessages(context, sid), effectiveDiffs)
    } catch {
      // The host store can be unavailable mid-navigation; keep the last good
      // view instead of surfacing an unhandled rejection from the loader.
    } finally {
      if (mine === generation) setLoading(false)
    }
  }

  function schedule(full: boolean) {
    const sid = sessionID()
    if (!sid) return
    if (timer) clearTimeout(timer)
    timer = setTimeout(
      () => {
        timer = undefined
        void load(full)
      },
      full ? 260 : 180,
    )
  }

  const review = (path?: string) => {
    void openDiff(context, sessionID(), path)
  }

  createEffect(() => {
    const sid = sessionID()
    if (!sid) return
    if (sid !== lastSession) {
      lastSession = sid
      generation++
      if (timer) {
        clearTimeout(timer)
        timer = undefined
      }
      setTasks([])
      setTaskSeen(false)
      setTasksExpanded(false)
      setCarriedTasks(false)
      lastTaskSignature = ""
      lastStoredStamp = ""
      setSweepFallbackTurn(0)
      lastSweepFallbackKey = ""
      setNativeTodo(false)
      setFiles([])
      setDiffs([])
      setActivity([])
      setActivityTotal(0)
      setLoading(true)
      resetRunState()
    }
    void load(true)
  })

  onMount(() => {
    const offs: Array<() => void> = []
    const on = (type: string, handler: (event: any) => void) => {
      offs.push(
        subscribeSessionEvent(context, type, (event) => {
          try {
            handler(event)
          } catch {
            // A host event handler must never take down the TUI.
          }
        }),
      )
    }
    const eventSession = (event: any): string | undefined => {
      const data = event?.data
      if (!isRecord(data)) return undefined
      if (typeof data.sessionID === "string") return data.sessionID
      const form = data.form
      return isRecord(form) && typeof form.sessionID === "string" ? form.sessionID : undefined
    }
    const forSession = (event: any): boolean => {
      const sid = sessionID()
      const eventSid = eventSession(event)
      return Boolean(sid) && (!eventSid || eventSid === sid)
    }

    on("session.tool.called", (event) => {
      if (forSession(event)) schedule(false)
    })
    on("session.tool.success", (event) => {
      if (forSession(event)) schedule(false)
    })
    on("session.tool.failed", (event) => {
      if (forSession(event)) schedule(false)
    })
    on("session.execution.succeeded", (event) => {
      if (forSession(event)) schedule(true)
    })
    on("session.idle", (event) => {
      if (forSession(event)) schedule(true)
    })
    on("filesystem.changed", () => {
      const sid = sessionID()
      if (sid && safeSessionStatus(context, sid) === "running") schedule(false)
    })

    const heartbeat = (type: string) => (event: any) => {
      if (!forSession(event)) return
      const data = isRecord(event?.data) ? event.data : {}
      const at = Date.now()
      // Stream pulses: reasoning lights line 1, reply text lights line 2.
      if (type === "session.reasoning.started" || type === "session.reasoning.delta") setReasoningAt(at)
      else if (type === "session.reasoning.ended") setReasoningAt(0)
      else if (type === "session.text.started" || type === "session.text.delta") setAnswerAt(at)
      else if (type === "session.text.ended") setAnswerAt(0)
      if (
        type === "session.execution.started" ||
        type === "session.execution.succeeded" ||
        type === "session.execution.failed" ||
        type === "session.execution.interrupted" ||
        type === "session.idle"
      ) {
        setReasoningAt(0)
        setAnswerAt(0)
      }
      if (
        type.startsWith("permission.") ||
        type.startsWith("form.") ||
        type.startsWith("session.inbox.")
      ) {
        markActivity(at)
        return
      }
      if (type === "session.status") {
        const status = isRecord(data.status) ? data.status : undefined
        const kind = typeof status?.type === "string" ? status.type : ""
        if (kind === "retry") {
          setRetryState({ at, attempt: finiteNumber(status?.attempt) || undefined })
        } else {
          setRetryState(undefined)
        }
        markActivity(at)
        return
      }
      if (type === "session.retry.scheduled") {
        setRetryState({ at, attempt: finiteNumber(data.attempt) || undefined })
        markActivity(at)
        return
      }
      if (type === "session.compaction.started") {
        setCompactionState({ at })
        markActivity(at)
        return
      }
      if (type === "session.compaction.ended" || type === "session.compaction.failed") {
        setCompactionState(undefined)
        markActivity(at)
        return
      }
      if (type === "session.compaction.delta") {
        markDelta(at)
        return
      }
      if (type === "session.execution.started") {
        setRetryState(undefined)
        setEventOutcome(undefined)
        markActivity(at)
        return
      }
      if (type === "session.execution.succeeded") {
        setRetryState(undefined)
        setEventOutcome({ outcome: "succeeded" })
        markActivity(at)
        return
      }
      if (type === "session.execution.failed") {
        setRetryState(undefined)
        setEventOutcome({ outcome: "failed", error: errorMessageOf(data.error) })
        markActivity(at)
        return
      }
      if (type === "session.execution.interrupted") {
        setRetryState(undefined)
        setEventOutcome({ outcome: "interrupted" })
        markActivity(at)
        return
      }
      if (
        type === "session.step.started" ||
        type === "session.text.delta" ||
        type === "session.reasoning.delta" ||
        type === "session.tool.called" ||
        type === "session.tool.input.started" ||
        type === "session.tool.input.delta" ||
        type === "session.tool.durable" ||
        type === "session.shell.started"
      ) {
        setRetryState(undefined)
      }
      if (
        type === "session.step.first-token" ||
        type === "session.step.streamed" ||
        type === "session.text.delta" ||
        type === "session.reasoning.delta" ||
        type === "session.tool.input.delta" ||
        type === "session.tool.progress" ||
        type === "session.tool.durable"
      ) {
        markDelta(at)
      } else {
        markActivity(at)
      }
    }
    const heartbeatEvents = [
      "session.execution.started",
      "session.execution.succeeded",
      "session.execution.failed",
      "session.execution.interrupted",
      "session.step.started",
      "session.step.first-token",
      "session.step.streamed",
      "session.step.ended",
      "session.step.failed",
      "session.text.started",
      "session.text.delta",
      "session.text.ended",
      "session.reasoning.started",
      "session.reasoning.delta",
      "session.reasoning.ended",
      "session.tool.input.started",
      "session.tool.input.delta",
      "session.tool.input.ended",
      "session.tool.called",
      "session.tool.durable",
      "session.tool.progress",
      "session.tool.success",
      "session.tool.failed",
      "session.retry.scheduled",
      "session.compaction.started",
      "session.compaction.delta",
      "session.compaction.ended",
      "session.compaction.failed",
      "session.status",
      "session.idle",
      "session.usage.updated",
      "session.inbox.enqueued",
      "permission.asked",
      "permission.replied",
      "form.created",
      "form.replied",
      "form.cancelled",
      "session.shell.started",
      "session.shell.ended",
    ]
    for (const type of heartbeatEvents) on(type, heartbeat(type))

    const ticker = setInterval(() => {
      try {
        const sid = sessionID()
        if (!sid) return
        // Stat before reading: most seconds the task file is unchanged, so
        // skip the read + JSON parse entirely instead of doing it every tick.
        const stamp = storedTaskStamp(sid)
        if (stamp !== lastStoredStamp) {
          lastStoredStamp = stamp
          const stored = storedTasks(sid)
          lastStoredAt = stored?.updatedAt ?? 0
          apply(safeMessages(context, sid), diffs())
        }
        // Keep the health clock fresh only while something can actually be
        // timed (running session or an unfinished tool that may orphan).
        const running = safeSessionStatus(context, sid) === "running"
        if (running || activeTool(safeMessages(context, sid), sessionDirectory(context, sid))) {
          setNow(Date.now())
        }
      } catch {
        // A store failure inside the ticker must not crash the TUI process.
      }
    }, 1000)

    onCleanup(() => {
      generation++
      if (timer) clearTimeout(timer)
      clearInterval(ticker)
      for (const off of offs) off()
    })
  })

  const taskStats = createMemo(() => summarizeTaskProgress(tasks()))
  const taskBar = createMemo(() => progressBarCells(taskStats().percent, PROGRESS_BAR_CELLS))
  const taskView = createMemo(() =>
    taskWindow(tasks(), taskWindowLimit(tasks().length, tasksExpanded())),
  )
  const taskListExpanded = () => tasksExpanded() && tasks().length > MAX_TASKS
  const tasksFinished = createMemo(() => allTasksDone(tasks()))
  const taskSummary = () => {
    if (carriedVisible()) return "Previous turn"
    const stats = taskStats()
    if (stats.all === 0) return undefined
    if (stats.total === 0) return `${stats.cancelled} cancelled`
    return `${stats.done}/${stats.total} · ${stats.percent}%`
  }
  const fileStats = () =>
    diffs().reduce(
      (total, diff) => ({
        additions: total.additions + (diff.additions ?? 0),
        deletions: total.deletions + (diff.deletions ?? 0),
      }),
      { additions: 0, deletions: 0 },
    )
  const agentEntries = () => {
    const sid = sessionID()
    if (!sid) return [] as AgentEntry[]
    try {
      const family = context.data?.session?.family?.(sid)
      if (!Array.isArray(family)) return [] as AgentEntry[]
      const children = family
        .filter((id) => id !== sid)
        .map((id) => safeSession(context, id))
        .filter((session): session is NonNullable<typeof session> => Boolean(session))
      return summarizeAgents(
        children,
        (id) => safeSessionStatus(context, id),
        Date.now(),
        undefined,
        Number.MAX_SAFE_INTEGER,
      )
    } catch {
      return [] as AgentEntry[]
    }
  }
  const runningAgents = () => agentEntries().filter((agent) => agent.state === "running").length
  const jobs = () => {
    const sid = sessionID()
    if (!sid) return []
    try {
      const list = context.data?.job?.list?.(sid)
      if (!Array.isArray(list)) return []
      return list.filter((job) => job.status === "running" && job.kind !== "subagent")
    } catch {
      return []
    }
  }

  const autoEnabled = () => {
    autoTick()
    return autoRestartEnabled(context)
  }

  function pendingInputFor(sid: string, tool: ActiveToolInfo | undefined): PendingInput {
    let permission = false
    let form = false
    let inbox = 0
    try {
      permission = (context.data?.session?.permission?.list?.(sid)?.length ?? 0) > 0
    } catch {
      permission = false
    }
    try {
      form = (context.data?.session?.form?.list?.(sid)?.length ?? 0) > 0
    } catch {
      form = false
    }
    try {
      inbox = context.data?.session?.pending?.list?.(sid)?.length ?? 0
    } catch {
      inbox = 0
    }
    return { permission, form, question: tool?.kind === "interactive", inbox }
  }

  const health = createMemo<RunHealth>(() => {
    revision()
    const sid = sessionID()
    const t = now()
    if (!sid) {
      return classifyRun({ status: "idle", now: t, heartbeatAt: t })
    }
    const messages = safeMessages(context, sid)
    const tool = activeTool(messages, sessionDirectory(context, sid))
    const fromMessages = outcomeFromIdleMessage(messages)
    const recorded = eventOutcome()
    const retry = retryState()
    const compaction = compactionState()
    return classifyRun({
      status: safeSessionStatus(context, sid),
      activeTool: tool,
      heartbeatAt: lastEventAt,
      now: t,
      pending: pendingInputFor(sid, tool),
      retrying: Boolean(retry),
      retryAt: retry?.at,
      retryAttempt: retry?.attempt,
      compacting: Boolean(compaction),
      compactionStartedAt: compaction?.at,
      streaming: lastDeltaAt > 0 && t - lastDeltaAt < STREAM_RECENT_MS,
      lastOutcome: recorded ? recorded.outcome : fromMessages.outcome,
      lastError: recorded ? recorded.error : fromMessages.error,
    })
  })

  const alert = createMemo(() => {
    const current = health()
    return ACTIONABLE_ALERT_STATES.has(current.state) ? current : undefined
  })

  // A completed list from the previous turn stays visible while the new run is
  // still waiting for its first todowrite; it is dimmed and labeled until then.
  const carriedVisible = () => carriedTasks() && sweepRunning(health().state)

  // Snapshot of the current activity signals. `key` changes whenever a new
  // event/phase arrives, which is what advances the cyclic fallback line.
  const sweepInput = createMemo(() => {
    const current = health()
    const eventRevision = revision()
    const t = now()
    const sid = sessionID()
    const tool = sid ? activeTool(safeMessages(context, sid), sessionDirectory(context, sid)) : undefined
    const recent = (at: number) => at > 0 && t - at < SWEEP_STREAM_WINDOW_MS
    return {
      state: current.state,
      thinking: recent(reasoningAt()),
      answering: recent(answerAt()),
      toolKind: tool?.kind,
      key: `${sid ?? ""}:${current.state}:${eventRevision}`,
    }
  })
  createEffect(() => {
    const input = sweepInput()
    if (!sweepRunning(input.state) || sweepChannelsFor(input).length > 0) {
      lastSweepFallbackKey = ""
      return
    }
    if (lastSweepFallbackKey === input.key) return
    lastSweepFallbackKey = input.key
    setSweepFallbackTurn((turn) => turn + 1)
  })
  // Known activities light their mapped line; any executing activity outside
  // those mappings takes the next line in cyclic order 1→2→3→4→5→1 and keeps
  // looping on that same line until the activity changes.
  const sweepChannels = createMemo<SweepChannel[]>(() => {
    const input = sweepInput()
    if (!sweepRunning(input.state)) return []
    const known = sweepChannelsFor(input)
    if (known.length > 0) return known
    return [sweepFallbackChannel(Math.max(0, sweepFallbackTurn() - 1))]
  })

  // When a fresh execution starts, keep the finished list from the previous
  // turn visible (dimmed, labeled "Previous turn") instead of emptying the
  // Tasks panel. It is replaced as soon as the agent publishes the new list.
  let wasLively = false
  createEffect(() => {
    const lively = sweepRunning(health().state)
    if (shouldCarryFinishedTasks(lively, wasLively, tasks())) {
      setCarriedTasks(true)
      setTasksExpanded(false)
    }
    wasLively = lively
  })

  // A successful run closes any task the agent left open: models sometimes end
  // the turn without a final todowrite, and stale rows would otherwise sit in
  // the sidebar forever. Persist the closed list so other views agree.
  createEffect(() => {
    if (health().state !== "done") return
    const list = tasks()
    if (list.length === 0 || !list.some(isOpenTask)) return
    const finished = finishOpenTasks(list)
    const sid = sessionID()
    if (sid) {
      try {
        writeStoredTaskList(sid, storedTodosFromTasks(finished))
      } catch {
        // Keep the in-memory completion even if the store cannot be written.
      }
    }
    setTasks(finished)
  })

  function toggleAuto() {
    const result = toggleAutoRestart(context)
    setAutoTick((value) => value + 1)
    setRevision((value) => value + 1)
    safeToast(context, result.message, "info")
  }

  async function recover(action: "restart" | "retry") {
    const sid = sessionID()
    if (!sid || recovering()) return
    setRecovering(true)
    try {
      const result =
        action === "restart"
          ? await restartSession(context, sid, { force: true })
          : await retrySession(context, sid)
      safeToast(context, result.message, result.ok ? "info" : "error")
      if (result.ok) resetRunState(Date.now())
    } finally {
      setRecovering(false)
    }
  }

  async function runAutoRestart(sid: string) {
    const decision = shouldAutoRestart({
      enabled: autoRestartEnabled(context),
      health: health(),
      attempts: autoAttempts(),
      now: Date.now(),
      lastAttemptAt: lastAutoAt,
      recovering: recovering(),
    })
    if (decision !== "restart") return
    setRecovering(true)
    const attempt = autoAttempts() + 1
    setAutoAttempts(attempt)
    lastAutoAt = Date.now()
    try {
      const result = await restartSession(context, sid, { force: true })
      safeToast(
        context,
        result.ok
          ? `Auto-restarted after stall (${attempt}/${AUTO_RESTART_MAX})`
          : `Auto-restart failed: ${result.message}`,
        result.ok ? "info" : "error",
      )
      if (result.ok) {
        lastEventAt = Date.now()
        lastDeltaAt = 0
        setNow(Date.now())
        setRetryState(undefined)
        setCompactionState(undefined)
        setEventOutcome(undefined)
        setRevision((value) => value + 1)
      }
    } finally {
      setRecovering(false)
    }
  }

  createEffect(() => {
    const sid = sessionID()
    const current = health()
    const enabled = autoEnabled()
    const attempts = autoAttempts()
    if (!sid || recovering()) return
    if (current.state === "done" || current.state === "idle") {
      if (attempts !== 0) setAutoAttempts(0)
      if (lastAutoAt !== 0) lastAutoAt = 0
      return
    }
    if (!enabled || !current.autoRestartable) return
    if (attempts >= AUTO_RESTART_MAX) return
    if (lastAutoAt > 0 && Date.now() - lastAutoAt < AUTO_RESTART_COOLDOWN_MS) return
    void runAutoRestart(sid)
  })

  return (
    <box flexDirection="column" width="100%">
      <BrandClock theme={theme} />
      <ActivitySweep theme={theme} state={health().state} channels={sweepChannels()} />
      <Rule theme={theme} />

      <Show when={alert()} keyed>
        {(currentAlert) => (
          <HealthAlert
            theme={theme}
            health={currentAlert}
            autoEnabled={autoEnabled()}
            attempts={autoAttempts()}
            busy={recovering()}
            onRestart={() => void recover("restart")}
            onRetry={() => void recover("retry")}
            onToggleAuto={toggleAuto}
          />
        )}
      </Show>

      <Show when={!nativeTodo()}>
        <SectionHeader
          theme={theme}
          title="Tasks"
          right={taskSummary()}
        />

        <Show
          when={tasks().length > 0}
          fallback={
            <text fg={theme.text.faint}>
              {taskSeen()
                ? "  No open tasks"
                : loading()
                  ? "  Loading tasks…"
                  : "  No tasks in this session"}
            </text>
          }
        >
          <Show when={!carriedVisible() && taskStats().total > 0}>
            <box flexDirection="row" paddingLeft={2} height={1} flexShrink={0}>
              <text wrapMode="none" truncate>
                <span style={{ fg: theme.text.action.primary.base }}>
                  {"■".repeat(taskBar().filled)}
                </span>
                <span style={{ fg: theme.border.base }}>
                  {"⬝".repeat(taskBar().empty)}
                </span>
              </text>
            </box>
          </Show>
          <Show when={!carriedVisible() && tasksFinished()}>
            <box flexDirection="row" gap={1} height={1} flexShrink={0}>
              <text fg={theme.text.feedback.success.base}>✓</text>
              <text fg={theme.text.muted}>All tasks completed</text>
            </box>
          </Show>
          <Show when={carriedVisible()}>
            <text fg={theme.text.muted}>  Waiting for new task list…</text>
          </Show>
          <Show when={taskView().hiddenBefore > 0}>
            <text
              fg={theme.text.muted}
              onMouseUp={(event) => {
                event?.stopPropagation?.()
                setTasksExpanded(true)
              }}
            >
              {`  ▸ +${taskView().hiddenBefore} earlier · Show all`}
            </text>
          </Show>
          <For each={taskView().items}>
            {(entry) => (
              <box flexDirection="row" gap={1} height={1} flexShrink={0}>
                <text
                  fg={
                    carriedVisible()
                      ? theme.text.faint
                      : taskColor(theme, entry.task.status)
                  }
                >
                  {taskMarker(entry.task.status)}
                </text>
                <text
                  fg={
                    carriedVisible()
                      ? theme.text.faint
                      : taskTextColor(theme, entry.task.status)
                  }
                  attributes={
                    entry.task.status === "cancelled"
                      ? STRIKETHROUGH
                      : entry.task.status === "active"
                        ? BOLD
                        : undefined
                  }
                  wrapMode="none"
                  truncate
                  flexGrow={1}
                  flexShrink={1}
                  minWidth={0}
                >
                  {entry.task.title}
                </text>
              </box>
            )}
          </For>
          <Show when={taskView().hiddenAfter > 0}>
            <text
              fg={theme.text.muted}
              onMouseUp={(event) => {
                event?.stopPropagation?.()
                setTasksExpanded(true)
              }}
            >
              {`  ▸ +${taskView().hiddenAfter} more · Show all`}
            </text>
          </Show>
          <Show when={taskListExpanded()}>
            <text
              fg={theme.text.muted}
              onMouseUp={(event) => {
                event?.stopPropagation?.()
                setTasksExpanded(false)
              }}
            >
              {"  ▴ Show fewer"}
            </text>
          </Show>
        </Show>

        <Rule theme={theme} />
      </Show>

      <box flexDirection="row" justifyContent="space-between" gap={1}>
        <box flexDirection="row" gap={1}>
          <text fg={theme.text.action.primary.base}>✻</text>
          <text fg={theme.text.muted}>Files</text>
        </box>
        <box flexDirection="row" gap={1}>
          <Show when={loading()}>
            <text fg={theme.text.faint}>…</text>
          </Show>
          <Show when={!loading() && files().length > 0}>
            <text fg={theme.text.faint}>{String(files().length)}</text>
          </Show>
          <Show when={fileStats().additions > 0}>
            <text fg={theme.diff.text.added}>{`+${fileStats().additions}`}</text>
          </Show>
          <Show when={fileStats().deletions > 0}>
            <text fg={theme.diff.text.removed}>{`-${fileStats().deletions}`}</text>
          </Show>
        </box>
      </box>

      <Show
        when={files().length > 0}
        fallback={
          <text fg={theme.text.faint}>
            {loading() ? "  Loading file activity…" : "  No file activity yet"}
          </text>
        }
      >
        <For each={files().slice(0, MAX_FILES)}>
          {(file) => (
            <box
              flexDirection="row"
              gap={1}
              onMouseUp={(event) => {
                event?.stopPropagation?.()
                review(file.path)
              }}
            >
              <text fg={fileColor(theme, file.status)}>{fileLetter(file.status)}</text>
              <text
                fg={theme.text.base}
                wrapMode="none"
                truncate
                flexGrow={1}
                flexShrink={1}
                minWidth={0}
              >
                {clip(basename(file.path), 26)}
              </text>
              <text fg={theme.text.faint}>{formatTime(file.time)}</text>
            </box>
          )}
        </For>
        <Show when={files().length > MAX_FILES}>
          <text
            fg={theme.text.faint}
            onMouseUp={(event) => {
              event?.stopPropagation?.()
              void openDiff(context, sessionID(), undefined, true)
            }}
          >
            {`  +${files().length - MAX_FILES} more`}
          </text>
        </Show>
      </Show>

      <Show
        when={
          !loading() &&
          !nativeTodo() &&
          tasks().length === 0 &&
          files().length === 0 &&
          agentEntries().length === 0 &&
          jobs().length === 0 &&
          activity().length === 0
        }
      >
        <text fg={theme.text.faint}>  Start a task to populate this panel</text>
      </Show>

      <Show when={!loading() && diffs().length === 0 && files().length > 0}>
        <text fg={theme.text.faint}>  No recorded diff for this session</text>
      </Show>

      <Show when={agentEntries().length > 0}>
        <Rule theme={theme} />
        <SectionHeader
          theme={theme}
          title="Agents"
          right={
            runningAgents() > 0
              ? `${runningAgents()}/${agentEntries().length}`
              : String(agentEntries().length)
          }
        />
        <For each={agentEntries().slice(0, MAX_AGENTS)}>
          {(agent) => (
            <box
              flexDirection="row"
              gap={1}
              onMouseUp={(event) => {
                event?.stopPropagation?.()
                openSession(context, agent.id)
              }}
            >
              <text fg={agentColor(theme, agent.state)}>{agentMarker(agent.state)}</text>
              <text
                fg={agent.state === "running" ? theme.text.base : theme.text.muted}
                wrapMode="none"
                truncate
                flexGrow={1}
                flexShrink={1}
                minWidth={0}
              >
                {clip(agent.title, 26)}
              </text>
              <text fg={theme.text.faint}>{formatTime(agent.updatedAt)}</text>
            </box>
          )}
        </For>
        <Show when={agentEntries().length > MAX_AGENTS}>
          <text fg={theme.text.faint}>{`  +${agentEntries().length - MAX_AGENTS} more`}</text>
        </Show>
      </Show>

      <Show when={jobs().length > 0}>
        <Rule theme={theme} />
        <SectionHeader theme={theme} title="Background" right={String(jobs().length)} />
        <For each={jobs().slice(0, MAX_JOBS)}>
          {(job) => (
            <box flexDirection="row" gap={1}>
              <text fg={theme.text.action.primary.base}>●</text>
              <text
                fg={theme.text.base}
                wrapMode="none"
                truncate
                flexGrow={1}
                flexShrink={1}
                minWidth={0}
              >
                {clip(jobLabel(job), 30)}
              </text>
            </box>
          )}
        </For>
        <Show when={jobs().length > MAX_JOBS}>
          <text fg={theme.text.faint}>{`  +${jobs().length - MAX_JOBS} more`}</text>
        </Show>
      </Show>

      <Show when={activity().length > 0}>
        <Rule theme={theme} />
        <SectionHeader theme={theme} title="Activity" right={String(activityTotal())} />
        <For each={activity().slice(0, MAX_ACTIVITY)}>
          {(entry) => (
            <box flexDirection="row" gap={1}>
              <text fg={activityColor(theme, entry.status)}>
                {activityMarker(entry.status)}
              </text>
              <text
                fg={entry.status === "running" ? theme.text.base : theme.text.muted}
                wrapMode="none"
                flexShrink={0}
              >
                {clip(entry.name, 10)}
              </text>
              <Show when={entry.target.length > 0}>
                <text
                  fg={theme.text.faint}
                  wrapMode="none"
                  truncate
                  flexGrow={1}
                  flexShrink={1}
                  minWidth={0}
                >
                  {clip(entry.target, 24)}
                </text>
              </Show>
            </box>
          )}
        </For>
        <Show when={activityTotal() > activity().length}>
          <text fg={theme.text.faint}>{`  +${activityTotal() - activity().length} more`}</text>
        </Show>
      </Show>
    </box>
  )
}

export function SidebarFooter(props: { context: Context; sessionID: () => string }) {
  const theme = props.context.theme
  const reviewShortcut = () => shortcut(props.context, DIFF_COMMAND)

  return (
    <box flexDirection="column" width="100%">
      <Rule theme={theme} />
      <box
        flexDirection="row"
        gap={1}
        // Open on mouse up. The host dialog overlay closes itself on mouse up
        // outside the dialog; opening on mouse down lets the release land on
        // that fresh backdrop and immediately dismiss the dialog.
        onMouseUp={(event) => {
          event?.stopPropagation?.()
          void openDiff(props.context, props.sessionID())
        }}
      >
        <text fg={theme.text.action.primary.base}>✻</text>
        <text fg={theme.text.base}>Review changes</text>
        <text fg={theme.text.faint}>{reviewShortcut()}</text>
      </box>
    </box>
  )
}

/* -------------------------------------------------------------------------- */
/* Claude Code-style prompt status                                             */
/* -------------------------------------------------------------------------- */

type BlockSpinnerState = {
  readonly activePosition: number
  readonly isHolding: boolean
  readonly holdProgress: number
  readonly isMovingForward: boolean
}

function blockSpinnerState(frame: number): BlockSpinnerState {
  const width = BLOCKS_SPINNER_WIDTH
  const holdEnd = BLOCKS_SPINNER_HOLD_END
  const holdStart = BLOCKS_SPINNER_HOLD_START
  const backDistance = width - 1
  if (frame < width) {
    return { activePosition: frame, isHolding: false, holdProgress: 0, isMovingForward: true }
  }
  if (frame < width + holdEnd) {
    return {
      activePosition: width - 1,
      isHolding: true,
      holdProgress: frame - width,
      isMovingForward: true,
    }
  }
  if (frame < width + holdEnd + backDistance) {
    const moved = frame - width - holdEnd
    return {
      activePosition: width - 2 - moved,
      isHolding: false,
      holdProgress: 0,
      isMovingForward: false,
    }
  }
  return {
    activePosition: 0,
    isHolding: true,
    holdProgress: frame - width - holdEnd - backDistance,
    isMovingForward: false,
  }
}

export function blockSpinnerCell(
  frame: number,
  cell: number,
): { readonly char: "■" | "⬝"; readonly trail: number } {
  const normalized =
    ((frame % BLOCKS_SPINNER_FRAMES) + BLOCKS_SPINNER_FRAMES) % BLOCKS_SPINNER_FRAMES
  const state = blockSpinnerState(normalized)
  const relative = state.isMovingForward
    ? state.activePosition - cell
    : cell - state.activePosition
  let trail: number
  if (state.isHolding) trail = relative + state.holdProgress
  else if (relative > 0 && relative < BLOCKS_SPINNER_TRAIL) trail = relative
  else if (relative === 0) trail = 0
  else trail = -1
  if (trail >= 0 && trail < BLOCKS_SPINNER_TRAIL) {
    return { char: "■", trail: Math.floor(trail) }
  }
  return { char: "⬝", trail: -1 }
}

export function blockSpinnerCells(
  frame: number,
): Array<{ readonly char: "■" | "⬝"; readonly trail: number }> {
  return Array.from({ length: BLOCKS_SPINNER_WIDTH }, (_, cell) => blockSpinnerCell(frame, cell))
}

const SPINNER_CELLS = Array.from({ length: BLOCKS_SPINNER_WIDTH }, (_, cell) => cell)

function spinnerTrailColor(theme: Theme, trail: number) {
  switch (trail) {
    case 0:
      return theme.hue.accent[200]
    case 1:
      return theme.hue.accent[300]
    case 2:
      return theme.hue.accent[400]
    case 3:
      return theme.hue.accent[500]
    case 4:
      return theme.hue.accent[600]
    case 5:
      return theme.hue.accent[700]
    default:
      return theme.hue.accent[800]
  }
}

/** The same 8-cell sweeping blocks spinner OpenCode uses, drawn from theme hues. */
function BlocksSpinner(props: { theme: Theme; frame: number }) {
  return (
    <text wrapMode="none" flexShrink={0}>
      <For each={SPINNER_CELLS}>
        {(cell) => {
          const info = () => blockSpinnerCell(props.frame, cell)
          return (
            <span
              style={{
                fg:
                  info().trail < 0
                    ? props.theme.hue.accent[800]
                    : spinnerTrailColor(props.theme, info().trail),
              }}
            >
              {info().char}
            </span>
          )
        }}
      </For>
    </text>
  )
}

export function formatDuration(totalSeconds: number): string {
  const total = Math.max(0, Math.floor(totalSeconds))
  if (total < 60) return `${total}s`
  const minutes = Math.floor(total / 60)
  if (minutes < 60) {
    const seconds = total % 60
    return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`
  }
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`
}

export function toolVerb(name: string): string {
  const n = name.toLowerCase()
  if (/(bash|shell|exec|command|terminal)/.test(n)) return "Running"
  if (/(webfetch|websearch|web_search|fetch|browse)/.test(n)) return "Searching the web"
  if (/(grep|glob|search|find|list)/.test(n)) return "Searching"
  if (/(read|view|open)/.test(n)) return "Reading"
  if (/(todo|plan)/.test(n)) return "Planning"
  if (/(subagent|delegate)/.test(n) || n === "task" || n.endsWith(".task")) return "Delegating"
  if (/(question|permission|ask)/.test(n)) return "Waiting"
  if (/(patch|apply_patch)/.test(n)) return "Patching"
  if (/(multiedit|multi_edit|edit|replace|str_replace)/.test(n)) return "Editing"
  if (/(write|create|insert|save)/.test(n)) return "Writing"
  if (/(delete|remove|unlink)/.test(n)) return "Deleting"
  return "Working"
}

export type ToolKind =
  | "shell"
  | "file"
  | "search"
  | "web"
  | "agent"
  | "plan"
  | "interactive"
  | "unknown"

/** Coarse tool category used for the target label and stall heuristics. */
export function toolKind(name: string): ToolKind {
  const n = name.toLowerCase()
  if (/(question|permission|ask[_-]?user|^ask$|request[_-]?user|prompt[_-]?user)/.test(n)) {
    return "interactive"
  }
  if (/(bash|shell|exec|command|terminal)/.test(n)) return "shell"
  if (/(webfetch|websearch|web_search|web_fetch|fetch|browse)/.test(n)) return "web"
  if (
    /(subagent|delegate)/.test(n) ||
    n === "task" ||
    n.endsWith(".task") ||
    /(^|[._\-/])agent([._\-/]|$)/.test(n)
  ) {
    return "agent"
  }
  if (/(todo|plan)/.test(n)) return "plan"
  if (/(grep|glob|search|find|list)/.test(n)) return "search"
  if (isFileTool(name)) return "file"
  return "unknown"
}

/** Shortens a path for the prompt status line, relative to cwd when possible. */
export function compactToolPath(value: string, cwd?: string): string {
  let path = value.trim().replace(/\\/g, "/")
  if (!path) return ""
  path = path.replace(/^\.\//, "")
  if (cwd) {
    const root = cwd.trim().replace(/\\/g, "/").replace(/\/+$/, "")
    if (root) {
      const lowerPath = path.toLowerCase()
      const lowerRoot = root.toLowerCase()
      if (lowerPath === lowerRoot) return basename(path)
      if (lowerPath.startsWith(`${lowerRoot}/`)) path = path.slice(root.length + 1)
    }
  }
  const absolute = path.startsWith("/") || /^[A-Za-z]:\//.test(path)
  const parts = path.split("/").filter((part) => part.length > 0)
  const name = parts[parts.length - 1]
  if (!name) return ""
  if (!absolute && parts.length <= 2) return parts.join("/")
  if (parts.length === 1) return name
  return `…/${parts.slice(-2).join("/")}`
}

function parseToolInput(input: unknown): Record<string, unknown> | undefined {
  if (isRecord(input)) return input
  if (typeof input !== "string") return undefined
  const text = input.trim()
  if (!text) return undefined
  try {
    const parsed = JSON.parse(text)
    if (isRecord(parsed)) return parsed
  } catch {
    // Streaming tool input is partial JSON. Pull the common string fields out
    // directly so the status line can already show the target while it types.
  }
  const partial: Record<string, unknown> = {}
  const partialKey =
    /"(filePath|filepath|file_path|path|filename|command|cmd|query|pattern|url|description|prompt)"\s*:\s*"((?:[^"\\]|\\.)*)/g
  let match: RegExpExecArray | null
  while ((match = partialKey.exec(text))) {
    const key = match[1]
    const raw = match[2]
    if (!key || raw === undefined || partial[key] !== undefined) continue
    try {
      partial[key] = JSON.parse(`"${raw}"`)
    } catch {
      partial[key] = raw
    }
  }
  return Object.keys(partial).length > 0 ? partial : undefined
}

function patchPathFromInput(obj: Record<string, unknown>, cwd?: string): string | undefined {
  const patchText = firstString(obj.patchText, obj.patch, obj.input, obj.diff)
  if (!patchText) return undefined
  const match = /(?:\*\*\* (?:Update|Add|Delete) File: |\+\+\+ b\/|--- a\/)([^\r\n]+)/.exec(patchText)
  const path = match?.[1]?.trim()
  return path ? compactToolPath(path, cwd) : undefined
}

/** A short filename, command, query or URL describing what a tool acts on. */
export function toolTarget(name: string, input: unknown, cwd?: string): string | undefined {
  const obj = parseToolInput(input)
  if (!obj) return undefined
  const kind = toolKind(name)
  if (kind === "shell") {
    const command = firstString(obj.command, obj.cmd, obj.script, obj.code)
    return command ? clip(command, 40) : undefined
  }
  if (kind === "web") {
    const target = firstString(obj.url, obj.query, obj.q, obj.search, obj.prompt)
    return target ? clip(target, 44) : undefined
  }
  if (kind === "search") {
    const target = firstString(obj.pattern, obj.query, obj.glob, obj.path)
    return target ? clip(target, 32) : undefined
  }
  if (kind === "agent") {
    const target = firstString(obj.description, obj.subagent_type, obj.agent, obj.title, obj.prompt)
    return target ? clip(target, 32) : undefined
  }
  if (kind === "interactive") {
    const target = firstString(obj.title, obj.header, obj.question, obj.message)
    return target ? clip(target, 32) : undefined
  }
  if (kind === "plan") return undefined
  if (kind === "file") {
    const path = pathFromInput(obj)
    if (path) return compactToolPath(path, cwd)
    return patchPathFromInput(obj, cwd)
  }
  const patchPath = patchPathFromInput(obj, cwd)
  if (patchPath) return patchPath
  const path = pathFromInput(obj)
  if (path) return compactToolPath(path, cwd)
  const other = firstString(obj.query, obj.url, obj.command, obj.description, obj.title, obj.name)
  return other ? clip(other, 36) : undefined
}

export type ActiveToolInfo = {
  readonly name: string
  readonly verb: string
  readonly kind: ToolKind
  readonly target?: string
  readonly status: "running" | "streaming"
  readonly created: number
}

/** The tool currently running or streaming in the latest turn, if any. */
export function activeTool(
  messages: readonly SessionMessageInfo[],
  cwd?: string,
): ActiveToolInfo | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (!message) continue
    if (message.type === "user") return undefined
    if (message.type !== "assistant") continue
    const content = Array.isArray(message.content) ? message.content : []
    for (let j = content.length - 1; j >= 0; j--) {
      const part = content[j] as any
      if (!part || part.type !== "tool") continue
      const status = part.state?.status
      if (status !== "running" && status !== "streaming") continue
      const rawInput = part.state?.input
      const name = String(part.name ?? "")
      const createdValue = Number(part.time?.created ?? 0)
      return {
        name,
        verb: toolVerb(name),
        kind: toolKind(name),
        target: toolTarget(name, rawInput, cwd),
        status,
        created: Number.isFinite(createdValue) ? createdValue : 0,
      }
    }
    return undefined
  }
  return undefined
}

/** Verb for the tool currently running in the latest turn, if any. */
export function runningToolVerb(messages: readonly SessionMessageInfo[]): string | undefined {
  return activeTool(messages)?.verb
}

export type StatusTone = "base" | "faint" | "primary" | "muted"
export type StatusRun = { readonly text: string; readonly tone: StatusTone }

// Spinner (8) + gaps + ✻ + timer (~26) + the host sidebar (~42) + margins +
// room for the host's own trailing footer items (e.g. "↓ 1 shell").
export const STATUS_SIDEBAR_RESERVE = 94

/** Display cells available for the running phrase before the sidebar starts. */
export function promptStatusBudget(terminalWidth: number | undefined): number {
  const width =
    typeof terminalWidth === "number" && Number.isFinite(terminalWidth) && terminalWidth > 0
      ? Math.floor(terminalWidth)
      : 120
  return Math.max(16, width - STATUS_SIDEBAR_RESERVE)
}

function statusCharWidth(char: string): number {
  return charDisplayWidth(char.codePointAt(0) ?? 0)
}

export function statusDisplayWidth(value: string): number {
  let width = 0
  for (const char of value) width += statusCharWidth(char)
  return width
}

function sliceStatusWidth(value: string, max: number): string {
  let out = ""
  let width = 0
  for (const char of value) {
    const next = statusCharWidth(char)
    if (width + next > max) break
    out += char
    width += next
  }
  return out
}

/** Truncates styled runs at the end once, keeping every earlier segment. */
export function fitStatusRuns(runs: readonly StatusRun[], budget: number): StatusRun[] {
  const total = runs.reduce((sum, run) => sum + statusDisplayWidth(run.text), 0)
  if (total <= budget) return [...runs]
  const out: StatusRun[] = []
  let remaining = Math.max(0, budget - 1)
  for (const run of runs) {
    if (remaining <= 0) break
    const width = statusDisplayWidth(run.text)
    if (width <= remaining) {
      out.push(run)
      remaining -= width
      continue
    }
    const piece = sliceStatusWidth(run.text, remaining)
    if (piece) out.push({ text: piece, tone: run.tone })
    break
  }
  out.push({ text: "…", tone: "base" })
  return out
}

/**
 * Replaces OpenCode's `prompt.footer.status` slot with a Claude Code-style
 * line: `✻ Thinking… (esc to interrupt · 3s)` while running, then
 * `✻ Worked for 3s` after the turn. Before any run in the session it keeps the
 * host's idle location hint. Esc still reaches the host's interrupt command.
 */
export function PromptStatus(props: { context: Context; sessionID: () => string | undefined }) {
  const context = props.context
  const theme = context.theme
  const sessionID = () => props.sessionID() ?? ""
  const running = () => sessionID() !== "" && safeSessionStatus(context, sessionID()) === "running"

  const [now, setNow] = createSignal(Date.now())
  const [taskTick, setTaskTick] = createSignal(0)
  const tasks = createMemo(() => {
    // Only task/tool events refresh this memo; the 500 ms elapsed-time timer
    // above must not re-read the task store or rescan messages twice a second.
    taskTick()
    const sid = sessionID()
    if (!sid) return [] as Task[]
    try {
      return resolveTasks(safeMessages(context, sid), storedTasks(sid)).tasks
    } catch {
      return [] as Task[]
    }
  })
  const progress = createMemo(() => summarizeTaskProgress(tasks()))

  const [frame, setFrame] = createSignal(0)
  // Actual width the host gives this slot on the prompt footer row. Measuring
  // it accounts for the sidebar, the agent badge on the left, and OpenCode's
  // own trailing usage/shortcut items on the right.
  const [slotWidth, setSlotWidth] = createSignal<number | undefined>(undefined)
  const [startedAt, setStartedAt] = createSignal<number | undefined>(undefined)
  const [lastDuration, setLastDuration] = createSignal<number | undefined>(undefined)
  let lastSession = ""
  let wasRunning = false

  onMount(() => {
    const offs: Array<() => void> = []
    const bump = (event: any) => {
      const eventSid = event?.data?.sessionID
      const sid = sessionID()
      if (sid && (!eventSid || eventSid === sid)) setTaskTick((value) => value + 1)
    }
    for (const type of [
      "session.tool.called",
      "session.tool.success",
      "session.tool.failed",
      "session.execution.started",
      "session.execution.succeeded",
      "session.execution.failed",
      "session.idle",
    ]) {
      offs.push(subscribeSessionEvent(context, type, bump))
    }
    onCleanup(() => {
      for (const off of offs) off()
    })
  })

  createEffect(() => {
    const sid = sessionID()
    const isRunning = running()
    if (sid !== lastSession) {
      lastSession = sid
      wasRunning = false
      setStartedAt(undefined)
      setLastDuration(undefined)
    }
    if (isRunning) {
      if (!wasRunning) {
        wasRunning = true
        setStartedAt(Date.now())
        setLastDuration(undefined)
        setFrame(0)
      }
      setNow(Date.now())
      const tick = setInterval(() => setNow(Date.now()), 500)
      const animate = setInterval(
        () => setFrame((value) => (value + 1) % BLOCKS_SPINNER_FRAMES),
        BLOCKS_SPINNER_FRAME_MS,
      )
      onCleanup(() => {
        clearInterval(tick)
        clearInterval(animate)
      })
    } else if (wasRunning) {
      wasRunning = false
      const started = startedAt()
      setLastDuration(
        started === undefined ? 0 : Math.max(0, Math.round((Date.now() - started) / 1000)),
      )
      setNow(Date.now())
    }
  })

  const elapsedSeconds = () => {
    const started = startedAt()
    if (started === undefined) return 0
    return Math.max(0, Math.floor((now() - started) / 1000))
  }

  const activity = () => {
    const sid = sessionID()
    if (!sid || !running()) return undefined
    // Reading `now()` keeps the target fresh across streaming updates without
    // requiring another reactive dependency on the message store.
    now()
    return activeTool(safeMessages(context, sid), sessionDirectory(context, sid))
  }

  const verb = () => {
    const active = activity()
    if (active) return active.verb
    const word =
      CLAUDE_WORDS[Math.floor((elapsedSeconds() * 1000) / WORD_ROTATE_MS) % CLAUDE_WORDS.length] ??
      "Thinking"
    return word
  }

  const targetSuffix = () => {
    const target = activity()?.target
    return target ? ` ${target}` : ""
  }

  const timerText = () => `(esc to interrupt · ${formatDuration(elapsedSeconds())})`

  // Keep the whole running line inside its slot so it can never run under the
  // sidebar or overlap the host's own trailing footer items. Use the measured
  // slot width when available and fall back to the terminal-width estimate.
  const statusBudget = () => {
    const measured = slotWidth()
    if (measured !== undefined && measured > 0) {
      // paddingLeft (1) + spinner (8) + ✻ (1) + three gaps + timer.
      return Math.max(8, measured - 13 - statusDisplayWidth(timerText()))
    }
    return promptStatusBudget(context.renderer?.terminalWidth)
  }

  const statusRuns = () => {
    const runs: StatusRun[] = [{ text: verb(), tone: "base" }]
    const target = targetSuffix()
    if (target) runs.push({ text: target, tone: "faint" })
    runs.push({ text: "…", tone: "base" })
    const chip = taskChip()
    if (chip) {
      runs.push({ text: " · ", tone: "faint" })
      runs.push({ text: chip.progress, tone: "primary" })
      if (chip.title) runs.push({ text: ` ${chip.title}`, tone: "muted" })
    }
    return fitStatusRuns(runs, statusBudget())
  }

  const toneColor = (tone: StatusTone) => {
    if (tone === "primary") return theme.text.action.primary.base
    if (tone === "faint") return theme.text.faint
    if (tone === "muted") return theme.text.muted
    return theme.text.base
  }

  const taskChip = createMemo(() => {
    if (!running()) return undefined
    const stats = progress()
    if (stats.total === 0) return undefined
    if (stats.activeTask) {
      const label = (stats.activeTask.activeForm || stats.activeTask.title).trim()
      return {
        progress: `Task ${stats.activeIndex}/${stats.total}`,
        title: label,
      }
    }
    return { progress: `${stats.done}/${stats.total} tasks`, title: "" }
  })

  const locationLabel = () => {
    try {
      const sid = sessionID()
      const session = sid ? safeSession(context, sid) : undefined
      const loc = session?.location ?? context.data?.location?.default?.()
      const directory = loc?.directory
      if (typeof directory !== "string" || directory.length === 0) return undefined
      let shown = directory
      try {
        shown = context.ui.format.path(directory)
      } catch {
        // Fall back to the raw directory when the host formatter is unavailable.
      }
      let branch: string | undefined
      try {
        branch = context.data?.location?.vcs?.info?.(loc)?.branch?.current
      } catch {
        branch = undefined
      }
      return branch ? `${shown}:${branch}` : shown
    } catch {
      return undefined
    }
  }

  return (
    <box
      width="100%"
      flexGrow={1}
      flexShrink={1}
      minWidth={0}
      flexDirection="column"
      onSizeChange={function (this: any) {
        const width = this?.width
        if (typeof width === "number" && width > 0) setSlotWidth(Math.floor(width))
      }}
    >
      <Show
        when={running()}
        fallback={
          <Show
            when={lastDuration() !== undefined}
            fallback={
              <Show when={locationLabel()}>
                {(text) => (
                  <text fg={theme.text.muted} wrapMode="none" truncate paddingLeft={1}>
                    {text()}
                  </text>
                )}
              </Show>
            }
          >
            <box
              flexDirection="row"
              gap={1}
              paddingLeft={1}
              flexGrow={1}
              flexShrink={1}
              minWidth={0}
            >
              <text fg={theme.text.action.primary.base} flexShrink={0}>
                ✻
              </text>
              <text
                fg={theme.text.muted}
                wrapMode="none"
                truncate
                flexShrink={1}
                minWidth={0}
              >
                {`Worked for ${formatDuration(lastDuration() ?? 0)}`}
              </text>
            </box>
          </Show>
        }
      >
        <box
          flexDirection="row"
          gap={1}
          paddingLeft={1}
          flexGrow={1}
          flexShrink={1}
          minWidth={0}
        >
          <BlocksSpinner theme={theme} frame={frame()} />
          <text fg={theme.text.action.primary.base} flexShrink={0}>
            ✻
          </text>
          <text fg={theme.text.base} wrapMode="none" flexShrink={0}>
            <For each={statusRuns()}>
              {(run) => <span style={{ fg: toneColor(run.tone) }}>{run.text}</span>}
            </For>
          </text>
          <text fg={theme.text.muted} wrapMode="none" truncate flexShrink={0}>
            {timerText()}
          </text>
        </box>
      </Show>
    </box>
  )
}

/* -------------------------------------------------------------------------- */
/* Run health: stall detection that separates real stalls from false alarms    */
/* -------------------------------------------------------------------------- */

export type RunState =
  | "idle"
  | "done"
  | "working"
  | "long-tool"
  | "awaiting-user"
  | "retrying"
  | "compacting"
  | "suspect"
  | "stalled"
  | "orphaned"
  | "failed"

export type RunSeverity = "none" | "info" | "warning" | "error"

export type PendingInput = {
  readonly permission?: boolean
  readonly form?: boolean
  readonly question?: boolean
  readonly inbox?: number
}

export type StallEvidence = {
  readonly status: "idle" | "running"
  readonly activeTool?: ActiveToolInfo
  readonly heartbeatAt?: number
  readonly now: number
  readonly pending?: PendingInput
  readonly retrying?: boolean
  readonly retryAt?: number
  readonly retryAttempt?: number
  readonly compacting?: boolean
  readonly compactionStartedAt?: number
  readonly streaming?: boolean
  readonly lastOutcome?: "succeeded" | "failed" | "interrupted"
  readonly lastError?: string
}

export type RunHealth = {
  readonly state: RunState
  readonly severity: RunSeverity
  readonly title: string
  readonly detail: string
  readonly reason: string
  readonly quietMs: number
  readonly canRestart: boolean
  readonly canRetry: boolean
  readonly autoRestartable: boolean
}

export type AutoRestartDecision = "restart" | "off" | "cooldown" | "exhausted" | "busy"

const STREAM_RECENT_MS = 5_000
const LONG_TOOL_KINDS: ReadonlySet<ToolKind> = new Set(["shell", "agent", "web", "unknown"])
// Waiting-for-user/retrying/compacting are informational states, not alarms:
// the host already shows its own prompt for them and they must never clutter
// the sidebar or look stuck.
const ACTIONABLE_ALERT_STATES: ReadonlySet<RunState> = new Set([
  "long-tool",
  "suspect",
  "stalled",
  "orphaned",
  "failed",
])

function quietDuration(ms: number): string {
  return formatDuration(Math.max(0, Math.floor(ms / 1000)))
}

/**
 * Classifies a run from status, heartbeat and context evidence. Elapsed run
 * time alone is never an alarm: a long shell/agent/web tool is informational,
 * pending input/retries/compaction/streaming suppress alarms, and completed or
 * idle output is never reported as stuck.
 */
export function classifyRun(input: StallEvidence): RunHealth {
  const now = Number.isFinite(input.now) ? input.now : Date.now()
  const heartbeat = Number.isFinite(input.heartbeatAt) ? Number(input.heartbeatAt) : now
  const quietMs = Math.max(0, now - heartbeat)
  const pending = input.pending ?? {}
  const tool = input.activeTool
  const toolDetail = tool ? `${tool.verb}${tool.target ? ` ${tool.target}` : ""}` : ""

  const make = (
    state: RunState,
    severity: RunSeverity,
    title: string,
    reason: string,
    extra: Partial<RunHealth> = {},
  ): RunHealth => ({
    state,
    severity,
    title,
    detail: "",
    reason,
    quietMs,
    canRestart: false,
    canRetry: false,
    autoRestartable: false,
    ...extra,
  })

  // Waiting on the user is never a stall.
  if (pending.permission) {
    return make("awaiting-user", "info", "Waiting for your approval", "permission", {
      detail: "Permission prompt is open",
    })
  }
  if (pending.form || pending.question) {
    return make("awaiting-user", "info", "Waiting for your answer", pending.form ? "form" : "question", {
      detail: toolDetail || "Question prompt is open",
    })
  }
  // Queued or steered input is about to be picked up by the agent.
  if ((pending.inbox ?? 0) > 0) {
    return make("working", "none", "Processing queued input", "inbox")
  }

  if (input.status === "idle") {
    if (tool) {
      // The host says idle while the transcript still shows an unfinished tool.
      // Give the message store a short grace window to settle first.
      if (quietMs >= ORPHAN_GRACE_MS) {
        return make("orphaned", "error", "Session stopped mid-tool", "orphan", {
          detail: toolDetail,
          canRestart: true,
          canRetry: true,
          autoRestartable: true,
        })
      }
      return make("working", "none", "Finishing tool", "orphan-grace", { detail: toolDetail })
    }
    if (input.lastOutcome === "failed" || input.lastError) {
      return make("failed", "error", "Last run failed", "failed", {
        detail: clip(input.lastError ?? "The run ended with an error", 36),
        canRestart: true,
        canRetry: true,
      })
    }
    if (input.lastOutcome === "succeeded") return make("done", "none", "Done", "succeeded")
    return make("idle", "none", "Idle", "idle")
  }

  // Provider retry backoff is the host's job, not a stall.
  if (input.retrying || input.retryAt !== undefined) {
    return make("retrying", "none", "Retrying request", "retry", {
      detail: input.retryAttempt ? `Attempt ${input.retryAttempt}` : "Provider retry scheduled",
      canRestart: true,
    })
  }

  if (input.compacting) {
    const elapsed = Math.max(0, now - (input.compactionStartedAt ?? now))
    if (elapsed >= COMPACTION_STALE_MS) {
      return make("suspect", "warning", `Compaction taking ${quietDuration(elapsed)}`, "compaction-slow", {
        detail: "Restart or keep waiting",
        canRestart: true,
      })
    }
    return make("compacting", "none", "Compacting context", "compacting", {
      detail: `Running for ${quietDuration(elapsed)}`,
      canRestart: true,
    })
  }

  if (input.streaming) {
    return make("working", "none", "Receiving output", "streaming", { detail: toolDetail })
  }

  if (tool) {
    if (tool.kind === "interactive") {
      return make("awaiting-user", "info", "Waiting for your answer", "question", { detail: toolDetail })
    }
    if (LONG_TOOL_KINDS.has(tool.kind)) {
      if (quietMs >= STALL_QUIET_WARN_MS) {
        const label =
          tool.kind === "shell"
            ? "Command still running"
            : tool.kind === "agent"
              ? "Agent still working"
              : tool.kind === "web"
                ? "Web request still running"
                : "Tool still running"
        return make("long-tool", "info", `${label} · ${quietDuration(quietMs)}`, "long-tool", {
          detail: toolDetail,
          canRestart: true,
        })
      }
      return make("working", "none", "Working", "tool-active", { detail: toolDetail })
    }
    if (quietMs >= STALL_QUIET_CONFIRM_MS) {
      return make("stalled", "error", `Stalled: no activity for ${quietDuration(quietMs)}`, "quiet-tool", {
        detail: toolDetail,
        canRestart: true,
        canRetry: true,
        autoRestartable: true,
      })
    }
    if (quietMs >= STALL_QUIET_WARN_MS) {
      return make(
        "suspect",
        "warning",
        `No activity for ${quietDuration(quietMs)} · still working?`,
        "quiet-tool",
        { detail: toolDetail, canRestart: true },
      )
    }
    return make("working", "none", "Working", "tool-active", { detail: toolDetail })
  }

  // Model step with no active tool: silence while generating text/reasoning.
  if (quietMs >= STALL_QUIET_CONFIRM_MS) {
    return make("stalled", "error", `Stalled: no activity for ${quietDuration(quietMs)}`, "quiet-model", {
      detail: "Waiting for the model",
      canRestart: true,
      canRetry: true,
      autoRestartable: true,
    })
  }
  if (quietMs >= STALL_QUIET_WARN_MS) {
    return make(
      "suspect",
      "warning",
      `No activity for ${quietDuration(quietMs)} · still working?`,
      "quiet-model",
      { detail: "Waiting for the model", canRestart: true },
    )
  }
  return make("working", "none", "Working", "model-active", { detail: "Waiting for the model" })
}

/** Decides whether an automatic restart should fire right now. */
export function shouldAutoRestart(input: {
  readonly enabled: boolean
  readonly health: Pick<RunHealth, "state" | "autoRestartable">
  readonly attempts: number
  readonly now: number
  readonly lastAttemptAt?: number
  readonly recovering?: boolean
  readonly max?: number
  readonly cooldownMs?: number
}): AutoRestartDecision {
  if (!input.enabled || !input.health.autoRestartable) return "off"
  if (input.recovering) return "busy"
  const max = input.max ?? AUTO_RESTART_MAX
  if (input.attempts >= max) return "exhausted"
  const cooldown = input.cooldownMs ?? AUTO_RESTART_COOLDOWN_MS
  if (
    input.lastAttemptAt !== undefined &&
    input.lastAttemptAt > 0 &&
    input.now - input.lastAttemptAt < cooldown
  ) {
    return "cooldown"
  }
  return "restart"
}

/** Last user prompt text in the session, used by Retry. */
export function latestUserPrompt(messages: readonly SessionMessageInfo[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as any
    if (message?.type !== "user") continue
    const text = typeof message.text === "string" ? message.text.trim() : ""
    if (text.length > 0) return text
  }
  return undefined
}

function errorMessageOf(error: unknown): string | undefined {
  if (typeof error === "string" && error.trim().length > 0) return error
  if (!isRecord(error)) return undefined
  const data = isRecord(error.data) ? error.data : undefined
  return firstString(error.message, data?.message, error.name, error.title)
}

/** Outcome recorded for the latest turn (idle message or assistant error). */
export function lastRunOutcome(
  messages: readonly SessionMessageInfo[],
): "succeeded" | "failed" | "interrupted" | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as any
    if (!message) continue
    if (message.type === "idle") {
      return message.outcome === "failed" || message.outcome === "interrupted" || message.outcome === "succeeded"
        ? message.outcome
        : undefined
    }
    if (message.type === "user") return undefined
    if (message.type === "assistant" && (message.error || message.finish === "error")) return "failed"
  }
  return undefined
}

/** Error text from the latest turn, if the model or host recorded one. */
export function lastRunError(messages: readonly SessionMessageInfo[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as any
    if (!message) continue
    if (message.type === "user") return undefined
    if (message.type === "idle") {
      if (message.outcome === "failed") return errorMessageOf(message.error) ?? "The run ended with an error"
      return undefined
    }
    if (message.type === "assistant" && message.error) {
      return errorMessageOf(message.error) ?? "The model returned an error"
    }
  }
  return undefined
}

export function outcomeFromIdleMessage(messages: readonly SessionMessageInfo[]): {
  readonly outcome?: "succeeded" | "failed" | "interrupted"
  readonly error?: string
} {
  const outcome = lastRunOutcome(messages)
  return { outcome, error: outcome === "failed" ? lastRunError(messages) : undefined }
}

/* -------------------------------------------------------------------------- */
/* Recovery: manual restart/retry + optional auto-restart                      */
/* -------------------------------------------------------------------------- */

export type RecoveryResultAction = "restarted" | "resumed" | "idle" | "failed"

export type RecoveryResult = {
  readonly ok: boolean
  readonly action: RecoveryResultAction
  readonly message: string
}

export const RECOVERY_WAIT_MS = 8_000

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
): Promise<{ readonly timedOut: boolean; readonly value?: T; readonly error?: unknown }> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise.then(
        (value) => ({ timedOut: false as const, value }),
        (error) => ({ timedOut: false as const, error }),
      ),
      new Promise<{ readonly timedOut: true }>((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true }), ms)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function interruptSession(
  context: Context,
  sessionID: string,
): Promise<{ readonly interrupted: boolean; readonly error?: string }> {
  if (safeSessionStatus(context, sessionID) !== "running") return { interrupted: false }
  const client = sessionClient(context)
  const interrupt = client?.session?.interrupt
  if (typeof interrupt !== "function") {
    return { interrupted: false, error: "Interrupt is not available" }
  }
  try {
    await interrupt.call(client.session, { sessionID })
    return { interrupted: true }
  } catch (error) {
    return { interrupted: false, error: errorMessageOf(error) ?? "Interrupt failed" }
  }
}

async function waitForSessionIdle(
  context: Context,
  sessionID: string,
  timeoutMs: number,
): Promise<boolean> {
  if (safeSessionStatus(context, sessionID) === "idle") return true
  const client = sessionClient(context)
  const experimentalWait = client?.experimental?.session?.wait
  const legacyWait = client?.session?.wait
  const wait = typeof experimentalWait === "function" ? experimentalWait : legacyWait
  if (typeof wait === "function") {
    const owner =
      typeof experimentalWait === "function" ? client.experimental.session : client.session
    const outcome = await withTimeout(
      Promise.resolve().then(() => wait.call(owner, { sessionID })),
      timeoutMs,
    )
    if (outcome.error !== undefined) {
      // Fall through to a status check; the agent may still have stopped.
    }
    return safeSessionStatus(context, sessionID) === "idle"
  }
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (safeSessionStatus(context, sessionID) === "idle") return true
    await delay(150)
  }
  return safeSessionStatus(context, sessionID) === "idle"
}

/**
 * Restart/manual-run: interrupt the running agent if needed, wait bounded for
 * it to stop, then send a continuation prompt so the session runs again.
 */
export async function restartSession(
  context: Context,
  sessionID: string,
  options: { readonly prompt?: string; readonly force?: boolean; readonly waitMs?: number } = {},
): Promise<RecoveryResult> {
  const client = sessionClient(context)
  const send = client?.session?.prompt
  if (typeof send !== "function") {
    return { ok: false, action: "failed", message: "Session controls are unavailable" }
  }
  const wasRunning = safeSessionStatus(context, sessionID) === "running"
  const messages = safeMessages(context, sessionID)
  const unfinished = Boolean(activeTool(messages, sessionDirectory(context, sessionID)))
  const outcome = lastRunOutcome(messages)
  if (
    !wasRunning &&
    !unfinished &&
    !options.force &&
    outcome !== "failed" &&
    outcome !== "interrupted"
  ) {
    return { ok: true, action: "idle", message: "Session is idle — nothing to restart." }
  }
  if (wasRunning) {
    const stopped = await interruptSession(context, sessionID)
    if (stopped.error && safeSessionStatus(context, sessionID) === "running") {
      return { ok: false, action: "failed", message: `Restart failed: ${stopped.error}` }
    }
    const idle = await waitForSessionIdle(context, sessionID, options.waitMs ?? RECOVERY_WAIT_MS)
    if (!idle) {
      return {
        ok: false,
        action: "failed",
        message: "Restart timed out — the run is still stopping",
      }
    }
  }
  try {
    await send.call(client.session, {
      sessionID,
      text: options.prompt ?? CONTINUE_PROMPT,
      delivery: "steer",
    })
  } catch (error) {
    return {
      ok: false,
      action: "failed",
      message: `Restart failed: ${errorMessageOf(error) ?? String(error)}`,
    }
  }
  return wasRunning
    ? { ok: true, action: "restarted", message: "Session restarted" }
    : { ok: true, action: "resumed", message: "Session resumed" }
}

/** Retry: interrupt if needed, then replay the latest user prompt. */
export async function retrySession(
  context: Context,
  sessionID: string,
  options: { readonly waitMs?: number } = {},
): Promise<RecoveryResult> {
  const client = sessionClient(context)
  const send = client?.session?.prompt
  if (typeof send !== "function") {
    return { ok: false, action: "failed", message: "Session controls are unavailable" }
  }
  const text = latestUserPrompt(safeMessages(context, sessionID)) ?? CONTINUE_PROMPT
  const wasRunning = safeSessionStatus(context, sessionID) === "running"
  if (wasRunning) {
    const stopped = await interruptSession(context, sessionID)
    if (stopped.error && safeSessionStatus(context, sessionID) === "running") {
      return { ok: false, action: "failed", message: `Retry failed: ${stopped.error}` }
    }
    const idle = await waitForSessionIdle(context, sessionID, options.waitMs ?? RECOVERY_WAIT_MS)
    if (!idle) {
      return {
        ok: false,
        action: "failed",
        message: "Retry timed out — the run is still stopping",
      }
    }
  }
  try {
    await send.call(client.session, { sessionID, text, delivery: "steer" })
  } catch (error) {
    return {
      ok: false,
      action: "failed",
      message: `Retry failed: ${errorMessageOf(error) ?? String(error)}`,
    }
  }
  return {
    ok: true,
    action: wasRunning ? "restarted" : "resumed",
    message: "Retrying the last prompt",
  }
}

type RecoveryStore = {
  readonly state: { auto: boolean }
  readonly set: (mutation: (draft: { auto: boolean }) => void) => unknown
}

const recoveryStores = new WeakMap<object, RecoveryStore>()

function recoveryStore(context: Context): RecoveryStore {
  const key = context as unknown as object
  const cached = recoveryStores.get(key)
  if (cached) return cached
  let entry: RecoveryStore | undefined
  try {
    const storage: any = context.storage
    if (storage && typeof storage.store === "function") {
      const [state, set] = storage.store(RECOVERY_STORAGE_KEY, { initial: { auto: false } })
      entry = { state, set: (mutation) => set(mutation) }
    } else if (storage && typeof storage.memory === "function") {
      const [state, set] = storage.memory(RECOVERY_STORAGE_KEY, { initial: { auto: false } })
      entry = { state, set: (mutation) => set(mutation) }
    }
  } catch {
    entry = undefined
  }
  if (!entry) {
    const state = { auto: false }
    entry = { state, set: (mutation) => mutation(state) }
  }
  recoveryStores.set(key, entry)
  return entry
}

export function autoRestartEnabled(context: Context): boolean {
  try {
    return Boolean(recoveryStore(context).state?.auto)
  } catch {
    return false
  }
}

export function toggleAutoRestart(context: Context): {
  readonly enabled: boolean
  readonly message: string
} {
  const store = recoveryStore(context)
  const enabled = !Boolean(store.state?.auto)
  try {
    void store.set((draft) => {
      draft.auto = enabled
    })
  } catch {
    // Storage failure should not block the toggle feedback.
  }
  return {
    enabled,
    message: enabled
      ? `Auto-restart on — confirmed stalls only, max ${AUTO_RESTART_MAX}`
      : "Auto-restart off",
  }
}

function finiteNumber(value: unknown): number {
  const number = typeof value === "number" ? value : Number(value)
  return Number.isFinite(number) ? number : 0
}

/* -------------------------------------------------------------------------- */
/* Brand header + clock                                                        */
/* -------------------------------------------------------------------------- */

export function formatClock(value: number | Date = Date.now()): string {
  const date = value instanceof Date ? value : new Date(value)
  const hours = String(date.getHours()).padStart(2, "0")
  const minutes = String(date.getMinutes()).padStart(2, "0")
  const seconds = String(date.getSeconds()).padStart(2, "0")
  return `${hours}:${minutes}:${seconds}`
}

const CLOCK_WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const

/** Calendar date with weekday, e.g. "2026-12-18 · Fri". */
export function formatClockDate(value: number | Date = Date.now()): string {
  const date = value instanceof Date ? value : new Date(value)
  const year = String(date.getFullYear()).padStart(4, "0")
  const month = String(date.getMonth() + 1).padStart(2, "0")
  const day = String(date.getDate()).padStart(2, "0")
  return `${year}-${month}-${day} · ${CLOCK_WEEKDAYS[date.getDay()]}`
}

/** Starts the clock interval and returns its cleanup function. */
export function startClockTicker(
  onTick: (time: number) => void,
  tickMs: number = CLOCK_TICK_MS,
): () => void {
  const timer = setInterval(() => onTick(Date.now()), tickMs)
  return () => clearInterval(timer)
}

/**
 * The native OpenCode home-screen wordmark as a 39 x 7 grid of pixel cells:
 *   o = "open" base   : = "open" inner fill
 *   W = "code" base   ; = "code" inner fill
 *   . = empty
 * Rows are merged in pairs and drawn with block characters, so each pixel is
 * one cell wide and half a cell tall, exactly like the home screen.
 */
const BRAND_LOGO_SOURCE = [
  ".................................W.....",
  "oooo.oooo.oooo.ooo..WWWW.WWWW.WWWW.WWWW",
  "o..o.o..o.o..o.o..o.W....W..W.W..W.W..W",
  "o::o.o::o.oooo.o::o.W;;;.W;;W.W;;W.WWWW",
  "o::o.o::o.o:::.o::o.W;;;.W;;W.W;;W.W;;;",
  "oooo.oooo.oooo.o::o.WWWW.WWWW.WWWW.WWWW",
  ".....o.................................",
] as const

const BRAND_LOGO_COLUMNS = 39
const BRAND_LOGO_GAPS = new Set([4, 9, 14, 19, 24, 29, 34])
// The sidebar content area is 37 columns wide, two short of the native mark.
// Narrow four one-column gaps to half a cell instead of dropping pixels, so
// every letter keeps its original 4 x 5 block shape.
const BRAND_LOGO_HALF_GAPS = new Set([14, 19, 24, 29])

// Quadrant bitmask -> block character (TL=1, TR=2, BL=4, BR=8).
const BRAND_GLYPH_BY_MASK: Readonly<Record<number, string>> = {
  0: " ",
  1: "▘",
  2: "▝",
  3: "▀",
  4: "▖",
  5: "▌",
  6: "▞",
  7: "▛",
  8: "▗",
  9: "▚",
  10: "▐",
  11: "▜",
  12: "▄",
  13: "▙",
  14: "▟",
  15: "█",
}

export type BrandLogoInk = "open" | "openWeak" | "code" | "codeWeak"

export type BrandLogoCell = {
  readonly ch: string
  readonly ink?: BrandLogoInk
  readonly bg?: BrandLogoInk
}

function brandLogoInk(source: string): BrandLogoInk | undefined {
  switch (source) {
    case "o":
      return "open"
    case ":":
      return "openWeak"
    case "W":
      return "code"
    case ";":
      return "codeWeak"
    default:
      return undefined
  }
}

function brandLogoUnits(): number[] {
  const units: number[] = []
  for (let column = 0; column < BRAND_LOGO_COLUMNS; column++) {
    if (BRAND_LOGO_GAPS.has(column)) {
      const width = BRAND_LOGO_HALF_GAPS.has(column) ? 1 : 2
      for (let index = 0; index < width; index++) units.push(-1)
    } else {
      units.push(column, column)
    }
  }
  return units
}

function buildBrandLogo(): readonly (readonly BrandLogoCell[])[] {
  const units = brandLogoUnits()
  const columns = units.length / 2
  const sourceAt = (column: number, row: number) =>
    column < 0 ? "." : (BRAND_LOGO_SOURCE[row]?.[column] ?? ".")
  const pick = (quads: readonly string[]): BrandLogoCell | undefined => {
    const inks = [...new Set(quads.filter((value) => value !== "."))]
    const maskOf = (match: (value: string) => boolean) => {
      let mask = 0
      if (match(quads[0]!)) mask |= 1 // top-left
      if (match(quads[1]!)) mask |= 2 // top-right
      if (match(quads[2]!)) mask |= 4 // bottom-left
      if (match(quads[3]!)) mask |= 8 // bottom-right
      return mask
    }
    if (inks.length === 0) return { ch: " " }
    if (inks.length === 1) {
      const ch = BRAND_GLYPH_BY_MASK[maskOf((value) => value === inks[0])]
      const ink = brandLogoInk(inks[0]!)
      return ch && ink ? { ch, ink } : undefined
    }
    if (inks.length === 2 && !quads.includes(".")) {
      for (const [fgSource, bgSource] of [
        [inks[0]!, inks[1]!],
        [inks[1]!, inks[0]!],
      ] as const) {
        const ch = BRAND_GLYPH_BY_MASK[maskOf((value) => value === fgSource)]
        const ink = brandLogoInk(fgSource)
        const bg = brandLogoInk(bgSource)
        if (ch && ink && bg) return { ch, ink, bg }
      }
    }
    return undefined
  }

  const rows: BrandLogoCell[][] = []
  for (let row = 0; row < 4; row++) {
    const cells: BrandLogoCell[] = []
    for (let column = 0; column < columns; column++) {
      const left = units[column * 2]!
      const right = units[column * 2 + 1]!
      const quads = [
        sourceAt(left, row * 2),
        sourceAt(right, row * 2),
        sourceAt(left, row * 2 + 1),
        sourceAt(right, row * 2 + 1),
      ]
      let cell = pick(quads)
      if (!cell) {
        // A split cell can meet three tones (base, inner fill and empty). The
        // inner fill is only a subtle tint, so drop it from that half cell.
        const plain = quads.map((value) => (value === ":" || value === ";" ? "." : value))
        cell = pick(plain)
      }
      if (!cell) throw new Error("claude-style-ui: could not lay out the pixel wordmark")
      cells.push(cell)
    }
    rows.push(cells)
  }
  return rows
}

export const BRAND_LOGO = buildBrandLogo()
export const BRAND_LOGO_WIDTH = BRAND_LOGO[0]?.length ?? 0

/**
 * Brand header: the blocky "opencode" pixel wordmark ("open" in muted gray,
 * "code" in base white, with faint inner fills) above a masthead row spanning
 * the same 37 columns: the date with weekday left-aligned and the live
 * HH:MM:SS clock right-aligned, like a title bar. Four rows for the mark plus
 * one for the stamp.
 */
export function BrandClock(props: { theme: Theme; tickMs?: number }) {
  const stamp = (time: number) => ({ date: formatClockDate(time), time: formatClock(time) })
  const [clock, setClock] = createSignal(stamp(Date.now()))
  onMount(() => {
    const stop = startClockTicker((time) => setClock(stamp(time)), props.tickMs)
    onCleanup(stop)
  })
  const ink = (tone: BrandLogoInk) => {
    if (tone === "open") return props.theme.text.muted
    if (tone === "code") return props.theme.text.base
    // Inner fills: one subtle step above the sidebar surface, slightly darker
    // for "open" than for "code" to match the home-screen mark.
    if (tone === "openWeak") return props.theme.background.raised.base
    return props.theme.background.raised.high
  }
  return (
    <box flexDirection="column" alignItems="center" width="100%" flexShrink={0}>
      <box flexDirection="column" alignItems="flex-start" flexShrink={0}>
        {BRAND_LOGO.map((row) => (
          <text wrapMode="none">
            {row.map((cell) => (
              <span
                style={
                  cell.ink
                    ? { fg: ink(cell.ink), ...(cell.bg ? { bg: ink(cell.bg) } : {}) }
                    : undefined
                }
              >
                {cell.ch}
              </span>
            ))}
          </text>
        ))}
      </box>
      <box flexDirection="row" justifyContent="space-between" width="100%" flexShrink={0}>
        <text fg={props.theme.text.faint} wrapMode="none">
          {clock().date}
        </text>
        <text fg={props.theme.text.muted} wrapMode="none">
          {clock().time}
        </text>
      </box>
    </box>
  )
}

/* -------------------------------------------------------------------------- */
/* Activity sweep                                                             */
/* -------------------------------------------------------------------------- */

export type SweepInk = "line" | "head" | "mid" | "tail"

export type SweepCell = {
  readonly ch: string
  readonly ink: SweepInk
}

export type SweepSegment = {
  readonly text: string
  readonly ink: SweepInk
}

export type SweepChannel = "thinking" | "answering" | "command" | "files" | "network"

// One line per activity: 1 thinking, 2 answering, 3 command, 4 files, 5 network.
export const SWEEP_CHANNELS: readonly SweepChannel[] = [
  "thinking",
  "answering",
  "command",
  "files",
  "network",
]

export const SWEEP_COLS = 35
export const SWEEP_ROWS = 5
// 40 ms per column (~25 fps, matching the prompt spinner cadence) keeps the
// comet glide visibly fluid instead of stepping at 60 ms.
export const SWEEP_SPEED_MS = 40
// Steps 0..42 sweep the comet across a line; step 43 wraps straight back to 0
// so a running line always carries comet cells and never blinks off for a rest.
export const SWEEP_CYCLE = SWEEP_COLS + 8
/** Last step where a non-looping pass is still visible (the tail tip exits). */
export const SWEEP_PASS_END = SWEEP_COLS + 7
/** How long a stream stays "active" after its last delta if no end event arrives. */
export const SWEEP_STREAM_WINDOW_MS = 1800

export type SweepSlide = {
  readonly channel: SweepChannel
  readonly step: number
}

/** Per-line animation state: its start tick and, while draining after
 * deactivation, the last tick at which the current pass is still visible. */
export type SweepTrack = {
  readonly start: number
  readonly stopAt?: number
}

type CometRole = "head" | "mid" | "tail"

// One comet: a bright head, a heavy glowing body and a fading tail, written as
// offsets behind the head column.
const COMET: readonly { readonly offset: number; readonly ch: string; readonly role: CometRole }[] = [
  { offset: 0, ch: "●", role: "head" },
  { offset: -1, ch: "━", role: "head" },
  { offset: -2, ch: "━", role: "head" },
  { offset: -3, ch: "━", role: "mid" },
  { offset: -4, ch: "━", role: "mid" },
  { offset: -5, ch: "─", role: "mid" },
  { offset: -6, ch: "─", role: "tail" },
  { offset: -7, ch: "─", role: "tail" },
  { offset: -8, ch: "╌", role: "tail" },
]

/** True while the run is actively executing; only then do the lines sweep. */
export function sweepRunning(state: RunState): boolean {
  return (
    state === "working" ||
    state === "long-tool" ||
    state === "retrying" ||
    state === "compacting"
  )
}

/**
 * Maps an active tool kind to the line that represents it: shell commands on
 * command, file/search work on files, planning/todo on thinking, interactive
 * questions on answering, and web/subagent/unknown tools on network.
 */
export function sweepChannelForToolKind(kind: ToolKind | undefined): SweepChannel | undefined {
  if (!kind) return undefined
  if (kind === "shell") return "command"
  if (kind === "file" || kind === "search") return "files"
  if (kind === "plan") return "thinking"
  if (kind === "interactive") return "answering"
  return "network"
}

/**
 * Which lines should sweep for the known activity signals. Reasoning deltas
 * light the thinking line, reply text deltas the answering line, and an active
 * tool lights the line of its kind. An empty result during an executing state
 * means the activity is outside these mappings; the sidebar then assigns the
 * next line in cyclic order (1→2→3→4→5→1) via sweepFallbackChannel and keeps
 * looping on that same line until the activity changes. Stopped runs light no
 * line and draw five clean hairlines.
 */
export function sweepChannelsFor(input: {
  readonly state: RunState
  readonly thinking?: boolean
  readonly answering?: boolean
  readonly toolKind?: ToolKind
}): SweepChannel[] {
  if (!sweepRunning(input.state)) return []
  const channels: SweepChannel[] = []
  if (input.thinking) channels.push("thinking")
  if (input.answering) channels.push("answering")
  const toolChannel = sweepChannelForToolKind(input.toolKind)
  if (toolChannel && !channels.includes(toolChannel)) channels.push(toolChannel)
  return channels
}

/** Picks a line for an unmapped executing activity by round-robin order. */
export function sweepFallbackChannel(turn: number): SweepChannel {
  const count = SWEEP_CHANNELS.length
  const index = ((Math.trunc(turn) % count) + count) % count
  return SWEEP_CHANNELS[index]!
}

/** Timer interval while a run is executing, or undefined when the lines are clean. */
export function sweepTimerMs(state: RunState, override?: number): number | undefined {
  if (!sweepRunning(state)) return undefined
  return override ?? SWEEP_SPEED_MS
}


/** Current step within a channel's repeating pass. */
export function sweepCycleStep(elapsed: number): number {
  const step = Math.trunc(elapsed) % SWEEP_CYCLE
  return step < 0 ? step + SWEEP_CYCLE : step
}

/**
 * Advances the per-channel sweep tracks. A channel that becomes active starts
 * at the current tick, so its comet always enters from the left edge. A
 * channel that stays active keeps its start tick and loops pass after pass on
 * its OWN line (a long thinking phase repeats on the same line). A channel
 * that turns inactive keeps sweeping until its CURRENT pass has left the line
 * (step 42) — even after it has already looped many times — so a sweep is
 * never cut off early mid-row; only then is it forgotten, so a later
 * activation starts again from the left edge. Turning active again while still
 * draining simply continues that pass.
 */
export function advanceSweeps(
  previous: Readonly<Partial<Record<SweepChannel, SweepTrack>>>,
  channels: readonly SweepChannel[],
  tick: number,
): Partial<Record<SweepChannel, SweepTrack>> {
  const active = new Set(channels)
  let changed = false
  const next: Partial<Record<SweepChannel, SweepTrack>> = {}
  for (const channel of SWEEP_CHANNELS) {
    const track = previous[channel]
    if (active.has(channel)) {
      if (!track) {
        next[channel] = { start: tick }
        changed = true
      } else if (track.stopAt !== undefined) {
        // Reactivated mid-drain: keep the same phase and stop draining.
        next[channel] = { start: track.start }
        changed = true
      } else {
        next[channel] = track
      }
    } else if (track) {
      if (track.stopAt !== undefined) {
        if (tick <= track.stopAt) next[channel] = track
        else changed = true
      } else {
        // Freeze this pass's drain deadline. A channel deactivated exactly at
        // the pass wrap (step 0) already finished its pass and stops at once.
        const step = sweepCycleStep(tick - track.start)
        if (step > 0) next[channel] = { start: track.start, stopAt: tick + (SWEEP_PASS_END - step) }
        changed = true
      }
    }
  }
  return changed ? next : (previous as Partial<Record<SweepChannel, SweepTrack>>)
}

/**
 * Current per-channel slide steps from their tracks and the running clock.
 * Active channels loop through the cycle; draining channels only show the
 * remainder of their current pass until its stopAt tick.
 */
export function sweepSlides(
  tracks: Readonly<Partial<Record<SweepChannel, SweepTrack>>>,
  channels: readonly SweepChannel[],
  tick: number,
): SweepSlide[] {
  const active = new Set(channels)
  const slides: SweepSlide[] = []
  for (const channel of SWEEP_CHANNELS) {
    const track = tracks[channel]
    if (!track) {
      if (active.has(channel)) slides.push({ channel, step: 0 })
      continue
    }
    const step = sweepCycleStep(Math.max(0, tick - track.start))
    if (active.has(channel)) {
      slides.push({ channel, step })
    } else if (track.stopAt === undefined || tick <= track.stopAt) {
      slides.push({ channel, step })
    }
  }
  return slides
}

/**
 * Builds the 5 x 35 sweep grid from per-channel slides. Each channel carries
 * its own comet, so parallel channels travel independently: each glides from
 * the first column to the end and wraps back without a dead pause. Stopped
 * runs show clean hairlines.
 */
export function sweepCells(
  slides: readonly SweepSlide[],
  running: boolean,
): readonly (readonly SweepCell[])[] {
  const rows: SweepCell[][] = Array.from({ length: SWEEP_ROWS }, () =>
    Array.from({ length: SWEEP_COLS }, () => ({ ch: "─", ink: "line" as SweepInk })),
  )
  if (!running) return rows
  for (const slide of slides) {
    const row = SWEEP_CHANNELS.indexOf(slide.channel)
    if (row < 0) continue
    const at = ((Math.trunc(slide.step) % SWEEP_CYCLE) + SWEEP_CYCLE) % SWEEP_CYCLE
    const cells = rows[row]!
    for (const piece of COMET) {
      const column = at + piece.offset
      if (column < 0 || column >= SWEEP_COLS) continue
      cells[column] = { ch: piece.ch, ink: piece.role }
    }
  }
  return rows
}

/** Collapses neighbouring cells with the same ink into text runs. */
export function sweepSegments(cells: readonly SweepCell[]): readonly SweepSegment[] {
  const segments: SweepSegment[] = []
  for (const cell of cells) {
    const last = segments[segments.length - 1]
    if (last && last.ink === cell.ink) {
      segments[segments.length - 1] = { text: last.text + cell.ch, ink: cell.ink }
    } else {
      segments.push({ text: cell.ch, ink: cell.ink })
    }
  }
  return segments
}

/** Starts the sweep animation interval and returns its cleanup function. */
export function startSweepTicker(onTick: () => void, tickMs: number = SWEEP_SPEED_MS): () => void {
  const timer = setInterval(onTick, tickMs)
  return () => clearInterval(timer)
}

/**
 * Colour of one sweep ink for a channel. Every activity line has its own
 * colour family from the theme tokens: thinking orange, answering cold blue,
 * command green, files amber and network coral red. Each family fades from a
 * bright head through the mid tone to a deeper tail.
 */
export function sweepColor(theme: Theme, channel: SweepChannel, ink: SweepInk) {
  if (ink === "line") return theme.border.base
  if (channel === "thinking") {
    const action = theme.text.action.primary
    if (ink === "head") return action.hovered ?? action.base
    if (ink === "mid") return action.base
    return action.pressed ?? action.base
  }
  if (channel === "answering") {
    const action = theme.text.action.secondary
    if (ink === "head") return action.hovered ?? action.base
    if (ink === "mid") return action.base
    return action.pressed ?? action.base
  }
  if (channel === "command") {
    if (ink === "head") return theme.text.feedback.success.base
    if (ink === "mid") return theme.text.feedback.success.muted
    return theme.diff.highlight.added
  }
  if (channel === "files") {
    if (ink === "head") return theme.syntax.number
    if (ink === "mid") return theme.text.feedback.warning.base
    return theme.text.feedback.warning.muted
  }
  const action = theme.text.action.destructive
  if (ink === "head") return action.hovered ?? action.base
  if (ink === "mid") return action.base
  return action.pressed ?? action.base
}

/**
 * Five thin lines under the brand header, one per activity:
 * 1 thinking (reasoning stream + plan/todo), 2 answering (reply text stream +
 * interactive questions), 3 command (shell tool), 4 files (file or search
 * tool), 5 network (web, agents or other tools). Only lines for the current
 * activity (or the cyclically assigned fallback line for an unmapped executing
 * state) carry a comet; every other line stays a clean hairline — no ambient
 * or grey comets. A persistent activity keeps looping its comet on the same
 * line; when a new activity maps to another line, the old line drains its
 * current pass before resting. When the run stops, all five lines rest clean.
 */
export function ActivitySweep(props: {
  theme: Theme
  state?: RunState
  channels?: readonly SweepChannel[]
  tickMs?: number
}) {
  const [tick, setTick] = createSignal(0)
  const [starts, setStarts] = createSignal<Partial<Record<SweepChannel, SweepTrack>>>({})
  const running = createMemo(() => sweepRunning(props.state ?? "idle"))
  createEffect(() => {
    // Track only the running boolean, not every executing sub-state: moving
    // from working to long-tool/retrying/compacting must not restart the timer
    // or reset animation phase.
    if (!running()) {
      setStarts({})
      setTick(0)
      return
    }
    const stop = startSweepTicker(() => setTick((value) => value + 1), props.tickMs)
    onCleanup(stop)
  })
  createEffect(() => {
    const active = running() ? (props.channels ?? []) : []
    setStarts((previous) => advanceSweeps(previous, active, tick()))
  })
  const slides = createMemo(() => {
    const active = running() ? (props.channels ?? []) : []
    return sweepSlides(starts(), active, tick())
  })
  const rows = createMemo(() =>
    sweepCells(slides(), running()).map((row, index) => ({
      channel: SWEEP_CHANNELS[index]!,
      segments: sweepSegments(row),
    })),
  )
  return (
    <box flexDirection="column" alignItems="center" width="100%" flexShrink={0}>
      <For each={rows()}>
        {(line) => (
          <text wrapMode="none">
            {line.segments.map((segment) => (
              <span style={{ fg: sweepColor(props.theme, line.channel, segment.ink) }}>
                {segment.text}
              </span>
            ))}
          </text>
        )}
      </For>
    </box>
  )
}

/** Actionable run-health row shown in the sidebar when something needs attention. */
export function HealthAlert(props: {
  theme: Theme
  health: RunHealth
  autoEnabled: boolean
  attempts: number
  busy: boolean
  onRestart: () => void
  onRetry: () => void
  onToggleAuto: () => void
}) {
  const color = () =>
    props.health.severity === "error"
      ? props.theme.text.feedback.error.base
      : props.health.severity === "warning"
        ? props.theme.text.feedback.warning.base
        : props.theme.text.feedback.info.base
  return (
    <box flexDirection="column" flexShrink={0}>
      <text fg={color()} wrapMode="none" truncate>
        {props.health.title}
      </text>
      {props.health.detail ? (
        <text fg={props.theme.text.muted} wrapMode="none" truncate>
          {`  ${clip(props.health.detail, 36)}`}
        </text>
      ) : null}
      <box flexDirection="row" gap={1} paddingLeft={2} flexWrap="wrap">
        {props.health.canRestart && !props.busy ? (
          <text
            fg={props.theme.text.action.primary.base}
            onMouseUp={(event) => {
              event?.stopPropagation?.()
              props.onRestart()
            }}
          >
            [Restart]
          </text>
        ) : null}
        {props.health.canRetry && !props.busy ? (
          <text
            fg={props.theme.text.action.primary.base}
            onMouseUp={(event) => {
              event?.stopPropagation?.()
              props.onRetry()
            }}
          >
            [Retry]
          </text>
        ) : null}
        {props.busy ? <text fg={props.theme.text.faint}>working…</text> : null}
        {!props.busy && (props.health.canRestart || props.health.canRetry) ? (
          <text
            fg={props.autoEnabled ? props.theme.text.feedback.success.base : props.theme.text.faint}
            onMouseUp={(event) => {
              event?.stopPropagation?.()
              props.onToggleAuto()
            }}
          >
            {props.autoEnabled ? "[Auto:on]" : "[Auto:off]"}
          </text>
        ) : null}
        {props.autoEnabled && props.attempts > 0 ? (
          <text fg={props.theme.text.faint}>
            {`auto ${props.attempts}/${AUTO_RESTART_MAX}`}
          </text>
        ) : null}
      </box>
      <Rule theme={props.theme} />
    </box>
  )
}

/* -------------------------------------------------------------------------- */
/* Diffs                                                                       */
/* -------------------------------------------------------------------------- */

export function reviewCommandOrder(available: Iterable<string | undefined>): string[] {
  const ids = new Set(available)
  // Prefer OpenCode's built-in diff viewer: it follows the active theme, uses
  // the host's syntax highlighter for keywords, and does not black-screen on
  // OpenTUI 0.9.x the way the third-party diff-review page can.
  return [HOST_DIFF_COMMAND, REVIEW_COMMAND].filter((id) => ids.has(id))
}

function dispatchReview(context: Context): boolean {
  let available: string[] = []
  try {
    const commands = context.keymap?.commands?.()
    if (Array.isArray(commands)) {
      available = commands.map((command) => command?.id).filter((id): id is string => typeof id === "string")
    }
  } catch {
    return false
  }
  for (const id of reviewCommandOrder(available)) {
    try {
      context.keymap.dispatch(id)
      return true
    } catch {
      // The command disappeared between the check and dispatch; try the next one.
    }
  }
  return false
}

async function pickDiffFile(
  context: Context,
  diffs: readonly FileDiffInfo[],
  title: string,
): Promise<FileDiffInfo | undefined> {
  const picked = await context.ui.dialog.select<string>({
    title,
    placeholder: "Filter files",
    options: diffs.map((diff) => ({
      title: diff.file,
      value: diff.file,
      description: `+${diff.additions} -${diff.deletions}`,
      footer: diff.status,
    })),
  })
  if (!picked) return undefined
  return diffs.find((diff) => diff.file === picked)
}

export async function openDiff(
  context: Context,
  sessionID: string | undefined,
  preferred?: string,
  forcePicker = false,
) {
  try {
    await openDiffInner(context, sessionID, preferred, forcePicker)
  } catch (error) {
    safeToast(
      context,
      `Review changes failed: ${error instanceof Error ? error.message : String(error)}`,
      "error",
    )
  }
}

async function openDiffInner(
  context: Context,
  sessionID: string | undefined,
  preferred?: string,
  forcePicker = false,
) {
  if (!sessionID) {
    context.ui.toast.show({
      title: "Claude Style",
      message: "Open a session first",
      variant: "warning",
    })
    return
  }

  let apiDiffs: FileDiffInfo[] = []
  let apiError: unknown
  try {
    apiDiffs = await context.client.session.diff({ sessionID })
  } catch (error) {
    apiError = error
  }

  let fallbackDiffs: FileDiffInfo[] = []
  if (apiDiffs.length === 0) {
    const turnMessages = await fetchTurnMessages(context, sessionID)
    fallbackDiffs = cachedFallbackDiffs(context, sessionID, turnMessages)
  }

  const fromFallback = apiDiffs.length === 0 && fallbackDiffs.length > 0
  const diffs = apiDiffs.length > 0 ? apiDiffs : fallbackDiffs

  const unavailable = async (message?: string): Promise<undefined> => {
    if (message === undefined && apiError !== undefined) {
      await context.ui.dialog.alert({
        title: "Diff unavailable",
        message: apiError instanceof Error ? apiError.message : String(apiError),
      })
    } else {
      await context.ui.dialog.alert({
        title: "No diff",
        message: message ?? "No recorded changes in this session yet.",
      })
    }
    return undefined
  }

  // A specific file row always opens our dialog on that file. The host's
  // built-in viewer only shows the whole session, so delegating would lose
  // the file the user clicked.
  if (preferred !== undefined) {
    if (diffs.length === 0) {
      if (apiError !== undefined) return unavailable()
      return unavailable(`No recorded changes for ${basename(preferred)}. It may have only been read.`)
    }
    const match = diffs.find((diff) => sameFile(diff.file, preferred))
    if (!match) {
      return unavailable(`No recorded changes for ${basename(preferred)}. It may have only been read.`)
    }
    showPatch(context, [match], fromFallback)
    return
  }

  // Review changes with no chosen file: OpenCode's built-in viewer asks the
  // server for `session.diff()`. It only has data in git-backed workspaces
  // with snapshots; otherwise it would open on "No changes to show", so use
  // the reconstructed fallback dialog instead.
  if (apiDiffs.length > 0 && !forcePicker && dispatchReview(context)) return

  if (diffs.length === 0) {
    if (apiError !== undefined) return unavailable()
    return unavailable("No recorded changes in this session yet.")
  }

  if (forcePicker) {
    const picked = await pickDiffFile(context, diffs, "Jump to a changed file")
    if (!picked) return
    showPatch(context, [picked], fromFallback)
    return
  }

  showPatch(context, diffs, fromFallback)
}

function showPatch(context: Context, diffs: readonly FileDiffInfo[], fromFallback = false) {
  context.ui.dialog.show(() => (
    <DiffDialog context={context} diffs={diffs} fromFallback={fromFallback} />
  ))
  try {
    context.ui.dialog.set({ size: "xlarge", centered: true })
  } catch {
    // Dialog sizing is cosmetic; the dialog still opens with host defaults.
  }
}

function diffStatusColor(theme: Theme, status: string) {
  switch (status) {
    case "added":
      return theme.diff.text.added
    case "deleted":
      return theme.diff.text.removed
    default:
      return theme.text.action.primary.base
  }
}

function tailClip(value: string, max: number): string {
  const flat = value.replace(/\s+/g, " ").trim()
  return flat.length > max ? `…${flat.slice(flat.length - Math.max(1, max - 1))}` : flat
}

export function DiffDialog(props: {
  context: Context
  diffs: readonly FileDiffInfo[]
  fromFallback: boolean
}) {
  const context = props.context
  const theme = context.theme
  const [selected, setSelected] = createSignal(0)
  const [pane, setPane] = createSignal<"files" | "diff">(
    props.diffs.length > 1 ? "files" : "diff",
  )
  const [scrollTop, setScrollTop] = createSignal(0)
  let filesScroll: ScrollBoxRenderable | undefined

  const bodyHeight = () => {
    // Host dialog top padding (1) + outer border (2) + header (1) +
    // subtitle (1) + inner rules (2) + key legend (1) + footer (1) + margin (1).
    const height = context.renderer?.terminalHeight ?? context.renderer?.height ?? 40
    return Math.max(5, height - 9)
  }
  const dialogWidth = () =>
    Math.max(48, Math.min(116, (context.renderer?.terminalWidth ?? 120) - 2))
  const innerWidth = () => Math.max(38, dialogWidth() - 4)
  const leftWidth = () =>
    single() ? 0 : Math.min(39, Math.max(24, Math.floor(innerWidth() * 0.35)))
  const rightCardWidth = () =>
    single() ? innerWidth() : Math.max(14, innerWidth() - leftWidth() - 1)
  const rightInnerWidth = () => Math.max(10, rightCardWidth() - 2)
  const totals = () =>
    props.diffs.reduce(
      (total, diff) => ({
        additions: total.additions + (diff.additions ?? 0),
        deletions: total.deletions + (diff.deletions ?? 0),
      }),
      { additions: 0, deletions: 0 },
    )
  const current = () => props.diffs[selected()] ?? props.diffs[0]
  const single = () => props.diffs.length <= 1
  const viewportRows = () => Math.max(1, bodyHeight() - 3)
  type DialogView = {
    readonly diff: FileDiffInfo
    readonly gutterWidth: number
    readonly rows: ReturnType<typeof buildReviewRows>
  }
  const viewCache = new Map<FileDiffInfo, DialogView>()
  const view = createMemo<DialogView | undefined>(() => {
    const diff = current()
    if (!diff) return undefined
    const cached = viewCache.get(diff)
    if (cached) return cached
    const annotated = annotatePatchLines(diff.patch)
    const gutterWidth = Math.max(3, String(annotated.maxLine).length)
    const textWidth = Math.max(12, rightInnerWidth() - gutterWidth - 6)
    const result: DialogView = {
      diff,
      gutterWidth,
      rows: buildReviewRows(annotated.lines, theme, textWidth),
    }
    viewCache.set(diff, result)
    while (viewCache.size > 6) {
      const first = viewCache.keys().next().value
      if (first === undefined) break
      viewCache.delete(first)
    }
    return result
  })
  const basenameCounts = () => {
    const counts = new Map<string, number>()
    for (const diff of props.diffs) {
      const name = basename(diff.file)
      counts.set(name, (counts.get(name) ?? 0) + 1)
    }
    return counts
  }
  const menuLabel = (file: string) => {
    const name = basename(file)
    return (basenameCounts().get(name) ?? 0) > 1 ? tailClip(file, 31) : clip(name, 31)
  }

  function selectFile(index: number, focusDiff = false) {
    const count = props.diffs.length
    if (count === 0) return
    const previous = selected()
    const next = Math.max(0, Math.min(count - 1, index))
    setSelected(next)
    if (focusDiff) setPane("diff")
    if (next !== previous) {
      setScrollTop(0)
      queueMicrotask(() => {
        try {
          filesScroll?.scrollChildIntoView(`review-file-${next}`, { align: "nearest" })
        } catch {
          // Row is already visible or the list closed; nothing to fix.
        }
      })
    }
  }

  function maxScroll() {
    return Math.max(0, (view()?.rows.length ?? 0) - viewportRows())
  }

  function scrollDiff(lines: number) {
    if (lines === 0) return
    setScrollTop((previous) => Math.max(0, Math.min(maxScroll(), previous + lines)))
  }

  function pageStep() {
    return Math.max(2, viewportRows())
  }

  safeRegister<() => void>(() => {
    context.keymap.layer(() => ({
    mode: "global",
    priority: 100,
    commands: [
      {
        bind: "up",
        title: "Review: previous file / scroll up",
        group: "Claude Style",
        run: (_input, event) => {
          event?.preventDefault?.()
          event?.stopPropagation?.()
          if (pane() === "files" && !single()) selectFile(selected() - 1)
          else scrollDiff(-1)
        },
      },
      {
        bind: "down",
        title: "Review: next file / scroll down",
        group: "Claude Style",
        run: (_input, event) => {
          event?.preventDefault?.()
          event?.stopPropagation?.()
          if (pane() === "files" && !single()) selectFile(selected() + 1)
          else scrollDiff(1)
        },
      },
      {
        bind: "pageup",
        title: "Review: page up",
        group: "Claude Style",
        run: (_input, event) => {
          event?.preventDefault?.()
          event?.stopPropagation?.()
          if (pane() === "files" && !single()) selectFile(selected() - pageStep())
          else scrollDiff(-pageStep())
        },
      },
      {
        bind: "pagedown",
        title: "Review: page down",
        group: "Claude Style",
        run: (_input, event) => {
          event?.preventDefault?.()
          event?.stopPropagation?.()
          if (pane() === "files" && !single()) selectFile(selected() + pageStep())
          else scrollDiff(pageStep())
        },
      },
      {
        bind: "left",
        title: "Review: focus file list",
        group: "Claude Style",
        run: (_input, event) => {
          if (single()) return false
          event?.preventDefault?.()
          event?.stopPropagation?.()
          setPane("files")
        },
      },
      {
        bind: "right",
        title: "Review: focus patch",
        group: "Claude Style",
        run: (_input, event) => {
          if (single()) return false
          event?.preventDefault?.()
          event?.stopPropagation?.()
          setPane("diff")
        },
      },
      {
        bind: "return",
        title: "Review: open selected file",
        group: "Claude Style",
        run: (_input, event) => {
          if (pane() !== "files") return false
          event?.preventDefault?.()
          event?.stopPropagation?.()
          setPane("diff")
        },
      },
      {
        bind: "tab",
        title: "Review: switch pane",
        group: "Claude Style",
        run: (_input, event) => {
          if (single()) return false
          event?.preventDefault?.()
          event?.stopPropagation?.()
          setPane(pane() === "files" ? "diff" : "files")
        },
      },
    ],
    }))
    return () => {}
  }, () => {})

  const frameColor = () => theme.hue.accent[500]
  const titleCount = () =>
    single() ? "" : ` · ${props.diffs.length} files`
  const topRule = () =>
    "─".repeat(
      Math.max(3, dialogWidth() - 5 - (`✻ Review changes${titleCount()}`).length),
    )

  return (
    <box flexDirection="column" width="100%">
      <text wrapMode="none" width="100%">
        <span style={{ fg: frameColor() }}>{"╭─ "}</span>
        <span style={{ fg: theme.hue.accent[300] }}>{"✻"}</span>
        <span style={{ fg: theme.text.base }}>{" Review changes"}</span>
        <span style={{ fg: theme.text.faint }}>{titleCount()}</span>
        <span style={{ fg: frameColor() }}>{` ${topRule()}╮`}</span>
      </text>
      <box
        flexDirection="column"
        width="100%"
        border={["left", "right"]}
        borderColor={frameColor()}
      >
        <box flexDirection="column" width="100%" paddingLeft={1} paddingRight={1}>
          <box
            flexDirection="row"
            justifyContent="space-between"
            alignItems="center"
            gap={1}
            height={1}
          >
            <text wrapMode="none" truncate flexShrink={1} minWidth={0}>
              <span style={{ fg: theme.text.action.secondary.base }}>
                {props.fromFallback ? "Latest turn" : "Session changes"}
              </span>
              <span style={{ fg: theme.text.muted }}>
                {props.fromFallback
                  ? " · cumulative edit/write patches · syntax-colored · wrapped"
                  : " · from session.diff() · syntax-colored · wrapped"}
              </span>
            </text>
            <box flexDirection="row" gap={1} flexShrink={0}>
              <box
                height={1}
                paddingLeft={1}
                paddingRight={1}
                backgroundColor={theme.background.feedback.success.base}
              >
                <text fg={theme.diff.text.added}>{`+${totals().additions}`}</text>
              </box>
              <box
                height={1}
                paddingLeft={1}
                paddingRight={1}
                backgroundColor={theme.background.feedback.error.base}
              >
                <text fg={theme.diff.text.removed}>{`-${totals().deletions}`}</text>
              </box>
            </box>
          </box>
          <Rule theme={theme} />

      <box flexDirection="row" gap={1} width="100%" height={bodyHeight()}>
        {!single() ? (
          <box
            flexDirection="column"
            width={leftWidth()}
            height={bodyHeight()}
            flexShrink={0}
            border
            borderStyle="rounded"
            borderColor={
              pane() === "files" ? theme.hue.accent[600] : theme.border.base
            }
            backgroundColor={theme.background.base}
            onMouseDown={() => setPane("files")}
          >
            <box
              flexDirection="row"
              justifyContent="space-between"
              alignItems="center"
              width="100%"
              height={1}
              flexShrink={0}
              paddingLeft={1}
              paddingRight={1}
              backgroundColor={theme.background.raised.base}
            >
              <box flexDirection="row" gap={1}>
                <text fg={theme.text.action.primary.base}>✻</text>
                <text fg={pane() === "files" ? theme.text.base : theme.text.muted}>
                  Files
                </text>
              </box>
              <text
                fg={pane() === "files" ? theme.text.action.primary.base : theme.text.faint}
              >
                {`${selected() + 1}/${props.diffs.length}`}
              </text>
            </box>
            <scrollbox
              ref={(el) => {
                filesScroll = el
              }}
              height={bodyHeight() - 3}
              width="100%"
              verticalScrollbarOptions={{ visible: false }}
              horizontalScrollbarOptions={{ visible: false }}
            >
              <box flexDirection="column" width="100%">
                <For each={props.diffs}>
                  {(diff, index) => {
                    const active = () => index() === selected()
                    return (
                      <box
                        id={`review-file-${index()}`}
                        flexDirection="row"
                        gap={1}
                        paddingLeft={1}
                        paddingRight={1}
                        backgroundColor={
                          active() ? theme.background.raised.high : undefined
                        }
                        onMouseUp={(event) => {
                          event?.stopPropagation?.()
                          selectFile(index(), true)
                        }}
                      >
                        <text
                          fg={active() ? theme.text.action.primary.base : theme.text.faint}
                          flexShrink={0}
                        >
                          {active() ? "▸" : " "}
                        </text>
                        <text fg={diffStatusColor(theme, diff.status)} flexShrink={0}>
                          {fileLetter(diff.status)}
                        </text>
                        <text
                          fg={active() ? theme.text.base : theme.text.muted}
                          wrapMode="none"
                          truncate
                          flexGrow={1}
                          flexShrink={1}
                          minWidth={0}
                        >
                          {menuLabel(diff.file)}
                        </text>
                      </box>
                    )
                  }}
                </For>
              </box>
            </scrollbox>
          </box>
        ) : null}

        <box
          flexDirection="column"
          width={rightCardWidth()}
          height={bodyHeight()}
          flexShrink={0}
          border
          borderStyle="rounded"
          borderColor={pane() === "diff" ? theme.hue.accent[600] : theme.border.base}
          backgroundColor={theme.background.base}
          onMouseDown={() => setPane("diff")}
          onMouseScroll={(event) => {
            const scroll = event.scroll
            if (!scroll) return
            event.stopPropagation?.()
            const amount = Math.max(1, Math.round(Math.abs(scroll.delta || 1))) * 3
            scrollDiff(scroll.direction === "up" ? -amount : amount)
          }}
        >
          <Show when={view()} keyed>
            {(currentView) => {
              const diff = currentView.diff
              const gutterWidth = currentView.gutterWidth
              const rows = currentView.rows
              const slash = diff.file.lastIndexOf("/")
              const directory = slash >= 0 ? diff.file.slice(0, slash + 1) : ""
              const filename = slash >= 0 ? diff.file.slice(slash + 1) : diff.file
              const visible = () => visibleReviewRows(rows, scrollTop(), viewportRows())
              return (
                <>
                  <box
                    flexDirection="row"
                    justifyContent="space-between"
                    alignItems="center"
                    gap={1}
                    width="100%"
                    height={1}
                    flexShrink={0}
                    paddingLeft={1}
                    paddingRight={1}
                    backgroundColor={theme.background.raised.base}
                  >
                    <text wrapMode="none" truncate flexShrink={1} minWidth={0}>
                      <span style={{ fg: theme.text.muted }}>{directory}</span>
                      <span
                        style={{
                          fg: pane() === "diff" ? theme.text.base : theme.text.muted,
                        }}
                      >
                        {filename}
                      </span>
                    </text>
                    <box flexDirection="row" gap={1} flexShrink={0}>
                      <text fg={diffStatusColor(theme, diff.status)}>
                        {fileLetter(diff.status)}
                      </text>
                      <text fg={theme.diff.text.added}>{`+${diff.additions}`}</text>
                      <text fg={theme.diff.text.removed}>{`-${diff.deletions}`}</text>
                    </box>
                  </box>
                  <box
                    flexDirection="column"
                    width="100%"
                    height={viewportRows()}
                    flexShrink={0}
                    paddingLeft={1}
                    paddingRight={1}
                  >
                    <Show
                      when={diff.patch.length > 0}
                      fallback={
                        <text fg={theme.text.faint}>
                          No textual patch. The file may be binary or empty.
                        </text>
                      }
                    >
                      <For each={visible()}>
                        {(row) => (
                          <ReviewRow theme={theme} row={row} gutterWidth={gutterWidth} />
                        )}
                      </For>
                    </Show>
                  </box>
                </>
              )
            }}
          </Show>
        </box>
      </box>

      <Rule theme={theme} />
      <text wrapMode="none" truncate width="100%">
        <span style={{ fg: theme.text.action.primary.base }}>{"↑↓"}</span>
        <span style={{ fg: theme.text.muted }}>{" select/scroll"}</span>
        <span style={{ fg: theme.text.faint }}>{"  ·  "}</span>
        <span style={{ fg: theme.text.action.primary.base }}>{"Tab ←→"}</span>
        <span style={{ fg: theme.text.muted }}>{" pane"}</span>
        <span style={{ fg: theme.text.faint }}>{"  ·  "}</span>
        <span style={{ fg: theme.text.action.primary.base }}>{"Enter"}</span>
        <span style={{ fg: theme.text.muted }}>{" open"}</span>
        <span style={{ fg: theme.text.faint }}>{"  ·  "}</span>
        <span style={{ fg: theme.text.action.primary.base }}>{"PgUp PgDn"}</span>
        <span style={{ fg: theme.text.muted }}>{" page"}</span>
        <span style={{ fg: theme.text.faint }}>{"  ·  "}</span>
        <span style={{ fg: theme.text.action.primary.base }}>{"wheel"}</span>
        <span style={{ fg: theme.text.muted }}>{" scroll"}</span>
        <span style={{ fg: theme.text.faint }}>{"  ·  "}</span>
        <span style={{ fg: theme.text.action.primary.base }}>{"Esc"}</span>
        <span style={{ fg: theme.text.muted }}>{" close"}</span>
      </text>
      <box flexDirection="row" justifyContent="space-between" gap={1} height={1}>
        <text fg={theme.text.faint} wrapMode="none" truncate flexShrink={1} minWidth={0}>
          {props.fromFallback
            ? `Source: latest-turn edit/write tool calls · not a git snapshot${single() ? " · ↑↓ PgUp/PgDn scroll" : ` · ${selected() + 1}/${props.diffs.length}`}`
            : `Source: session.diff() · local preview${single() ? " · ↑↓ PgUp/PgDn scroll" : ` · ${selected() + 1}/${props.diffs.length}`}`}
        </text>
        <text
          fg={theme.text.action.primary.base}
          flexShrink={0}
          onMouseUp={(event) => {
            event?.stopPropagation?.()
            try {
              context.ui.dialog.clear()
            } catch {
              // Closing a dialog that is already gone is harmless.
            }
          }}
        >
          Close (esc)
        </text>
      </box>
        </box>
      </box>
      <text wrapMode="none" width="100%">
        <span style={{ fg: frameColor() }}>
          {`╰${"─".repeat(Math.max(2, dialogWidth() - 2))}╯`}
        </span>
      </text>
    </box>
  )
}

/* -------------------------------------------------------------------------- */
/* Session data helpers                                                        */
/* -------------------------------------------------------------------------- */

type TaskExtraction = {
  readonly tasks: Task[]
  readonly seen: boolean
  readonly updatedAt: number
}
const taskExtractionCache = new WeakMap<
  readonly SessionMessageInfo[],
  { readonly key: string; readonly value: TaskExtraction }
>()

export function extractTasks(messages: readonly SessionMessageInfo[]): TaskExtraction {
  const key = messageStoreKey(messages)
  const cached = taskExtractionCache.get(messages)
  if (cached && cached.key === key) return cached.value
  const value = extractTasksRaw(messages)
  taskExtractionCache.set(messages, { key, value })
  return value
}

function extractTasksRaw(messages: readonly SessionMessageInfo[]): TaskExtraction {
  // Walk backwards and stop at the newest parseable todo call. Only the
  // latest list matters, so older messages (and their possibly huge task
  // arrays) are never scanned when a recent call exists.
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (!message || message.type !== "assistant") continue
    for (let partIndex = message.content.length - 1; partIndex >= 0; partIndex--) {
      const part = message.content[partIndex]
      if (!part || part.type !== "tool" || !/todo/i.test(part.name)) continue
      if (part.state.status === "streaming" || part.state.status === "error") continue
      const parsed = readTaskList(part.state.input)
      if (parsed !== undefined) {
        return {
          tasks: parsed,
          seen: true,
          updatedAt: part.time.completed ?? part.time.ran ?? part.time.created,
        }
      }
    }
  }
  return { tasks: [], seen: false, updatedAt: 0 }
}

/**
 * True when OpenCode's own `opencode.sidebar.todo` panel will render a list for
 * this session. The host derives it from the last completed tool part named
 * exactly `todowrite`; an empty or unparseable list hides the host panel, so in
 * that case this plugin keeps (or shows) its own Tasks section instead.
 */
export function hasNativeTodo(messages: readonly SessionMessageInfo[]): boolean {
  // The host renders only the last completed native `todowrite` call.
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (!message || message.type !== "assistant") continue
    for (let partIndex = message.content.length - 1; partIndex >= 0; partIndex--) {
      const part = message.content[partIndex]
      if (!part || part.type !== "tool" || part.name !== "todowrite") continue
      if (part.state.status !== "completed") continue
      const input = part.state.input
      const todos = isRecord(input) && Array.isArray(input.todos) ? input.todos : []
      return todos.some(
        (todo) => isRecord(todo) && typeof todo.content === "string" && todo.content.length > 0,
      )
    }
  }
  return false
}

/**
 * Tasks saved by the server tool. This is the reliable path when the tool is
 * invoked from Code Mode, where the transcript records an `execute` part rather
 * than a `todowrite` part.
 */
export function storedTasks(
  sessionID: string,
): { tasks: Task[]; updatedAt: number } | undefined {
  try {
    const stored = readStoredTaskList(sessionID)
    if (!stored) return undefined
    return {
      updatedAt: stored.updatedAt,
      tasks: stored.todos.map((todo, index) => ({
        id: String(index),
        title: todo.content,
        status: normalizeStatus(todo.status),
        ...(todo.activeForm ? { activeForm: todo.activeForm } : {}),
      })),
    }
  } catch {
    return undefined
  }
}

/** Picks the newest task list from the transcript or the server-side store. */
export function resolveTasks(
  messages: readonly SessionMessageInfo[],
  stored: { tasks: Task[]; updatedAt: number } | undefined,
): { tasks: Task[]; seen: boolean; updatedAt: number } {
  const transcript = extractTasks(messages)
  if (stored && stored.updatedAt >= transcript.updatedAt) {
    return { tasks: stored.tasks, seen: true, updatedAt: stored.updatedAt }
  }
  return transcript
}

export type TaskProgress = {
  readonly done: number
  readonly total: number
  readonly all: number
  readonly cancelled: number
  readonly percent: number
  readonly activeTask?: Task
  /** 1-based position of the active task among counted (non-cancelled) tasks. */
  readonly activeIndex: number
}

/** Progress summary for the Tasks panel and the prompt status line. */
export function summarizeTaskProgress(tasks: readonly Task[]): TaskProgress {
  let done = 0
  let total = 0
  let activeTask: Task | undefined
  let activeIndex = 0
  for (const task of tasks) {
    if (task.status === "cancelled") continue
    total++
    if (task.status === "done") done++
    if (task.status === "active" && activeTask === undefined) {
      activeTask = task
      activeIndex = total
    }
  }
  return {
    done,
    total,
    all: tasks.length,
    cancelled: tasks.length - total,
    percent: total === 0 ? 0 : Math.round((done / total) * 100),
    ...(activeTask ? { activeTask } : {}),
    activeIndex,
  }
}

/** True when a task still needs work (pending or in progress). */
export function isOpenTask(task: Pick<Task, "status">): boolean {
  return task.status === "pending" || task.status === "active"
}

/** Marks every open task as done; used when a run finishes without a final todowrite. */
export function finishOpenTasks(tasks: readonly Task[]): Task[] {
  return tasks.map((task) => (isOpenTask(task) ? { ...task, status: "done" as const } : task))
}

/** True when there is at least one counted task and every counted task is done. */
export function allTasksDone(tasks: readonly Task[]): boolean {
  const stats = summarizeTaskProgress(tasks)
  return stats.total > 0 && stats.done === stats.total
}

/** Stable content signature used to notice when a fresh todowrite list arrives. */
export function taskListSignature(tasks: readonly Task[]): string {
  return tasks.map((task) => `${task.status}:${task.title}`).join("\u0000")
}

/**
 * When a new run begins on top of a finished list, keep those rows visible as
 * "Previous turn" until the agent publishes its next list.
 */
export function shouldCarryFinishedTasks(
  lively: boolean,
  wasLively: boolean,
  tasks: readonly Task[],
): boolean {
  return lively && !wasLively && tasks.length > 0 && !tasks.some(isOpenTask)
}

/** Converts sidebar tasks back into the on-disk shape for writeTaskList. */
export function storedTodosFromTasks(tasks: readonly Task[]) {
  return tasks.map((task) => ({
    content: task.title,
    status:
      task.status === "active"
        ? ("in_progress" as const)
        : task.status === "done"
          ? ("completed" as const)
          : task.status,
    ...(task.activeForm ? { activeForm: task.activeForm } : {}),
  }))
}

export function progressBarCells(
  percent: number,
  width = PROGRESS_BAR_CELLS,
): { readonly filled: number; readonly empty: number } {
  const cells = Math.max(1, Math.floor(width))
  const clamped = Math.max(0, Math.min(100, Number.isFinite(percent) ? percent : 0))
  const filled = Math.round((clamped / 100) * cells)
  return { filled, empty: cells - filled }
}

export type TaskWindowEntry = {
  readonly task: Task
  readonly index: number
}

/**
 * Row budget for the Tasks panel: five rows by default (with the active task
 * kept in view), or every task when the user expands the list.
 */
export function taskWindowLimit(total: number, expanded: boolean, max = MAX_TASKS): number {
  const cap = Math.max(1, Math.floor(max))
  return expanded ? Math.max(total, cap) : cap
}

/**
 * Visible tasks capped at `max`, keeping the active task in view when a long
 * list puts it past the first page.
 */
export function taskWindow(
  tasks: readonly Task[],
  max = MAX_TASKS,
): {
  readonly items: TaskWindowEntry[]
  readonly hiddenBefore: number
  readonly hiddenAfter: number
} {
  const limit = Math.max(1, Math.floor(max))
  const all = tasks.map((task, index) => ({ task, index }))
  if (all.length <= limit) return { items: all, hiddenBefore: 0, hiddenAfter: 0 }
  const active = tasks.findIndex((task) => task.status === "active")
  let start = 0
  if (active >= limit) {
    start = Math.max(0, Math.min(tasks.length - limit, active - Math.floor(limit / 2)))
  }
  const items = all.slice(start, start + limit)
  return {
    items,
    hiddenBefore: start,
    hiddenAfter: tasks.length - start - items.length,
  }
}

function readTaskList(input: unknown): Task[] | undefined {
  if (!isRecord(input)) return undefined

  const raw = [input.todos, input.items, input.tasks, input.task_list].find((value) =>
    Array.isArray(value),
  )
  if (!Array.isArray(raw)) return undefined

  return raw.flatMap((value, index) => {
    if (!isRecord(value)) return []
    const title = firstString(
      value.content,
      value.title,
      value.text,
      value.task,
      value.description,
      value.label,
    )
    if (!title) return []
    const id = firstString(value.id) ?? String(index)
    const status = normalizeStatus(firstString(value.status, value.state))
    const activeForm = firstString(value.activeForm, value.active_form)
    return [{ id, title, status, ...(activeForm ? { activeForm } : {}) }]
  })
}

function fileDiffKey(diffs: readonly FileDiffInfo[]): string {
  let key = String(diffs.length)
  for (const diff of diffs) {
    const patch = typeof diff.patch === "string" ? diff.patch : ""
    key += `|${diff.file}:${diff.status}:${diff.additions ?? 0}:${diff.deletions ?? 0}:${patch.length}:${
      patch.length <= 512 ? patch : fnv1a(patch)
    }`
  }
  return key
}

const mergedFilesCache = new WeakMap<
  readonly SessionMessageInfo[],
  { readonly key: string; readonly value: FileEntry[] }
>()

export function mergeFiles(
  messages: readonly SessionMessageInfo[],
  diffs: readonly FileDiffInfo[],
  fallbackTime: number,
): FileEntry[] {
  const key = `${messageStoreKey(messages)}|${fileDiffKey(diffs)}|${diffs.length > 0 ? fallbackTime : 0}`
  const cached = mergedFilesCache.get(messages)
  if (cached && cached.key === key) return cached.value
  const value = mergeFilesRaw(messages, diffs, fallbackTime)
  mergedFilesCache.set(messages, { key, value })
  return value
}

function mergeFilesRaw(
  messages: readonly SessionMessageInfo[],
  diffs: readonly FileDiffInfo[],
  fallbackTime: number,
): FileEntry[] {
  const entries = new Map<string, FileEntry>()

  for (const file of touchedFiles(messages)) {
    const key = normalizePath(file.path)
    const previous = entries.get(key)
    if (!previous || file.time >= previous.time) entries.set(key, file)
  }

  for (const diff of diffs) {
    const key =
      [...entries.keys()].find((candidate) => sameFile(candidate, diff.file)) ??
      normalizePath(diff.file)
    const previous = entries.get(key)

    entries.set(key, {
      path: diff.file || previous?.path || "",
      status: diff.status,
      time: previous?.time ?? fallbackTime,
      additions: diff.additions,
      deletions: diff.deletions,
    })
  }

  return [...entries.values()]
    .filter((entry) => entry.path.length > 0)
    .sort((left, right) => right.time - left.time)
}

function touchedFiles(messages: readonly SessionMessageInfo[]): FileEntry[] {
  const entries = new Map<string, FileEntry>()

  for (const message of messages) {
    if (message.type !== "assistant") continue
    for (const part of message.content) {
      if (part.type !== "tool" || part.state.status !== "completed") continue
      if (!isFileTool(part.name)) continue
      const path = pathFromInput(part.state.input)
      if (!path) continue

      const time = part.time.completed ?? part.time.ran ?? part.time.created
      const read = READ_TOOL.test(part.name)
      const key = normalizePath(path)
      const previous = entries.get(key)

      entries.set(key, {
        path,
        status: read && previous?.status !== "modified" ? "read" : "modified",
        time: Math.max(time, previous?.time ?? 0),
      })
    }
  }

  return [...entries.values()]
}

const READ_TOOL = /(^|[_\-.])(read|view|open)$/i
const WRITE_TOOL =
  /(^|[_\-.])(edit|write|patch|multiedit|apply_patch|create|delete|insert|str_replace|str_replace_editor|undo_edit)$/i

function isFileTool(name: string): boolean {
  return READ_TOOL.test(name) || WRITE_TOOL.test(name)
}

function pathFromInput(input: unknown): string | undefined {
  if (!isRecord(input)) return undefined
  const direct = firstString(
    input.filePath,
    input.filepath,
    input.file_path,
    input.path,
    input.file,
    input.filename,
    input.target_file,
    input.notebook_path,
  )
  if (direct) return direct
  if (Array.isArray(input.paths)) {
    const first = input.paths.find((value) => typeof value === "string")
    if (typeof first === "string") return first
  }
  return undefined
}

/* -------------------------------------------------------------------------- */
/* Fallback AI diffs (for workspaces without git snapshots)                    */
/* -------------------------------------------------------------------------- */

type CollectedEdit = {
  readonly time: number
  readonly oldString?: string
  readonly newString?: string
  readonly replaceAll?: boolean
}

type CollectedWrite = {
  readonly time: number
  readonly content?: string
  readonly created: boolean
}

type CollectedMeta = {
  readonly time: number
  readonly patch: string
}

type FileCollect = {
  readonly key: string
  absPath?: string
  metaPath?: string
  readonly edits: CollectedEdit[]
  readonly writes: CollectedWrite[]
  readonly metas: CollectedMeta[]
  latest: number
}

export type UnifiedPatch = {
  readonly patch: string
  readonly additions: number
  readonly deletions: number
}

function toolPartText(content: unknown): string {
  if (!Array.isArray(content)) return ""
  return content
    .flatMap((item) => (isRecord(item) && typeof item.text === "string" ? [item.text] : []))
    .join("\n")
}

export function patchStats(patch: string): { additions: number; deletions: number } {
  let additions = 0
  let deletions = 0
  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith("+") && !line.startsWith("+++")) additions++
    else if (line.startsWith("-") && !line.startsWith("---")) deletions++
  }
  return { additions, deletions }
}

/**
 * Reverses `newString -> oldString` edits to recover the file content at the
 * start of the tracked edits. Returns undefined if an edit no longer matches
 * the current text (for example the file was changed outside the edit tool).
 */
export function reconstructBeforeEdits(
  current: string,
  edits: readonly CollectedEdit[],
): string | undefined {
  const ordered = [...edits].sort((left, right) => left.time - right.time)
  let text = current
  for (let index = ordered.length - 1; index >= 0; index--) {
    const edit = ordered[index]
    if (!edit || edit.newString === undefined || edit.oldString === undefined) continue
    // A deletion has no marker to reverse from; let the caller use the raw
    // edit patch instead of inserting the old text at a guessed position.
    if (edit.newString.length === 0) return undefined
    const first = text.indexOf(edit.newString)
    if (first < 0) return undefined
    if (edit.replaceAll) {
      text = text.split(edit.newString).join(edit.oldString)
      continue
    }
    // If the replacement text now occurs more than once, we cannot tell which
    // occurrence this edit produced. Prefer the exact raw metadata patch.
    if (text.indexOf(edit.newString, first + edit.newString.length) !== -1) return undefined
    text = text.slice(0, first) + edit.oldString + text.slice(first + edit.newString.length)
  }
  return text
}

function buildHunks(
  ops: ReadonlyArray<{ type: " " | "-" | "+"; text: string }>,
): { patch: string; additions: number; deletions: number } | undefined {
  const CONTEXT = 3
  const oldAt: number[] = []
  const newAt: number[] = []
  let oldLine = 1
  let newLine = 1
  let additions = 0
  let deletions = 0
  const changeIndexes: number[] = []
  for (let index = 0; index < ops.length; index++) {
    const op = ops[index]!
    oldAt.push(oldLine)
    newAt.push(newLine)
    if (op.type === " ") {
      oldLine++
      newLine++
    } else if (op.type === "-") {
      deletions++
      oldLine++
      changeIndexes.push(index)
    } else {
      additions++
      newLine++
      changeIndexes.push(index)
    }
  }
  if (changeIndexes.length === 0) return undefined

  // Group changes separated by 6 or fewer context lines into one hunk.
  const groups: Array<{ first: number; last: number }> = []
  for (const change of changeIndexes) {
    const current = groups[groups.length - 1]
    if (current && change - current.last - 1 <= CONTEXT * 2) current.last = change
    else groups.push({ first: change, last: change })
  }

  const lines: string[] = []
  for (const group of groups) {
    const start = Math.max(0, group.first - CONTEXT)
    const end = Math.min(ops.length - 1, group.last + CONTEXT)
    let oldCount = 0
    let newCount = 0
    for (let index = start; index <= end; index++) {
      const op = ops[index]!
      if (op.type !== "+") oldCount++
      if (op.type !== "-") newCount++
    }
    const header =
      oldCount === 0
        ? `@@ -${oldAt[start]},0 +${newAt[start]},${newCount} @@`
        : newCount === 0
          ? `@@ -${oldAt[start]},${oldCount} +${newAt[start]},0 @@`
          : `@@ -${oldAt[start]},${oldCount} +${newAt[start]},${newCount} @@`
    lines.push(header)
    for (let index = start; index <= end; index++) {
      const op = ops[index]!
      lines.push(`${op.type}${op.text}`)
    }
  }
  return { patch: lines.join("\n"), additions, deletions }
}

/** Minimal line-based unified diff (LCS) used for reconstructed fallback patches. */
function textLines(text: string): string[] {
  const lines = text.split(/\r?\n/)
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop()
  return lines
}

export function buildUnifiedPatch(beforeText: string, afterText: string): UnifiedPatch | undefined {
  const before = textLines(beforeText)
  const after = textLines(afterText)
  let prefix = 0
  while (
    prefix < before.length &&
    prefix < after.length &&
    before[prefix] === after[prefix]
  ) {
    prefix++
  }
  let suffix = 0
  while (
    suffix < before.length - prefix &&
    suffix < after.length - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix++
  }
  const a = before.slice(prefix, before.length - suffix)
  const b = after.slice(prefix, after.length - suffix)
  if (a.length === 0 && b.length === 0) return undefined
  // Guard against giant tables; the caller falls back to raw edit metadata.
  if (a.length * b.length > 16_000_000) return undefined

  const cols = b.length + 1
  const dp = new Uint32Array((a.length + 1) * cols)
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      dp[i * cols + j] =
        a[i] === b[j]
          ? 1 + dp[(i + 1) * cols + j + 1]!
          : Math.max(dp[(i + 1) * cols + j]!, dp[i * cols + j + 1]!)
    }
  }

  const ops: Array<{ type: " " | "-" | "+"; text: string }> = []
  for (let index = 0; index < prefix; index++) ops.push({ type: " ", text: before[index]! })
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      ops.push({ type: " ", text: a[i]! })
      i++
      j++
    } else if (dp[(i + 1) * cols + j]! >= dp[i * cols + j + 1]!) {
      ops.push({ type: "-", text: a[i]! })
      i++
    } else {
      ops.push({ type: "+", text: b[j]! })
      j++
    }
  }
  while (i < a.length) ops.push({ type: "-", text: a[i++]! })
  while (j < b.length) ops.push({ type: "+", text: b[j++]! })
  for (let index = before.length - suffix; index < before.length; index++) {
    ops.push({ type: " ", text: before[index]! })
  }

  const hunks = buildHunks(ops)
  if (!hunks) return undefined
  return { patch: `${hunks.patch}`, additions: hunks.additions, deletions: hunks.deletions }
}

function wholeFilePatch(displayPath: string, content: string, added: boolean): UnifiedPatch {
  const lines = content.split(/\r?\n/)
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop()
  const header = [
    `--- ${added ? "/dev/null" : `a/${displayPath}`}`,
    `+++ b/${displayPath}`,
    `@@ -0,0 +1,${lines.length} @@`,
  ]
  return {
    patch: [...header, ...lines.map((line) => `+${line}`)].join("\n"),
    additions: lines.length,
    deletions: 0,
  }
}

function fallbackDisplayPath(
  root: string | undefined,
  absPath: string | undefined,
  metaPath: string | undefined,
): string | undefined {
  if (root && absPath) {
    const rel = relative(root, absPath)
    if (rel && !rel.startsWith("..") && !isAbsolute(rel)) return rel.replace(/\\/g, "/")
  }
  if (metaPath) return metaPath.replace(/\\/g, "/")
  if (absPath) return absPath.replace(/\\/g, "/")
  return undefined
}

function fallbackInsideRoot(_root: string | undefined, absPath: string | undefined): boolean {
  if (!absPath) return true
  // Exclude scratch files under the OS temp directory, but keep edits made to
  // project folders outside the session's launch directory (for example after
  // moving a project off the Desktop mid-session).
  const normalized = normalizePath(absPath)
  const candidates = [tmpdir(), process.env.TEMP, process.env.TMP].filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  )
  for (const candidate of candidates) {
    const temp = normalizePath(candidate).replace(/\/+$/, "")
    if (temp && (normalized === temp || normalized.startsWith(`${temp}/`))) return false
  }
  return true
}

function addMetaPatches(
  files: Map<string, FileCollect>,
  key: string,
  time: number,
  metadata: unknown,
  absPath: string | undefined,
  root: string | undefined,
) {
  if (!isRecord(metadata) || !Array.isArray(metadata.files)) return
  for (const raw of metadata.files) {
    if (!isRecord(raw)) continue
    const metaFile = firstString(raw.file, raw.path)
    const patch = firstString(raw.patch)
    if (!metaFile || !patch) continue
    const sameAsInput =
      absPath !== undefined &&
      (sameFile(absPath, metaFile) || normalizePath(absPath).endsWith(`/${normalizePath(metaFile)}`))
    const targetAbs = sameAsInput ? absPath : undefined
    const targetKey = sameAsInput && key ? key : normalizePath(metaFile)
    if (!fallbackInsideRoot(root, targetAbs)) continue
    let entry = files.get(targetKey)
    if (!entry) {
      entry = {
        key: targetKey,
        absPath: targetAbs,
        metaPath: metaFile,
        edits: [],
        writes: [],
        metas: [],
        latest: time,
      }
      files.set(targetKey, entry)
    } else if (!entry.metaPath) {
      entry.metaPath = metaFile
    }
    entry.metas.push({ time, patch })
    entry.latest = Math.max(entry.latest, time)
  }
}

function computeFallbackDiff(entry: FileCollect, display: string): FileDiffInfo | undefined {
  if (entry.writes.length > 0) {
    const sortedWrites = [...entry.writes].sort((a, b) => a.time - b.time)
    const latestWrite = sortedWrites[sortedWrites.length - 1]!
    let content = latestWrite.content
    if (entry.absPath) {
      try {
        content = readFileSync(entry.absPath, "utf8")
      } catch {
        // Keep the tool input content when the file no longer exists.
      }
    }
    if (content === undefined) return undefined
    // A write that created the file is a full addition. An overwrite of an
    // existing file is shown as the full current content marked modified,
    // unless the file also had subsequent edits that can be reconstructed.
    const added = latestWrite.created
    if (added) {
      const stats = wholeFilePatch(display, content, true)
      return {
        file: display,
        patch: stats.patch,
        additions: stats.additions,
        deletions: stats.deletions,
        status: "added",
      }
    }
    // Overwrite file: try reversing subsequent edits back to the written
    // content and diffing that; otherwise show the whole file as + lines.
    const afterWrite = entry.edits.filter((edit) => edit.time > latestWrite.time)
    let baseText = content
    let reconstructed = true
    if (entry.absPath && afterWrite.length > 0) {
      try {
        const current = readFileSync(entry.absPath, "utf8")
        const reverted = reconstructBeforeEdits(current, afterWrite)
        if (reverted === undefined) reconstructed = false
        else baseText = reverted
      } catch {
        reconstructed = false
      }
    }
    if (reconstructed && baseText !== content) {
      const patch = buildUnifiedPatch(baseText, content)
      if (patch) {
        return {
          file: display,
          patch: patch.patch,
          additions: patch.additions,
          deletions: patch.deletions,
          status: "modified",
        }
      }
    }
    const stats = wholeFilePatch(display, content, false)
    return {
      file: display,
      patch: stats.patch,
      additions: stats.additions,
      deletions: 0,
      status: "modified",
    }
  }

  if (entry.edits.length > 0 && entry.absPath) {
    try {
      const current = readFileSync(entry.absPath, "utf8")
      const before = reconstructBeforeEdits(current, entry.edits)
      if (before !== undefined) {
        // Reverse succeeded. No patch means the edits cancel out; skip stale
        // raw metadata instead of showing an outdated intermediate diff.
        const patch = buildUnifiedPatch(before, current)
        if (!patch) return undefined
        return {
          file: display,
          patch: patch.patch,
          additions: patch.additions,
          deletions: patch.deletions,
          status: before.trim().length === 0 ? "added" : "modified",
        }
      }
    } catch {
      // Fall through to raw metadata patches below.
    }
  }

  if (entry.metas.length > 0) {
    const ordered = [...entry.metas].sort((a, b) => a.time - b.time)
    const patch = ordered.map((item) => item.patch).join("\n")
    const stats = patchStats(patch)
    return {
      file: display,
      patch,
      additions: stats.additions,
      deletions: stats.deletions,
      status: "modified",
    }
  }
  return undefined
}

/**
 * Reconstructs per-file patches from tool-call data when OpenCode's
 * `session.diff()` is empty (the host only captures snapshots in git-backed
 * workspaces). Edit calls are reversed against the current file on disk and
 * re-diffed cumulatively; created files become added patches; raw metadata
 * patches are kept as a fallback when reconstruction is not possible.
 */
export function collectFallbackDiffs(
  messages: readonly SessionMessageInfo[],
  root?: string,
): FileDiffInfo[] {
  const files = new Map<string, FileCollect>()

  const seenParts = new Set<string>()
  for (const message of messages) {
    if (message.type !== "assistant") continue
    for (const part of message.content) {
      if (part.type !== "tool" || part.state.status !== "completed") continue
      if (part.id) {
        const partKey = `${message.id}:${part.id}`
        if (seenParts.has(partKey)) continue
        seenParts.add(partKey)
      }
      const name = part.name.toLowerCase()
      const rawPath = pathFromInput(part.state.input)
      const rawInput = isRecord(part.state.input) ? part.state.input : undefined
      let absPath = rawPath
      if (absPath && !isAbsolute(absPath)) {
        absPath = root ? join(root, absPath) : absPath
      }
      const key = absPath ? normalizePath(absPath) : rawPath ? normalizePath(rawPath) : ""
      const time = part.time.completed ?? part.time.ran ?? part.time.created
      const inside = fallbackInsideRoot(root, absPath)

      const isEdit =
        /(^|[._\-/])(edit|multiedit|multi_edit)([._\-/]|$)/.test(name) ||
        name.endsWith(".edit") ||
        name.endsWith("_edit")
      const isWrite =
        /(^|[._\-/])(write|create)([._\-/]|$)/.test(name) ||
        name.endsWith(".write") ||
        name.endsWith("_write")
      const isPatchTool = /(patch|apply_patch|str_replace)/.test(name)

      if (rawPath && key && inside && (isEdit || isWrite || isPatchTool)) {
        let entry = files.get(key)
        if (!entry) {
          entry = {
            key,
            absPath,
            edits: [],
            writes: [],
            metas: [],
            latest: time,
          }
          files.set(key, entry)
        }
        entry.absPath = absPath
        entry.latest = Math.max(entry.latest, time)

        if (rawInput) {
          const oldString = optionalString(rawInput.oldString, rawInput.old_string, rawInput.old)
          const newString = optionalString(rawInput.newString, rawInput.new_string, rawInput.new)
          if (isEdit && oldString !== undefined && newString !== undefined) {
            entry.edits.push({
              time,
              oldString,
              newString,
              replaceAll: Boolean(rawInput.replaceAll ?? rawInput.replace_all),
            })
          }
          if (isWrite) {
            const content =
              typeof rawInput.content === "string"
                ? rawInput.content
                : typeof rawInput.text === "string"
                  ? rawInput.text
                  : undefined
            const result = toolPartText(part.state.content)
            entry.writes.push({
              time,
              content,
              created: /\bcreated\b/i.test(result),
            })
          }
        }
      }

      addMetaPatches(
        files,
        key,
        time,
        (part.state as { metadata?: unknown }).metadata,
        absPath,
        root,
      )
    }
  }

  // A project moved during a turn can appear under two absolute paths (for
  // example Desktop/foo and home/foo). Merge entries whose paths are suffixes
  // of one another so the file is reviewed once, using whichever path exists.
  const merged: FileCollect[] = []
  for (const entry of files.values()) {
    const ids = [entry.absPath, entry.metaPath].filter((value): value is string => Boolean(value))
    const existing = merged.find((other) => {
      const otherIds = [other.absPath, other.metaPath].filter(
        (value): value is string => Boolean(value),
      )
      return ids.some((left) => otherIds.some((right) => sameFile(left, right)))
    })
    if (!existing) {
      merged.push({
        ...entry,
        edits: [...entry.edits],
        writes: [...entry.writes],
        metas: [...entry.metas],
      })
      continue
    }
    existing.edits.push(...entry.edits)
    existing.writes.push(...entry.writes)
    existing.metas.push(...entry.metas)
    existing.latest = Math.max(existing.latest, entry.latest)
    if (entry.absPath && (!existing.absPath || !existsSync(existing.absPath))) {
      if (existsSync(entry.absPath) || !existing.absPath) existing.absPath = entry.absPath
    }
    const preferMeta =
      entry.metaPath &&
      (!existing.metaPath ||
        (isAbsolute(existing.metaPath) && !isAbsolute(entry.metaPath)) ||
        entry.metaPath.length < existing.metaPath.length)
    if (preferMeta) existing.metaPath = entry.metaPath
  }

  const diffs: Array<{ diff: FileDiffInfo; latest: number }> = []
  for (const entry of merged) {
    const display = fallbackDisplayPath(root, entry.absPath, entry.metaPath)
    if (!display) continue
    const cacheKey = `${root ?? ""}|${entry.absPath ?? entry.metaPath ?? entry.key}|${display}`
    const stamp = fileChangeStamp(entry)
    const cached = fileDiffCache.get(cacheKey)
    let diff: FileDiffInfo | undefined
    if (cached && cached.stamp === stamp) {
      diff = cached.diff ?? undefined
    } else {
      diff = computeFallbackDiff(entry, display)
      fileDiffCache.set(cacheKey, { stamp, diff: diff ?? null })
      trimCache(fileDiffCache, 200)
    }
    if (diff) diffs.push({ diff, latest: entry.latest })
  }

  return diffs
    .sort((left, right) => right.latest - left.latest || left.diff.file.localeCompare(right.diff.file))
    .map((item) => item.diff)
}

/**
 * Messages from the most recent user prompt onward. Fallback diffs use this
 * to match the built-in viewer's default "Last turn" source, instead of
 * re-showing every edit since the session began.
 */
export function latestTurnMessages(
  messages: readonly SessionMessageInfo[],
): readonly SessionMessageInfo[] {
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index]?.type === "user") return messages.slice(index)
  }
  return messages
}

function sessionRootDirectory(context: Context, sessionID: string | undefined): string | undefined {
  try {
    const fromSession = sessionID ? safeSession(context, sessionID)?.location : undefined
    const location = fromSession ?? (context as any).location ?? context.data?.location?.default?.()
    const directory = location?.directory
    return typeof directory === "string" && directory.length > 0 ? directory : undefined
  } catch {
    return undefined
  }
}

function fnv1a(value: string): number {
  let hash = 2166136261 >>> 0
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 16777619) >>> 0
  }
  return hash >>> 0
}

function messagePartKey(part: any): string {
  if (!part) return ""
  if (part.type !== "tool") return String(part.type ?? "")
  const name = String(part.name ?? "")
  const status = String(part.state?.status ?? "")
  const time = String(part.time?.completed ?? part.time?.ran ?? part.time?.created ?? 0)
  let input = ""
  // File tool payloads can be huge (write content) and do not affect tasks or
  // activity; skip hashing them. Small non-file inputs matter for live labels.
  if (!isFileTool(name) && part.state?.input != null) {
    try {
      const text = JSON.stringify(part.state.input) ?? ""
      input = text.length <= 1024 ? `${text.length}:${text}` : `${text.length}:${fnv1a(text)}`
    } catch {
      input = ""
    }
  }
  return `t:${part.id ?? ""}:${name}:${status}:${time}:${input}`
}

/**
 * O(1)-ish store fingerprint: message count + boundary ids + the newest
 * message's tool state. `messageListSignature` and derived-data caches reuse
 * this so streaming text deltas do not rescan the whole transcript.
 */
function messageStoreKey(messages: readonly SessionMessageInfo[]): string {
  const count = messages.length
  if (count === 0) return "0"
  const first = messages[0] as any
  const previous = count > 1 ? (messages[count - 2] as any) : undefined
  const last = messages[count - 1] as any
  const content = Array.isArray(last?.content) ? last.content : []
  let tail = `${last?.id ?? ""}|${last?.type ?? ""}|${content.length}`
  for (const part of content) tail += `|${messagePartKey(part)}`
  return `${count}|${first?.id ?? ""}|${previous?.id ?? ""}|${tail}`
}

type CachedSignature = { readonly key: string; readonly signature: string }
const messageSignatureCache = new WeakMap<readonly SessionMessageInfo[], CachedSignature>()

/**
 * Cheap content hash for a message window. Only tool status/timestamps and
 * message ids matter for fallback diffs, so streaming text deltas do not
 * trigger refetching or re-diffing.
 */
export function messageListSignature(messages: readonly SessionMessageInfo[]): string {
  const key = messageStoreKey(messages)
  const cached = messageSignatureCache.get(messages)
  if (cached && cached.key === key) return cached.signature
  let hash = 2166136261 >>> 0
  const mix = (value: string) => {
    for (let index = 0; index < value.length; index++) {
      hash ^= value.charCodeAt(index)
      hash = Math.imul(hash, 16777619) >>> 0
    }
  }
  for (const message of messages) {
    mix(message.id ?? "")
    mix(message.type ?? "")
    if (message.type !== "assistant") continue
    for (const part of message.content ?? []) {
      mix(part.type ?? "")
      if (part.type !== "tool") continue
      mix(part.id ?? "")
      mix(part.name ?? "")
      mix(part.state?.status ?? "")
      mix(String(part.time?.completed ?? part.time?.ran ?? part.time?.created ?? 0))
    }
  }
  const signature = `${messages.length}:${hash >>> 0}`
  messageSignatureCache.set(messages, { key, signature })
  return signature
}

type TurnMessageCacheEntry = {
  readonly stateSignature: string
  readonly messages: SessionMessageInfo[]
}
const turnMessageCache = new Map<string, TurnMessageCacheEntry>()

type FallbackDiffCacheEntry = {
  readonly signature: string
  readonly diffs: FileDiffInfo[]
}
const fallbackDiffCache = new Map<string, FallbackDiffCacheEntry>()
const fileDiffCache = new Map<string, { readonly stamp: string; readonly diff: FileDiffInfo | null }>()

function trimCache(cache: Map<string, unknown>, max: number) {
  while (cache.size > max) {
    const first = cache.keys().next().value
    if (first === undefined) break
    cache.delete(first)
  }
}

/**
 * Loads only the messages needed for the latest turn: newest page first, and
 * stops as soon as the most recent user prompt is found. A normal turn fits
 * in one 200-message page instead of paging through the whole session.
 * Results are cached against the live message-store signature.
 */
async function fetchTurnMessages(
  context: Context,
  sessionID: string,
): Promise<SessionMessageInfo[]> {
  const stateMessages = safeMessages(context, sessionID)
  const stateSignature = messageListSignature(stateMessages)
  const cached = turnMessageCache.get(sessionID)
  if (cached && cached.stateSignature === stateSignature) return cached.messages

  const desc: SessionMessageInfo[] = []
  const seen = new Set<string>()
  let cursor: string | undefined
  let foundUser = false
  try {
    for (let page = 0; page < 25; page++) {
      // The cursor already encodes the descending order; sending `order`
      // again alongside a cursor makes the server repeat the first page.
      const result = await context.client.message.list({
        sessionID,
        limit: 200,
        ...(cursor ? { cursor } : { order: "desc" as const }),
      })
      const fresh = result.data.filter((message) => {
        if (seen.has(message.id)) return false
        seen.add(message.id)
        return true
      })
      let userIndex = -1
      for (let index = 0; index < fresh.length; index++) {
        if (fresh[index]?.type === "user") {
          userIndex = index
          break
        }
      }
      if (userIndex >= 0) {
        desc.push(...fresh.slice(0, userIndex + 1))
        foundUser = true
        break
      }
      desc.push(...fresh)
      const next = result.cursor?.next
      if (!next || next === cursor) break
      cursor = next
    }
  } catch {
    return [...latestTurnMessages(stateMessages)]
  }

  const extra = stateMessages.filter((message) => !seen.has(message.id))
  const chronological = [...desc.reverse(), ...extra]
  const turn = foundUser ? chronological : [...latestTurnMessages(chronological)]
  turnMessageCache.set(sessionID, { stateSignature, messages: turn })
  trimCache(turnMessageCache, 12)
  return turn
}

function cachedFallbackDiffs(
  context: Context,
  sessionID: string,
  turnMessages: readonly SessionMessageInfo[],
): FileDiffInfo[] {
  const root = sessionRootDirectory(context, sessionID)
  const signature = `${root ?? ""}|${messageListSignature(turnMessages)}`
  const key = `${sessionID}|${root ?? ""}`
  const cached = fallbackDiffCache.get(key)
  if (cached && cached.signature === signature) return cached.diffs
  const diffs = collectFallbackDiffs(turnMessages, root)
  fallbackDiffCache.set(key, { signature, diffs })
  trimCache(fallbackDiffCache, 12)
  return diffs
}

function statStamp(path: string | undefined): string {
  if (!path) return ""
  try {
    const stat = statSync(path)
    return `${stat.mtimeMs}:${stat.size}`
  } catch {
    return "missing"
  }
}

function fileChangeStamp(entry: FileCollect): string {
  return [
    entry.absPath ?? "",
    entry.metaPath ?? "",
    entry.latest,
    entry.edits.length,
    entry.writes.length,
    entry.metas.length,
    entry.edits.map((edit) => edit.time).join(","),
    entry.writes.map((write) => `${write.time}:${write.created}`).join(","),
    entry.metas.map((meta) => `${meta.time}:${meta.patch.length}`).join(","),
    statStamp(entry.absPath),
  ].join("|")
}

/* -------------------------------------------------------------------------- */
/* Sidebar extras: activity, agents, background jobs                           */
/* -------------------------------------------------------------------------- */

function activityToolName(name: string): string {
  const lower = name.toLowerCase()
  if (/(websearch|webfetch|web_search|web_fetch)/.test(lower)) return "web"
  if (lower === "subagent" || lower === "task" || /(^|[._\-/])agent([._\-/]|$)/.test(lower)) {
    return "agent"
  }
  if (/(^|[._\-/])(execute|codemode|code)([._\-/]|$)/.test(lower)) return "code"
  const parts = lower.split(/[.:/]/)
  const base = parts[parts.length - 1] || lower
  const cleaned = base.replace(/[_-]+/g, " ").trim()
  return cleaned || lower
}

function activityTarget(input: unknown): string {
  if (!isRecord(input)) return ""
  const direct = firstString(
    input.command,
    input.cmd,
    input.pattern,
    input.query,
    input.url,
    input.description,
    input.title,
    input.path,
    input.filePath,
    input.file_path,
    input.prompt,
  )
  if (direct) return direct.replace(/\s+/g, " ").trim()
  if (firstString(input.code, input.script, input.source)) return "script"
  return ""
}

export type ActivityOverview = {
  readonly entries: ActivityEntry[]
  readonly total: number
}

/**
 * Recent non-file tool calls for the Activity section, plus the total count
 * of such calls in the session so the header and "+N more" stay accurate.
 * File tools already live in Files and todo calls in Tasks, so those are
 * omitted to avoid duplicates.
 */
const activityOverviewCache = new WeakMap<
  readonly SessionMessageInfo[],
  { readonly key: string; readonly value: ActivityOverview }
>()

export function extractActivityOverview(
  messages: readonly SessionMessageInfo[],
  limit = MAX_ACTIVITY,
): ActivityOverview {
  const key = `${messageStoreKey(messages)}|${limit}`
  const cached = activityOverviewCache.get(messages)
  if (cached && cached.key === key) return cached.value
  const value = extractActivityOverviewRaw(messages, limit)
  activityOverviewCache.set(messages, { key, value })
  return value
}

function extractActivityOverviewRaw(
  messages: readonly SessionMessageInfo[],
  limit: number,
): ActivityOverview {
  const entries: ActivityEntry[] = []
  let total = 0
  let index = 0
  // Scan newest -> oldest. Only the newest `limit` entries need allocating,
  // but every matching call is counted for the section header.
  for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex--) {
    const message = messages[messageIndex]
    if (!message || message.type !== "assistant") continue
    for (let partIndex = message.content.length - 1; partIndex >= 0; partIndex--) {
      const part = message.content[partIndex]
      if (!part || part.type !== "tool") continue
      index++
      if (isFileTool(part.name) || /todo/i.test(part.name)) continue
      total++
      if (entries.length >= limit) continue
      const status: ActivityStatus =
        part.state.status === "completed"
          ? "done"
          : part.state.status === "error"
            ? "error"
            : "running"
      const time = part.time.completed ?? part.time.ran ?? part.time.created
      entries.push({
        id: `${message.id}:${part.id ?? index}`,
        name: activityToolName(part.name),
        target: part.state.status === "streaming" ? "" : activityTarget(part.state.input),
        status,
        time,
      })
    }
  }
  return {
    entries: entries.sort((left, right) => right.time - left.time).slice(0, limit),
    total,
  }
}

export function extractActivity(
  messages: readonly SessionMessageInfo[],
  limit = MAX_ACTIVITY,
): ActivityEntry[] {
  return extractActivityOverview(messages, limit).entries
}

export function summarizeAgents(
  sessions: readonly AgentSource[],
  statusOf: (id: string) => string,
  now: number,
  recentMs = AGENT_RECENT_MS,
  limit: number = MAX_AGENTS,
): AgentEntry[] {
  return sessions
    .map((session) => {
      const running = statusOf(session.id) === "running"
      const recent = now - session.time.updated <= recentMs
      return { session, running, visible: running || recent }
    })
    .filter((item) => item.visible)
    .map(({ session, running }) => {
      const state: AgentState = running
        ? "running"
        : session.outcome === "failed"
          ? "error"
          : session.outcome === "succeeded"
            ? "done"
            : "idle"
      return {
        id: session.id,
        title: session.title?.trim() || "Subagent",
        state,
        updatedAt: session.time.updated,
      }
    })
    .sort((left, right) => {
      const leftRank = left.state === "running" ? 0 : 1
      const rightRank = right.state === "running" ? 0 : 1
      return leftRank - rightRank || right.updatedAt - left.updatedAt
    })
    .slice(0, limit)
}

export function jobLabel(job: JobLike): string {
  const title = job.title?.trim()
  if (title) return title
  const command = job.command?.trim()
  if (command) return command.split(/\r?\n/)[0] ?? command
  switch (job.kind) {
    case "shell":
      return "Shell"
    case "codemode":
      return "Code mode"
    case "image":
      return "Image"
    case "video":
      return "Video"
    default:
      return job.kind
  }
}

function openSession(context: Context, sessionID: string) {
  try {
    context.ui.router.navigate({ type: "session", sessionID })
  } catch {
    // Navigation is a convenience; keep the sidebar usable if the host rejects it.
  }
}

function activityMarker(status: ActivityStatus): string {
  switch (status) {
    case "done":
      return "✓"
    case "error":
      return "✗"
    default:
      return "●"
  }
}

function activityColor(theme: Theme, status: ActivityStatus) {
  switch (status) {
    case "done":
      return theme.text.feedback.success.base
    case "error":
      return theme.text.feedback.error.base
    default:
      return theme.text.action.primary.base
  }
}

function agentMarker(state: AgentState): string {
  switch (state) {
    case "running":
      return "●"
    case "done":
      return "✓"
    case "error":
      return "✗"
    default:
      return "○"
  }
}

function agentColor(theme: Theme, state: AgentState) {
  switch (state) {
    case "running":
      return theme.text.action.primary.base
    case "done":
      return theme.text.feedback.success.base
    case "error":
      return theme.text.feedback.error.base
    default:
      return theme.text.faint
  }
}

/* -------------------------------------------------------------------------- */
/* Small helpers                                                               */
/* -------------------------------------------------------------------------- */

function sameTaskList(left: readonly Task[], right: readonly Task[]): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index++) {
    const a = left[index]!
    const b = right[index]!
    if (
      a.id !== b.id ||
      a.title !== b.title ||
      a.status !== b.status ||
      a.activeForm !== b.activeForm
    ) {
      return false
    }
  }
  return true
}

function sameFileEntries(left: readonly FileEntry[], right: readonly FileEntry[]): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index++) {
    const a = left[index]!
    const b = right[index]!
    if (
      a.path !== b.path ||
      a.status !== b.status ||
      a.time !== b.time ||
      a.additions !== b.additions ||
      a.deletions !== b.deletions
    ) {
      return false
    }
  }
  return true
}

function sameActivityEntries(left: readonly ActivityEntry[], right: readonly ActivityEntry[]): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index++) {
    const a = left[index]!
    const b = right[index]!
    if (
      a.id !== b.id ||
      a.name !== b.name ||
      a.target !== b.target ||
      a.status !== b.status ||
      a.time !== b.time
    ) {
      return false
    }
  }
  return true
}

function sameDiffs(left: readonly FileDiffInfo[], right: readonly FileDiffInfo[]): boolean {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index++) {
    const a = left[index]!
    const b = right[index]!
    if (
      a.file !== b.file ||
      a.status !== b.status ||
      a.additions !== b.additions ||
      a.deletions !== b.deletions ||
      a.patch !== b.patch
    ) {
      return false
    }
  }
  return true
}

function currentSessionID(context: Context): string | undefined {
  try {
    const route = context.ui?.router?.current?.()
    return route?.type === "session" ? route.sessionID : undefined
  } catch {
    return undefined
  }
}

function shortcut(context: Context, id: string): string {
  try {
    const list = context.keymap?.shortcuts?.(id)
    return Array.isArray(list) && typeof list[0] === "string" ? list[0] : DEFAULT_DIFF_BIND
  } catch {
    return DEFAULT_DIFF_BIND
  }
}

function safeRegister<T>(register: () => T, fallback: T): T {
  try {
    const value = register()
    return value === undefined || value === null ? fallback : value
  } catch {
    return fallback
  }
}

function safeMemory<T>(
  context: Context,
  key: string,
  initial: T,
): [T, (mutator: (draft: T) => void) => void] {
  try {
    const storage: any = (context as any)?.storage
    if (typeof storage?.memory === "function") {
      const pair = storage.memory(key, { initial })
      if (Array.isArray(pair) && pair.length >= 2 && typeof pair[1] === "function") {
        return [pair[0] as T, pair[1] as (mutator: (draft: T) => void) => void]
      }
    }
  } catch {
    // Fall through to a plain in-memory object.
  }
  let state = initial
  return [
    state,
    (mutator) => {
      try {
        mutator(state)
      } catch {
        // Never let a storage callback throw into the plugin.
      }
    },
  ]
}

function subscribeSessionEvent(
  context: Context,
  type: string,
  handler: (event: any) => void,
): () => void {
  try {
    const data: any = context.data
    if (!data || typeof data.on !== "function") return () => {}
    const off = data.on(type, handler)
    return typeof off === "function" ? off : () => {}
  } catch {
    return () => {}
  }
}

function safeMessages(context: Context, sessionID: string): readonly SessionMessageInfo[] {
  try {
    const messages = context.data?.session?.message?.list?.(sessionID)
    return Array.isArray(messages) ? messages : []
  } catch {
    return []
  }
}

function safeSessionStatus(context: Context, sessionID: string): "idle" | "running" {
  try {
    return context.data?.session?.status?.(sessionID) === "running" ? "running" : "idle"
  } catch {
    return "idle"
  }
}

function safeSession(context: Context, sessionID: string): any {
  try {
    return context.data?.session?.get?.(sessionID)
  } catch {
    return undefined
  }
}

function sessionDirectory(context: Context, sessionID: string | undefined): string | undefined {
  try {
    const session = sessionID ? safeSession(context, sessionID) : undefined
    const location = session?.location ?? (context as any).location
    const fallback = location ?? context.data?.location?.default?.()
    const directory = fallback?.directory
    return typeof directory === "string" && directory.length > 0 ? directory : undefined
  } catch {
    return undefined
  }
}

function safeToast(
  context: Context,
  message: string,
  variant: "info" | "success" | "warning" | "error" = "info",
  title = "Claude Style",
) {
  try {
    context.ui?.toast?.show?.({ title, message, variant, duration: 3200 })
  } catch {
    // Toasts are best-effort feedback.
  }
}

function sessionClient(context: Context): any {
  try {
    return (context as any).client
  } catch {
    return undefined
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function optionalString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string") return value
  }
  return undefined
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) return value
  }
  return undefined
}

function normalizeStatus(value: string | undefined): TaskStatus {
  switch ((value ?? "").toLowerCase().replace(/[\s-]+/g, "_")) {
    case "completed":
    case "complete":
    case "done":
    case "success":
      return "done"
    case "in_progress":
    case "active":
    case "running":
    case "doing":
      return "active"
    case "cancelled":
    case "canceled":
    case "blocked":
    case "error":
    case "failed":
      return "cancelled"
    default:
      return "pending"
  }
}

function taskMarker(status: TaskStatus): string {
  switch (status) {
    case "done":
      return "[✓]"
    case "active":
      return "[•]"
    case "cancelled":
      return "[-]"
    default:
      return "[ ]"
  }
}

function taskColor(theme: Theme, status: TaskStatus) {
  switch (status) {
    case "done":
      return theme.text.feedback.success.base
    case "active":
      return theme.text.action.primary.base
    case "cancelled":
      return theme.text.faint
    default:
      return theme.text.faint
  }
}

function taskTextColor(theme: Theme, status: TaskStatus) {
  switch (status) {
    case "done":
      return theme.text.muted
    case "cancelled":
      return theme.text.faint
    default:
      return theme.text.base
  }
}

function fileLetter(status: string): string {
  switch (status) {
    case "added":
      return "A"
    case "deleted":
      return "D"
    case "modified":
      return "M"
    case "read":
      return "R"
    default:
      return "·"
  }
}

function fileColor(theme: Theme, status: string) {
  switch (status) {
    case "added":
      return theme.text.feedback.success.base
    case "deleted":
      return theme.text.feedback.error.base
    case "modified":
      return theme.text.action.primary.base
    case "read":
      return theme.text.faint
    default:
      return theme.text.muted
  }
}

function diffLineColor(theme: Theme, line: string) {
  if (line.startsWith("@@")) return theme.diff.text.hunkHeader
  if (line.startsWith("+++") || line.startsWith("---")) return theme.text.muted
  if (line.startsWith("+")) return theme.diff.text.added
  if (line.startsWith("-")) return theme.diff.text.removed
  return theme.diff.text.context
}

/* -------------------------------------------------------------------------- */
/* Lightweight syntax coloring for the fallback patch dialog                   */
/* -------------------------------------------------------------------------- */

export type CodeTokenKind =
  | "plain"
  | "keyword"
  | "string"
  | "comment"
  | "number"
  | "function"
  | "type"
  | "operator"
  | "punctuation"

export type CodeToken = {
  readonly text: string
  readonly kind: CodeTokenKind
}

const CODE_TOKEN_RE =
  /(\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|#[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b(?:0[xX][0-9a-fA-F]+|\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?)\b|\b[A-Za-z_$][\w$]*\b|[+\-*/%=<>!&|^~?:]+|[{}[\]();,.]+|[ \t]+|.)/g

/**
 * Small single-line lexer used only by the built-in fallback dialog. The main
 * Review changes path uses OpenCode's diff viewer, which runs the host's
 * tree-sitter highlighter and inherits the same theme.syntax colors.
 */
export function tokenizeCode(line: string): CodeToken[] {
  const tokens: CodeToken[] = []
  for (const match of line.matchAll(CODE_TOKEN_RE)) {
    const text = match[0]
    if (!text) continue
    let kind: CodeTokenKind = "plain"
    if (text.startsWith("//") || text.startsWith("/*") || text.startsWith("#")) {
      kind = "comment"
    } else if (text[0] === '"' || text[0] === "'" || text[0] === "`") {
      kind = "string"
    } else if (/^(?:0[xX]|\d)/.test(text)) {
      kind = "number"
    } else if (/^[A-Za-z_$]/.test(text)) {
      const after = line.slice((match.index ?? 0) + text.length)
      if (CODE_KEYWORDS.has(text)) kind = "keyword"
      else if (/^\s*\(/.test(after)) kind = "function"
      else if (/^[A-Z]/.test(text)) kind = "type"
      else kind = "plain"
    } else if (/^[+\-*/%=<>!&|^~?:]+$/.test(text)) {
      kind = "operator"
    } else if (/^[{}[\]();,.]+$/.test(text)) {
      kind = "punctuation"
    }
    tokens.push({ text, kind })
  }
  return tokens
}

function codeTokenColor(theme: Theme, token: CodeToken, fallback: ReturnType<typeof diffLineColor>) {
  switch (token.kind) {
    case "keyword":
      return theme.syntax.keyword
    case "string":
      return theme.syntax.string
    case "comment":
      return theme.syntax.comment
    case "number":
      return theme.syntax.number
    case "function":
      return theme.syntax.function
    case "type":
      return theme.syntax.type
    case "operator":
      return theme.syntax.operator
    case "punctuation":
      return theme.syntax.punctuation
    default:
      return fallback
  }
}

type StyledRun = {
  readonly text: string
  readonly color: ReturnType<typeof diffLineColor>
}

type StyledChar = {
  readonly ch: string
  readonly width: number
  readonly color: ReturnType<typeof diffLineColor>
}

function charDisplayWidth(codePoint: number): number {
  if (codePoint === 0) return 0
  if (
    (codePoint >= 0x1100 && codePoint <= 0x115f) ||
    (codePoint >= 0x2e80 && codePoint <= 0xa4cf) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
    (codePoint >= 0xff00 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    (codePoint >= 0x1f300 && codePoint <= 0x1faff)
  ) {
    return 2
  }
  return 1
}

/**
 * Wraps colored runs to an exact cell width before rendering. Relying on
 * OpenTUI's `<text wrapMode="word">` with many nested `<span>`s overflowed the
 * review pane and dropped characters at the break point, so each display row
 * is produced here as its own single-line `<text>` instead.
 */
export function wrapStyledRuns(runs: readonly StyledRun[], maxWidth: number): StyledRun[][] {
  const width = Math.max(8, Math.floor(maxWidth))
  // Fast path: most source lines fit without wrapping. Avoid allocating a
  // per-character array in that case (big win for thousands-line patches).
  let totalWidth = 0
  let needsExpansion = false
  for (const run of runs) {
    for (const ch of Array.from(run.text)) {
      if (ch === "\t") {
        needsExpansion = true
        break
      }
      totalWidth += Math.max(1, charDisplayWidth(ch.codePointAt(0) ?? 0))
      if (totalWidth > width) break
    }
    if (needsExpansion || totalWidth > width) break
  }
  if (!needsExpansion && totalWidth <= width) {
    const copy = runs.map((run) => ({ text: run.text, color: run.color }))
    return copy.length > 0 ? [copy] : [[]]
  }

  const chars: StyledChar[] = []
  for (const run of runs) {
    for (const ch of Array.from(run.text)) {
      // Expand tabs here: the terminal's tab stop width does not match our
      // cell accounting and would make a wrapped row wider than expected.
      if (ch === "\t") {
        for (let tab = 0; tab < 4; tab++) chars.push({ ch: " ", width: 1, color: run.color })
        continue
      }
      chars.push({ ch, width: Math.max(1, charDisplayWidth(ch.codePointAt(0) ?? 0)), color: run.color })
    }
  }
  if (chars.length === 0) return [[]]

  const rows: StyledChar[][] = []
  let rest = chars
  let guard = 0
  while (rest.length > 0 && guard++ < 10_000) {
    let used = 0
    let fit = 0
    while (fit < rest.length) {
      const char = rest[fit]!
      if (used + char.width > width && fit > 0) break
      used += char.width
      fit++
    }
    if (fit >= rest.length) {
      rows.push(rest)
      break
    }
    // Prefer breaking at a space/tab in the last part of the row, dropping
    // that single wrap space; otherwise hard-break a long token.
    let breakAt = -1
    for (let index = fit - 1; index >= Math.floor(fit * 0.35); index--) {
      const ch = rest[index]!.ch
      if (ch === " " || ch === "\t") {
        breakAt = index
        break
      }
    }
    if (breakAt > 0) {
      rows.push(rest.slice(0, breakAt))
      rest = rest.slice(breakAt + 1)
    } else {
      rows.push(rest.slice(0, Math.max(1, fit)))
      rest = rest.slice(Math.max(1, fit))
    }
  }

  return rows.map((row) => {
    const output: StyledRun[] = []
    for (const char of row) {
      const last = output[output.length - 1]
      if (last && last.color === char.color) {
        output[output.length - 1] = { text: last.text + char.ch, color: last.color }
      } else {
        output.push({ text: char.ch, color: char.color })
      }
    }
    return output
  })
}

export type PatchLineKind = "meta" | "hunk" | "added" | "removed" | "context"

export type AnnotatedPatchLine = {
  readonly text: string
  readonly kind: PatchLineKind
  readonly number?: number
}

/**
 * Tracks old/new line numbers through unified-diff hunks. Context and added
 * lines show their new-file line number; removed lines show the old-file line
 * number they occupied before deletion.
 */
export function annotatePatchLines(patch: string): {
  lines: AnnotatedPatchLine[]
  maxLine: number
} {
  const lines: AnnotatedPatchLine[] = []
  let oldLine = 0
  let newLine = 0
  let inHunk = false
  let maxLine = 1
  for (const text of patch.split(/\r?\n/)) {
    const hunk = text.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/)
    if (hunk) {
      oldLine = Number(hunk[1])
      newLine = Number(hunk[2])
      inHunk = true
      lines.push({ text, kind: "hunk" })
      continue
    }
    if (inHunk && text === "") {
      // A real blank context line is " " (one space), not empty. An empty
      // string here is a separator/trailing split artifact.
      lines.push({ text, kind: "meta" })
      continue
    }
    if (
      inHunk &&
      !text.startsWith("+++") &&
      !text.startsWith("---") &&
      !text.startsWith("Index:") &&
      !text.startsWith("===")
    ) {
      if (text.startsWith("+")) {
        const number = newLine
        newLine++
        maxLine = Math.max(maxLine, number)
        lines.push({ text, kind: "added", number })
        continue
      }
      if (text.startsWith("-")) {
        const number = oldLine
        oldLine++
        maxLine = Math.max(maxLine, number)
        lines.push({ text, kind: "removed", number })
        continue
      }
      if (text.startsWith(" ")) {
        const number = newLine
        oldLine++
        newLine++
        maxLine = Math.max(maxLine, number)
        lines.push({ text, kind: "context", number })
        continue
      }
    }
    lines.push({ text, kind: "meta" })
  }
  return { lines, maxLine }
}

export type ReviewDisplayRow = {
  readonly kind: PatchLineKind
  readonly number?: number
  readonly showNumber: boolean
  readonly runs: StyledRun[]
}

/** Flattens annotated patch lines into wrapped display rows for the viewport. */
export function buildReviewRows(
  lines: readonly AnnotatedPatchLine[],
  theme: Theme,
  width: number,
): ReviewDisplayRow[] {
  const display: ReviewDisplayRow[] = []
  for (const line of lines) {
    const text = line.text
    const kind = line.kind
    let rows: StyledRun[][]
    if (text.length === 0) {
      rows = [[{ text: " ", color: theme.diff.text.context }]]
    } else if (kind === "hunk" || text.startsWith("+++") || text.startsWith("---")) {
      rows = wrapStyledRuns([{ text, color: diffLineColor(theme, text) }], width)
    } else if (kind === "meta") {
      rows = wrapStyledRuns([{ text, color: theme.text.muted }], width)
    } else {
      const prefix = text.slice(0, 1)
      const code = prefix ? text.slice(1) : text
      const base = prefix === "+"
        ? theme.diff.text.added
        : prefix === "-"
          ? theme.diff.text.removed
          : theme.diff.text.context
      const runs: StyledRun[] = []
      if (prefix) runs.push({ text: prefix, color: diffLineColor(theme, text) })
      for (const token of tokenizeCode(code)) {
        runs.push({ text: token.text, color: codeTokenColor(theme, token, base) })
      }
      rows = wrapStyledRuns(runs, width)
    }
    rows.forEach((row, rowIndex) => {
      display.push({
        kind,
        number: line.number,
        showNumber: line.number !== undefined && rowIndex === 0,
        runs: row,
      })
    })
  }
  return display
}

/** Pure window calculation used by the virtualized patch viewport. */
export function visibleReviewRows<T>(
  rows: readonly T[],
  scrollTop: number,
  viewportRows: number,
): readonly T[] {
  const height = Math.max(1, Math.floor(viewportRows))
  const top = Math.max(0, Math.min(Math.max(0, rows.length - height), Math.floor(scrollTop)))
  return rows.slice(top, top + height)
}

function ReviewRow(props: {
  theme: Theme
  row: ReviewDisplayRow
  gutterWidth: number
}) {
  const theme = props.theme
  const kind = props.row.kind
  const background =
    kind === "added"
      ? theme.diff.background.added
      : kind === "removed"
        ? theme.diff.background.removed
        : theme.diff.background.context
  const gutterBackground =
    kind === "added"
      ? theme.diff.lineNumber.background.added
      : kind === "removed"
        ? theme.diff.lineNumber.background.removed
        : theme.diff.background.context
  const gutterLabel = props.row.showNumber && props.row.number !== undefined
    ? String(props.row.number).padStart(props.gutterWidth)
    : " ".repeat(props.gutterWidth)
  const numberColor = props.row.showNumber
    ? theme.diff.lineNumber.text
    : theme.border.base

  return (
    <box
      flexDirection="row"
      width="100%"
      height={1}
      flexShrink={0}
      backgroundColor={background}
    >
      <box
        width={props.gutterWidth + 3}
        height={1}
        flexShrink={0}
        backgroundColor={gutterBackground}
      >
        <text wrapMode="none">
          <span style={{ fg: theme.border.base }}>{" "}</span>
          <span style={{ fg: numberColor }}>{gutterLabel}</span>
          <span style={{ fg: theme.border.base }}>{" │"}</span>
        </text>
      </box>
      <box
        flexGrow={1}
        flexShrink={1}
        minWidth={0}
        height={1}
        backgroundColor={background}
      >
        <text wrapMode="none">
          <For each={props.row.runs}>
            {(run) => <span style={{ fg: run.color }}>{run.text}</span>}
          </For>
        </text>
      </box>
    </box>
  )
}

function basename(value: string): string {
  const parts = value.replace(/\\/g, "/").split("/").filter(Boolean)
  return parts[parts.length - 1] ?? value
}

function normalizePath(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase()
}

function sameFile(left: string, right: string): boolean {
  const a = normalizePath(left)
  const b = normalizePath(right)
  if (a === b) return true
  return a.endsWith(`/${b}`) || b.endsWith(`/${a}`)
}

function clip(value: string, max: number): string {
  const flat = value.replace(/\s+/g, " ").trim()
  return flat.length > max ? `${flat.slice(0, Math.max(0, max - 1))}…` : flat
}

function formatTime(time: number): string {
  if (!Number.isFinite(time) || time <= 0) return ""
  const date = new Date(time)
  const hours = String(date.getHours()).padStart(2, "0")
  const minutes = String(date.getMinutes()).padStart(2, "0")
  const today = new Date()
  if (date.toDateString() === today.toDateString()) return `${hours}:${minutes}`
  const month = String(date.getMonth() + 1).padStart(2, "0")
  const day = String(date.getDate()).padStart(2, "0")
  return `${month}-${day}`
}

function SectionHeader(props: { theme: Theme; title: string; right?: string }) {
  return (
    <box flexDirection="row" justifyContent="space-between" gap={1}>
      <box flexDirection="row" gap={1}>
        <text fg={props.theme.text.action.primary.base}>✻</text>
        <text fg={props.theme.text.muted}>{props.title}</text>
      </box>
      <Show when={props.right}>
        <text fg={props.theme.text.faint}>{props.right}</text>
      </Show>
    </box>
  )
}

function Rule(props: { theme: Theme }) {
  return (
    <box
      width="100%"
      height={1}
      flexShrink={0}
      border={["bottom"]}
      borderColor={props.theme.border.base}
    />
  )
}
