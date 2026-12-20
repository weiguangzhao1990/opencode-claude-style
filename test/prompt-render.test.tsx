/** @jsxImportSource @opentui/solid */
import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { testRender } from "@opentui/solid"
import { parseThemeDocument, resolveThemeDocument } from "@opencode/theme/tui"

import { PromptStatus } from "../src/tui.tsx"

const themeJson = JSON.parse(
  fs.readFileSync(join(import.meta.dir, "..", "themes", "claude-style.json"), "utf8"),
)
const theme = resolveThemeDocument(parseThemeDocument(themeJson, "claude-style"), "dark")

describe("execution status task progress", () => {
  test("shows the active task and its activeForm beside the running phrase", async () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-style-prompt-"))
    process.env.CLAUDE_STYLE_TASK_DIR = dir
    const messages = [
      { type: "user", content: [] },
      {
        type: "assistant",
        content: [
          {
            type: "tool",
            name: "todowrite",
            state: {
              status: "completed",
              input: {
                todos: [
                  { content: "Fix mouse review clicks", status: "completed" },
                  {
                    content: "Add task progress",
                    status: "in_progress",
                    activeForm: "Adding task progress",
                  },
                  { content: "Update the docs", status: "pending" },
                ],
              },
            },
            time: { created: 1, completed: 2 },
          },
          {
            type: "tool",
            name: "edit",
            state: { status: "running", input: {} },
            time: { created: 3 },
          },
        ],
      },
    ]
    const context: any = {
      theme,
      renderer: { terminalWidth: 160, terminalHeight: 3 },
      data: {
        session: {
          status: () => "running",
          message: { list: () => messages, sync: async () => {} },
          get: () => undefined,
        },
        location: {
          default: () => undefined,
          vcs: { info: () => undefined },
        },
      },
    }

    const setup = await testRender(
      () => (
        <box width={160} height={3} flexDirection="column">
          <PromptStatus context={context} sessionID={() => "ses_prompt_render"} />
        </box>
      ),
      { width: 160, height: 3 },
    )

    try {
      await setup.renderOnce()
      const frame = setup.captureCharFrame()
      expect(frame).toContain("Editing…")
      expect(frame).toContain("Task 2/3")
      expect(frame).toContain("Adding task progress")
      expect(frame).toContain("esc to interrupt")
    } finally {
      await setup.dispose()
      delete process.env.CLAUDE_STYLE_TASK_DIR
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("keeps the interrupt timer intact on a narrow footer with a long task name", async () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-style-prompt-"))
    process.env.CLAUDE_STYLE_TASK_DIR = dir
    const messages = [
      { type: "user", content: [] },
      {
        type: "assistant",
        content: [
          {
            type: "tool",
            name: "todowrite",
            state: {
              status: "completed",
              input: {
                todos: [
                  {
                    content: "List all files in this folder and report",
                    status: "in_progress",
                    activeForm: "Listing all files in this folder",
                  },
                  { content: "Inspect a.txt", status: "pending" },
                ],
              },
            },
            time: { created: 1, completed: 2 },
          },
        ],
      },
    ]
    const context: any = {
      theme,
      renderer: { terminalWidth: 120, terminalHeight: 3 },
      data: {
        session: {
          status: () => "running",
          message: { list: () => messages, sync: async () => {} },
          get: () => undefined,
        },
        location: {
          default: () => undefined,
          vcs: { info: () => undefined },
        },
      },
    }

    const setup = await testRender(
      () => (
        <box width={120} height={3} flexDirection="column">
          <PromptStatus context={context} sessionID={() => "ses_prompt_narrow"} />
        </box>
      ),
      { width: 120, height: 3 },
    )

    try {
      await setup.renderOnce()
      const frame = setup.captureCharFrame()
      expect(frame).toContain("Task 1/2")
      expect(frame).toMatch(/\(esc to interrupt · \d+s\)/)
      // The status line is clipped once, not shredded per span.
      expect(frame).not.toContain("Ru…g…")
    } finally {
      await setup.dispose()
      delete process.env.CLAUDE_STYLE_TASK_DIR
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("fits beside the host's trailing footer items without overlapping them", async () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-style-prompt-"))
    process.env.CLAUDE_STYLE_TASK_DIR = dir
    const messages = [
      { type: "user", content: [] },
      {
        type: "assistant",
        content: [
          {
            type: "tool",
            name: "todowrite",
            state: {
              status: "completed",
              input: {
                todos: [
                  {
                    content: "List all files in this folder and report",
                    status: "in_progress",
                    activeForm: "Listing all files in this folder",
                  },
                  { content: "Inspect a.txt", status: "pending" },
                ],
              },
            },
            time: { created: 1, completed: 2 },
          },
        ],
      },
    ]
    const context: any = {
      theme,
      renderer: { terminalWidth: 160, terminalHeight: 3 },
      data: {
        session: {
          status: () => "running",
          message: { list: () => messages, sync: async () => {} },
          get: () => undefined,
        },
        location: { default: () => undefined, vcs: { info: () => undefined } },
      },
    }
    const trailing = "1 shell · $0.81 · ctrl+p commands"

    const setup = await testRender(
      () => (
        <box width={160} height={3} flexDirection="row" justifyContent="space-between" gap={2}>
          <box flexGrow={1} flexShrink={1} minWidth={0} flexDirection="column">
            <PromptStatus context={context} sessionID={() => "ses_prompt_slot"} />
          </box>
          <text flexShrink={0}>{trailing}</text>
        </box>
      ),
      { width: 160, height: 3 },
    )

    try {
      await setup.renderOnce()
      const frame = setup.captureCharFrame()
      expect(frame).toContain("Task 1/2")
      expect(frame).toMatch(/\(esc to interrupt · \d+s\)/)
      // Host-owned trailing items must stay intact; no glyph is overwritten.
      expect(frame).toContain(trailing)
    } finally {
      await setup.dispose()
      delete process.env.CLAUDE_STYLE_TASK_DIR
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("shows the active tool target beside the running verb", async () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-style-prompt-"))
    process.env.CLAUDE_STYLE_TASK_DIR = dir
    const messages = [
      { type: "user", text: "fix the status line" },
      {
        type: "assistant",
        content: [
          {
            type: "tool",
            name: "edit",
            state: { status: "running", input: { filePath: "src/tui.tsx" } },
            time: { created: Date.now() },
          },
        ],
      },
    ]
    const context: any = {
      theme,
      renderer: { terminalWidth: 160, terminalHeight: 3 },
      data: {
        session: {
          status: () => "running",
          message: { list: () => messages, sync: async () => {} },
          get: () => ({ location: { directory: "/repo" } }),
        },
        location: {
          default: () => ({ directory: "/repo" }),
          vcs: { info: () => undefined },
        },
      },
    }

    const setup = await testRender(
      () => (
        <box width={160} height={3} flexDirection="column">
          <PromptStatus context={context} sessionID={() => "ses_prompt_target"} />
        </box>
      ),
      { width: 160, height: 3 },
    )

    try {
      await setup.renderOnce()
      const frame = setup.captureCharFrame()
      expect(frame).toContain("Editing src/tui.tsx…")
      expect(frame).toContain("esc to interrupt")
    } finally {
      await setup.dispose()
      delete process.env.CLAUDE_STYLE_TASK_DIR
      rmSync(dir, { recursive: true, force: true })
    }
  })
})


