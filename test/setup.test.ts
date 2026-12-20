import { describe, expect, test } from "bun:test"

import plugin from "../tui.ts"

type RegisteredSlot = {
  prepend?: string
  append?: string
  replace?: string
  render: (input: { sessionID?: string; mode?: string; showDetails?: boolean }) => unknown
}
type RegisteredCommand = { id: string; title: string; bind?: string; palette?: boolean; run: () => void }

function fakeContext() {
  const slots: RegisteredSlot[] = []
  const commands: RegisteredCommand[] = []
  const toasts: Array<{ title?: string; message: string; variant?: string }> = []
  const memories = new Map<string, any>()
  let unregistered = 0

  const context = {
    ui: {
      slot(input: RegisteredSlot) {
        slots.push(input)
        return () => {
          unregistered++
        }
      },
      toast: {
        show(input: { title?: string; message: string; variant?: string }) {
          toasts.push(input)
        },
      },
      dialog: { alert: async () => undefined },
      router: { current: () => ({ type: "home" }) },
    },
    keymap: {
      layer(factory: () => { commands: RegisteredCommand[]; bindings?: string[] }) {
        const layer = factory()
        commands.push(...layer.commands)
        return () => {}
      },
      commands: () => [],
      shortcuts: () => [],
      dispatch: () => true,
    },
    storage: {
      memory(name: string, options: { initial: unknown }) {
        if (!memories.has(name)) memories.set(name, structuredClone(options.initial))
        const memory = memories.get(name)
        return [
          memory,
          (update: (draft: any) => void) => {
            update(memory)
          },
        ] as const
      },
    },
  }

  return { context, slots, commands, toasts, unregistered: () => unregistered }
}

describe("plugin setup", () => {
  test("registers the sidebar content/footer, prompt status, and palette commands", () => {
    const fake = fakeContext()
    const cleanup = plugin.setup(fake.context as any)

    expect(
      fake.slots.map((slot) =>
        slot.replace
          ? `replace:${slot.replace}`
          : slot.prepend
            ? `prepend:${slot.prepend}`
            : `append:${slot.append}`,
      ),
    ).toEqual([
      "prepend:sidebar.content",
      "append:sidebar.footer",
      "replace:prompt.footer.status",
    ])

    expect(fake.commands.map((command) => command.id)).toEqual([
      "claude-style.diff.open",
      "claude-style.diff.pick",
      "claude-style.about",
      "claude-style.run.recover",
      "claude-style.run.auto",
    ])
    expect(fake.commands.every((command) => command.palette)).toBe(true)
    expect(fake.commands[0]?.bind).toBe("ctrl+shift+o")
    expect(fake.commands[3]?.bind).toBe("ctrl+shift+r")

    expect(fake.toasts).toHaveLength(1)
    expect(fake.toasts[0]?.message).toContain("Loading")

    cleanup()
    expect(fake.unregistered()).toBe(3)
  })

  test("does not repeat the loading toast after setup runs again", () => {
    const fake = fakeContext()
    plugin.setup(fake.context as any)()
    plugin.setup(fake.context as any)()

    expect(fake.toasts).toHaveLength(1)
  })

  test("setup degrades gracefully when host APIs are missing after an update", () => {
    const bareCleanup = plugin.setup({} as any)
    expect(typeof bareCleanup).toBe("function")
    expect(() => bareCleanup()).not.toThrow()

    const partialCleanup = plugin.setup({ ui: {}, keymap: {}, storage: {} } as any)
    expect(() => partialCleanup()).not.toThrow()

    const throwing = {
      get ui() {
        throw new Error("renamed api")
      },
      get keymap() {
        throw new Error("renamed api")
      },
      get storage() {
        throw new Error("renamed api")
      },
    }
    // Even hostile getters must not throw out of plugin setup.
    const cleanup = plugin.setup(throwing as any)
    expect(() => cleanup()).not.toThrow()
  })
})
