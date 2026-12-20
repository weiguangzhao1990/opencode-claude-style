/**
 * Shared on-disk task list.
 *
 * The TUI and the server are separate processes, and tools invoked through
 * Code Mode are recorded as `execute` parts rather than as `todowrite` parts.
 * Scanning the transcript is therefore not enough. The server part writes the
 * latest list here, and the sidebar reads it. The file is small, per session,
 * and safe to delete at any time.
 */

import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export const TASK_STATUSES = ["pending", "in_progress", "completed", "cancelled"] as const

export type TaskStatus = (typeof TASK_STATUSES)[number]

export type StoredTask = {
  readonly content: string
  readonly status: TaskStatus
  readonly activeForm?: string
}

export type StoredTaskList = {
  readonly version: 1
  readonly sessionID: string
  readonly updatedAt: number
  readonly todos: StoredTask[]
}

/** OpenCode's per-plugin data directory. Tests can override it. */
export function claudeStyleDataDir(): string {
  const override = process.env.CLAUDE_STYLE_DATA_DIR?.trim()
  if (override) return override
  const data = process.env.XDG_DATA_HOME?.trim() || join(homedir(), ".local", "share")
  return join(data, "opencode", "claude-style-ui")
}

/** Directory holding one JSON file per session. Tests can override it. */
export function taskStoreDir(): string {
  const override = process.env.CLAUDE_STYLE_TASK_DIR?.trim()
  if (override) return override
  return join(claudeStyleDataDir(), "tasks")
}

export function taskStorePath(sessionID: string): string {
  const safe = sessionID.replace(/[^A-Za-z0-9._-]/g, "_")
  return join(taskStoreDir(), `${safe}.json`)
}

/**
 * Cheap filesystem fingerprint for a stored task list, so the sidebar's 1 s
 * watcher can skip reading and parsing unchanged files.
 */
export function taskStoreStamp(sessionID: string): string {
  try {
    const stat = statSync(taskStorePath(sessionID))
    return `${stat.mtimeMs}:${stat.size}`
  } catch {
    return ""
  }
}

export function writeTaskList(sessionID: string, todos: readonly StoredTask[]): void {
  const dir = taskStoreDir()
  mkdirSync(dir, { recursive: true })

  // Keep `updatedAt` strictly increasing per session even when two writes land
  // in the same millisecond, so readers watching the timestamp never miss one.
  const previous = readTaskList(sessionID)
  const updatedAt = Math.max(Date.now(), (previous?.updatedAt ?? 0) + 1)
  const payload: StoredTaskList = {
    version: 1,
    sessionID,
    updatedAt,
    todos: todos.map((todo) => ({
      content: todo.content,
      status: todo.status,
      ...(todo.activeForm ? { activeForm: todo.activeForm } : {}),
    })),
  }
  const body = `${JSON.stringify(payload, null, 2)}\n`
  const target = taskStorePath(sessionID)
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`

  writeFileSync(temp, body, "utf8")
  try {
    renameSync(temp, target)
  } catch {
    // Windows can refuse a rename over an existing file; a direct write is
    // still better than losing the task list.
    writeFileSync(target, body, "utf8")
    try {
      unlinkSync(temp)
    } catch {
      // The temp file is harmless.
    }
  }
}

export function readTaskList(sessionID: string): StoredTaskList | undefined {
  let raw: string
  try {
    raw = readFileSync(taskStorePath(sessionID), "utf8")
  } catch {
    return undefined
  }

  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (!isRecord(value) || !Array.isArray(value.todos)) return undefined

  const todos = value.todos.flatMap((item) => {
    if (!isRecord(item)) return []
    const content = typeof item.content === "string" ? item.content.trim() : ""
    if (!content) return []
    const status = isTaskStatus(item.status) ? item.status : "pending"
    const activeForm =
      typeof item.activeForm === "string" && item.activeForm.trim().length > 0
        ? item.activeForm.trim()
        : undefined
    return [{ content, status, ...(activeForm ? { activeForm } : {}) }]
  })

  return {
    version: 1,
    sessionID,
    updatedAt: typeof value.updatedAt === "number" ? value.updatedAt : 0,
    todos,
  }
}

function isTaskStatus(value: unknown): value is TaskStatus {
  return TASK_STATUSES.includes(value as TaskStatus)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
