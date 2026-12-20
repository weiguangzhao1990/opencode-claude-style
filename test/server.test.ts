import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import plugin from "../index.ts"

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

type RegisteredTool = {
  name: string
  description: string
  input: {
    required?: string[]
    properties: Record<string, any>
  }
  execute: (input: unknown, context: unknown) => Promise<{ content?: string }>
}

function fakeContext() {
  const tools: RegisteredTool[] = []
  const hooks = new Map<string, (input: any) => void>()

  const context = {
    tool: {
      async transform(callback: (editor: { add: (tool: RegisteredTool) => void }) => void) {
        callback({
          add(tool) {
            tools.push(tool)
          },
        })
        return { dispose: async () => {} }
      },
    },
    session: {
      async hook(name: string, callback: (input: any) => void) {
        hooks.set(name, callback)
        return { dispose: async () => {} }
      },
    },
  }

  return { context, tools, hooks }
}

describe("server plugin", () => {
  test("registers todowrite with the shape the sidebar reads", async () => {
    const fake = fakeContext()
    await plugin.setup(fake.context as any)

    expect(fake.tools.map((tool) => tool.name)).toEqual(["todowrite"])
    const tool = fake.tools[0]!
    expect(tool.input.required).toContain("todos")
    expect(tool.input.properties.todos.type).toBe("array")
    expect(tool.input.properties.todos.items.required).toEqual(["content", "status"])
    expect(tool.input.properties.todos.items.properties.status.enum).toContain("in_progress")
    expect(tool.input.properties.todos.items.properties.activeForm.type).toBe("string")
    // Model-facing text stays terse because it is resent on every request.
    expect(tool.description).toContain("complete list")
    expect(tool.description.length).toBeLessThanOrEqual(100)
    const schema = JSON.stringify(tool.input)
    expect(schema).not.toContain("description")
    expect(schema.length).toBeLessThanOrEqual(400)
  })

  test("injects the concise task workflow instruction once per request", async () => {
    const fake = fakeContext()
    await plugin.setup(fake.context as any)
    expect(fake.hooks.has("context")).toBe(true)

    // A host that does not list its tools gets the Code Mode wording.
    const input = { system: [] as any[] }
    fake.hooks.get("context")!(input)
    expect(input.system).toHaveLength(1)
    expect(input.system[0].type).toBe("text")
    const instruction = input.system[0].text as string
    expect(instruction).toContain("todowrite")
    expect(instruction).toContain("tools.todowrite({ todos })")
    expect(instruction).toContain("3-8 short tasks")
    expect(instruction).toContain("complete list every call")
    expect(instruction).toContain("exactly one task in_progress")
    expect(instruction).toContain("one call per transition")
    expect(instruction).toContain("completed")
    expect(instruction.length).toBeLessThanOrEqual(420)
    expect(input.system[0].metadata.source).toBe("claude-style-ui.tasks")

    fake.hooks.get("context")!(input)
    expect(input.system).toHaveLength(1)
  })

  test("skips the workflow instruction when no task-capable tool is exposed", async () => {
    const fake = fakeContext()
    await plugin.setup(fake.context as any)
    const hook = fake.hooks.get("context")!

    const withoutTools = { system: [] as any[], tools: { read: {}, bash: {} } }
    hook(withoutTools)
    expect(withoutTools.system).toHaveLength(0)

    const codeMode = { system: [] as any[], tools: { execute: {} } }
    hook(codeMode)
    expect(codeMode.system).toHaveLength(1)
    expect(codeMode.system[0].text).toContain("Code Mode")

    // A direct `todowrite` tool needs no Code Mode calling hint.
    const direct = { system: [] as any[], tools: { todowrite: {} } }
    hook(direct)
    expect(direct.system).toHaveLength(1)
    expect(direct.system[0].text).not.toContain("Code Mode")
    expect(direct.system[0].text).toContain("the todowrite tool")

    // Hosts that do not populate the tool map keep the old inject-always behavior.
    const unknown = { system: [] as any[], tools: {} }
    hook(unknown)
    expect(unknown.system).toHaveLength(1)
  })

  test("saves every status and returns a compact confirmation", async () => {
    const store = withTaskDir()
    try {
      const fake = fakeContext()
      await plugin.setup(fake.context as any)

      const result = await fake.tools[0]!.execute(
        {
          todos: [
            { content: "Inspect the theme", status: "completed" },
            {
              content: "Add a server test",
              status: "in_progress",
              activeForm: "Adding a server test",
            },
            { content: "Update the README", status: "pending" },
          ],
        },
        { sessionID: "ses_test" },
      )

      expect(result.content).toBe("Saved 3 tasks.")

      const saved = JSON.parse(readFileSync(join(store.dir, "ses_test.json"), "utf8"))
      expect(saved.sessionID).toBe("ses_test")
      expect(saved.todos.map((todo: { content: string }) => todo.content)).toEqual([
        "Inspect the theme",
        "Add a server test",
        "Update the README",
      ])
      expect(saved.todos[1].status).toBe("in_progress")
      expect(saved.todos[1].activeForm).toBe("Adding a server test")
    } finally {
      store.cleanup()
    }
  })

  test("clears the list without inventing tasks", async () => {
    const store = withTaskDir()
    try {
      const fake = fakeContext()
      await plugin.setup(fake.context as any)

      const result = await fake.tools[0]!.execute({ todos: [] }, { sessionID: "ses_test" })

      expect(result.content).toBe("Cleared.")
      const saved = JSON.parse(readFileSync(join(store.dir, "ses_test.json"), "utf8"))
      expect(saved.todos).toEqual([])
    } finally {
      store.cleanup()
    }
  })

  test("setup never throws when host registration APIs are missing or broken", async () => {
    const originalError = console.error
    console.error = () => {}
    try {
      await expect(plugin.setup({} as any)).resolves.toBeUndefined()
      await expect(
        plugin.setup({
          tool: {
            transform() {
              throw new Error("tool api renamed")
            },
          },
          session: {
            hook() {
              throw new Error("hook api renamed")
            },
          },
        } as any),
      ).resolves.toBeUndefined()
      await expect(
        plugin.setup({
          tool: {
            async transform(callback: (editor: { add: () => void }) => void) {
              callback({
                add() {
                  throw new Error("editor rejected tool")
                },
              })
            },
          },
          session: {
            async hook(_name: string, callback: (input: any) => void) {
              // A frozen context array used to throw from `system.push`.
              expect(() => callback({ system: Object.freeze([]) })).not.toThrow()
              expect(() => callback(undefined)).not.toThrow()
            },
          },
        } as any),
      ).resolves.toBeUndefined()
    } finally {
      console.error = originalError
    }
  })
})
