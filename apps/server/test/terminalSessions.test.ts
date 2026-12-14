import { describe, expect, test } from "bun:test"
import type { HarnessProfile, TerminalSession, TerminalTranscript } from "@openbot/contracts"
import { Effect, Exit, Layer } from "effect"
import { HarnessProfiles } from "../src/profiles.ts"
import {
  type TerminalSessionReader,
  TerminalSessions,
  TerminalSessionsLayer,
  type TerminalSessionsShape,
} from "../src/terminalSessions.ts"

const HOME = "/home/maya"
const CANONICAL = `${HOME}/.claude`
const WORK = "/srv/claude-work"
const ID_A = "11111111-1111-4111-8111-111111111111"
const ID_B = "22222222-2222-4222-8222-222222222222"
const ID_C = "33333333-3333-4333-8333-333333333333"

const session = (id: string, lastModified: number, title = id.slice(0, 4)): TerminalSession => ({
  id,
  title,
  lastModified,
})

const profile = (id: string, configDir: string): HarnessProfile => ({
  id,
  kind: "claude",
  label: id,
  configDir,
  createdAt: 0,
})

const unused = () => Effect.die(new Error("not used in this test"))

const profilesLayer = (profiles: ReadonlyArray<HarnessProfile>) =>
  Layer.succeed(HarnessProfiles, {
    list: () => Effect.succeed(profiles),
    add: unused,
    remove: unused,
    discover: unused,
    status: unused,
  })

const run = <A, E>(
  reader: TerminalSessionReader,
  profiles: ReadonlyArray<HarnessProfile>,
  use: (service: TerminalSessionsShape) => Effect.Effect<A, E>,
) =>
  Effect.runPromiseExit(
    Effect.gen(function* () {
      return yield* use(yield* TerminalSessions)
    }).pipe(Effect.provide(TerminalSessionsLayer({ reader, home: HOME }).pipe(Layer.provide(profilesLayer(profiles))))),
  )

describe("TerminalSessions.list", () => {
  test("reads ~/.claude and every Claude account once, newest first, one row per session", async () => {
    const asked: string[] = []
    const reader: TerminalSessionReader = {
      list: async (dir) => {
        asked.push(dir)
        if (dir === CANONICAL) return [session(ID_A, 100), session(ID_B, 300)]
        return [session(ID_B, 200, "older copy"), session(ID_C, 250)]
      },
      read: async () => undefined,
    }
    const exit = await run(reader, [profile("default", CANONICAL), profile("work", `${WORK}/`)], (s) => s.list)
    expect(Exit.isSuccess(exit)).toBe(true)
    if (!Exit.isSuccess(exit)) return
    expect(exit.value.map((s) => s.id)).toEqual([ID_B, ID_C, ID_A])
    expect(exit.value[0]!.title).toBe(ID_B.slice(0, 4))
    expect(asked.sort()).toEqual([WORK, CANONICAL].sort())
  })

  test("an account that cannot be read leaves the others listed", async () => {
    const reader: TerminalSessionReader = {
      list: async (dir) => {
        if (dir === WORK) throw new Error("reader crashed")
        return [session(ID_A, 100)]
      },
      read: async () => undefined,
    }
    const exit = await run(reader, [profile("work", WORK)], (s) => s.list)
    expect(Exit.isSuccess(exit) && exit.value.map((s) => s.id)).toEqual([ID_A])
  })
})

describe("TerminalSessions.read", () => {
  const transcript: TerminalTranscript = { session: session(ID_C, 1), items: [], earlierOmitted: 0 }

  test("finds the session in whichever account holds it", async () => {
    const reader: TerminalSessionReader = {
      list: async () => [],
      read: async (dir, id) => (dir === WORK && id === ID_C ? transcript : undefined),
    }
    const exit = await run(reader, [profile("work", WORK)], (s) => s.read(ID_C))
    expect(Exit.isSuccess(exit) && exit.value).toEqual(transcript)
  })

  test("an unknown session is NotFound", async () => {
    const reader: TerminalSessionReader = { list: async () => [], read: async () => undefined }
    const exit = await run(reader, [], (s) => s.read(ID_A))
    expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain("NotFound")
  })

  test("an id that is not a session id never reaches the reader", async () => {
    let reads = 0
    const reader: TerminalSessionReader = {
      list: async () => [],
      read: async () => {
        reads++
        return transcript
      },
    }
    const exit = await run(reader, [], (s) => s.read("--help"))
    expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain("NotFound")
    expect(reads).toBe(0)
  })
})
