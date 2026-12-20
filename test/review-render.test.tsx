/** @jsxImportSource @opentui/solid */
import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import { join } from "node:path"
import { testRender } from "@opentui/solid"
import { parseThemeDocument, resolveThemeDocument } from "@opencode/theme/tui"

import { DiffDialog } from "../src/tui.tsx"

const themeJson = JSON.parse(
  fs.readFileSync(join(import.meta.dir, "..", "themes", "claude-style.json"), "utf8"),
)
const theme = resolveThemeDocument(parseThemeDocument(themeJson, "claude-style"), "dark")

const WIDTH = 170
const HEIGHT = 48
const DIALOG_WIDTH = 116
const LEFT = Math.floor((WIDTH - DIALOG_WIDTH) / 2)
const RIGHT = LEFT + DIALOG_WIDTH

const longLine =
  "  - if an edit cannot be reversed safely (external changes, duplicate text, deletions without a marker) the exact raw `metadata.files[].patch` from the tool call is used instead. 中文测试中文测试中文测试中文测试中文测试中文测试中文测试中文测试中文测试中文测试中文测试中文测试中文测试中文测试"
const longPatch = [
  "@@ -1,8 +1,12 @@",
  " context one",
  "-" + longLine,
  "+" + longLine + " EXTRA_TAIL)",
  '+' + "const message = " + '"' + "x".repeat(140) + '"',
  " context two",
].join("\n")

const diffs = [
  {
    file: "opencode-claude-style/README.md",
    patch: longPatch,
    additions: 10,
    deletions: 5,
    status: "modified" as const,
  },
  {
    file: "opencode-claude-style/src/tui.tsx",
    patch: "@@ -1,2 +1,2 @@\n-a\n+b",
    additions: 1,
    deletions: 1,
    status: "modified" as const,
  },
  {
    file: "other/README.md",
    patch: "@@ -1 +1 @@\n-old\n+new",
    additions: 1,
    deletions: 1,
    status: "modified" as const,
  },
]

const context: any = {
  theme,
  renderer: { terminalWidth: WIDTH, terminalHeight: HEIGHT, width: WIDTH, height: HEIGHT },
  keymap: { layer: () => {} },
  ui: { dialog: { clear: () => {}, set: () => {}, show: () => {} } },
}

describe("Review dialog rendered layout", () => {
  test("wraps long lines inside the right pane and never paints outside the dialog", async () => {
    const setup = await testRender(
      () => (
        <box
          width={WIDTH}
          height={HEIGHT}
          flexDirection="column"
          alignItems="center"
          justifyContent="center"
          backgroundColor={theme.background.base}
        >
          <box
            width={DIALOG_WIDTH}
            maxWidth={WIDTH - 2}
            backgroundColor={theme.surface("dialog").background.base}
            paddingTop={1}
            flexDirection="column"
          >
            <DiffDialog context={context} diffs={diffs as any} fromFallback={true} />
          </box>
        </box>
      ),
      { width: WIDTH, height: HEIGHT },
    )

    try {
      await setup.renderOnce()
      const frame = setup.captureCharFrame()
      const lines = frame.split("\n")

      const outside: Array<{ row: number; col: number; ch: string }> = []
      lines.forEach((line, row) => {
        for (let col = 0; col < line.length; col++) {
          const ch = line[col]!
          if (ch.trim().length === 0) continue
          if (col < LEFT || col >= RIGHT) outside.push({ row, col, ch })
        }
      })
      expect(outside).toEqual([])

      const compact = lines.join("").replace(/\s+/g, "")
      // Right card inner columns only: outer border (1) + padding (1) + file
      // card (39) + gap (1) + right card border (1) + gutter padding/border +
      // 3-digit line number column + separator = 50 columns from LEFT.
      const patchText = lines
        .map((line) => line.slice(LEFT + 50, RIGHT - 3))
        .join("")
        .replace(/\s+/g, "")
      // Every part of the long line must survive wrapping inside the pane.
      expect(patchText).toContain("metadata.files[].patch`fromthetoolcallisusedinstead.")
      expect(patchText).toContain("EXTRA_TAIL)")
      expect(patchText).toContain("中文测试")
      expect(patchText).toContain("x".repeat(60))
      // Header, file menu, legend and footer are present and inside the dialog.
      expect(compact).toContain("Reviewchanges·3files")
      expect(compact).toContain("▸Mopencode-claude-style/README.md")
      expect(compact).toContain("other/README.md")
      expect(compact).toContain("Escclose")
      expect(frame).toContain("Close (esc)")
      expect(frame).toContain("Latest turn")
      // Line-number gutter shows old/new numbers for the hunk.
      expect(frame).toContain("1 │")
      expect(frame).toContain("2 │")
      expect(frame).toContain("3 │")
      expect(frame).toContain("4 │")
      // Rounded outer frame and inner cards are actually drawn.
      expect(frame).toContain("╭")
      expect(frame).toContain("╮")
      expect(frame).toContain("╰")
      expect(frame).toContain("╯")
    } finally {
      await setup.dispose()
    }
  })
})
