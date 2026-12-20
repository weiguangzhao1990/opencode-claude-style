import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { readTaskList, writeTaskList } from "../src/task-store.ts"
import {
  allTasksDone,
  annotatePatchLines,
  blockSpinnerCell,
  blockSpinnerCells,
  BLOCKS_SPINNER_FRAMES,
  buildUnifiedPatch,
  collectFallbackDiffs,
  extractActivity,
  extractActivityOverview,
  extractTasks,
  finishOpenTasks,
  formatDuration,
  hasNativeTodo,
  isOpenTask,
  jobLabel,
  latestTurnMessages,
  mergeFiles,
  patchStats,
  progressBarCells,
  reconstructBeforeEdits,
  resolveTasks,
  reviewCommandOrder,
  runningToolVerb,
  sidebarToggleIntent,
  startSidebarAutoOpen,
  storedTasks,
  storedTodosFromTasks,
  summarizeAgents,
  summarizeTaskProgress,
  taskListSignature,
  taskWindow,
  taskWindowLimit,
  shouldCarryFinishedTasks,
  tokenizeCode,
  toolVerb,
  visibleReviewRows,
  wrapStyledRuns,
  messageListSignature,
} from "../src/tui.tsx"

function withTaskDir() {
  const dir = mkdtempSync(join(tmpdir(), "claude-style-tasks-"))
  process.env.CLAUDE_STYLE_TASK_DIR = dir
  return {
    dir,
    cleanup() {
      delete process.env.CLAUDE_STYLE_TASK_DIR
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

const assistant = (content: unknown[]) => ({ type: "assistant", content }) as any
const tool = (name: string, input: unknown, time = 1, status = "completed") =>
  ({ type: "tool", name, state: { status, input }, time: { created: time, completed: time } }) as any

describe("extractTasks", () => {
  test("uses the latest todo call and maps statuses", () => {
    const result = extractTasks([
      assistant([
        tool("todowrite", {
          todos: [{ content: "old", status: "pending" }],
        }),
      ]),
      assistant([
        tool("todowrite", {
          todos: [
            { content: "theme", status: "completed" },
            { content: "plugin", status: "in_progress" },
            { content: "docs", status: "cancelled" },
          ],
        }, 2),
      ]),
    ] as any)

    expect(result.seen).toBe(true)
    expect(result.updatedAt).toBe(2)
    expect(result.tasks.map((task) => [task.title, task.status])).toEqual([
      ["theme", "done"],
      ["plugin", "active"],
      ["docs", "cancelled"],
    ])
  })

  test("a later empty todo list clears earlier tasks", () => {
    const result = extractTasks([
      assistant([tool("todowrite", { todos: [{ content: "a", status: "pending" }] })]),
      assistant([tool("todowrite", { todos: [] })]),
    ] as any)

    expect(result).toEqual({ tasks: [], seen: true, updatedAt: 1 })
  })

  test("keeps the activeForm phrase for the active task", () => {
    const result = extractTasks([
      assistant([
        tool("todowrite", {
          todos: [{ content: "ship", status: "in_progress", activeForm: "Shipping the build" }],
        }),
      ]),
    ] as any)
    expect(result.tasks[0]).toMatchObject({
      title: "ship",
      status: "active",
      activeForm: "Shipping the build",
    })
  })

  test("streaming arguments are ignored", () => {
    const result = extractTasks([
      assistant([{ type: "tool", name: "todowrite", state: { status: "streaming", input: "" }, time: { created: 1 } }]),
    ] as any)

    expect(result).toEqual({ tasks: [], seen: false, updatedAt: 0 })
  })

  test("failed todo calls do not replace tasks", () => {
    const result = extractTasks([
      assistant([tool("todowrite", { todos: [{ content: "keep", status: "pending" }] })]),
      assistant([tool("todowrite", { todos: [{ content: "discard", status: "completed" }] }, 2, "error")]),
    ] as any)

    expect(result.tasks.map((task) => task.title)).toEqual(["keep"])
  })
})

describe("hasNativeTodo", () => {
  test("matches the host's last completed todowrite call", () => {
    expect(
      hasNativeTodo([
        assistant([tool("todowrite", { todos: [{ content: "ship", status: "completed" }] }, 2)]),
      ] as any),
    ).toBe(true)
    expect(
      hasNativeTodo([
        assistant([tool("todowrite", { todos: [{ content: "ship", status: "pending" }] }, 1)]),
        assistant([tool("todowrite", { todos: [] }, 2)]),
      ] as any),
    ).toBe(false)
  })

  test("ignores other todo tools and unfinished calls, which the host does not render", () => {
    expect(
      hasNativeTodo([
        assistant([tool("todo_write", { todos: [{ content: "ship", status: "pending" }] })]),
      ] as any),
    ).toBe(false)
    expect(
      hasNativeTodo([
        assistant([tool("todowrite", { todos: [{ content: "ship", status: "pending" }] }, 2, "error")]),
      ] as any),
    ).toBe(false)
  })
})

describe("storedTasks", () => {
  test("reads the task list saved by the server part", () => {
    const store = withTaskDir()
    try {
      writeTaskList("ses_test", [
        { content: "theme", status: "completed" },
        { content: "plugin", status: "in_progress" },
        { content: "docs", status: "cancelled" },
      ])

      expect(storedTasks("ses_test")?.tasks.map((task) => [task.title, task.status])).toEqual([
        ["theme", "done"],
        ["plugin", "active"],
        ["docs", "cancelled"],
      ])
    } finally {
      store.cleanup()
    }
  })

  test("preserves the activeForm saved by the server part", () => {
    const store = withTaskDir()
    try {
      writeTaskList("ses_active", [
        { content: "plugin", status: "in_progress", activeForm: "Building the plugin" },
      ])
      expect(storedTasks("ses_active")?.tasks[0]).toMatchObject({
        title: "plugin",
        status: "active",
        activeForm: "Building the plugin",
      })
    } finally {
      store.cleanup()
    }
  })

  test("an empty saved list clears the panel instead of falling back", () => {
    const store = withTaskDir()
    try {
      writeTaskList("ses_test", [])
      expect(storedTasks("ses_test")?.tasks).toEqual([])
    } finally {
      store.cleanup()
    }
  })

  test("a missing file falls back to the transcript path", () => {
    const store = withTaskDir()
    try {
      expect(storedTasks("ses_missing")).toBeUndefined()
    } finally {
      store.cleanup()
    }
  })

  test("successive writes always get a strictly newer updatedAt", () => {
    const store = withTaskDir()
    try {
      writeTaskList("ses_mono", [{ content: "a", status: "in_progress" }])
      const first = readTaskList("ses_mono")!.updatedAt
      writeTaskList("ses_mono", [{ content: "a", status: "completed" }])
      const second = readTaskList("ses_mono")!.updatedAt
      writeTaskList("ses_mono", [])
      const third = readTaskList("ses_mono")!.updatedAt
      expect(second).toBeGreaterThan(first)
      expect(third).toBeGreaterThan(second)
    } finally {
      store.cleanup()
    }
  })
})

describe("task progress", () => {
  const task = (title: string, status: "pending" | "active" | "done" | "cancelled", activeForm?: string) =>
    ({ id: title, title, status, ...(activeForm ? { activeForm } : {}) })

  test("summarizes done/counted tasks, percentage, and the active task position", () => {
    const stats = summarizeTaskProgress([
      task("a", "done"),
      task("b", "cancelled"),
      task("c", "active", "Doing c"),
      task("d", "pending"),
    ])
    expect(stats).toMatchObject({
      done: 1,
      total: 3,
      all: 4,
      cancelled: 1,
      percent: 33,
      activeIndex: 2,
    })
    expect(stats.activeTask?.title).toBe("c")
    expect(stats.activeTask?.activeForm).toBe("Doing c")
  })

  test("handles empty and all-cancelled lists without dividing by zero", () => {
    expect(summarizeTaskProgress([])).toMatchObject({
      done: 0,
      total: 0,
      all: 0,
      percent: 0,
      activeIndex: 0,
    })
    expect(
      summarizeTaskProgress([task("x", "cancelled"), task("y", "cancelled")]),
    ).toMatchObject({ done: 0, total: 0, all: 2, cancelled: 2, percent: 0 })
  })

  test("reaches 100% when every counted task is done", () => {
    const stats = summarizeTaskProgress([
      task("a", "done"),
      task("b", "done"),
      task("c", "cancelled"),
    ])
    expect(stats).toMatchObject({ done: 2, total: 2, percent: 100 })
  })

  test("computes clamped progress bar cells", () => {
    expect(progressBarCells(0, 10)).toEqual({ filled: 0, empty: 10 })
    expect(progressBarCells(33, 10)).toEqual({ filled: 3, empty: 7 })
    expect(progressBarCells(100, 10)).toEqual({ filled: 10, empty: 0 })
    expect(progressBarCells(-20, 10)).toEqual({ filled: 0, empty: 10 })
    expect(progressBarCells(180, 10)).toEqual({ filled: 10, empty: 0 })
    expect(progressBarCells(50, 0)).toEqual({ filled: 1, empty: 0 })
  })

  test("keeps the active task visible past the first page of tasks", () => {
    const tasks = Array.from({ length: 9 }, (_, index) =>
      task(`t${index}`, index < 6 ? "done" : index === 6 ? "active" : "pending"),
    )
    const view = taskWindow(tasks, 5)
    expect(view.items).toHaveLength(5)
    expect(view.items.map((entry) => entry.task.title)).toEqual([
      "t4",
      "t5",
      "t6",
      "t7",
      "t8",
    ])
    expect(view.hiddenBefore).toBe(4)
    expect(view.hiddenAfter).toBe(0)
  })

  test("shows the first page and trailing hidden count when no active task is past it", () => {
    const tasks = Array.from({ length: 7 }, (_, index) =>
      task(`t${index}`, index < 2 ? "done" : "pending"),
    )
    const view = taskWindow(tasks, 5)
    expect(view.items.map((entry) => entry.index)).toEqual([0, 1, 2, 3, 4])
    expect(view.hiddenBefore).toBe(0)
    expect(view.hiddenAfter).toBe(2)
  })

  test("expanding the task list raises the window limit so every task shows", () => {
    const tasks = Array.from({ length: 9 }, (_, index) =>
      task(`t${index}`, index < 6 ? "done" : index === 6 ? "active" : "pending"),
    )
    expect(taskWindowLimit(tasks.length, false)).toBe(5)
    expect(taskWindowLimit(tasks.length, true)).toBe(9)
    expect(taskWindowLimit(3, true)).toBe(5)
    const view = taskWindow(tasks, taskWindowLimit(tasks.length, true))
    expect(view.items).toHaveLength(9)
    expect(view.hiddenBefore).toBe(0)
    expect(view.hiddenAfter).toBe(0)
  })

  test("finished tasks carry over when a fresh run starts and clear when a new list arrives", () => {
    const finished = [task("a", "done"), task("b", "done")]
    const fresh = [task("a", "active"), task("b", "pending")]
    expect(shouldCarryFinishedTasks(false, true, finished)).toBe(false)
    expect(shouldCarryFinishedTasks(true, true, finished)).toBe(false)
    expect(shouldCarryFinishedTasks(true, false, fresh)).toBe(false)
    expect(shouldCarryFinishedTasks(true, false, [])).toBe(false)
    expect(shouldCarryFinishedTasks(true, false, finished)).toBe(true)
    expect(taskListSignature(finished)).not.toBe(taskListSignature(fresh))
    expect(taskListSignature(finished)).toBe(taskListSignature([task("a", "done"), task("b", "done")]))
  })

  test("resolveTasks prefers the newer stored list and otherwise reads the transcript", () => {
    const transcript = [
      assistant([
        tool("todowrite", { todos: [{ content: "from transcript", status: "pending" }] }, 10),
      ]),
    ] as any
    const stale = { updatedAt: 5, tasks: [task("stale", "pending")] }
    const fresh = { updatedAt: 20, tasks: [task("from store", "active")] }
    expect(resolveTasks(transcript, stale).tasks[0]?.title).toBe("from transcript")
    expect(resolveTasks(transcript, fresh).tasks[0]?.title).toBe("from store")
    expect(resolveTasks(transcript, fresh).seen).toBe(true)
  })

  test("finishes open tasks when a run completes without a final todowrite", () => {
    const before = [
      task("a", "active", "Doing a"),
      task("b", "pending"),
      task("c", "done"),
      task("d", "cancelled"),
    ]
    const after = finishOpenTasks(before)
    expect(after.map((entry) => entry.status)).toEqual(["done", "done", "done", "cancelled"])
    expect(after[0]).toMatchObject({ title: "a", activeForm: "Doing a" })
    expect(before[0]!.status).toBe("active") // input is not mutated
    expect(isOpenTask(after[0]!)).toBe(false)
    expect(isOpenTask(before[0]!)).toBe(true)
    expect(storedTodosFromTasks(after)).toEqual([
      { content: "a", status: "completed", activeForm: "Doing a" },
      { content: "b", status: "completed" },
      { content: "c", status: "completed" },
      { content: "d", status: "cancelled" },
    ])
  })

  test("detects when every counted task is done", () => {
    expect(allTasksDone([])).toBe(false)
    expect(allTasksDone([task("a", "done"), task("b", "cancelled")])).toBe(true)
    expect(allTasksDone([task("a", "done"), task("b", "pending")])).toBe(false)
    expect(allTasksDone([task("a", "active")])).toBe(false)
    expect(allTasksDone([task("a", "cancelled")])).toBe(false)
  })

  test("persists auto-finished tasks so a reload shows them completed", () => {
    const env = withTaskDir()
    try {
      writeTaskList("ses_auto", [
        { content: "a", status: "in_progress", activeForm: "Doing a" },
        { content: "b", status: "pending" },
      ])
      const loaded = storedTasks("ses_auto")!.tasks
      const finished = finishOpenTasks(loaded)
      writeTaskList("ses_auto", storedTodosFromTasks(finished))
      const reloaded = storedTasks("ses_auto")!.tasks
      expect(reloaded.map((entry) => entry.status)).toEqual(["done", "done"])
      expect(reloaded[0]?.activeForm).toBe("Doing a")
      expect(allTasksDone(reloaded)).toBe(true)
    } finally {
      env.cleanup()
    }
  })
})

describe("mergeFiles", () => {
  test("merges a diff with an absolute tool path", () => {
    const files = mergeFiles(
      [assistant([tool("edit", { filePath: "C:/repo/src/a.ts" }, 4)])] as any,
      [{ file: "src/a.ts", patch: "", additions: 2, deletions: 1, status: "modified" }],
      10,
    )

    expect(files).toHaveLength(1)
    expect(files[0]).toMatchObject({
      path: "src/a.ts",
      status: "modified",
      time: 4,
      additions: 2,
      deletions: 1,
    })
  })

  test("does not merge two different index.ts files by basename", () => {
    const files = mergeFiles(
      [assistant([tool("edit", { path: "C:/repo/src/a/index.ts" }, 2)])] as any,
      [{ file: "src/b/index.ts", patch: "", additions: 1, deletions: 0, status: "modified" }],
      10,
    )

    expect(files).toHaveLength(2)
  })

  test("read stays read unless the same file was modified", () => {
    const files = mergeFiles(
      [
        assistant([
          tool("read", { path: "C:/repo/a.ts" }, 2),
          tool("read", { path: "C:/repo/b.ts" }, 3),
          tool("edit", { path: "C:/repo/b.ts" }, 4),
        ]),
      ] as any,
      [],
      10,
    )

    expect(files.find((file) => file.path.endsWith("a.ts"))?.status).toBe("read")
    expect(files.find((file) => file.path.endsWith("b.ts"))?.status).toBe("modified")
  })

  test("failed edits do not appear as file activity", () => {
    const files = mergeFiles(
      [assistant([tool("edit", { path: "C:/repo/a.ts" }, 2, "error")])] as any,
      [],
      10,
    )

    expect(files).toEqual([])
  })
})

describe("reviewCommandOrder", () => {
  test("prefers OpenCode's built-in diff viewer, then diff-review, then the local fallback", () => {
    expect(reviewCommandOrder(["opencode.diff.panel", "diff.open"])).toEqual([
      "diff.open",
      "opencode.diff.panel",
    ])
    expect(reviewCommandOrder(["opencode.diff.panel", "claude-style.diff.open"])).toEqual([
      "opencode.diff.panel",
    ])
    expect(reviewCommandOrder(["claude-style.diff.open"])).toEqual([])
  })
})

describe("execution status helpers", () => {
  test("formats durations like Claude Code", () => {
    expect(formatDuration(0)).toBe("0s")
    expect(formatDuration(12.9)).toBe("12s")
    expect(formatDuration(60)).toBe("1m")
    expect(formatDuration(65)).toBe("1m 5s")
    expect(formatDuration(3_600)).toBe("1h")
    expect(formatDuration(3_720)).toBe("1h 2m")
  })

  test("maps tool names to Claude-style activity verbs", () => {
    expect(toolVerb("read")).toBe("Reading")
    expect(toolVerb("functions.edit")).toBe("Editing")
    expect(toolVerb("mcp__fs__write_file")).toBe("Writing")
    expect(toolVerb("bash")).toBe("Running")
    expect(toolVerb("apply_patch")).toBe("Patching")
    expect(toolVerb("grep")).toBe("Searching")
    expect(toolVerb("webfetch")).toBe("Searching the web")
    expect(toolVerb("todowrite")).toBe("Planning")
    expect(toolVerb("subagent")).toBe("Delegating")
    expect(toolVerb("mystery")).toBe("Working")
  })

  test("only reports a tool that is still running in the latest turn", () => {
    const running = assistant([
      { type: "reasoning", text: "plan" },
      {
        type: "tool",
        name: "edit",
        state: { status: "running", input: {}, metadata: {} },
        time: { created: 2 },
      },
    ])
    const done = assistant([
      {
        type: "tool",
        name: "edit",
        state: { status: "completed", input: {}, metadata: {} },
        time: { created: 2, completed: 3 },
      },
    ])
    expect(runningToolVerb([running] as any)).toBe("Editing")
    expect(runningToolVerb([done] as any)).toBeUndefined()
    expect(runningToolVerb([running, { type: "user", id: "u", time: { created: 5 } }] as any)).toBeUndefined()
  })

  test("default-open helper only dispatches when the host says the sidebar is hidden", () => {
    expect(sidebarToggleIntent("Show sidebar")).toBe("open")
    expect(sidebarToggleIntent("Hide sidebar")).toBe("already-open")
    expect(sidebarToggleIntent("Toggle sidebar")).toBe("wait")
    expect(sidebarToggleIntent(undefined)).toBe("wait")
  })

  test("auto-open polling is bounded when the host never reports Show/Hide", () => {
    const originalSet = globalThis.setInterval
    const originalClear = globalThis.clearInterval
    const intervals: Array<() => void> = []
    const cleared: any[] = []
    const fakeId = { id: "auto-open" }
    globalThis.setInterval = ((handler: () => void) => {
      intervals.push(handler)
      return fakeId as any
    }) as any
    globalThis.clearInterval = ((id: any) => {
      cleared.push(id)
    }) as any
    try {
      const memory = { tried: false }
      let dispatched = 0
      const context: any = {
        storage: { memory: () => [memory, (fn: (draft: any) => void) => fn(memory)] },
        ui: { router: { current: () => ({ type: "session" }) } },
        keymap: {
          commands: () => [{ id: "session.sidebar.toggle", title: "Toggle sidebar" }],
          dispatch: () => {
            dispatched++
          },
        },
      }
      const stop = startSidebarAutoOpen(context)
      expect(intervals).toHaveLength(1)
      for (let i = 0; i < 70; i++) intervals[0]!()
      expect(dispatched).toBe(0)
      expect(cleared).toEqual([fakeId])
      expect(memory.tried).toBe(false)
      stop()
      expect(cleared).toEqual([fakeId])
    } finally {
      globalThis.setInterval = originalSet
      globalThis.clearInterval = originalClear
    }
  })

  test("auto-open dispatches once on a session view when the sidebar is hidden", () => {
    const originalSet = globalThis.setInterval
    const originalClear = globalThis.clearInterval
    const intervals: Array<() => void> = []
    const cleared: any[] = []
    const fakeId = { id: "auto-open-once" }
    globalThis.setInterval = ((handler: () => void) => {
      intervals.push(handler)
      return fakeId as any
    }) as any
    globalThis.clearInterval = ((id: any) => {
      cleared.push(id)
    }) as any
    try {
      const memory = { tried: false }
      let title = "Show sidebar"
      const dispatched: string[] = []
      const context: any = {
        storage: { memory: () => [memory, (fn: (draft: any) => void) => fn(memory)] },
        ui: { router: { current: () => ({ type: "session" }) } },
        keymap: {
          commands: () => [{ id: "session.sidebar.toggle", title }],
          dispatch: (id: string) => {
            dispatched.push(id)
          },
        },
      }
      const stop = startSidebarAutoOpen(context)
      expect(intervals).toHaveLength(1)
      intervals[0]!()
      intervals[0]!()
      expect(dispatched).toEqual(["session.sidebar.toggle"])
      expect(memory.tried).toBe(true)
      expect(cleared).toEqual([fakeId])
      stop()
      expect(cleared).toEqual([fakeId])
    } finally {
      globalThis.setInterval = originalSet
      globalThis.clearInterval = originalClear
    }
  })

  test("auto-open remounts an already-open native sidebar by closing and reopening once", () => {
    const originalSetInterval = globalThis.setInterval
    const originalClearInterval = globalThis.clearInterval
    const originalSetTimeout = globalThis.setTimeout
    const originalClearTimeout = globalThis.clearTimeout
    const intervals: Array<() => void> = []
    const timeouts: Array<() => void> = []
    const clearedTimeouts: any[] = []
    const fakeInterval = { id: "auto-open-remount" }
    const fakeTimeout = { id: "auto-open-reopen" }
    globalThis.setInterval = ((handler: () => void) => {
      intervals.push(handler)
      return fakeInterval as any
    }) as any
    globalThis.clearInterval = (() => {}) as any
    globalThis.setTimeout = ((handler: () => void) => {
      timeouts.push(handler)
      return fakeTimeout as any
    }) as any
    globalThis.clearTimeout = ((id: any) => {
      clearedTimeouts.push(id)
    }) as any
    try {
      const memory = { tried: false }
      const dispatched: string[] = []
      const context: any = {
        storage: { memory: () => [memory, (fn: (draft: any) => void) => fn(memory)] },
        ui: { router: { current: () => ({ type: "session" }) } },
        keymap: {
          commands: () => [{ id: "session.sidebar.toggle", title: "Hide sidebar" }],
          dispatch: (id: string) => {
            dispatched.push(id)
          },
        },
      }
      const stop = startSidebarAutoOpen(context)
      expect(intervals).toHaveLength(1)
      intervals[0]!()
      expect(dispatched).toEqual(["session.sidebar.toggle"])
      expect(timeouts).toHaveLength(1)
      expect(memory.tried).toBe(true)
      timeouts[0]!()
      expect(dispatched).toEqual(["session.sidebar.toggle", "session.sidebar.toggle"])
      stop()
      expect(clearedTimeouts).toEqual([])
    } finally {
      globalThis.setInterval = originalSetInterval
      globalThis.clearInterval = originalClearInterval
      globalThis.setTimeout = originalSetTimeout
      globalThis.clearTimeout = originalClearTimeout
    }
  })

  test("disposing during the remount delay reopens the sidebar instead of leaving it closed", () => {
    const originalSetInterval = globalThis.setInterval
    const originalClearInterval = globalThis.clearInterval
    const originalSetTimeout = globalThis.setTimeout
    const originalClearTimeout = globalThis.clearTimeout
    const intervals: Array<() => void> = []
    const clearedTimeouts: any[] = []
    const fakeInterval = { id: "auto-open-dispose" }
    const fakeTimeout = { id: "auto-open-dispose-timer" }
    globalThis.setInterval = ((handler: () => void) => {
      intervals.push(handler)
      return fakeInterval as any
    }) as any
    globalThis.clearInterval = (() => {}) as any
    globalThis.setTimeout = (() => fakeTimeout as any) as any
    globalThis.clearTimeout = ((id: any) => {
      clearedTimeouts.push(id)
    }) as any
    try {
      const memory = { tried: false }
      const dispatched: string[] = []
      const context: any = {
        storage: { memory: () => [memory, (fn: (draft: any) => void) => fn(memory)] },
        ui: { router: { current: () => ({ type: "session" }) } },
        keymap: {
          commands: () => [{ id: "session.sidebar.toggle", title: "Hide sidebar" }],
          dispatch: (id: string) => {
            dispatched.push(id)
          },
        },
      }
      const stop = startSidebarAutoOpen(context)
      intervals[0]!()
      expect(dispatched).toEqual(["session.sidebar.toggle"])
      stop()
      expect(clearedTimeouts).toEqual([fakeTimeout])
      expect(dispatched).toEqual(["session.sidebar.toggle", "session.sidebar.toggle"])
    } finally {
      globalThis.setInterval = originalSetInterval
      globalThis.clearInterval = originalClearInterval
      globalThis.setTimeout = originalSetTimeout
      globalThis.clearTimeout = originalClearTimeout
    }
  })
})

describe("blocks spinner", () => {
  test("sweeps an 8-cell trail across 54 frames and wraps", () => {
    expect(BLOCKS_SPINNER_FRAMES).toBe(54)
    const first = blockSpinnerCells(0)
    expect(first).toHaveLength(8)
    expect(first[0]).toEqual({ char: "■", trail: 0 })
    expect(first.slice(1).every((cell) => cell.char === "⬝" && cell.trail === -1)).toBe(true)
    expect(blockSpinnerCells(54)).toEqual(first)
    expect(blockSpinnerCells(BLOCKS_SPINNER_FRAMES * 2 + 3)).toEqual(blockSpinnerCells(3))
  })

  test("builds a six-cell trail while holding at the end", () => {
    const hold = blockSpinnerCells(8)
    expect(hold.map((cell) => cell.trail)).toEqual([-1, -1, 5, 4, 3, 2, 1, 0])
    const shifted = blockSpinnerCells(9)
    expect(blockSpinnerCell(9, 7)).toEqual({ char: "■", trail: 1 })
    expect(blockSpinnerCell(9, 2)).toEqual({ char: "⬝", trail: -1 })
    expect(shifted.filter((cell) => cell.trail >= 0)).toHaveLength(5)
  })
})

describe("extractActivity", () => {
  test("keeps recent non-file, non-todo tools newest first", () => {
    const result = extractActivity([
      assistant([tool("read", { path: "a.ts" }, 10)]),
      assistant([tool("bash", { command: "npm test\n--watch" }, 20)]),
      assistant([tool("todowrite", { todos: [{ content: "x", status: "pending" }] }, 30)]),
      assistant([
        {
          type: "tool",
          name: "grep",
          state: { status: "running", input: { pattern: "TODO" }, metadata: {} },
          time: { created: 40 },
        },
        { type: "tool", name: "webfetch", state: { status: "streaming", input: "https://" }, time: { created: 35 } },
      ]),
    ] as any)

    expect(result.map((entry) => [entry.name, entry.target, entry.status])).toEqual([
      ["grep", "TODO", "running"],
      ["web", "", "running"],
      ["bash", "npm test --watch", "done"],
    ])
  })

  test("names code-mode and subagent tools and handles errors", () => {
    const result = extractActivity([
      assistant([
        tool("execute", { code: "console.log(1)" }, 2, "error"),
        tool("subagent", { description: "audit sidebar" }, 1),
      ]),
    ] as any)

    expect(result.map((entry) => [entry.name, entry.target, entry.status])).toEqual([
      ["code", "script", "error"],
      ["agent", "audit sidebar", "done"],
    ])
  })

  test("counts every non-file non-todo call while keeping only the newest entries", () => {
    const messages = [
      assistant([tool("bash", { command: "cmd 10" }, 10)]),
      assistant([tool("bash", { command: "cmd 20" }, 20)]),
      assistant([tool("bash", { command: "cmd 30" }, 30)]),
      assistant([tool("read", { path: "a.ts" }, 60)]),
      assistant([tool("todowrite", { todos: [] }, 55)]),
      assistant([tool("bash", { command: "cmd 40" }, 40)]),
      assistant([tool("bash", { command: "cmd 50" }, 50)]),
      assistant([
        tool("grep", { pattern: "needle" }, 45),
      ]),
    ] as any

    const overview = extractActivityOverview(messages)
    expect(overview.total).toBe(6)
    expect(overview.entries.map((entry) => entry.target)).toEqual([
      "cmd 50",
      "needle",
      "cmd 40",
    ])
    expect(extractActivity(messages).map((entry) => entry.target)).toEqual(
      overview.entries.map((entry) => entry.target),
    )
  })
})

describe("summarizeAgents", () => {
  test("keeps running and recent children, running first, then newest", () => {
    const now = 1_000_000
    const sessions = [
      { id: "running-old", title: "Long task", time: { updated: 1 } },
      { id: "done-new", title: "Done task", outcome: "succeeded", time: { updated: now - 1000 } },
      { id: "failed", outcome: "failed", time: { updated: now - 5000 } },
      { id: "stale", title: "Old idle", time: { updated: 1 } },
    ]
    const status = (id: string) => (id === "running-old" ? "running" : "idle")
    const result = summarizeAgents(sessions, status, now, 10 * 60_000)

    expect(result.map((agent) => [agent.id, agent.title, agent.state])).toEqual([
      ["running-old", "Long task", "running"],
      ["done-new", "Done task", "done"],
      ["failed", "Subagent", "error"],
    ])
  })

  test("honors an explicit limit so the sidebar can count overflow agents", () => {
    const now = 1_000_000
    const sessions = [
      { id: "running", title: "Run", time: { updated: now - 100 } },
      { id: "done-1", title: "One", outcome: "succeeded", time: { updated: now - 1000 } },
      { id: "done-2", title: "Two", outcome: "succeeded", time: { updated: now - 2000 } },
      { id: "done-3", title: "Three", outcome: "succeeded", time: { updated: now - 3000 } },
    ]
    const status = (id: string) => (id === "running" ? "running" : "idle")
    expect(summarizeAgents(sessions, status, now, 10 * 60_000, 2).map((a) => a.id)).toEqual([
      "running",
      "done-1",
    ])
    expect(
      summarizeAgents(sessions, status, now, undefined, Number.MAX_SAFE_INTEGER).map((a) => a.id),
    ).toEqual(["running", "done-1", "done-2", "done-3"])
  })
})

describe("jobLabel", () => {
  test("prefers title, then first command line, then kind", () => {
    expect(jobLabel({ kind: "shell", title: "Build", command: "npm run build" })).toBe("Build")
    expect(jobLabel({ kind: "shell", command: "npm test\n--watch" })).toBe("npm test")
    expect(jobLabel({ kind: "codemode" })).toBe("Code mode")
    expect(jobLabel({ kind: "image" })).toBe("Image")
  })
})

describe("fallback diffs", () => {
  test("builds a unified patch and counts changed lines", () => {
    const patch = buildUnifiedPatch("a\nb\nc\n", "a\nB\nc\n")
    expect(patch?.additions).toBe(1)
    expect(patch?.deletions).toBe(1)
    expect(patch?.patch.split("\n")).toEqual([
      "@@ -1,3 +1,3 @@",
      " a",
      "-b",
      "+B",
      " c",
    ])
    expect(buildUnifiedPatch("same\n", "same\n")).toBeUndefined()
    expect(patchStats("--- a\n+++ b\n+x\n-y\n")).toEqual({ additions: 1, deletions: 1 })
  })

  test("reverses edits in reverse chronological order", () => {
    const before = reconstructBeforeEdits("const a = 10\nconst b = 20\n", [
      { time: 1, oldString: "const a = 1", newString: "const a = 10" },
      { time: 2, oldString: "const b = 2", newString: "const b = 20" },
    ])
    expect(before).toBe("const a = 1\nconst b = 2\n")
    expect(
      reconstructBeforeEdits("changed elsewhere\n", [
        { time: 1, oldString: "old", newString: "NEW" },
      ]),
    ).toBeUndefined()
  })

  test("reconstructs cumulative edit patches, created files, and skips scratch files in temp", () => {
    const dir = mkdtempSync(join(import.meta.dir, "tmp-diff-"))
    try {
      writeFileSync(join(dir, "a.ts"), "const a = 10\nconst b = 20\n", "utf8")
      writeFileSync(join(dir, "new.txt"), "hello\nworld\n", "utf8")
      const outside = join(tmpdir(), `outside-${Date.now()}.txt`)
      writeFileSync(outside, "nope\n", "utf8")
      const messages = [
        assistant([
          {
            type: "tool",
            id: "1",
            name: "edit",
            state: {
              status: "completed",
              input: { path: join(dir, "a.ts"), oldString: "const a = 1", newString: "const a = 10" },
              content: [],
              metadata: {},
            },
            time: { created: 1, completed: 1 },
          },
          {
            type: "tool",
            id: "2",
            name: "edit",
            state: {
              status: "completed",
              input: { path: join(dir, "a.ts"), oldString: "const b = 2", newString: "const b = 20" },
              content: [],
              metadata: {},
            },
            time: { created: 2, completed: 2 },
          },
          {
            type: "tool",
            id: "3",
            name: "write",
            state: {
              status: "completed",
              input: { path: join(dir, "new.txt"), content: "hello\nworld\n" },
              content: [{ type: "text", text: "Created file successfully" }],
              metadata: {},
            },
            time: { created: 3, completed: 3 },
          },
          {
            type: "tool",
            id: "4",
            name: "write",
            state: {
              status: "completed",
              input: { path: outside, content: "nope\n" },
              content: [{ type: "text", text: "Created file successfully" }],
              metadata: {},
            },
            time: { created: 4, completed: 4 },
          },
        ]),
      ] as any

      const diffs = collectFallbackDiffs(messages, dir)
      expect(diffs.map((diff) => [diff.file, diff.status, diff.additions, diff.deletions])).toEqual([
        ["new.txt", "added", 2, 0],
        ["a.ts", "modified", 2, 2],
      ])
      const aPatch = diffs.find((diff) => diff.file === "a.ts")?.patch ?? ""
      expect(aPatch).toContain("-const a = 1")
      expect(aPatch).toContain("+const a = 10")
      expect(aPatch).toContain("-const b = 2")
      expect(aPatch).toContain("+const b = 20")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("uses raw edit metadata patches when the current file cannot be reversed", () => {
    const dir = mkdtempSync(join(import.meta.dir, "tmp-diff-"))
    try {
      mkdirSync(join(dir, "src"))
      writeFileSync(join(dir, "src", "x.ts"), "edited outside\n", "utf8")
      const messages = [
        assistant([
          {
            type: "tool",
            id: "1",
            name: "edit",
            state: {
              status: "completed",
              input: { path: join(dir, "src", "x.ts"), oldString: "old", newString: "new" },
              content: [],
              metadata: {
                files: [{ file: "src/x.ts", patch: "--- a/src/x.ts\n+++ b/src/x.ts\n@@ -1 +1 @@\n-old\n+new" }],
              },
            },
            time: { created: 1, completed: 1 },
          },
        ]),
      ] as any

      const diffs = collectFallbackDiffs(messages, dir)
      expect(diffs).toHaveLength(1)
      expect(diffs[0]).toMatchObject({ file: "src/x.ts", status: "modified", additions: 1, deletions: 1 })
      expect(diffs[0]?.patch).toContain("+new")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("review viewport and cache signatures", () => {
  test("visibleReviewRows returns only the clamped viewport window", () => {
    const rows = Array.from({ length: 10 }, (_, index) => index)
    expect(visibleReviewRows(rows, 0, 4)).toEqual([0, 1, 2, 3])
    expect(visibleReviewRows(rows, 8, 4)).toEqual([6, 7, 8, 9])
    expect(visibleReviewRows(rows, -5, 4)).toEqual([0, 1, 2, 3])
    expect(visibleReviewRows(rows, 100, 4)).toEqual([6, 7, 8, 9])
    expect(visibleReviewRows(rows, 2, 1)).toEqual([2])
  })

  test("messageListSignature tracks tool state/time but ignores streaming text length", () => {
    const running = assistant([
      { type: "text", text: "hel" },
      {
        type: "tool",
        id: "t1",
        name: "edit",
        state: { status: "running", input: {}, metadata: {} },
        time: { created: 1 },
      },
    ])
    const completed = assistant([
      { type: "text", text: "hello" },
      {
        type: "tool",
        id: "t1",
        name: "edit",
        state: { status: "completed", input: {}, metadata: {} },
        time: { created: 1, completed: 2 },
      },
    ])
    const streamed = assistant([{ type: "text", text: "hello world" }])
    expect(messageListSignature([running] as any)).not.toBe(
      messageListSignature([completed] as any),
    )
    expect(messageListSignature([assistant([{ type: "text", text: "a" }])] as any)).toBe(
      messageListSignature([streamed] as any),
    )
  })

  test("memoizes derived message work per array and invalidates on tail changes", () => {
    const messages: any[] = [
      assistant([tool("todowrite", { todos: [{ content: "one", status: "pending" }] }, 10)]),
    ]
    const first = extractTasks(messages)
    expect(extractTasks(messages)).toBe(first)
    const overview = extractActivityOverview(messages)
    expect(extractActivityOverview(messages)).toBe(overview)
    const files = mergeFiles(messages, [], 5)
    expect(mergeFiles(messages, [], 5)).toBe(files)

    messages.push(
      assistant([tool("todowrite", { todos: [{ content: "two", status: "active" }] }, 20)]),
    )
    const second = extractTasks(messages)
    expect(second).not.toBe(first)
    expect(second.tasks[0]?.title).toBe("two")

    const live: any[] = [assistant([tool("bash", { command: "x" }, 1, "running")])]
    const before = messageListSignature(live)
    expect(messageListSignature(live)).toBe(before)
    live[0].content[0].state.status = "completed"
    live[0].content[0].time.completed = 2
    expect(messageListSignature(live)).not.toBe(before)
  })
})

describe("latestTurnMessages", () => {
  test("slices from the last user message and falls back to all messages", () => {
    const messages = [
      { id: "u1", type: "user", text: "first", time: { created: 1 } },
      assistant([tool("edit", { path: "a" }, 2)]),
      { id: "u2", type: "user", text: "second", time: { created: 3 } },
      assistant([tool("edit", { path: "b" }, 4)]),
    ] as any
    expect(latestTurnMessages(messages).map((message: any) => message.id ?? message.type)).toEqual([
      "u2",
      "assistant",
    ])
    expect(latestTurnMessages([assistant([])] as any)).toHaveLength(1)
  })
})

describe("annotatePatchLines", () => {
  test("assigns old/new line numbers through hunks", () => {
    const result = annotatePatchLines(
      [
        "Index: a.ts",
        "--- a.ts",
        "+++ b.ts",
        "@@ -10,3 +20,4 @@",
        " ctx",
        "-old",
        "+new",
        "+extra",
        " tail",
      ].join("\n"),
    )
    expect(
      result.lines.map((line) => [line.kind, line.number, line.text]),
    ).toEqual([
      ["meta", undefined, "Index: a.ts"],
      ["meta", undefined, "--- a.ts"],
      ["meta", undefined, "+++ b.ts"],
      ["hunk", undefined, "@@ -10,3 +20,4 @@"],
      ["context", 20, " ctx"],
      ["removed", 11, "-old"],
      ["added", 21, "+new"],
      ["added", 22, "+extra"],
      ["context", 23, " tail"],
    ])
    expect(result.lines.every((line) => line.number === undefined || typeof line.number === "number")).toBe(true)
    expect(annotatePatchLines("@@ -1 +1 @@\n-a\n+b").lines.map((line) => line.number)).toEqual([
      undefined,
      1,
      1,
    ])
  })
})

describe("wrapStyledRuns", () => {
  const color = { r: 1, g: 1, b: 1, a: 1 } as any

  test("wraps long lines to the exact width without losing characters", () => {
    const runs = [
      { text: "- ", color },
      { text: "if an edit cannot be reversed safely ", color },
      { text: "(external changes, duplicate text, deletions without a marker) ", color },
      { text: "raw `metadata.files[].patch` from the tool call is used instead.", color },
    ]
    const original = runs.map((run) => run.text).join("")
    const rows = wrapStyledRuns(runs, 40)
    expect(rows.length).toBeGreaterThan(1)
    for (const row of rows) {
      const text = row.map((part) => part.text).join("")
      expect(text.length).toBeLessThanOrEqual(40)
    }
    // Every non-space character survives wrapping; wrap spaces may be dropped.
    expect(rows.flatMap((row) => row.map((part) => part.text)).join("").replace(/\s/g, "")).toBe(
      original.replace(/\s/g, ""),
    )
  })

  test("hard-breaks tokens longer than the width without dropping text", () => {
    const token = "+" + "x".repeat(95)
    const rows = wrapStyledRuns([{ text: token, color }], 30)
    expect(rows.length).toBe(4)
    expect(rows.map((row) => row.map((part) => part.text).join("")).join("")).toBe(token)
    expect(rows.every((row) => row.map((part) => part.text).join("").length <= 30)).toBe(true)
  })
})

describe("tokenizeCode", () => {
  test("classifies keywords, strings, numbers, functions and comments", () => {
    const tokens = tokenizeCode('const answer = greet("hi", 42) // note')
    expect(
      tokens.filter((token) => token.kind !== "plain").map((token) => [token.text, token.kind]),
    ).toEqual([
      ["const", "keyword"],
      ["=", "operator"],
      ["greet", "function"],
      ["(", "punctuation"],
      ['"hi"', "string"],
      [",", "punctuation"],
      ["42", "number"],
      [")", "punctuation"],
      ["// note", "comment"],
    ])
  })

  test("keeps all text so patch lines stay aligned", () => {
    const line = "  return fn(a, 'b') + 1"
    expect(tokenizeCode(line).map((token) => token.text).join("")).toBe(line)
  })
})


