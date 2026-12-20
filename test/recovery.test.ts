import { describe, expect, test } from "bun:test"

import {
  activeTool,
  AUTO_RESTART_COOLDOWN_MS,
  AUTO_RESTART_MAX,
  autoRestartEnabled,
  classifyRun,
  compactToolPath,
  CONTINUE_PROMPT,
  formatClock,
  lastRunError,
  lastRunOutcome,
  latestUserPrompt,
  ORPHAN_GRACE_MS,
  outcomeFromIdleMessage,
  restartSession,
  retrySession,
  shouldAutoRestart,
  STALL_QUIET_CONFIRM_MS,
  STALL_QUIET_WARN_MS,
  toggleAutoRestart,
  toolKind,
  toolTarget,
  type ActiveToolInfo,
  type StallEvidence,
} from "../src/tui.tsx"

const NOW = 2_000_000_000_000

const fileTool: ActiveToolInfo = {
  name: "edit",
  verb: "Editing",
  kind: "file",
  target: "src/tui.tsx",
  status: "running",
  created: 1,
}

const shellTool: ActiveToolInfo = {
  name: "bash",
  verb: "Running",
  kind: "shell",
  target: "bun run check",
  status: "running",
  created: 1,
}

function evidence(overrides: Partial<StallEvidence> = {}): StallEvidence {
  return {
    status: "running",
    heartbeatAt: NOW,
    now: NOW,
    ...overrides,
  }
}

describe("current tool target", () => {
  test("formats a compact path relative to the session directory", () => {
    expect(compactToolPath("src/tui.tsx")).toBe("src/tui.tsx")
    expect(compactToolPath("./src/tui.tsx")).toBe("src/tui.tsx")
    expect(compactToolPath("C:\\repo\\src\\tui.tsx", "C:\\repo")).toBe("src/tui.tsx")
    expect(compactToolPath("C:\\repo\\src\\nested\\deep\\file.ts")).toBe("…/deep/file.ts")
    expect(compactToolPath("/home/me/project/package.json")).toBe("…/project/package.json")
    expect(compactToolPath("C:\\repo\\package.json", "C:\\repo")).toBe("package.json")
  })

  test("names a file, command, query, url, or agent target per tool", () => {
    expect(toolTarget("edit", { filePath: "src/tui.tsx" })).toBe("src/tui.tsx")
    expect(toolTarget("write", { filePath: "C:\\repo\\src\\new.ts" }, "C:\\repo")).toBe("src/new.ts")
    expect(toolTarget("read", { filePath: "/home/me/project/package.json" })).toBe(
      "…/project/package.json",
    )
    expect(toolTarget("bash", { command: "bun run check\nnext" })).toBe("bun run check next")
    expect(toolTarget("webfetch", { url: "https://opencode.ai/docs" })).toBe(
      "https://opencode.ai/docs",
    )
    expect(toolTarget("grep", { pattern: "classifyRun" })).toBe("classifyRun")
    expect(toolTarget("task", { description: "Audit sidebar layout" })).toBe("Audit sidebar layout")
    expect(toolTarget("question", { question: "Which theme?" })).toBe("Which theme?")
    expect(toolTarget("edit", {})).toBeUndefined()
    expect(toolTarget("apply_patch", { patch: "*** Update File: src/tui.tsx\n@@\n" })).toBe(
      "src/tui.tsx",
    )
  })

  test("classifies tools for target extraction and stall heuristics", () => {
    expect(toolKind("bash")).toBe("shell")
    expect(toolKind("edit")).toBe("file")
    expect(toolKind("grep")).toBe("search")
    expect(toolKind("webfetch")).toBe("web")
    expect(toolKind("task")).toBe("agent")
    expect(toolKind("todowrite")).toBe("plan")
    expect(toolKind("question")).toBe("interactive")
    expect(toolKind("mcp_custom")).toBe("unknown")
  })

  test("finds the active tool in the latest turn and parses partial streaming input", () => {
    const messages = [
      { type: "user", text: "old" },
      {
        type: "assistant",
        content: [
          { type: "tool", name: "bash", state: { status: "running", input: {} }, time: { created: 1 } },
        ],
      },
      { type: "user", text: "fix ui" },
      {
        type: "assistant",
        content: [
          {
            type: "tool",
            name: "edit",
            state: { status: "running", input: { filePath: "C:\\repo\\src\\tui.tsx" } },
            time: { created: 123 },
          },
        ],
      },
    ] as any
    const active = activeTool(messages, "C:\\repo")
    expect(active?.verb).toBe("Editing")
    expect(active?.target).toBe("src/tui.tsx")
    expect(active?.kind).toBe("file")
    expect(active?.created).toBe(123)

    const streaming = {
      type: "assistant",
      content: [
        {
          type: "tool",
          name: "write",
          state: {
            status: "streaming",
            input: '{"filePath":"src/new.ts","content":"hel',
          },
          time: { created: 9 },
        },
      ],
    } as any
    expect(activeTool([streaming])?.target).toBe("src/new.ts")

    const noInput = {
      type: "assistant",
      content: [{ type: "tool", name: "edit", state: { status: "running", input: {} }, time: {} }],
    } as any
    expect(activeTool([noInput])).toMatchObject({ verb: "Editing", target: undefined })
    expect(activeTool([{ type: "user", text: "done" } as any])).toBeUndefined()
  })
})

