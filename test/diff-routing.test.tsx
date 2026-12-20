/** @jsxImportSource @opentui/solid */
import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import { join } from "node:path"
import { testRender } from "@opentui/solid"
import { parseThemeDocument, resolveThemeDocument } from "@opencode/theme/tui"

import { openDiff } from "../src/tui.tsx"

const themeJson = JSON.parse(
  fs.readFileSync(join(import.meta.dir, "..", "themes", "claude-style.json"), "utf8"),
)
const theme = resolveThemeDocument(parseThemeDocument(themeJson, "claude-style"), "dark")

const diffs = [
  {
    file: "src/one.ts",
    patch: "@@ -1 +1 @@\n-const a = 1\n+const a = 2",
    additions: 1,
    deletions: 1,
    status: "modified" as const,
  },
  {
    file: "src/two.ts",
    patch: "@@ -1 +1 @@\n-const b = 1\n+const b = 2",
    additions: 1,
    deletions: 1,
    status: "modified" as const,
  },
]

function mockContext(options: {
  commandIDs?: string[]
  apiDiffs?: typeof diffs
  picked?: string
  failDiff?: boolean
}) {
  const alerts: Array<{ title: string; message: string }> = []
  const selects: Array<{ title: string; options: Array<{ title: string; value: string }> }> = []
  const dispatched: Array<{ id: string; input?: unknown }> = []
  let shown: (() => any) | undefined
  let toasts: Array<{ title: string; message: string; variant?: string }> = []
  let diffCalls = 0
  const context: any = {
    theme,
    renderer: { terminalWidth: 170, terminalHeight: 48, width: 170, height: 48 },
    client: {
      session: {
        diff: async () => {
          diffCalls++
          if (options.failDiff) throw new Error("network down")
          return options.apiDiffs ?? diffs
        },
      },
    },
    keymap: {
      shortcuts: () => ["Ctrl+Shift+O"],
      commands: () => (options.commandIDs ?? ["diff.open"]).map((id) => ({ id })),
      dispatch: (id: string, input?: unknown) => {
        dispatched.push({ id, input })
      },
      layer: () => {},
    },
    ui: {
      dialog: {
        alert: async (opts: { title: string; message: string }) => {
          alerts.push(opts)
        },
        select: async (opts: { title: string; options: Array<{ title: string; value: string }> }) => {
          selects.push({ title: opts.title, options: opts.options.map((o) => ({ title: o.title, value: o.value })) })
          return options.picked
        },
        show: (render: () => any) => {
          shown = render
        },
        set: () => {},
        clear: () => {},
      },
      toast: {
        show: (opts: { title: string; message: string; variant?: string }) => {
          toasts.push(opts)
        },
      },
    },
  }
  return {
    context,
    alerts,
    selects,
    dispatched,
    toasts,
    get shown() {
      return shown
    },
    get diffCalls() {
      return diffCalls
    },
  }
}

async function renderDialog(render: () => any, width = 170, height = 48) {
  const setup = await testRender(
    () => (
      <box width={width} height={height} flexDirection="column">
        {render()}
      </box>
    ),
    { width, height },
  )
  await setup.renderOnce()
  const frame = setup.captureCharFrame()
  await setup.dispose()
  return frame
}

describe("openDiff routing", () => {
  test("a file click opens the local review dialog on that file even when diff.open exists", async () => {
    const mock = mockContext({})
    await openDiff(mock.context, "ses_1", "C:/repo/src/one.ts")

    expect(mock.dispatched).toEqual([])
    expect(mock.selects).toEqual([])
    expect(mock.alerts).toEqual([])
    expect(mock.shown).toBeDefined()

    const frame = await renderDialog(mock.shown!)
    expect(frame).toContain("one.ts")
    expect(frame).not.toContain("two.ts")
    expect(frame).toContain("Session changes")
    expect(frame).toContain("from session.diff()")
    expect(frame).toContain("Source: session.diff() · local preview")
    expect(frame).not.toContain("built-in viewer unavailable")
    expect(frame).toContain("Close (esc)")
  })

  test("Review changes without a file delegates to the built-in viewer when diffs exist", async () => {
    const mock = mockContext({})
    await openDiff(mock.context, "ses_1")

    expect(mock.dispatched).toEqual([{ id: "diff.open", input: undefined }])
    expect(mock.shown).toBeUndefined()
    expect(mock.alerts).toEqual([])
    expect(mock.selects).toEqual([])
  })

  test("an unmatched file click reports No diff for that file instead of showing another", async () => {
    const mock = mockContext({})
    await openDiff(mock.context, "ses_1", "C:/repo/src/missing.ts")

    expect(mock.dispatched).toEqual([])
    expect(mock.shown).toBeUndefined()
    expect(mock.alerts).toEqual([
      {
        title: "No diff",
        message: "No recorded changes for missing.ts. It may have only been read.",
      },
    ])
  })

  test("+N more / Jump to a changed file opens the picker and then the chosen file locally", async () => {
    const mock = mockContext({ picked: "src/two.ts" })
    await openDiff(mock.context, "ses_1", undefined, true)

    expect(mock.dispatched).toEqual([])
    expect(mock.selects).toHaveLength(1)
    expect(mock.selects[0]!.title).toBe("Jump to a changed file")
    expect(mock.selects[0]!.options.map((option) => option.title)).toEqual([
      "src/one.ts",
      "src/two.ts",
    ])
    expect(mock.shown).toBeDefined()

    const frame = await renderDialog(mock.shown!)
    expect(frame).toContain("two.ts")
    expect(frame).not.toContain("one.ts")
    expect(frame).toContain("Session changes")
    expect(frame).toContain("Source: session.diff() · local preview")
  })

  test("cancelling the picker opens nothing", async () => {
    const mock = mockContext({ picked: undefined })
    await openDiff(mock.context, "ses_1", undefined, true)

    expect(mock.dispatched).toEqual([])
    expect(mock.shown).toBeUndefined()
    expect(mock.alerts).toEqual([])
  })

  test("asks for a session when none is open", async () => {
    const mock = mockContext({})
    await openDiff(mock.context, undefined)

    expect(mock.toasts).toEqual([
      { title: "Claude Style", message: "Open a session first", variant: "warning" },
    ])
    expect(mock.diffCalls).toBe(0)
    expect(mock.shown).toBeUndefined()
  })

  test("survives an unavailable message API and still reports the diff error", async () => {
    const mock = mockContext({ failDiff: true })
    await expect(openDiff(mock.context, "ses_1")).resolves.toBeUndefined()

    expect(mock.alerts).toEqual([{ title: "Diff unavailable", message: "network down" }])
    expect(mock.shown).toBeUndefined()
  })

  test("never rejects when host UI throws while showing the diff", async () => {
    const mock = mockContext({})
    mock.context.ui.dialog.show = () => {
      throw new Error("dialog api changed")
    }
    await expect(openDiff(mock.context, "ses_1", "C:/repo/src/one.ts")).resolves.toBeUndefined()
    expect(mock.toasts.some((toast) => toast.message.includes("dialog api changed"))).toBe(true)
  })
})
