/** @jsxImportSource @opentui/solid */
import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import { join } from "node:path"
import { testRender } from "@opentui/solid"
import { parseThemeDocument, resolveThemeDocument } from "@opencode/theme/tui"

import {
  ActivitySweep,
  BRAND_LOGO,
  BRAND_LOGO_WIDTH,
  BrandClock,
  classifyRun,
  HealthAlert,
  advanceSweeps,
  startClockTicker,
  formatClockDate,
  startSweepTicker,
  SWEEP_CHANNELS,
  SWEEP_COLS,
  SWEEP_CYCLE,
  SWEEP_PASS_END,
  SWEEP_ROWS,
  SWEEP_SPEED_MS,
  SWEEP_STREAM_WINDOW_MS,
  sweepCells,
  sweepChannelForToolKind,
  sweepColor,
  sweepChannelsFor,
  sweepFallbackChannel,
  sweepRunning,
  sweepSegments,
  sweepSlides,
  sweepTimerMs,
} from "../src/tui.tsx"

const themeJson = JSON.parse(
  fs.readFileSync(join(import.meta.dir, "..", "themes", "claude-style.json"), "utf8"),
)
const theme = resolveThemeDocument(parseThemeDocument(themeJson, "claude-style"), "dark")

describe("brand header and clock", () => {
  test("lays out the 37-column pixel wordmark with open in gray tones and code in base tones", () => {
    expect(BRAND_LOGO_WIDTH).toBe(37)
    expect(BRAND_LOGO).toHaveLength(4)
    for (const row of BRAND_LOGO) expect(row).toHaveLength(37)
    // "open" occupies the first 19 cells (including the half-width word gap),
    // "code" the remaining 18; the two words never share a cell.
    const openCells = BRAND_LOGO.flatMap((row) => row.slice(0, 19))
    const codeCells = BRAND_LOGO.flatMap((row) => row.slice(19))
    const tones = (cells: typeof openCells) =>
      new Set(cells.flatMap((cell) => [cell.ink, cell.bg]).filter(Boolean))
    expect([...tones(openCells)].sort()).toEqual(["open", "openWeak"])
    expect([...tones(codeCells)].sort()).toEqual(["code", "codeWeak"])
    // Cells that carry both a base glyph and a background inner fill exist.
    const twoTone = openCells.concat(codeCells).filter((cell) => cell.ink && cell.bg)
    expect(twoTone.length).toBeGreaterThan(0)
    // Only block / quadrant glyphs and spaces are used.
    const glyphs = new Set(BRAND_LOGO.flat().map((cell) => cell.ch))
    for (const glyph of glyphs) expect(" █▀▄▌▐▖▗▘▝▙▟▛▜▚▞").toContain(glyph)
  })

  test("renders the blocky opencode wordmark above a masthead row with the date left and clock right", async () => {
    const setup = await testRender(
      () => (
        <box width={37} height={6} flexDirection="column">
          <BrandClock theme={theme} />
        </box>
      ),
      { width: 37, height: 6 },
    )
    try {
      await setup.renderOnce()
      const lines = setup.captureCharFrame().split("\n")
      const frame = lines.join("\n")
      expect(frame).not.toContain("OpenCode")
      expect(frame).not.toContain("✻")
      const logoRows = lines.filter((line) => /[▄▀█▌▐▖▗▘▙]/.test(line))
      expect(logoRows).toHaveLength(4)
      // Half-block top/bottom bars reproduce the letter tops and the p descender.
      expect(logoRows[0]!.startsWith("▄▄▄▄ ▄▄▄▄ ▄▄▄▄▗▄▄▖ ▄▄▄▄▗▄▄▄▖▄▄▄█ ▄▄▄▄")).toBe(true)
      expect(logoRows[1]!.startsWith("█▄▄█ █▄▄█ █▄▄█▐▌▄▐▌█▄▄▄▐▌▄▐▌█▄▄█ █▄▄█")).toBe(true)
      expect(logoRows[2]!.startsWith("█▀▀█ █▀▀█ █▀▀▀▐▌█▌▌█▀▀▀▐▙▀▘▌█▀▀█ █▀▀▀")).toBe(true)
      expect(logoRows[3]!.trim()).toBe("▀")
      const clockRow = (lines[lines.indexOf(logoRows[3]!) + 1] ?? "").replace(/\s+$/, "")
      // Date+weekday hugs column 0 and the HH:MM:SS clock ends at column 37:
      // both edges match the 37-column wordmark above instead of floating mid-row.
      const row = /^(\d{4}-\d{2}-\d{2} · (?:Sun|Mon|Tue|Wed|Thu|Fri|Sat))( +)(\d{2}:\d{2}:\d{2})$/.exec(clockRow)
      expect(row).not.toBeNull()
      expect(row![1]!.length + row![2]!.length + row![3]!.length).toBe(37)
      expect(row![2]!.length).toBe(13)
    } finally {
      await setup.dispose()
    }
  })

  test("formats the calendar date with its weekday", () => {
    expect(formatClockDate(new Date(2026, 0, 2, 3, 4, 5))).toBe("2026-01-02 · Fri")
    expect(formatClockDate(new Date(2026, 11, 31, 23, 59, 58))).toBe("2026-12-31 · Thu")
    expect(formatClockDate(new Date(2024, 1, 29, 12, 0, 0))).toBe("2024-02-29 · Thu")
  })

  test("starts the clock ticker at the requested interval and cleans it up", () => {
    const originalSet = globalThis.setInterval
    const originalClear = globalThis.clearInterval
    const intervals: Array<{ handler: any; timeout?: number }> = []
    const cleared: any[] = []
    const fakeId = { id: "clock-timer" }
    globalThis.setInterval = ((handler: any, timeout?: number) => {
      intervals.push({ handler, timeout })
      return fakeId as any
    }) as any
    globalThis.clearInterval = ((id: any) => {
      cleared.push(id)
    }) as any
    try {
      const ticks: number[] = []
      const stop = startClockTicker((time) => ticks.push(time), 12345)
      expect(intervals).toHaveLength(1)
      expect(intervals[0]?.timeout).toBe(12345)
      intervals[0]?.handler()
      expect(ticks).toHaveLength(1)
      expect(Number.isFinite(ticks[0])).toBe(true)
      stop()
      expect(cleared).toEqual([fakeId])
    } finally {
      globalThis.setInterval = originalSet
      globalThis.clearInterval = originalClear
    }
  })
})