describe("classifyRun: real stalls vs false alarms", () => {
  test("quiet model steps warn at 60s and confirmed stall at 120s", () => {
    const fresh = classifyRun(evidence({ heartbeatAt: NOW - (STALL_QUIET_WARN_MS - 1_000) }))
    expect(fresh.state).toBe("working")
    expect(fresh.severity).toBe("none")

    const suspect = classifyRun(evidence({ heartbeatAt: NOW - STALL_QUIET_WARN_MS }))
    expect(suspect.state).toBe("suspect")
    expect(suspect.severity).toBe("warning")
    expect(suspect.canRestart).toBe(true)
    expect(suspect.canRetry).toBe(false)
    expect(suspect.autoRestartable).toBe(false)

    const stalled = classifyRun(evidence({ heartbeatAt: NOW - STALL_QUIET_CONFIRM_MS }))
    expect(stalled.state).toBe("stalled")
    expect(stalled.severity).toBe("error")
    expect(stalled.canRestart).toBe(true)
    expect(stalled.canRetry).toBe(true)
    expect(stalled.autoRestartable).toBe(true)
  })

  test("a quiet file tool follows the same thresholds", () => {
    expect(
      classifyRun(evidence({ activeTool: fileTool, heartbeatAt: NOW - STALL_QUIET_WARN_MS }))
        .state,
    ).toBe("suspect")
    expect(
      classifyRun(evidence({ activeTool: fileTool, heartbeatAt: NOW - STALL_QUIET_CONFIRM_MS }))
        .state,
    ).toBe("stalled")
  })

  test("long shell/agent/web/other tools are informational, never confirmed stalls", () => {
    const quiet = NOW - 10 * 60_000
    for (const kind of ["shell", "agent", "web", "unknown"] as const) {
      const tool: ActiveToolInfo = { ...shellTool, kind }
      const result = classifyRun(evidence({ activeTool: tool, heartbeatAt: quiet }))
      expect(result.state).toBe("long-tool")
      expect(result.severity).toBe("info")
      expect(result.canRestart).toBe(true)
      expect(result.canRetry).toBe(false)
      expect(result.autoRestartable).toBe(false)
      expect(result.title).toContain("10m")
    }
    expect(classifyRun(evidence({ activeTool: shellTool, heartbeatAt: NOW - 1_000 })).state).toBe(
      "working",
    )
  })

  test("awaiting user input (permission, form, question) suppresses all alarms", () => {
    const quiet = NOW - 30 * 60_000
    const permission = classifyRun(
      evidence({ heartbeatAt: quiet, pending: { permission: true }, activeTool: fileTool }),
    )
    expect(permission.state).toBe("awaiting-user")
    expect(permission.severity).toBe("info")
    expect(permission.autoRestartable).toBe(false)

    const form = classifyRun(
      evidence({ heartbeatAt: quiet, pending: { form: true }, activeTool: fileTool }),
    )
    expect(form.state).toBe("awaiting-user")
    expect(form.reason).toBe("form")

    const question = classifyRun(
      evidence({
        heartbeatAt: quiet,
        pending: { question: true },
        activeTool: { ...fileTool, name: "question", kind: "interactive", verb: "Waiting" },
      }),
    )
    expect(question.state).toBe("awaiting-user")
    expect(question.reason).toBe("question")

    const interactiveTool = classifyRun(
      evidence({
        heartbeatAt: quiet,
        activeTool: { ...fileTool, name: "question", kind: "interactive", verb: "Waiting" },
      }),
    )
    expect(interactiveTool.state).toBe("awaiting-user")
  })

  test("provider retries are not stalls, even when long", () => {
    const result = classifyRun(
      evidence({
        heartbeatAt: NOW - 20 * 60_000,
        retrying: true,
        retryAt: NOW - 20 * 60_000,
        retryAttempt: 3,
      }),
    )
    expect(result.state).toBe("retrying")
    expect(result.severity).toBe("none")
    expect(result.autoRestartable).toBe(false)
  })

  test("compaction is suppressed while fresh and only becomes suspect when very stale", () => {
    const fresh = classifyRun(
      evidence({ compacting: true, compactionStartedAt: NOW - 30_000 }),
    )
    expect(fresh.state).toBe("compacting")
    expect(fresh.severity).toBe("none")
    expect(fresh.autoRestartable).toBe(false)

    const stale = classifyRun(
      evidence({ compacting: true, compactionStartedAt: NOW - 6 * 60_000 }),
    )
    expect(stale.state).toBe("suspect")
    expect(stale.severity).toBe("warning")
    expect(stale.canRestart).toBe(true)
    expect(stale.autoRestartable).toBe(false)
  })

  test("recent streaming output suppresses an alarm", () => {
    const result = classifyRun(
      evidence({ heartbeatAt: NOW - 10 * 60_000, streaming: true, activeTool: fileTool }),
    )
    expect(result.state).toBe("working")
    expect(result.severity).toBe("none")
  })

  test("idle with a finished tool and old heartbeat is never a stall", () => {
    const done = classifyRun(
      evidence({ status: "idle", heartbeatAt: NOW - 24 * 60 * 60_000, lastOutcome: "succeeded" }),
    )
    expect(done.state).toBe("done")
    expect(done.severity).toBe("none")

    const idle = classifyRun(evidence({ status: "idle", heartbeatAt: 0 }))
    expect(idle.state).toBe("idle")
    expect(idle.severity).toBe("none")
  })

  test("idle while a tool is still marked running becomes orphaned after a short grace", () => {
    const grace = classifyRun(
      evidence({
        status: "idle",
        activeTool: fileTool,
        heartbeatAt: NOW - (ORPHAN_GRACE_MS - 1_000),
      }),
    )
    expect(grace.state).toBe("working")

    const orphan = classifyRun(
      evidence({ status: "idle", activeTool: fileTool, heartbeatAt: NOW - ORPHAN_GRACE_MS }),
    )
    expect(orphan.state).toBe("orphaned")
    expect(orphan.severity).toBe("error")
    expect(orphan.canRestart).toBe(true)
    expect(orphan.canRetry).toBe(true)
    expect(orphan.autoRestartable).toBe(true)
  })

  test("a failed run is reported with Retry and never auto-restarted", () => {
    const failed = classifyRun(
      evidence({
        status: "idle",
        heartbeatAt: NOW - 10 * 60_000,
        lastOutcome: "failed",
        lastError: "provider rejected the request",
      }),
    )
    expect(failed.state).toBe("failed")
    expect(failed.severity).toBe("error")
    expect(failed.canRetry).toBe(true)
    expect(failed.autoRestartable).toBe(false)
    expect(failed.title).toBe("Last run failed")
  })

  test("queued inbox input and interrupted runs stay quiet", () => {
    expect(
      classifyRun(evidence({ heartbeatAt: NOW - 5 * 60_000, pending: { inbox: 1 } })).state,
    ).toBe("working")
    const interrupted = classifyRun(
      evidence({ status: "idle", heartbeatAt: 0, lastOutcome: "interrupted" }),
    )
    expect(interrupted.severity).toBe("none")
  })
})

