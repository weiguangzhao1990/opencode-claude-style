import { readFileSync } from "node:fs"

import { parseThemeDocument, resolveThemeDocument } from "@opencode/theme/tui"

const file = new URL("../themes/claude-style.json", import.meta.url)
const document = parseThemeDocument(JSON.parse(readFileSync(file, "utf8")), "claude-style")
const modes = (["light", "dark"] as const).filter((mode) => document[mode] !== undefined)

for (const mode of modes) {
  if (!document[mode]) continue
  const theme = resolveThemeDocument(document, mode)
  console.log(
    [
      `theme ${mode}:`,
      `background ${theme.background.base.toString()}`,
      `text ${theme.text.base.toString()}`,
      `primary ${theme.text.action.primary.base.toString()}`,
      `keyword ${theme.syntax.keyword.toString()}`,
      `diff + ${theme.diff.text.added.toString()}`,
    ].join(" "),
  )
}

console.log(`theme document valid (${modes.join(", ") || "no modes"})`)
