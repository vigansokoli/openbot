import { describe, expect, test } from "bun:test"
import { toTerminalItems, toTerminalSession } from "../src/terminalSessions.ts"

const at = "2026-12-14T00:10:00.000Z"
const user = (uuid: string, content: unknown, extra: Record<string, unknown> = {}) => ({
  type: "user",
  uuid,
  timestamp: at,
  message: { role: "user", content },
  ...extra,
})
const assistant = (uuid: string, content: unknown, extra: Record<string, unknown> = {}) => ({
  type: "assistant",
  uuid,
  timestamp: at,
  message: { role: "assistant", content },
  ...extra,
})

describe("toTerminalSession", () => {
  test("prefers the custom title, keeps folder and branch", () => {
    expect(
      toTerminalSession({
        sessionId: "s1",
        customTitle: "Garmin wake-up",
        summary: "summary",
        firstPrompt: "hello",
        lastModified: 5,
        createdAt: 1,
        cwd: "/home/maya",
        gitBranch: "main",
      }),
    ).toEqual({
      id: "s1",
      title: "Garmin wake-up",
      cwd: "/home/maya",
      gitBranch: "main",
      lastModified: 5,
      createdAt: 1,
    })
  })

  test("falls back to the summary, then the first prompt", () => {
    expect(toTerminalSession({ sessionId: "s1", summary: "Fix tests", lastModified: 5 })?.title).toBe("Fix tests")
    expect(toTerminalSession({ sessionId: "s1", firstPrompt: "why?", lastModified: 5 })?.title).toBe("why?")
    expect(toTerminalSession({ sessionId: "s1", lastModified: 5 })?.title).toBe("Untitled session")
  })

  test("a session without an id or a time is dropped", () => {
    expect(toTerminalSession({ lastModified: 5 })).toBeUndefined()
    expect(toTerminalSession({ sessionId: "s1" })).toBeUndefined()
    expect(toTerminalSession(null)).toBeUndefined()
  })
})

describe("toTerminalItems", () => {
  test("owner text, assistant text and tool calls, in order", () => {
    const items = toTerminalItems([
      user("u1", "Check the Garmin sync"),
      assistant("a1", [
        { type: "thinking", thinking: "hidden" },
        { type: "text", text: "Checking now." },
        { type: "tool_use", name: "Bash", input: { command: "ls\nmore", description: "List files" } },
      ]),
      user("u2", [{ type: "tool_result", tool_use_id: "t1", content: "output" }]),
    ])
    expect(items).toEqual([
      { key: "u1:0", kind: "user", text: "Check the Garmin sync", at: Date.parse(at) },
      { key: "a1:1", kind: "assistant", text: "Checking now.", at: Date.parse(at) },
      { key: "a1:2", kind: "tool", text: "List files", toolName: "Bash", at: Date.parse(at) },
    ])
  })

  test("a tool call without a description shows the first line of its command", () => {
    const [item] = toTerminalItems([
      assistant("a1", [{ type: "tool_use", name: "Bash", input: { command: "ls\nrm x" } }]),
    ])
    expect(item?.text).toBe("ls")
  })

  test("system reminders are removed and harness-only turns are left out", () => {
    const items = toTerminalItems([
      user("u1", "<system-reminder>internal</system-reminder>\nReal question"),
      user("u2", "<system-reminder>only this</system-reminder>"),
      user("u3", "<task-notification>done</task-notification>"),
    ])
    expect(items.map((i) => i.text)).toEqual(["Real question"])
  })

  test("subagent messages stay out of the main transcript", () => {
    const items = toTerminalItems([
      assistant("a1", [{ type: "text", text: "inside a subagent" }], { parent_tool_use_id: "t1" }),
    ])
    expect(items).toEqual([])
  })

  test("long text is cut", () => {
    const [item] = toTerminalItems([user("u1", "x".repeat(9_000))])
    expect(item?.text.length).toBe(8_001)
    expect(item?.text.endsWith("…")).toBe(true)
  })
})