describe("shouldAutoRestart", () => {
  const stalled = { state: "stalled" as const, autoRestartable: true }
  const suspect = { state: "suspect" as const, autoRestartable: false }

  test("only fires for enabled confirmed stalls within the attempt and cooldown budget", () => {
    expect(
      shouldAutoRestart({ enabled: false, health: stalled, attempts: 0, now: NOW }),
    ).toBe("off")
    expect(
      shouldAutoRestart({ enabled: true, health: suspect, attempts: 0, now: NOW }),
    ).toBe("off")
    expect(
      shouldAutoRestart({ enabled: true, health: stalled, attempts: 0, now: NOW }),
    ).toBe("restart")
    expect(
      shouldAutoRestart({
        enabled: true,
        health: stalled,
        attempts: 0,
        now: NOW,
        recovering: true,
      }),
    ).toBe("busy")
    expect(
      shouldAutoRestart({
        enabled: true,
        health: stalled,
        attempts: 0,
        now: NOW,
        lastAttemptAt: NOW - AUTO_RESTART_COOLDOWN_MS + 1_000,
      }),
    ).toBe("cooldown")
    expect(
      shouldAutoRestart({
        enabled: true,
        health: stalled,
        attempts: 0,
        now: NOW,
        lastAttemptAt: NOW - AUTO_RESTART_COOLDOWN_MS,
      }),
    ).toBe("restart")
    expect(
      shouldAutoRestart({
        enabled: true,
        health: stalled,
        attempts: AUTO_RESTART_MAX,
        now: NOW,
        lastAttemptAt: 0,
      }),
    ).toBe("exhausted")
  })
})

