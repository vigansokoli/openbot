import { describe, expect, test } from "bun:test"
import {
  type Bot,
  type BotCreateInput,
  type HarnessProfile,
  InvalidInput,
  type OwnerProfileId,
  NotFound,
  Conflict,
  type HerdrTabs,
  type TerminalSession,
  type TerminalTranscript,
} from "@openbot/contracts"
import { BotRepo, BotService, CurrentProfile, DataDir, ProcessLedger, RepoError } from "@openbot/core"
import type { TerminalSessionModel } from "@openbot/harness-claude"
import { Cause, Effect, Exit, Layer, Option } from "effect"
import { Herdr, type HerdrOpenInput } from "../src/herdr.ts"
import { HarnessProfiles } from "../src/profiles.ts"
import {
  continueTerminalSession,
  openTerminalSessionInHerdr,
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

const ledgerListing = (list: ProcessLedger["Service"]["list"]) =>
  Layer.succeed(ProcessLedger, { list, record: unused, remove: unused, clear: unused() })

const ledgerOf = (pids: ReadonlyArray<number>) =>
  ledgerListing(Effect.succeed(pids.map((pid) => ({ pid, pgid: pid, kind: "claude", startedAt: 0 }))))

const sessionsDeps = (profiles: ReadonlyArray<HarnessProfile>, ledger = ledgerOf([])) =>
  Layer.merge(profilesLayer(profiles), ledger)

const run = <A, E>(
  reader: TerminalSessionReader,
  profiles: ReadonlyArray<HarnessProfile>,
  use: (service: TerminalSessionsShape) => Effect.Effect<A, E>,
  ledger = ledgerOf([]),
) =>
  Effect.runPromiseExit(
    Effect.gen(function* () {
      return yield* use(yield* TerminalSessions)
    }).pipe(
      Effect.provide(TerminalSessionsLayer({ reader, home: HOME }).pipe(Layer.provide(sessionsDeps(profiles, ledger)))),
    ),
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
      model: async () => ({}),
      openInTerminal: async () => false,
      openInCli: async () => false,
      openSessions: async () => new Set(),
      isFolder: async () => true,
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
      model: async () => ({}),
      openInTerminal: async () => false,
      openInCli: async () => false,
      openSessions: async () => new Set(),
      isFolder: async () => true,
      version: async () => undefined,
    }
    const exit = await run(reader, [profile("work", WORK)], (s) => s.list)
    expect(Exit.isSuccess(exit) && exit.value.map((s) => s.id)).toEqual([ID_A])
  })

  const markingReader = (open: Record<string, ReadonlyArray<string>>, asked: Array<unknown> = []) =>
    ({
      list: async (dir) => (dir === CANONICAL ? [session(ID_A, 300), session(ID_B, 200)] : [session(ID_C, 100)]),
      read: async () => undefined,
      model: async () => ({}),
      openInTerminal: async () => false,
      openInCli: async () => false,
      openSessions: async (dir, ownPids) => {
        asked.push([dir, [...ownPids]])
        if (open[dir] === undefined) throw new Error("markers folder locked")
        return new Set(open[dir])
      },
      isFolder: async () => true,
      version: async () => undefined,
    }) satisfies TerminalSessionReader

  const openOf = (exit: Exit.Exit<ReadonlyArray<TerminalSession>, unknown>) =>
    Exit.isSuccess(exit) ? exit.value.map((s) => [s.id, s.openInTerminal === true]) : undefined

  test("marks every session a live Claude holds in any account, without OpenBot's own Claude processes", async () => {
    const asked: Array<unknown> = []
    const exit = await run(
      markingReader({ [CANONICAL]: [ID_B], [WORK]: [ID_C, ID_A] }, asked),
      [profile("work", WORK)],
      (s) => s.list,
      ledgerOf([41, 42]),
    )
    expect(openOf(exit)).toEqual([
      [ID_A, true],
      [ID_B, true],
      [ID_C, true],
    ])
    expect(asked).toContainEqual([CANONICAL, [41, 42]])
    expect(asked).toContainEqual([WORK, [41, 42]])
    const unmarked = await run(
      markingReader({ [CANONICAL]: [], [WORK]: [ID_C] }),
      [profile("work", WORK)],
      (s) => s.list,
    )
    expect(openOf(unmarked)).toEqual([
      [ID_A, false],
      [ID_B, false],
      [ID_C, true],
    ])
    expect(Exit.isSuccess(unmarked) && "openInTerminal" in unmarked.value[0]!).toBe(false)
  })

  test("a markers folder that cannot be read leaves the list and the other account's marks", async () => {
    const exit = await run(markingReader({ [WORK]: [ID_C] }), [profile("work", WORK)], (s) => s.list)
    expect(openOf(exit)).toEqual([
      [ID_A, false],
      [ID_B, false],
      [ID_C, true],
    ])
  })

  test("without OpenBot's own Claude processes the list marks nothing, so a linked bot never shows as a terminal", async () => {
    const asked: Array<unknown> = []
    const brokenLedger = ledgerListing(
      Effect.fail(new RepoError({ op: "ProcessLedger.list", message: "database is locked" })),
    )
    const exit = await run(
      markingReader({ [CANONICAL]: [ID_A], [WORK]: [ID_C] }, asked),
      [profile("work", WORK)],
      (s) => s.list,
      brokenLedger,
    )
    expect(openOf(exit)).toEqual([
      [ID_A, false],
      [ID_B, false],
      [ID_C, false],
    ])
    expect(asked).toEqual([])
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
      model: async () => ({}),
      openInTerminal: async () => false,
      openInCli: async () => false,
      openSessions: async () => new Set(),
      isFolder: async () => true,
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
        model: async () => ({}),
        openInTerminal: async () => false,
        openInCli: async () => false,
        openSessions: async () => new Set(),
        isFolder: async () => true,
        version: async () => "v1",
      }
      const exit = await run(reader, [profile("work", WORK)], (s) => s.read(ID_B))
      expect(Exit.isSuccess(exit) && exit.value.session.title).toBe("newer")
    })

  test("an account whose session file cannot be checked leaves the other copy readable", async () => {
    const reader: TerminalSessionReader = {
      list: async () => [],
      read: async () => transcriptOf(ID_B, 1),
      model: async () => ({}),
      openInTerminal: async () => false,
      openInCli: async () => false,
      openSessions: async () => new Set(),
      isFolder: async () => true,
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
      model: async () => ({}),
      openInTerminal: async () => false,
      openInCli: async () => false,
      openSessions: async () => new Set(),
      isFolder: async () => true,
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
      model: async () => ({}),
      openInTerminal: async () => false,
      openInCli: async () => false,
      openSessions: async () => new Set(),
      isFolder: async () => true,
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
      model: async () => ({}),
      openInTerminal: async () => false,
      openInCli: async () => false,
      openSessions: async () => new Set(),
      isFolder: async () => true,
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
      model: async () => ({}),
      openInTerminal: async () => false,
      openInCli: async () => false,
      openSessions: async () => new Set(),
      isFolder: async () => true,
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
      model: async () => ({}),
      openInTerminal: async () => false,
      openInCli: async () => false,
      openSessions: async () => new Set(),
      isFolder: async () => true,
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
      model: async () => ({}),
      openInTerminal: async () => false,
      openInCli: async () => false,
      openSessions: async () => new Set(),
      isFolder: async () => true,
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
      model: async () => ({}),
      openInTerminal: async () => false,
      openInCli: async () => false,
      openSessions: async () => new Set(),
      isFolder: async () => true,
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

const herdrCalls: Array<string | HerdrOpenInput> = []
let herdrTabs: HerdrTabs = { running: false, tabs: [] }
const herdrLayer = Layer.succeed(Herdr, {
  tabs: Effect.sync(() => herdrTabs),
  closeSession: (sessionId) => Effect.sync(() => void herdrCalls.push(`close ${sessionId}`)),
  openSession: (input) => Effect.sync(() => void herdrCalls.push(input)),
})

describe("continuing a terminal session in OpenBot", () => {
  const created: Array<{ readonly input: BotCreateInput; readonly options: unknown }> = []
  let existing: ReadonlyArray<Bot> = []
  let nameTaken = false
  const botsLayer = Layer.succeed(BotService, {
    list: Effect.sync(() => existing),
    create: (input: BotCreateInput, options: unknown) =>
      nameTaken
        ? Effect.fail(new Conflict({ reason: `A bot named ${input.name} already exists.` }))
        : Effect.sync(() => {
            created.push({ input, options })
            return { id: "bot_1" } as unknown as Bot
          }),
  } as unknown as BotService["Service"])
  const everyProfileBots = Layer.succeed(BotRepo, {
    list: Effect.sync(() => existing),
  } as unknown as BotRepo["Service"])

  test("the bot gets the model and effort of the session's last reply", async () => {
    created.length = 0
    const exit = await continueWith(
      readerHolding("/home/maya/src/app", "Fix the flaky upload test", WORK, {
        model: "claude-opus-5-5",
        effort: "high",
      }),
      [profile("work", `${WORK}/`)],
    )
    expect(Exit.isSuccess(exit)).toBe(true)
    expect(created[0]?.input.harness).toEqual({
      kind: "claude",
      profileId: "work",
      model: "claude-opus-5-5",
      effort: "high",
    })
  })

  const readerHolding = (
    cwd: string | undefined,
    title = "Fix the flaky upload test",
    holder = WORK,
    lastReply: TerminalSessionModel = {},
  ): TerminalSessionReader => ({
    list: async () => [],
    read: async (_dir, id) => ({
      session: { ...session(id, 1, title), ...(cwd === undefined ? {} : { cwd }) },
      items: [],
      earlierOmitted: 0,
    }),
    version: async (dir) => (dir === holder ? "v1" : undefined),
    model: async () => lastReply,
    openInTerminal: async () => false,
    openInCli: async () => false,
    openSessions: async () => new Set(),
    isFolder: async () => true,
  })

  const continueWith = (
    reader: TerminalSessionReader,
    profiles: ReadonlyArray<HarnessProfile>,
    options?: { readonly closeHerdrTab?: boolean },
  ) =>
    Effect.runPromiseExit(
      continueTerminalSession(ID_A, options).pipe(
        Effect.provide(
          Layer.mergeAll(
            TerminalSessionsLayer({ reader, home: HOME }).pipe(Layer.provide(sessionsDeps(profiles))),
            profilesLayer(profiles),
            botsLayer,
            everyProfileBots,
            herdrLayer,
          ),
        ),
        Effect.provideService(CurrentProfile, { id: "owner" as OwnerProfileId }),
        Effect.provideService(DataDir, { root: "/home/maya/.local/share/openbot" } as DataDir["Service"]),
      ),
    )

  test("refuses a session that ran inside OpenBot's data folder, because a bot started it", async () => {
    created.length = 0
    const exit = await continueWith(readerHolding("/home/maya/.local/share/openbot/bots/bot_b/workspace"), [
      profile("work", `${WORK}/`),
    ])
    expect(Exit.isFailure(exit) && String(Cause.squash(exit.cause))).toContain("OpenBot's data folder")
    expect(created).toEqual([])
  })

  test("creates a quiet bot on the account that holds the session, linked to its id and folder", async () => {
    created.length = 0
    const exit = await continueWith(readerHolding("/home/maya/src/app"), [profile("work", `${WORK}/`)])
    expect(Exit.isSuccess(exit)).toBe(true)
    expect(created).toEqual([
      {
        input: {
          name: "Fix the flaky upload test",
          harness: { kind: "claude", profileId: "work" },
          clientNonce: `terminal-session-${ID_A}`,
        },
        options: { introduce: false, terminalSession: { sessionId: ID_A, cwd: "/home/maya/src/app" } },
      },
    ])
  })

  test("a session on an account OpenBot does not have asks for that account first", async () => {
    created.length = 0
    const exit = await continueWith(readerHolding("/home/maya/src/app", "Fix it", CANONICAL), [
      profile("default", `${HOME}/.config/openbot/claude`),
    ])
    const error = Exit.isFailure(exit) ? Option.getOrUndefined(Cause.findErrorOption(exit.cause)) : undefined
    expect(error).toBeInstanceOf(InvalidInput)
    expect((error as InvalidInput).message).toContain(CANONICAL)
    expect(created).toEqual([])
  })

  test("a session that already has a bot opens that bot", async () => {
    created.length = 0
    const mine = {
      id: "bot_linked",
      ownerProfileId: "owner",
      terminalSession: { sessionId: ID_A, cwd: "/home/maya/src/app" },
    } as unknown as Bot
    existing = [{ id: "bot_other" } as unknown as Bot, mine]
    const exit = await continueWith(readerHolding("/home/maya/src/app"), [profile("work", WORK)])
    existing = []
    expect(Exit.isSuccess(exit) ? exit.value : undefined).toBe(mine)
    expect(created).toEqual([])
  })

  test("two Continue clicks at once on one session create one bot", async () => {
    created.length = 0
    const slowReader: TerminalSessionReader = {
      ...readerHolding("/home/maya/src/app"),
      read: async (dir, id) => {
        await new Promise((done) => setTimeout(done, 20))
        return readerHolding("/home/maya/src/app").read(dir, id)
      },
    }
    const linkingBots = Layer.succeed(BotService, {
      list: Effect.sync(() => existing),
      create: (input: BotCreateInput, options: { readonly terminalSession: unknown }) =>
        Effect.sync(() => {
          created.push({ input, options })
          const bot = { id: `bot_${created.length}`, ownerProfileId: "owner", ...options } as unknown as Bot
          existing = [...existing, bot]
          return bot
        }),
    } as unknown as BotService["Service"])
    const profiles = [profile("work", WORK)]
    const exit = await Effect.runPromiseExit(
      Effect.all([continueTerminalSession(ID_A), continueTerminalSession(ID_A)], { concurrency: "unbounded" }).pipe(
        Effect.provide(
          Layer.mergeAll(
            TerminalSessionsLayer({ reader: slowReader, home: HOME }).pipe(Layer.provide(sessionsDeps(profiles))),
            profilesLayer(profiles),
            linkingBots,
            everyProfileBots,
            herdrLayer,
          ),
        ),
        Effect.provideService(CurrentProfile, { id: "owner" as OwnerProfileId }),
        Effect.provideService(DataDir, { root: "/home/maya/.local/share/openbot" } as DataDir["Service"]),
      ),
    )
    existing = []
    expect(created).toHaveLength(1)
    expect(Exit.isSuccess(exit) ? exit.value.map((bot) => String(bot.id)) : []).toEqual(["bot_1", "bot_1"])
  })

  test("a session that a bot in another OpenBot profile continues is refused, so two bots never share it", async () => {
    created.length = 0
    existing = [
      {
        id: "bot_elsewhere",
        ownerProfileId: "other",
        terminalSession: { sessionId: ID_A, cwd: "/home/maya/src/app" },
      } as unknown as Bot,
    ]
    const exit = await continueWith(readerHolding("/home/maya/src/app"), [profile("work", WORK)])
    existing = []
    expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toMatchObject({
      _tag: "Conflict",
      reason: "A Bot in another OpenBot profile already continues this session.",
    })
    expect(created).toEqual([])
  })

  test("a session without a folder is refused", async () => {
    created.length = 0
    const exit = await continueWith(readerHolding(undefined), [profile("work", WORK)])
    const error = Exit.isFailure(exit) ? Option.getOrUndefined(Cause.findErrorOption(exit.cause)) : undefined
    expect(error).toBeInstanceOf(InvalidInput)
    expect(created).toEqual([])
  })

  test("a long title is cut to a valid bot name", async () => {
    created.length = 0
    await continueWith(readerHolding("/home/maya/src/app", "a".repeat(70)), [profile("work", WORK)])
    expect(created[0]?.input.name).toBe("a".repeat(64))
  })

  test("Continue with closeHerdrTab closes the herdr tab that holds the session, then creates the bot", async () => {
    created.length = 0
    herdrCalls.length = 0
    const exit = await continueWith(readerHolding("/home/maya/src/app"), [profile("work", WORK)], {
      closeHerdrTab: true,
    })
    expect(Exit.isSuccess(exit)).toBe(true)
    expect(herdrCalls).toEqual([`close ${ID_A}`])
    expect(created).toHaveLength(1)
  })

  test("Continue without closeHerdrTab never touches herdr", async () => {
    herdrCalls.length = 0
    const exit = await continueWith(readerHolding("/home/maya/src/app"), [profile("work", WORK)])
    expect(Exit.isSuccess(exit)).toBe(true)
    expect(herdrCalls).toEqual([])
  })

  test("a session that cannot be continued keeps its herdr tab open", async () => {
    created.length = 0
    herdrCalls.length = 0
    const exit = await continueWith(readerHolding("/home/maya/src/app", "Fix it", CANONICAL), [profile("work", WORK)], {
      closeHerdrTab: true,
    })
    expect(Exit.isFailure(exit)).toBe(true)
    expect(herdrCalls).toEqual([])
    expect(created).toEqual([])
  })

  test("a bot that cannot be created leaves the herdr tab open", async () => {
    herdrCalls.length = 0
    nameTaken = true
    const exit = await continueWith(readerHolding("/home/maya/src/app"), [profile("work", WORK)], {
      closeHerdrTab: true,
    })
    nameTaken = false
    expect(Exit.isFailure(exit)).toBe(true)
    expect(herdrCalls).toEqual([])
  })

  test("a session that already has a bot closes its herdr tab when asked, and opens that bot", async () => {
    herdrCalls.length = 0
    const mine = { id: "bot_linked", ownerProfileId: "owner", terminalSession: { sessionId: ID_A } } as unknown as Bot
    existing = [mine]
    const exit = await continueWith(readerHolding("/home/maya/src/app"), [profile("work", WORK)], {
      closeHerdrTab: true,
    })
    existing = []
    expect(Exit.isSuccess(exit) ? exit.value : undefined).toBe(mine)
    expect(herdrCalls).toEqual([`close ${ID_A}`])
  })
})

describe("sending a terminal session back to herdr", () => {
  let cliHolds: "never" | "always" | "after open" | "a moment after open" = "after open"
  let checksAfterOpen = 0
  let sdkHolds = false
  const opened = () => herdrCalls.some((call) => typeof call !== "string")
  const holder = (
    holderDir: string,
    cwd: string | null = "/home/maya/src/app",
    title = "Fix the flaky upload test",
  ): TerminalSessionReader => ({
    list: async () => [],
    read: async (_dir, id) => ({
      session: { ...session(id, 1, title), ...(cwd === null ? {} : { cwd }) },
      items: [],
      earlierOmitted: 0,
    }),
    version: async (dir) => (dir === holderDir ? "v1" : undefined),
    model: async () => ({}),
    openInTerminal: async () => cliHolds === "always" || sdkHolds,
    openInCli: async () =>
      cliHolds === "always" ||
      (cliHolds === "after open" && opened()) ||
      (cliHolds === "a moment after open" && opened() && ++checksAfterOpen > 2),
    openSessions: async () => new Set(),
    isFolder: async (path) => path === "/home/maya/src/app",
  })

  const openWith = (reader: TerminalSessionReader) => {
    herdrCalls.length = 0
    const profiles = [profile("work", WORK)]
    return Effect.runPromiseExit(
      openTerminalSessionInHerdr(ID_A).pipe(
        Effect.provide(
          Layer.mergeAll(
            TerminalSessionsLayer({ reader, home: HOME, cliStartWaitMs: 300 }).pipe(
              Layer.provide(sessionsDeps(profiles)),
            ),
            herdrLayer,
          ),
        ),
        Effect.provideService(DataDir, { root: "/home/maya/.local/share/openbot" } as DataDir["Service"]),
      ),
    )
  }

  const failureOf = (exit: Exit.Exit<unknown, unknown>) =>
    Exit.isFailure(exit) ? Option.getOrUndefined(Cause.findErrorOption(exit.cause)) : undefined

  test("opens a herdr tab in the session's folder that resumes it, under the session's title", async () => {
    herdrTabs = { running: true, tabs: [{ sessionId: ID_B, label: "other", status: "idle" }] }
    const exit = await openWith(holder(CANONICAL))
    expect(Exit.isSuccess(exit)).toBe(true)
    expect(herdrCalls).toEqual([
      { sessionId: ID_A, cwd: "/home/maya/src/app", label: "Fix the flaky upload test", env: {} },
    ])
  })

  test("the tab label is the title on one line, without control characters, cut to 60 characters", async () => {
    herdrTabs = { running: true, tabs: [] }
    const exit = await openWith(
      holder(CANONICAL, "/home/maya/src/app", `  Fix\u001b[31m the\nupload ${"x".repeat(80)}`),
    )
    expect(Exit.isSuccess(exit)).toBe(true)
    expect((herdrCalls[0] as HerdrOpenInput).label).toBe(`Fix [31m the upload ${"x".repeat(80)}`.slice(0, 60))
  })

  test("the tab label never cuts a character in half", async () => {
    herdrTabs = { running: true, tabs: [] }
    const exit = await openWith(holder(CANONICAL, "/home/maya/src/app", `${"a".repeat(59)}🚀 launch`))
    expect(Exit.isSuccess(exit)).toBe(true)
    expect((herdrCalls[0] as HerdrOpenInput).label).toBe(`${"a".repeat(59)}🚀`)
  })

  test("a session of another Claude account resumes with that account's config folder", async () => {
    herdrTabs = { running: true, tabs: [] }
    const exit = await openWith(holder(WORK))
    expect(Exit.isSuccess(exit)).toBe(true)
    expect(herdrCalls).toEqual([
      {
        sessionId: ID_A,
        cwd: "/home/maya/src/app",
        label: "Fix the flaky upload test",
        env: { CLAUDE_CONFIG_DIR: WORK },
      },
    ])
  })

  test("without herdr nothing opens", async () => {
    herdrTabs = { running: false, tabs: [] }
    const exit = await openWith(holder(CANONICAL))
    expect(failureOf(exit)).toMatchObject({ _tag: "Unavailable" })
    expect(herdrCalls).toEqual([])
  })

  test("a session already open in herdr is not opened twice", async () => {
    herdrTabs = { running: true, tabs: [{ sessionId: ID_A, label: "pr check", status: "idle" }] }
    const exit = await openWith(holder(CANONICAL))
    expect(failureOf(exit)).toMatchObject({ _tag: "Conflict" })
    expect(herdrCalls).toEqual([])
  })

  test("a session that a Bot's Claude process holds is not opened, so two Claude processes never write it at once", async () => {
    herdrTabs = { running: true, tabs: [] }
    sdkHolds = true
    const busy = await openWith(holder(CANONICAL))
    sdkHolds = false
    const free = await openWith(holder(CANONICAL))
    expect(failureOf(busy)).toMatchObject({ _tag: "Conflict" })
    expect(Exit.isSuccess(free)).toBe(true)
  })

  test("a session open in another terminal is not opened again", async () => {
    herdrTabs = { running: true, tabs: [] }
    cliHolds = "always"
    const exit = await openWith(holder(CANONICAL))
    cliHolds = "after open"
    expect(failureOf(exit)).toMatchObject({ _tag: "Conflict" })
    expect(herdrCalls).toEqual([])
  })

  test("waits for Claude in the new tab to take the session", async () => {
    herdrTabs = { running: true, tabs: [] }
    cliHolds = "a moment after open"
    checksAfterOpen = 0
    const exit = await openWith(holder(CANONICAL))
    cliHolds = "after open"
    expect(Exit.isSuccess(exit)).toBe(true)
  })

  test("waits until Claude in the new tab holds the session, and says so when it never does", async () => {
    herdrTabs = { running: true, tabs: [] }
    cliHolds = "never"
    const exit = await openWith(holder(CANONICAL))
    cliHolds = "after open"
    expect(failureOf(exit)).toMatchObject({ _tag: "Unavailable" })
    expect(herdrCalls).toHaveLength(1)
  })

  test("a session whose folder is gone is refused before any tab opens", async () => {
    herdrTabs = { running: true, tabs: [] }
    const exit = await openWith(holder(CANONICAL, "/home/maya/src/removed-worktree"))
    expect(failureOf(exit)).toBeInstanceOf(InvalidInput)
    expect(herdrCalls).toEqual([])
  })

  test("a session that ran inside OpenBot's data folder is refused, because a Bot started it", async () => {
    herdrTabs = { running: true, tabs: [] }
    const exit = await openWith(holder(CANONICAL, "/home/maya/.local/share/openbot/bots/bot_b/workspace"))
    expect(String(failureOf(exit))).toContain("OpenBot's data folder")
    expect(herdrCalls).toEqual([])
  })

  test("a session without a folder is refused", async () => {
    herdrTabs = { running: true, tabs: [] }
    const exit = await openWith(holder(CANONICAL, null))
    expect(failureOf(exit)).toBeInstanceOf(InvalidInput)
    expect(herdrCalls).toEqual([])
  })
})
