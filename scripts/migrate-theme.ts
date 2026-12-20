import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"

import { migrateV1, parseThemeDocument } from "@opencode/theme/tui"

const [input, output] = process.argv.slice(2)
if (!input || !output) {
  console.error("usage: bun run scripts/migrate-theme.ts <v1-theme.json> <v2-theme.json>")
  process.exit(1)
}

const source = resolve(input)
const target = resolve(output)
const legacy = JSON.parse(readFileSync(source, "utf8"))
const migrated = migrateV1(legacy)
parseThemeDocument(migrated, target)
mkdirSync(dirname(target), { recursive: true })
writeFileSync(target, `${JSON.stringify(migrated, null, 2)}\n`)
console.log(`wrote ${target}`)