describe("latest turn outcome helpers", () => {
  test("reads the latest user prompt and latest idle outcome/error", () => {
    const messages = [
      { type: "user", text: "first" },
      { type: "assistant", content: [] },
      { type: "idle", outcome: "succeeded" },
      { type: "user", text: " second " },
      { type: "assistant", content: [{ type: "tool", name: "edit", state: { status: "running", input: {} } }] },
    ] as any
    expect(latestUserPrompt(messages)).toBe("second")
    expect(lastRunOutcome(messages)).toBeUndefined()
    expect(lastRunError(messages)).toBeUndefined()

    const failed = [
      { type: "user", text: "run" },
      { type: "assistant", content: [] },
      { type: "idle", outcome: "failed", error: { message: "boom" } },
    ] as any
    expect(lastRunOutcome(failed)).toBe("failed")
    expect(lastRunError(failed)).toBe("boom")
    expect(outcomeFromIdleMessage(failed)).toEqual({ outcome: "failed", error: "boom" })

    const assistantError = [
      { type: "user", text: "run" },
      { type: "assistant", content: [], error: { data: { message: "rate limited" } } },
    ] as any
    expect(lastRunOutcome(assistantError)).toBe("failed")
    expect(lastRunError(assistantError)).toBe("rate limited")
  })
})

function fakeRecoveryContext(options: {
  status?: "idle" | "running"
  messages?: unknown[]
  client?: any
} = {}) {
  let status: "idle" | "running" = options.status ?? "running"
  const calls: Array<{ method: string; input: any }> = []
  const toasts: Array<{ message: string; variant?: string }> = []
  const messages = (options.messages ?? []) as any[]
  const memory = new Map<string, any>()
  const context: any = {
    data: {
      session: {
        status: () => status,
        get: () => ({ id: "ses_1", location: { directory: "/repo" } }),
        message: { list: () => messages },
        family: () => ["ses_1"],
        permission: { list: () => [] },
        form: { list: () => [] },
        pending: { list: () => [] },
      },
      job: { list: () => [] },
      location: {
        default: () => ({ directory: "/repo" }),
        vcs: { info: () => undefined },
        model: { list: () => [] },
      },
      on: () => () => {},
    },
    client: options.client ?? {
      session: {
        // The agent keeps running until the host wait resolves (the stop can
        // be asynchronous), which is why the recovery flow waits before prompting.
        interrupt: async (input: any) => {
          calls.push({ method: "interrupt", input })
        },
        prompt: async (input: any) => {
          calls.push({ method: "prompt", input })
          status = "running"
        },
        compact: async (input: any) => {
          calls.push({ method: "compact", input })
        },
      },
      experimental: {
        session: {
          wait: async (input: any) => {
            calls.push({ method: "wait", input })
            status = "idle"
          },
        },
      },
    },
    ui: {
      toast: {
        show: (toast: any) => toasts.push(toast),
      },
    },
    storage: {
      memory(name: string, initial: { initial: any }) {
        if (!memory.has(name)) memory.set(name, structuredClone(initial.initial))
        const state = memory.get(name)
        return [
          state,
          (mutation: (draft: any) => void) => {
            mutation(state)
          },
        ] as const
      },
    },
  }
  return { context, calls, toasts, setStatus: (next: "idle" | "running") => { status = next } }
}

