import { afterAll, describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  claudeTerminalSessionVersion,
  listClaudeTerminalSessions,
  readClaudeTerminalSession,
} from "../src/terminalSessionsProcess.ts"

const ID_A = "44444444-4444-4444-8444-444444444444"
const ID_B = "55555555-5555-4555-8555-555555555555"
const roots: string[] = []

const configDirWith = (sessionId: string, question: string): string => {
  const root = mkdtempSync(join(tmpdir(), "openbot-terminal-sessions-"))
  roots.push(root)
  const folder = join(root, "projects", "-tmp-app")
  mkdirSync(folder, { recursive: true })
  const line = (fields: Record<string, unknown>) =>
    JSON.stringify({ sessionId, cwd: "/tmp/app", gitBranch: "main", ...fields })
  writeFileSync(
    join(folder, `${sessionId}.jsonl`),
    [
      line({
        type: "user",
        uuid: "u1",
        parentUuid: null,
        timestamp: "2026-12-14T00:00:00Z",
        message: { role: "user", content: question },
      }),
      line({
        type: "assistant",
        uuid: "a1",
        parentUuid: "u1",
        timestamp: "2026-12-14T00:00:01Z",
        message: { role: "assistant", content: [{ type: "text", text: "Fixture answer" }] },
      }),
    ].join("\n") + "\n",
  )
  return root
}

const first = configDirWith(ID_A, "Fixture question")
const second = configDirWith(ID_B, "Other account")

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

describe("terminal sessions read through the SDK in a child process", () => {
  test("lists only the sessions of the config dir it is given", async () => {
    const sessions = await listClaudeTerminalSessions(first)
    expect(sessions.map((s) => [s.id, s.title, s.cwd])).toEqual([[ID_A, "Fixture question", "/tmp/app"]])
  })

  test("reads one session as transcript items", async () => {
    const transcript = await readClaudeTerminalSession(first, ID_A)
    expect(transcript?.session.id).toBe(ID_A)
    expect(transcript?.items.map((i) => [i.kind, i.text])).toEqual([
      ["user", "Fixture question"],
      ["assistant", "Fixture answer"],
    ])
    expect(transcript?.earlierOmitted).toBe(0)
  })

  test("a session held by another config dir is not found", async () => {
    expect(await readClaudeTerminalSession(first, ID_B)).toBeUndefined()
    expect(await readClaudeTerminalSession(second, ID_B)).toBeDefined()
  })

  test("a config dir without sessions has no version", async () => {
    expect(await claudeTerminalSessionVersion(join(first, "missing"), ID_A)).toBeUndefined()
  })

  const asRoot = process.getuid?.() === 0

  test.skipIf(asRoot)("a project folder that cannot be read does not hide a session in another folder", async () => {
    const mixed = configDirWith(ID_A, "Beside a locked folder")
    const locked = join(mixed, "projects", "-locked")
    mkdirSync(locked)
    chmodSync(locked, 0o000)
    try {
      expect(await claudeTerminalSessionVersion(mixed, ID_A)).toBeDefined()
      await expect(claudeTerminalSessionVersion(mixed, ID_B)).rejects.toThrow()
    } finally {
      chmodSync(locked, 0o755)
    }
  })

  test.skipIf(asRoot)("a config dir that cannot be read is an error, not a missing session", async () => {
    const locked = configDirWith(ID_A, "Locked")
    chmodSync(join(locked, "projects"), 0o000)
    try {
      await expect(claudeTerminalSessionVersion(locked, ID_A)).rejects.toThrow()
    } finally {
      chmodSync(join(locked, "projects"), 0o755)
    }
  })

  test("the version stays while the file is unchanged, and changes when it grows", async () => {
    const before = await claudeTerminalSessionVersion(first, ID_A)
    expect(before).toBeDefined()
    await readClaudeTerminalSession(first, ID_A)
    expect(await claudeTerminalSessionVersion(first, ID_A)).toBe(before)
    expect(await claudeTerminalSessionVersion(first, ID_B)).toBeUndefined()
    writeFileSync(join(first, "projects", "-tmp-app", `${ID_A}.jsonl`), "\n", { flag: "a" })
    expect(await claudeTerminalSessionVersion(first, ID_A)).not.toBe(before)
  })
})
