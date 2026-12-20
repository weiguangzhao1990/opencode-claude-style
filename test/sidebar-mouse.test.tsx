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

const WIDTH = 170
const HEIGHT = 24

describe("sidebar mouse actions", () => {
  test("Review changes opens on mouse up so the host dialog backdrop cannot flash-close it", async () => {
    let shown = 0
    const diff = {
      file: "src/a.ts",
      patch: "@@ -1 +1 @@\n-a\n+b",
      additions: 1,
      deletions: 1,
      status: "modified" as const,
    }
    const context: any = {
      theme,
      renderer: { terminalWidth: WIDTH, terminalHeight: HEIGHT },
      keymap: {
        shortcuts: () => ["Ctrl+Shift+O"],
        commands: () => [],
        layer: () => {},
      },
      client: { session: { diff: async () => [diff] } },
      ui: {
        dialog: {
          show: () => {
            shown++
          },
          set: () => {},
          clear: () => {},
        },
        toast: { show: () => {} },
      },
    }

    const setup = await testRender(
      () => (
        <box width={WIDTH} height={HEIGHT} flexDirection="row" justifyContent="flex-end">
          <box width={40} flexDirection="column">
            <SidebarFooter context={context} sessionID={() => "ses_mouse"} />
          </box>
        </box>
      ),
      { width: WIDTH, height: HEIGHT },
    )

    try {
      await setup.renderOnce()
      const lines = setup.captureCharFrame().split("\n")
      const row = lines.findIndex((line) => line.includes("Review changes"))
      expect(row).toBeGreaterThanOrEqual(0)

      // Click on the "Review changes" label itself, not just the row padding.
      const x = WIDTH - 20
      await setup.mockMouse.pressDown(x, row)
      await new Promise((resolve) => setTimeout(resolve, 5))
      // The dialog must still be closed while the button is held: opening on
      // mouse down exposes it to the host overlay's trailing mouse-up close.
      expect(shown).toBe(0)

      await setup.mockMouse.release(x, row)
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(shown).toBe(1)
    } finally {
      await setup.dispose()
    }
  })
})
