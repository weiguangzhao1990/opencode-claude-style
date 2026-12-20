/**
 * claude-style-ui server part
 *
 * OpenCode V2 has no built-in todo tool, so the sidebar cannot show tasks on
 * its own. This registers a small `todowrite` tool that mirrors the shape the
 * sidebar understands, and saves the latest list per session. The saved copy
 * matters in Code Mode, where the transcript records the call as `execute`.
 */

import { Plugin } from "@opencode/plugin"

import { TASK_STATUSES, writeTaskList } from "./task-store.ts"
import type { StoredTask, TaskStatus } from "./task-store.ts"

type TodoStatus = TaskStatus
type TodoItem = StoredTask

// Model-facing text is intentionally terse: the tool schema, description and
// workflow instruction ride along with every request, so every word here is a
// recurring token cost. The property names and status enum carry the shape;
// the workflow instruction below carries the usage rules.
const TODO_SCHEMA = {
  type: "object",
  properties: {
    todos: {
      type: "array",
      items: {
        type: "object",
        properties: {
          content: { type: "string" },
          status: { type: "string", enum: TASK_STATUSES },
          activeForm: { type: "string" },
        },
        required: ["content", "status"],
      },
    },
  },
  required: ["todos"],
} as const

const TASK_INSTRUCTION_SOURCE = "claude-style-ui.tasks"
const TASK_INSTRUCTION_MARKER = "Claude Style tasks: "
// One call per transition (finished -> completed, next -> in_progress) instead
// of two calls per task. Every call's full list stays in the transcript and is
// re-sent with each later request, so fewer calls save far more than wording.
const TASK_WORKFLOW_RULES =
  ". Send the complete list every call: exactly one task in_progress, the only one with a present-continuous " +
  "activeForm. Make one call per transition (finished task completed, next in_progress) and one when the last task finishes."
const TASK_WORKFLOW_DIRECT =
  "Claude Style tasks: for multi-step work, publish 3-8 short tasks with the todowrite tool before starting" +
  TASK_WORKFLOW_RULES
const TASK_WORKFLOW_CODE_MODE =
  "Claude Style tasks: for multi-step work, publish 3-8 short tasks with todowrite before starting " +
  "(Code Mode: return await tools.todowrite({ todos }))" +
  TASK_WORKFLOW_RULES

export default Plugin.define({
  id: "claude-style-ui",
  async setup(ctx) {
    // Every host-facing registration is best-effort: a future OpenCode update
    // changing a plugin API must never take down the server process.
    try {
      if (typeof ctx?.tool?.transform === "function") {
        await ctx.tool.transform((editor) => {
          try {
            if (typeof editor?.add !== "function") return
            editor.add({
              name: "todowrite",
              description:
                "Update the sidebar task list shown live; send the complete list every call.",
              input: TODO_SCHEMA,
              execute: async (input, context) => {
                try {
                  const todos = readTodos(input)

                  // Persist even when Code Mode records the call as `execute`
                  // instead of `todowrite`; the sidebar reads this file directly.
                  try {
                    if (context?.sessionID) writeTaskList(context.sessionID, todos)
                  } catch (error) {
                    console.error("[claude-style-ui] could not save the task list:", error)
                  }

                  // Compact confirmation: the full counts live in the sidebar,
                  // and repeating them in the tool result costs tokens on every
                  // call the agent makes.
                  if (todos.length === 0) {
                    return { content: "Cleared." }
                  }
                  return {
                    content: `Saved ${todos.length} task${todos.length === 1 ? "" : "s"}.`,
                  }
                } catch (error) {
                  return {
                    content: `Could not update the task list: ${error instanceof Error ? error.message : String(error)}`,
                  }
                }
              },
            })
          } catch (error) {
            console.error("[claude-style-ui] could not register todowrite:", error)
          }
        })
      }
    } catch (error) {
      console.error("[claude-style-ui] tool API unavailable:", error)
    }

    // Tell agents when and how to drive the panel: plan first, then update the
    // list once per task transition (finished -> completed, next -> in_progress).
    try {
      if (typeof ctx?.session?.hook === "function") {
        await ctx.session.hook("context", (input) => {
          try {
            const system = input?.system
            if (!Array.isArray(system)) return
            // Skip requests where the task tool cannot be called (tools hidden
            // or filtered out): the instruction would only waste tokens.
            const access = taskToolAccess(input)
            if (access === "unavailable") return
            const present = system.some(
              (part) =>
                part?.metadata?.source === TASK_INSTRUCTION_SOURCE ||
                (typeof part?.text === "string" && part.text.includes(TASK_INSTRUCTION_MARKER)),
            )
            if (present) return
            // The Code Mode calling hint only earns its tokens where it applies.
            system.push({
              type: "text",
              text: access === "direct" ? TASK_WORKFLOW_DIRECT : TASK_WORKFLOW_CODE_MODE,
              metadata: { source: TASK_INSTRUCTION_SOURCE },
            })
          } catch {
            // A context hook must never throw into the host's request pipeline.
          }
        })
      }
    } catch (error) {
      console.error("[claude-style-ui] could not install the task workflow hook:", error)
    }
  },
})

function readTodos(input: unknown): TodoItem[] {
  if (!isRecord(input) || !Array.isArray(input.todos)) return []

  return input.todos.flatMap((value) => {
    if (!isRecord(value)) return []
    const content = typeof value.content === "string" ? value.content.trim() : ""
    if (!content) return []

    const status = TASK_STATUSES.includes(value.status as TodoStatus)
      ? (value.status as TodoStatus)
      : "pending"
    const activeForm =
      typeof value.activeForm === "string" && value.activeForm.trim().length > 0
        ? value.activeForm.trim()
        : undefined

    return [{ content, status, ...(activeForm ? { activeForm } : {}) }]
  })
}

/**
 * How this request can reach `todowrite`: directly, through Code Mode's
 * `execute` wrapper, or unknown (a host that does not populate `tools`, where
 * the Code Mode wording is the safe default). Only a populated tool map that
 * clearly lacks every route lets us skip the instruction and save its tokens.
 */
type TaskToolAccess = "unavailable" | "direct" | "code"

function taskToolAccess(input: unknown): TaskToolAccess {
  if (!isRecord(input)) return "code"
  const tools = input.tools
  if (!isRecord(tools)) return "code"
  const names = Object.keys(tools)
  if (names.length === 0) return "code"
  const lower = names.map((name) => name.toLowerCase())
  const direct = lower.some((name) => name.includes("todowrite"))
  const code = lower.some(
    (name) => name === "execute" || name.endsWith(".execute") || name.includes("code"),
  )
  if (direct && !code) return "direct"
  if (direct || code) return "code"
  return "unavailable"
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
