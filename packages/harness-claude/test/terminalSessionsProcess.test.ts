import { afterAll, describe, expect, test } from "bun:test"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { makeDataDir } from "@openbot/core"
import { Effect } from "effect"
import { makeClaudeDriver } from "../src/Driver.ts"
import { tempDir } from "./support.ts"
import {
  claudeSessionIdsOpenInCli,
  claudeSessionOpenInCli,
  claudeSessionOpenInTerminal,
  claudeTerminalSessionModel,
  claudeTerminalSessionVersion,
  listClaudeTerminalSessions,
  readClaudeTerminalSession,
} from "../src/terminalSessionsProcess.ts"

const ID_A = "44444444-4444-4444-8444-444444444444"
const ID_B = "55555555-5555-4555-8555-555555555555"
const ID_C = "66666666-6666-4666-8666-666666666666"
const ID_D = "77777777-7777-4777-8777-777777777777"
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

  test("the model and effort come from the last real reply, not a synthetic one", async () => {
    const root = configDirWith(ID_A, "Fixture question")
    const reply = (model: string, effort?: string) =>
      JSON.stringify({
        type: "assistant",
        sessionId: ID_A,
        ...(effort ? { effort } : {}),
        message: { role: "assistant", model, content: [] },
      })
    writeFileSync(
      join(root, "projects", "-tmp-app", `${ID_A}.jsonl`),
      [reply("claude-sonnet-5-5", "low"), reply("claude-opus-5-5", "high"), reply("<synthetic>"), ""].join("\n"),
      { flag: "a" },
    )
    expect(await claudeTerminalSessionModel(root, ID_A)).toEqual({ model: "claude-opus-5-5", effort: "high" })
    expect(await claudeTerminalSessionModel(first, ID_A)).toEqual({})
  })

  test("a session that an SDK or a daemon started is not a terminal session", async () => {
    const started = (fields: Record<string, unknown>) => {
      const root = configDirWith(ID_A, "Fixture question")
      const file = join(root, "projects", "-tmp-app", `${ID_A}.jsonl`)
      const head = JSON.stringify({ type: "user", sessionId: ID_A, parentUuid: null, ...fields })
      writeFileSync(file, `${head}\n${readFileSync(file, "utf8")}`)
      return claudeTerminalSessionVersion(root, ID_A)
    }
    expect(await started({ entrypoint: "cli" })).toBeDefined()
    expect(await started({ entrypoint: "sdk-ts" })).toBeUndefined()
    expect(await started({ entrypoint: "sdk-cli" })).toBeUndefined()
    expect(await started({ sessionKind: "daemon-worker" })).toBeUndefined()
  })

  test("an SDK session whose first message hides the entrypoint from the head is still refused by its tail", async () => {
    const root = configDirWith(ID_A, "Fixture question")
    const file = join(root, "projects", "-tmp-app", `${ID_A}.jsonl`)
    const entry = (fields: Record<string, unknown>) => JSON.stringify({ sessionId: ID_A, parentUuid: null, ...fields })
    writeFileSync(
      file,
      [
        entry({ type: "user", message: { role: "user", content: "x".repeat(100_000) }, entrypoint: "sdk-ts" }),
        entry({ type: "assistant", message: { role: "assistant", content: [] }, entrypoint: "sdk-ts" }),
        "",
      ].join("\n"),
    )
    expect(await claudeTerminalSessionVersion(root, ID_A)).toBeUndefined()
  })

  test("the model comes from the end of a large file, without reading all of it", async () => {
    const root = configDirWith(ID_A, "Fixture question")
    const reply = (model: string) =>
      JSON.stringify({
        type: "assistant",
        sessionId: ID_A,
        effort: "high",
        message: { role: "assistant", model, content: [] },
      })
    const padding = JSON.stringify({
      type: "user",
      sessionId: ID_A,
      message: { role: "user", content: "y".repeat(1_200_000) },
    })
    const file = join(root, "projects", "-tmp-app", `${ID_A}.jsonl`)
    writeFileSync(file, [reply("claude-haiku-5-5"), padding, reply("claude-opus-5-5"), ""].join("\n"), { flag: "a" })
    expect(await claudeTerminalSessionModel(root, ID_A)).toEqual({ model: "claude-opus-5-5", effort: "high" })
    const onlyEarly = configDirWith(ID_B, "Fixture question")
    writeFileSync(
      join(onlyEarly, "projects", "-tmp-app", `${ID_B}.jsonl`),
      [reply("claude-haiku-5-5"), padding, ""].join("\n"),
      {
        flag: "a",
      },
    )
    expect(await claudeTerminalSessionModel(onlyEarly, ID_B)).toEqual({})
  })

  test("a reply that starts exactly where the last 1 MB starts is still found", async () => {
    const root = configDirWith(ID_A, "Fixture question")
    const reply = (model: string) =>
      JSON.stringify({ type: "assistant", sessionId: ID_A, message: { role: "assistant", model, content: [] } })
    const last = reply("claude-opus-5-5")
    const fill = (length: number) => {
      const shell = JSON.stringify({ type: "user", sessionId: ID_A, message: { role: "user", content: "" } })
      return shell.replace('"content":""', `"content":"${"z".repeat(length - shell.length)}"`)
    }
    const after = fill(1_048_576 - last.length - 2)
    writeFileSync(
      join(root, "projects", "-tmp-app", `${ID_A}.jsonl`),
      [reply("claude-haiku-5-5"), last, after, ""].join("\n"),
    )
    expect(`${last}\n${after}\n`.length).toBe(1_048_576)
    expect(await claudeTerminalSessionModel(root, ID_A)).toEqual({ model: "claude-opus-5-5" })
  })

  test("an empty file with the same id elsewhere does not make the session ambiguous", async () => {
    const root = configDirWith(ID_A, "Fixture question")
    mkdirSync(join(root, "projects", "-tmp-stray"))
    writeFileSync(join(root, "projects", "-tmp-stray", `${ID_A}.jsonl`), "")
    expect(await claudeTerminalSessionVersion(root, ID_A)).toBeDefined()
  })

  test("a session id held by two project folders of one account is not found", async () => {
    const root = configDirWith(ID_A, "Fixture question")
    const copy = join(root, "projects", "-tmp-elsewhere")
    mkdirSync(copy)
    writeFileSync(join(copy, `${ID_A}.jsonl`), readFileSync(join(root, "projects", "-tmp-app", `${ID_A}.jsonl`)))
    expect(await claudeTerminalSessionVersion(root, ID_A)).toBeUndefined()
  })
})

