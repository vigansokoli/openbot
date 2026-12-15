import { describe, expect, test } from "bun:test"
import { type HarnessProfile, NotFound, type TerminalSession, type TerminalTranscript } from "@openbot/contracts"
import { Cause, Effect, Exit, Layer, Option } from "effect"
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
      version: async () => undefined,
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
      version: async () => undefined,
    }
    const exit = await run(reader, [profile("work", WORK)], (s) => s.list)
    expect(Exit.isSuccess(exit) && exit.value.map((s) => s.id)).toEqual([ID_A])
  })
})

const transcriptOf = (id: string, lastModified: number, title = "copy"): TerminalTranscript => ({
  session: session(id, lastModified, title),
  items: [],
  earlierOmitted: 0,
})

const notFoundId = (exit: Exit.Exit<unknown, unknown>) => {
  if (!Exit.isFailure(exit)) return undefined
  const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause))
  return error instanceof NotFound ? error.id : undefined
}

describe("TerminalSessions.read", () => {
  test("finds the session in whichever account holds it", async () => {
    const transcript = transcriptOf(ID_C, 1)
    const reader: TerminalSessionReader = {
      list: async () => [],
      read: async (dir, id) => (dir === WORK && id === ID_C ? transcript : undefined),
      version: async (dir) => (dir === WORK ? "v1" : undefined),
    }
    const exit = await run(reader, [profile("work", WORK)], (s) => s.read(ID_C))
    expect(Exit.isSuccess(exit) && exit.value).toEqual(transcript)
  })

  for (const newerIn of [CANONICAL, WORK])
    test(`a session held by two accounts opens the newer copy, the one the list shows (newer in ${newerIn})`, async () => {
      const reader: TerminalSessionReader = {
        list: async () => [],
        read: async (dir) => (dir === newerIn ? transcriptOf(ID_B, 200, "newer") : transcriptOf(ID_B, 100, "older")),
        version: async () => "v1",
      }
      const exit = await run(reader, [profile("work", WORK)], (s) => s.read(ID_B))
      expect(Exit.isSuccess(exit) && exit.value.session.title).toBe("newer")
    })

  test("an account whose session file cannot be checked leaves the other copy readable", async () => {
    const reader: TerminalSessionReader = {
      list: async () => [],
      read: async () => transcriptOf(ID_B, 1),
      version: async (dir) => {
        if (dir === CANONICAL) throw new Error("permission denied")
        return "v1"
      },
    }
    const exit = await run(reader, [profile("work", WORK)], (s) => s.read(ID_B))
    expect(Exit.isSuccess(exit) && exit.value.session.id).toBe(ID_B)
  })

  test("an account that cannot be read leaves the other copy readable", async () => {
    const reader: TerminalSessionReader = {
      list: async () => [],
      read: async (dir) => {
        if (dir === CANONICAL) throw new Error("reader crashed")
        return transcriptOf(ID_B, 1)
      },
      version: async () => "v1",
    }
    const exit = await run(reader, [profile("work", WORK)], (s) => s.read(ID_B))
    expect(Exit.isSuccess(exit) && exit.value.session.id).toBe(ID_B)
  })

  test("an unchanged session file is not read again; a changed one is", async () => {
    let reads = 0
    let version = "v1"
    const reader: TerminalSessionReader = {
      list: async () => [],
      read: async () => {
        reads++
        return transcriptOf(ID_A, reads)
      },
      version: async (dir) => (dir === CANONICAL ? version : undefined),
    }
    const exit = await run(reader, [], (s) =>
      Effect.gen(function* () {
        yield* s.read(ID_A)
        const unchanged = yield* s.read(ID_A)
        version = "v2"
        const changed = yield* s.read(ID_A)
        return [unchanged.session.lastModified, changed.session.lastModified]
      }),
    )
    expect(Exit.isSuccess(exit) && exit.value).toEqual([1, 2])
    expect(reads).toBe(2)
  })

  test("a read where one account failed is not cached, so the next poll tries again", async () => {
    let canonicalReads = 0
    const reader: TerminalSessionReader = {
      list: async () => [],
      read: async (dir) => {
        if (dir === WORK) return transcriptOf(ID_B, 100, "older")
        canonicalReads++
        if (canonicalReads === 1) throw new Error("reader crashed")
        return transcriptOf(ID_B, 200, "newer")
      },
      version: async () => "v1",
    }
    const exit = await run(reader, [profile("work", WORK)], (s) =>
      Effect.gen(function* () {
        const first = yield* s.read(ID_B)
        const second = yield* s.read(ID_B)
        return [first.session.title, second.session.title]
      }),
    )
    expect(Exit.isSuccess(exit) && exit.value).toEqual(["older", "newer"])
  })

  test("when the newer copy goes away, the older copy is cached in its place", async () => {
    let reads = 0
    let workHolds = true
    const reader: TerminalSessionReader = {
      list: async () => [],
      read: async (dir) => {
        reads++
        return dir === WORK ? transcriptOf(ID_B, 200, "newer") : transcriptOf(ID_B, 100, "older")
      },
      version: async (dir) => (dir === WORK && !workHolds ? undefined : "v1"),
    }
    const exit = await run(reader, [profile("work", WORK)], (s) =>
      Effect.gen(function* () {
        const before = yield* s.read(ID_B)
        workHolds = false
        const after = yield* s.read(ID_B)
        const readsAfterSwitch = reads
        const again = yield* s.read(ID_B)
        return [before.session.title, after.session.title, again.session.title, reads - readsAfterSwitch]
      }),
    )
    expect(Exit.isSuccess(exit) && exit.value).toEqual(["newer", "older", "older", 0])
  })

  test("concurrent reads of one session share one read", async () => {
    let reads = 0
    const reader: TerminalSessionReader = {
      list: async () => [],
      read: async () => {
        reads++
        await new Promise((done) => setTimeout(done, 20))
        return transcriptOf(ID_A, 1)
      },
      version: async (dir) => (dir === CANONICAL ? "v1" : undefined),
    }
    const exit = await run(reader, [], (s) =>
      Effect.all([s.read(ID_A), s.read(ID_A), s.read(ID_A)], { concurrency: 3 }),
    )
    expect(Exit.isSuccess(exit)).toBe(true)
    expect(reads).toBe(1)
  })

  test("an unknown session is NotFound", async () => {
    const reader: TerminalSessionReader = {
      list: async () => [],
      read: async () => undefined,
      version: async () => undefined,
    }
    const exit = await run(reader, [], (s) => s.read(ID_A))
    expect(notFoundId(exit)).toBe(ID_A)
  })

  test("an id that is not a session id never reaches the reader", async () => {
    let calls = 0
    const reader: TerminalSessionReader = {
      list: async () => [],
      read: async () => {
        calls++
        return transcriptOf(ID_A, 1)
      },
      version: async () => {
        calls++
        return "v1"
      },
    }
    const exit = await run(reader, [], (s) => s.read("--help"))
    expect(notFoundId(exit)).toBe("--help")
    expect(calls).toBe(0)
  })
})