﻿﻿﻿describe("activity sweep", () => {
  test("keeps fixed geometry and the five activity channels in order", () => {
    expect(SWEEP_COLS).toBe(35)
    expect(SWEEP_ROWS).toBe(5)
    expect(SWEEP_CHANNELS).toEqual(["thinking", "answering", "command", "files", "network"])
    expect(SWEEP_SPEED_MS).toBeGreaterThan(20)
    expect(SWEEP_CYCLE).toBeGreaterThan(SWEEP_COLS)
    expect(SWEEP_STREAM_WINDOW_MS).toBeGreaterThanOrEqual(1000)
  })

  test("maps tool kinds to their own activity line", () => {
    expect(sweepChannelForToolKind("shell")).toBe("command")
    expect(sweepChannelForToolKind("file")).toBe("files")
    expect(sweepChannelForToolKind("search")).toBe("files")
    expect(sweepChannelForToolKind("web")).toBe("network")
    expect(sweepChannelForToolKind("agent")).toBe("network")
    expect(sweepChannelForToolKind("plan")).toBe("thinking")
    expect(sweepChannelForToolKind("interactive")).toBe("answering")
    expect(sweepChannelForToolKind("unknown")).toBe("network")
    expect(sweepChannelForToolKind(undefined)).toBeUndefined()
  })

  test("collects active streams and tools only while the run is executing", () => {
    for (const state of ["idle", "done", "awaiting-user", "suspect", "stalled", "orphaned", "failed"] as const) {
      expect(sweepRunning(state)).toBe(false)
      expect(sweepChannelsFor({ state, thinking: true, answering: true, toolKind: "shell" })).toEqual([])
    }
    for (const state of ["working", "long-tool", "retrying", "compacting"] as const) {
      expect(sweepRunning(state)).toBe(true)
    }
    expect(sweepChannelsFor({ state: "working", thinking: true })).toEqual(["thinking"])
    expect(sweepChannelsFor({ state: "working", answering: true })).toEqual(["answering"])
    expect(sweepChannelsFor({ state: "working", toolKind: "shell" })).toEqual(["command"])
    expect(sweepChannelsFor({ state: "long-tool", toolKind: "shell" })).toEqual(["command"])
    expect(sweepChannelsFor({ state: "working", toolKind: "file" })).toEqual(["files"])
    expect(sweepChannelsFor({ state: "working", toolKind: "search" })).toEqual(["files"])
    expect(sweepChannelsFor({ state: "working", toolKind: "web" })).toEqual(["network"])
    expect(sweepChannelsFor({ state: "working", toolKind: "agent" })).toEqual(["network"])
    expect(sweepChannelsFor({ state: "working", toolKind: "plan" })).toEqual(["thinking"])
    expect(sweepChannelsFor({ state: "working", toolKind: "interactive" })).toEqual(["answering"])
    expect(sweepChannelsFor({ state: "working", toolKind: "unknown" })).toEqual(["network"])
    expect(sweepChannelsFor({ state: "working", thinking: true, toolKind: "plan" })).toEqual([
      "thinking",
    ])
    // States outside the five signals return no mapped line; the sidebar
    // rotates them through all five lines instead of always using line 1.
    expect(sweepChannelsFor({ state: "working" })).toEqual([])
    expect(sweepChannelsFor({ state: "long-tool" })).toEqual([])
    expect(sweepChannelsFor({ state: "retrying" })).toEqual([])
    expect(sweepChannelsFor({ state: "compacting" })).toEqual([])
    expect(sweepChannelsFor({ state: "working", thinking: true, answering: true })).toEqual([
      "thinking",
      "answering",
    ])
    expect(sweepChannelsFor({ state: "retrying", thinking: true, answering: true })).toEqual(["thinking", "answering"])
    expect(sweepChannelsFor({ state: "compacting", thinking: true, toolKind: "shell" })).toEqual(["thinking", "command"])
  })

  test("rotates unmapped activities through the five lines in cyclic order", () => {
    expect([0, 1, 2, 3, 4, 5, 6].map((turn) => sweepFallbackChannel(turn))).toEqual([
      "thinking",
      "answering",
      "command",
      "files",
      "network",
      "thinking",
      "answering",
    ])
    expect(sweepFallbackChannel(-1)).toBe("network")
  })

  test("starts newly active channels at the left edge and drains finished passes to the end", () => {
    expect(SWEEP_PASS_END).toBe(42)
    // A channel appearing at tick 10 starts at column 0; one from tick 0 is at step 10.
    let starts = advanceSweeps({}, ["thinking"], 0)
    expect(starts).toEqual({ thinking: { start: 0 } })
    // Unchanged channel sets return the same object so signal updates stay quiet.
    expect(advanceSweeps(starts, ["thinking"], 5)).toBe(starts)
    starts = advanceSweeps(starts, ["thinking", "command"], 10)
    expect(starts).toEqual({ thinking: { start: 0 }, command: { start: 10 } })
    expect(sweepSlides(starts, ["thinking", "command"], 10)).toEqual([
      { channel: "thinking", step: 10 },
      { channel: "command", step: 0 },
    ])
    // The thinking line goes inactive at tick 15: it keeps draining to the end
    // instead of vanishing mid-row, while command continues unaffected.
    starts = advanceSweeps(starts, ["command"], 15)
    expect(starts).toEqual({
      thinking: { start: 0, stopAt: 42 },
      command: { start: 10 },
    })
    expect(sweepSlides(starts, ["command"], 15)).toEqual([
      { channel: "thinking", step: 15 },
      { channel: "command", step: 5 },
    ])
    // The draining pass is still visible at step 42 (tail tip on the last column).
    starts = advanceSweeps(starts, ["command"], 42)
    expect(starts).toEqual({
      thinking: { start: 0, stopAt: 42 },
      command: { start: 10 },
    })
    expect(sweepSlides(starts, ["command"], 42)).toEqual([
      { channel: "thinking", step: 42 },
      { channel: "command", step: 32 },
    ])
    // Dropped once it has left the line right after its stopAt tick.
    starts = advanceSweeps(starts, ["command"], 43)
    expect(starts).toEqual({ command: { start: 10 } })
    expect(sweepSlides(starts, ["command"], 43)).toEqual([{ channel: "command", step: 33 }])
    // Active channels loop: the command track wraps back to step 0.
    expect(sweepSlides(starts, ["command"], 10 + SWEEP_CYCLE)).toEqual([
      { channel: "command", step: 0 },
    ])
    // Reactivating a channel while it is still draining continues its pass.
    let again = advanceSweeps({}, ["thinking"], 0)
    again = advanceSweeps(again, [], 20)
    expect(again).toEqual({ thinking: { start: 0, stopAt: 42 } })
    again = advanceSweeps(again, ["thinking"], 20)
    expect(again).toEqual({ thinking: { start: 0 } })
    expect(sweepSlides(again, ["thinking"], 25)).toEqual([{ channel: "thinking", step: 25 }])
    // Deactivating exactly at the pass wrap already finished the pass: no
    // extra pass is started, and a later activation restarts at column 0.
    let later = advanceSweeps({}, ["thinking"], 0)
    later = advanceSweeps(later, [], SWEEP_CYCLE)
    expect(later).toEqual({})
    later = advanceSweeps(later, ["thinking"], 60)
    expect(later).toEqual({ thinking: { start: 60 } })
    expect(sweepSlides(later, ["thinking"], 60)).toEqual([{ channel: "thinking", step: 0 }])
    // After several loops, deactivating must still drain the CURRENT pass
    // instead of cutting the comet off mid-row because total elapsed > 42.
    let looped = advanceSweeps({}, ["thinking"], 0)
    looped = advanceSweeps(looped, ["thinking"], 70) // active, cycle step 27
    expect(looped).toEqual({ thinking: { start: 0 } })
    looped = advanceSweeps(looped, [], 70) // deactivated at cycle step 27
    expect(looped).toEqual({ thinking: { start: 0, stopAt: 85 } })
    expect(sweepSlides(looped, [], 70)).toEqual([{ channel: "thinking", step: 27 }])
    expect(sweepSlides(looped, [], 85)).toEqual([{ channel: "thinking", step: 42 }])
    expect(advanceSweeps(looped, [], 85)).toBe(looped)
    expect(advanceSweeps(looped, [], 86)).toEqual({})
    // Reactivating while the post-loop drain is still running continues it.
    const resumed = advanceSweeps(looped, ["thinking"], 80)
    expect(resumed).toEqual({ thinking: { start: 0 } })
    expect(sweepSlides(resumed, ["thinking"], 80)).toEqual([{ channel: "thinking", step: 37 }])
    // No active channel (while running) produces no comet slides.
    expect(sweepSlides({}, [], 17)).toEqual([])
  })

  test("slides a comet along each active channel's own line from column 0", () => {
    SWEEP_CHANNELS.forEach((channel, rowIndex) => {
      const cells = sweepCells([{ channel, step: 20 }], true)
      expect(cells).toHaveLength(5)
      for (const row of cells) expect(row).toHaveLength(35)
      const row = cells[rowIndex]!
      expect(row[20]).toEqual({ ch: "●", ink: "head" })
      expect(row[19]).toEqual({ ch: "━", ink: "head" })
      expect(row[18]).toEqual({ ch: "━", ink: "head" })
      expect(row[17]).toEqual({ ch: "━", ink: "mid" })
      expect(row[16]).toEqual({ ch: "━", ink: "mid" })
      expect(row[15]).toEqual({ ch: "─", ink: "mid" })
      expect(row[14]).toEqual({ ch: "─", ink: "tail" })
      expect(row[13]).toEqual({ ch: "─", ink: "tail" })
      expect(row[12]).toEqual({ ch: "╌", ink: "tail" })
      expect(row[11]).toEqual({ ch: "─", ink: "line" })
      for (let other = 0; other < 5; other++) {
        if (other === rowIndex) continue
        expect(cells[other]!.every((cell) => cell.ch === "─" && cell.ink === "line")).toBe(true)
      }
      // Step 0 always enters at the left edge.
      expect(sweepCells([{ channel, step: 0 }], true)[rowIndex]![0]).toEqual({ ch: "●", ink: "head" })
    })
    // Parallel channels keep independent positions on their own lines.
    const both = sweepCells(
      [
        { channel: "thinking", step: 7 },
        { channel: "command", step: 30 },
      ],
      true,
    )
    expect(both[0]![7]).toEqual({ ch: "●", ink: "head" })
    expect(both[2]![30]).toEqual({ ch: "●", ink: "head" })
    expect(both[0]![30]).toEqual({ ch: "─", ink: "line" })
    expect(both[2]![7]).toEqual({ ch: "─", ink: "line" })
    expect(both[1]!.every((cell) => cell.ch === "─" && cell.ink === "line")).toBe(true)
    expect(both[3]!.every((cell) => cell.ch === "─" && cell.ink === "line")).toBe(true)
    expect(both[4]!.every((cell) => cell.ch === "─" && cell.ink === "line")).toBe(true)
  })

  test("sweeps left to right, loops from the start, and keeps stopped runs clean", () => {
    expect(sweepCells([{ channel: "thinking", step: 0 }], true)[0]![0]).toEqual({ ch: "●", ink: "head" })
    expect(sweepCells([{ channel: "thinking", step: 34 }], true)[0]![34]).toEqual({ ch: "●", ink: "head" })
    expect(sweepCells([{ channel: "thinking", step: 42 }], true)[0]![34]).toEqual({ ch: "╌", ink: "tail" })
    expect(sweepCells([{ channel: "thinking", step: 42 }], true)[0]![33]).toEqual({ ch: "─", ink: "line" })
    // No dead rest: the step after the tail exits (42) wraps straight to 0.
    expect(SWEEP_CYCLE).toBe(SWEEP_PASS_END + 1)
    expect(sweepCells([{ channel: "thinking", step: SWEEP_CYCLE - 1 }], true)[0]![34]).toEqual({
      ch: "╌",
      ink: "tail",
    })
    expect(sweepCells([{ channel: "thinking", step: SWEEP_CYCLE }], true)).toEqual(
      sweepCells([{ channel: "thinking", step: 0 }], true),
    )
    // A running active line always has at least one comet cell at every tick
    // of the loop; untouched lines stay plain hairlines (no ambient comets).
    for (let tick = 0; tick < SWEEP_CYCLE; tick++) {
      const rows = sweepCells(sweepSlides({ thinking: { start: 0 } }, ["thinking"], tick), true)
      expect(rows[0]!.some((cell) => cell.ink !== "line")).toBe(true)
      for (let other = 1; other < 5; other++) {
        expect(rows[other]!.every((cell) => cell.ink === "line")).toBe(true)
      }
    }
    expect(sweepCells([{ channel: "thinking", step: SWEEP_CYCLE + 5 }], true)[0]![5]).toEqual({
      ch: "●",
      ink: "head",
    })
    // Stopped: every line is a clean plain hairline, even if slides are passed.
    const slides = SWEEP_CHANNELS.map((channel) => ({ channel, step: 20 }))
    const stopped = sweepCells(slides, false)
    for (const row of stopped) {
      expect(row.every((cell) => cell.ch === "─" && cell.ink === "line")).toBe(true)
    }
    expect(sweepCells([], true)).toEqual(sweepCells([], false))
  })

  test("returns a timer interval only while executing", () => {
    for (const state of ["working", "long-tool", "retrying", "compacting"] as const) {
      expect(sweepTimerMs(state)).toBe(SWEEP_SPEED_MS)
      expect(sweepTimerMs(state, 7777)).toBe(7777)
    }
    for (const state of ["idle", "done", "awaiting-user", "suspect", "stalled", "orphaned", "failed"] as const) {
      expect(sweepTimerMs(state)).toBeUndefined()
    }
  })

  test("gives every activity line its own colour family", () => {
    const hex = (color: any) =>
      [color.r, color.g, color.b].map((v: number) => Math.round(v * 255).toString(16).padStart(2, "0")).join("")
    const tuple = (colors: any[]) => colors.map(hex)
    const expected: Record<string, string[]> = {
      thinking: tuple([
        theme.text.action.primary.hovered ?? theme.text.action.primary.base,
        theme.text.action.primary.base,
        theme.text.action.primary.pressed ?? theme.text.action.primary.base,
      ]),
      answering: tuple([
        theme.text.action.secondary.hovered ?? theme.text.action.secondary.base,
        theme.text.action.secondary.base,
        theme.text.action.secondary.pressed ?? theme.text.action.secondary.base,
      ]),
      command: tuple([
        theme.text.feedback.success.base,
        theme.text.feedback.success.muted,
        theme.diff.highlight.added,
      ]),
      files: tuple([
        theme.syntax.number,
        theme.text.feedback.warning.base,
        theme.text.feedback.warning.muted,
      ]),
      network: tuple([
        theme.text.action.destructive.hovered ?? theme.text.action.destructive.base,
        theme.text.action.destructive.base,
        theme.text.action.destructive.pressed ?? theme.text.action.destructive.base,
      ]),
    }
    const heads = new Set<string>()
    for (const channel of SWEEP_CHANNELS) {
      const head = hex(sweepColor(theme, channel, "head"))
      const mid = hex(sweepColor(theme, channel, "mid"))
      const tail = hex(sweepColor(theme, channel, "tail"))
      expect([head, mid, tail]).toEqual(expected[channel]!)
      // Each line fades through three distinct tones of its own hue.
      expect(new Set([head, mid, tail]).size).toBe(3)
      heads.add(head)
    }
    // All five activity lines have different head colours.
    expect(heads.size).toBe(5)
    // Plain hairline cells always use the shared border colour.
    for (const channel of SWEEP_CHANNELS) {
      expect(hex(sweepColor(theme, channel, "line"))).toBe(hex(theme.border.base))
    }
  })

  test("collapses neighbouring cells into styled runs", () => {
    const cells = sweepCells([{ channel: "thinking", step: 20 }], true)
    expect(sweepSegments(cells[0]!).map((segment) => [segment.text, segment.ink])).toEqual([
      ["─".repeat(12), "line"],
      ["╌──", "tail"],
      ["─━━", "mid"],
      ["━━●", "head"],
      ["─".repeat(14), "line"],
    ])
    expect(sweepSegments(cells[1]!)).toEqual([{ text: "─".repeat(35), ink: "line" }])
  })

  test("renders five activity lines under the brand header without overflowing 37 columns", async () => {
    const setup = await testRender(
      () => (
        <box width={37} height={11} flexDirection="column">
          <ActivitySweep theme={theme} state="working" channels={["thinking", "files"]} tickMs={60_000} />
          <ActivitySweep theme={theme} state="done" channels={["thinking", "command"]} tickMs={60_000} />
        </box>
      ),
      { width: 37, height: 11 },
    )
    try {
      await setup.renderOnce()
      const lines = setup.captureCharFrame().split("\n")
      const sweepLines = lines.filter((line) => line.includes("─"))
      expect(sweepLines).toHaveLength(10)
      for (const line of sweepLines) expect(line.trimEnd().length).toBeLessThanOrEqual(37)
      const frame = lines.join("\n")
      expect(frame).not.toContain("undefined")
      // Only the two active channels (thinking + files) carry comets while
      // working; the other lines and the whole stopped block stay clean.
      const firstFiveLines = lines.slice(0, 5)
      const firstFive = firstFiveLines.join("\n")
      const lastFive = lines.slice(5, 10).join("\n")
      expect(firstFive).toContain("●")
      expect(firstFiveLines.filter((line) => line.includes("●"))).toHaveLength(2)
      expect(lastFive).not.toContain("●")
      expect(lastFive.replace(/[─\s]/g, "")).toBe("")
    } finally {
      await setup.dispose()
    }
  })

  test("starts the sweep ticker at the requested interval and cleans it up", () => {
    const originalSet = globalThis.setInterval
    const originalClear = globalThis.clearInterval
    const intervals: Array<{ handler: any; timeout?: number }> = []
    const cleared: any[] = []
    const fakeId = { id: "sweep-timer" }
    globalThis.setInterval = ((handler: any, timeout?: number) => {
      intervals.push({ handler, timeout })
      return fakeId as any
    }) as any
    globalThis.clearInterval = ((id: any) => {
      cleared.push(id)
    }) as any
    try {
      let ticks = 0
      const stop = startSweepTicker(() => ticks++, 1234)
      expect(intervals).toHaveLength(1)
      expect(intervals[0]?.timeout).toBe(1234)
      intervals[0]?.handler()
      expect(ticks).toBe(1)
      stop()
      expect(cleared).toEqual([fakeId])
    } finally {
      globalThis.setInterval = originalSet
      globalThis.clearInterval = originalClear
    }
  })
})