describe("a session open in a terminal", () => {
  const ownStart = () => {
    const stat = readFileSync(`/proc/${process.pid}/stat`, "utf8")
    return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19])
  }
  const withMarker = (marker: Record<string, unknown>): string => {
    const root = mkdtempSync(join(tmpdir(), "openbot-terminal-markers-"))
    roots.push(root)
    mkdirSync(join(root, "sessions"))
    writeFileSync(join(root, "sessions", `${String(marker.pid)}.json`), JSON.stringify(marker))
    return root
  }

  test.skipIf(!existsSync("/proc/self/stat"))("a live terminal process holding the session counts", async () => {
    const live = withMarker({ pid: process.pid, procStart: ownStart(), sessionId: ID_A, kind: "interactive" })
    expect(await claudeSessionOpenInTerminal(live, ID_A)).toBe(true)
    expect(await claudeSessionOpenInTerminal(live, ID_B)).toBe(false)
  })

  test.skipIf(!existsSync("/proc/self/stat"))(
    "only a Claude started from a command line counts as open in a CLI",
    async () => {
      const marker = (entrypoint?: string) =>
        withMarker({
          pid: process.pid,
          procStart: ownStart(),
          sessionId: ID_A,
          kind: "interactive",
          ...(entrypoint ? { entrypoint } : {}),
        })
      expect(await claudeSessionOpenInCli(marker("cli"), ID_A)).toBe(true)
      expect(await claudeSessionOpenInCli(marker(), ID_A)).toBe(true)
      expect(await claudeSessionOpenInCli(marker("sdk-ts"), ID_A)).toBe(false)
      expect(await claudeSessionOpenInTerminal(marker("sdk-ts"), ID_A)).toBe(true)
      expect(await claudeSessionOpenInCli(marker("cli"), ID_B)).toBe(false)
    },
  )

  test.skipIf(!existsSync("/proc/self/stat"))("a marker that is a link or too big is not read", async () => {
    const live = { pid: process.pid, procStart: ownStart(), sessionId: ID_A, kind: "interactive" }
    const big = withMarker({ ...live, padding: "x".repeat(70_000) })
    const linked = withMarker({ ...live, pid: 1 })
    const target = join(linked, "target.json")
    writeFileSync(target, JSON.stringify(live))
    symlinkSync(target, join(linked, "sessions", "link.json"))
    expect(await claudeSessionOpenInTerminal(big, ID_A)).toBe(false)
    expect(await claudeSessionOpenInTerminal(linked, ID_A)).toBe(false)
  })

  test("a Claude process that OpenBot started itself does not count, any other live one does", async () => {
    const held = (entrypoint: string) =>
      withMarker({ pid: process.pid, sessionId: ID_A, kind: "interactive", entrypoint })
    expect(await claudeSessionOpenInTerminal(held("sdk-ts"), ID_A, new Set([process.pid]))).toBe(false)
    expect(await claudeSessionOpenInTerminal(held("sdk-ts"), ID_A, new Set([process.pid + 1]))).toBe(true)
    expect(await claudeSessionOpenInTerminal(held("sdk-ts"), ID_A)).toBe(true)
    expect(await claudeSessionOpenInTerminal(held("cli"), ID_A, new Set([process.pid + 1]))).toBe(true)
  })

  test("a terminal holding the session counts beside OpenBot's own Claude on it", async () => {
    const other = Bun.spawn(["sleep", "30"])
    try {
      const both = withMarker({ pid: process.pid, sessionId: ID_A, entrypoint: "cli" })
      writeFileSync(
        join(both, "sessions", `${other.pid}.json`),
        JSON.stringify({ pid: other.pid, sessionId: ID_A, entrypoint: "sdk-ts" }),
      )
      expect(await claudeSessionOpenInTerminal(both, ID_A, new Set([process.pid]))).toBe(true)
      expect(await claudeSessionOpenInTerminal(both, ID_A, new Set([other.pid]))).toBe(true)
      expect(await claudeSessionOpenInTerminal(both, ID_A, new Set([process.pid, other.pid]))).toBe(false)
    } finally {
      other.kill()
    }
  })

  test("the sessions open in a CLI are those a live Claude started from a command line holds", async () => {
    const markers = withMarker({ pid: process.pid, sessionId: ID_A, entrypoint: "cli" })
    const write = (name: string, marker: Record<string, unknown>) =>
      writeFileSync(join(markers, "sessions", `${name}.json`), JSON.stringify(marker))
    write("bot", { pid: process.pid, sessionId: ID_B, entrypoint: "sdk-ts" })
    write("print", { pid: process.pid, sessionId: ID_B, entrypoint: "sdk-cli" })
    write("older-cli", { pid: process.pid, sessionId: ID_D })
    write("exited", { pid: 2 ** 22 + 1, procStart: 1, sessionId: ID_C, entrypoint: "cli" })
    write("text-pid", { pid: String(process.pid), sessionId: ID_C, entrypoint: "cli" })
    write("no-session", { pid: process.pid, entrypoint: "cli" })
    expect([...(await claudeSessionIdsOpenInCli(markers))].sort()).toEqual([ID_A, ID_D].sort())
    expect([...(await claudeSessionIdsOpenInCli(join(markers, "missing")))]).toEqual([])
  })

  test.skipIf(!existsSync("/proc/self/stat"))(
    "a marker whose process id now belongs to another process does not count",
    async () => {
      const reused = withMarker({ pid: process.pid, procStart: ownStart() - 1, sessionId: ID_A })
      expect(await claudeSessionOpenInTerminal(reused, ID_A)).toBe(false)
    },
  )

  test.skipIf(!existsSync("/proc/self/stat"))("the Claude driver looks in its own account's folder", async () => {
    const live = withMarker({ pid: process.pid, procStart: ownStart(), sessionId: ID_A, kind: "interactive" })
    const other = withMarker({ pid: 2 ** 22 + 1, procStart: 1, sessionId: ID_B })
    const openOn = (configDir: string) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const driver = yield* makeClaudeDriver(
            { env: { PATH: "/bin" }, home: "/home/u", profile: { id: "hpf_t", label: "Terminal", configDir } },
            { dataDir: makeDataDir(tempDir()) },
          )
          return yield* driver.sessionOpenInTerminal!(ID_A)
        }),
      )
    expect(await openOn(live)).toBe(true)
    expect(await openOn(other)).toBe(false)
  })

  test.skipIf(process.getuid?.() === 0)(
    "a markers folder that cannot be read is an error, not a closed terminal",
    async () => {
      const locked = withMarker({ pid: process.pid, procStart: 1, sessionId: ID_A })
      chmodSync(join(locked, "sessions"), 0o000)
      try {
        await expect(claudeSessionOpenInTerminal(locked, ID_A)).rejects.toThrow()
      } finally {
        chmodSync(join(locked, "sessions"), 0o755)
      }
    },
  )

  test("a marker left by a terminal that exited does not count", async () => {
    const stale = withMarker({ pid: 2 ** 22 + 1, procStart: 1, sessionId: ID_A })
    expect(await claudeSessionOpenInTerminal(stale, ID_A)).toBe(false)
    expect(await claudeSessionOpenInTerminal(join(stale, "missing"), ID_A)).toBe(false)
  })
})
