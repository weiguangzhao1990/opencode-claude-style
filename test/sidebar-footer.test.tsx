/** @jsxImportSource @opentui/solid */
import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import { join } from "node:path"
import { testRender } from "@opentui/solid"
import { parseThemeDocument, resolveThemeDocument } from "@opencode/theme/tui"

import { SidebarFooter } from "../src/tui.tsx"

const themeJson = JSON.parse(
  fs.readFileSync(join(import.meta.dir, "..", "themes", "claude-style.json"), "utf8"),
)
const theme = resolveThemeDocument(parseThemeDocument(themeJson, "claude-style"), "dark")

function footerContext() {
  return {
    theme,
    renderer: { terminalWidth: 170, terminalHeight: 24 },
    keymap: { shortcuts: () => ["Ctrl+Shift+O"], commands: () => [], layer: () => {} },
    ui: {
      dialog: { show: () => {}, set: () => {}, clear: () => {} },
      toast: { show: () => {} },
    },
    data: {
      session: {
        get: () => ({ location: { directory: "/tmp" }, revert: undefined }),
        message: {
          list: () => [
            {
              id: "a1",
              type: "assistant",
              agent: "build",
              model: { providerID: "p", id: "m" },
              content: [],
              time: { created: 1 },
              tokens: {
                input: 31000,
                output: 2793,
                reasoning: 1000,
                cache: { read: 5000, write: 0 },
              },
            },
          ],
        },
        cost: () => 0.81,
      },
      location: {
        model: { list: () => [{ id: "m", providerID: "p", limit: { context: 200000 } }] },
      },
    },
  }
}

describe("sidebar footer", () => {
  test("shows the Review changes row without token, usage or spend lines", async () => {
    const context: any = footerContext()
    const setup = await testRender(
      () => (
        <box width={40} height={6} flexDirection="column">
          <SidebarFooter context={context} sessionID={() => "ses_footer"} />
        </box>
      ),
      { width: 40, height: 6 },
    )

    try {
      await setup.renderOnce()
      const frame = setup.captureCharFrame()
      expect(frame).toContain("Review changes")
      expect(frame).toContain("Ctrl+Shift+O")
      expect(frame).not.toContain("tokens")
      expect(frame).not.toContain("used")
      expect(frame).not.toContain("spent")
      expect(frame).not.toContain("$")
      expect(frame).not.toContain("Context")
    } finally {
      await setup.dispose()
    }
  })
})