describe("run health alert", () => {
  test("renders stall actions and invokes restart, retry and auto toggle on mouse up", async () => {
    const stalled = classifyRun({
      status: "running",
      heartbeatAt: 0,
      now: 10 * 60_000,
    })
    expect(stalled.state).toBe("stalled")
    const calls: string[] = []
    const setup = await testRender(
      () => (
        <box width={52} height={8} flexDirection="column">
          <HealthAlert
            theme={theme}
            health={stalled}
            autoEnabled={false}
            attempts={0}
            busy={false}
            onRestart={() => calls.push("restart")}
            onRetry={() => calls.push("retry")}
            onToggleAuto={() => calls.push("auto")}
          />
        </box>
      ),
      { width: 52, height: 8 },
    )
    try {
      await setup.renderOnce()
      const frame = setup.captureCharFrame()
      expect(frame).toContain("Stalled: no activity for 10m")
      expect(frame).toContain("[Restart]")
      expect(frame).toContain("[Retry]")
      expect(frame).toContain("[Auto:off]")

      const lines = frame.split("\n")
      for (const [label, expected] of [
        ["[Restart]", "restart"],
        ["[Retry]", "retry"],
        ["[Auto:off]", "auto"],
      ] as const) {
        const row = lines.findIndex((line) => line.includes(label))
        expect(row).toBeGreaterThanOrEqual(0)
        const x = lines[row]!.indexOf(label) + 1
        await setup.mockMouse.pressDown(x, row)
        await setup.mockMouse.release(x, row)
        await new Promise((resolve) => setTimeout(resolve, 5))
        expect(calls.at(-1)).toBe(expected)
      }
      expect(calls).toEqual(["restart", "retry", "auto"])
    } finally {
      await setup.dispose()
    }
  })

  test("a long-running shell shows only an informational restart row, never Retry", async () => {
    const longTool = classifyRun({
      status: "running",
      activeTool: {
        name: "bash",
        verb: "Running",
        kind: "shell",
        target: "bun run check",
        status: "running",
        created: 1,
      },
      heartbeatAt: 0,
      now: 10 * 60_000,
    })
    const setup = await testRender(
      () => (
        <box width={52} height={8} flexDirection="column">
          <HealthAlert
            theme={theme}
            health={longTool}
            autoEnabled={true}
            attempts={1}
            busy={false}
            onRestart={() => {}}
            onRetry={() => {}}
            onToggleAuto={() => {}}
          />
        </box>
      ),
      { width: 52, height: 8 },
    )
    try {
      await setup.renderOnce()
      const frame = setup.captureCharFrame()
      expect(frame).toContain("Command still running")
      expect(frame).toContain("Running bun run check")
      expect(frame).toContain("[Restart]")
      expect(frame).not.toContain("[Retry]")
      expect(frame).toContain("[Auto:on]")
      expect(frame).toContain("auto 1/2")
    } finally {
      await setup.dispose()
    }
  })
})