describe("recovery operations", () => {
  test("restart interrupts a running session, waits, then sends the continuation prompt", async () => {
    const fake = fakeRecoveryContext({ status: "running" })
    const result = await restartSession(fake.context, "ses_1")
    expect(result).toEqual({ ok: true, action: "restarted", message: "Session restarted" })
    expect(fake.calls.map((call) => call.method)).toEqual(["interrupt", "wait", "prompt"])
    expect(fake.calls[0]?.input).toEqual({ sessionID: "ses_1" })
    expect(fake.calls[2]?.input).toEqual({
      sessionID: "ses_1",
      text: CONTINUE_PROMPT,
      delivery: "steer",
    })
  })

  test("restart treats a clean idle session as a no-op instead of inventing a prompt", async () => {
    const fake = fakeRecoveryContext({
      status: "idle",
      messages: [
        { type: "user", text: "hi" },
        { type: "assistant", content: [] },
        { type: "idle", outcome: "succeeded" },
      ],
    })
    const result = await restartSession(fake.context, "ses_1")
    expect(result.ok).toBe(true)
    expect(result.action).toBe("idle")
    expect(fake.calls).toHaveLength(0)
  })

  test("restart resumes an idle session that still has an unfinished tool", async () => {
    const fake = fakeRecoveryContext({
      status: "idle",
      messages: [
        { type: "user", text: "fix" },
        {
          type: "assistant",
          content: [
            {
              type: "tool",
              name: "edit",
              state: { status: "running", input: { filePath: "src/a.ts" } },
              time: { created: 1 },
            },
          ],
        },
      ],
    })
    const result = await restartSession(fake.context, "ses_1")
    expect(result).toMatchObject({ ok: true, action: "resumed" })
    expect(fake.calls).toHaveLength(1)
    expect(fake.calls[0]?.method).toBe("prompt")
    expect(fake.calls[0]?.input.text).toBe(CONTINUE_PROMPT)
  })

  test("restart reports interrupt and prompt failures honestly", async () => {
    const interruptFails = fakeRecoveryContext({
      status: "running",
      client: {
        session: {
          interrupt: async () => {
            throw new Error("cannot stop")
          },
          prompt: async () => {},
        },
      },
    })
    const stopped = await restartSession(interruptFails.context, "ses_1")
    expect(stopped).toMatchObject({ ok: false, action: "failed" })
    expect(stopped.message).toContain("cannot stop")

    const promptFails = fakeRecoveryContext({
      status: "idle",
      messages: [
        { type: "user", text: "fix" },
        {
          type: "assistant",
          content: [
            { type: "tool", name: "edit", state: { status: "running", input: {} }, time: { created: 1 } },
          ],
        },
      ],
      client: {
        session: {
          prompt: async () => {
            throw new Error("offline")
          },
        },
      },
    })
    const failed = await restartSession(promptFails.context, "ses_1")
    expect(failed).toMatchObject({ ok: false, action: "failed" })
    expect(failed.message).toContain("offline")

    const noClient = fakeRecoveryContext()
    noClient.context.client = {}
    const unavailable = await restartSession(noClient.context, "ses_1")
    expect(unavailable).toMatchObject({ ok: false, action: "failed" })
  })

  test("restart reports a bounded wait timeout instead of claiming success", async () => {
    const fake = fakeRecoveryContext({
      status: "running",
      client: {
        session: {
          interrupt: async () => {},
          prompt: async (input: any) => {
            fake.calls.push({ method: "prompt", input })
          },
        },
        experimental: {
          session: {
            wait: () => new Promise<void>(() => {}),
          },
        },
      },
    })
    const result = await restartSession(fake.context, "ses_1", { waitMs: 25 })
    expect(result).toMatchObject({ ok: false, action: "failed" })
    expect(result.message).toContain("timed out")
    expect(fake.calls.some((call) => call.method === "prompt")).toBe(false)
  })

  test("retry interrupts when needed and replays the latest user prompt", async () => {
    const fake = fakeRecoveryContext({
      status: "running",
      messages: [
        { type: "user", text: "first" },
        { type: "user", text: "fix the failing test" },
      ],
    })
    const result = await retrySession(fake.context, "ses_1")
    expect(result).toMatchObject({ ok: true, action: "restarted" })
    expect(fake.calls.map((call) => call.method)).toEqual(["interrupt", "wait", "prompt"])
    expect(fake.calls[2]?.input.text).toBe("fix the failing test")

    const idle = fakeRecoveryContext({
      status: "idle",
      messages: [{ type: "user", text: "try again" }],
    })
    const resumed = await retrySession(idle.context, "ses_1")
    expect(resumed).toMatchObject({ ok: true, action: "resumed" })
    expect(idle.calls[0]?.input.text).toBe("try again")
  })

  test("auto-restart toggle is persisted and off by default", () => {
    const fake = fakeRecoveryContext()
    expect(autoRestartEnabled(fake.context)).toBe(false)
    const on = toggleAutoRestart(fake.context)
    expect(on.enabled).toBe(true)
    expect(on.message).toContain("confirmed stalls")
    expect(autoRestartEnabled(fake.context)).toBe(true)
    const off = toggleAutoRestart(fake.context)
    expect(off.enabled).toBe(false)
    expect(off.message).toBe("Auto-restart off")
    expect(autoRestartEnabled(fake.context)).toBe(false)
  })
})

describe("clock formatting", () => {
  test("formats the clock as zero-padded HH:MM:SS", () => {
    expect(formatClock(new Date(2026, 0, 2, 3, 4, 5))).toBe("03:04:05")
    expect(formatClock(new Date(2026, 11, 31, 23, 59, 58))).toBe("23:59:58")
  })
})
