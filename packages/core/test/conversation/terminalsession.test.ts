import { describe, expect, test } from "bun:test"
import { Effect, Option } from "effect"
import { BotRepo, BotService, HarnessRegistry } from "../../src/ports/index.ts"
import { runTest } from "../../src/testing/index.ts"
import { appLayer, freshNonce, send, settled, TestDriver, turnsOf } from "./helpers.ts"

const SESSION = "3f2b7c1e-8a4d-4e2f-9b6a-1c0d5e7f9a21"

const linkedBot = Effect.flatMap(BotService, (bots) =>
  bots.create(
    { name: "Upload fix", harness: { kind: "fake" }, clientNonce: freshNonce() },
    { terminalSession: { sessionId: SESSION, cwd: "/home/maya/src/app" } },
  ),
)

describe("a bot linked to a terminal session", () => {
  test("each turn resumes the terminal session and hands it back when the turn ends", async () => {
    const out = await runTest(
      Effect.gen(function* () {
        const driver = yield* TestDriver
        const bot = yield* linkedBot
        yield* send(bot.directConversationId, "where were we?")
        yield* settled(bot.directConversationId)
        yield* send(bot.directConversationId, "carry on")
        yield* settled(bot.directConversationId, 2)
        return {
          opened: yield* driver.opened,
          turns: yield* turnsOf(bot.directConversationId),
          session: yield* Effect.orDie((yield* BotRepo).getSession(bot.id)),
        }
      }),
      appLayer(),
    )
    expect(out.opened.map((o) => o.nativeSessionId)).toEqual([SESSION, SESSION])
    expect(out.turns.map((t) => t.status)).toEqual(["completed", "completed"])
    expect(Option.getOrThrow(out.session).nativeSessionId).toBe(SESSION)
  })

  test("while the session is open in a terminal, the turn waits for a retry and nothing is opened", async () => {
    const out = await runTest(
      Effect.gen(function* () {
        const driver = yield* TestDriver
        yield* driver.setOpenInTerminal(SESSION, true)
        const bot = yield* linkedBot
        yield* send(bot.directConversationId, "where were we?")
        yield* settled(bot.directConversationId)
        return { opened: yield* driver.opened, turns: yield* turnsOf(bot.directConversationId) }
      }),
      appLayer(),
    )
    expect(out.opened).toEqual([])
    expect(out.turns.map((t) => [t.status, t.failure?.code, t.failure?.retryable])).toEqual([
      ["failed", "session-in-terminal", true],
    ])
    expect(out.turns[0]!.failure?.message).toContain("open in a terminal")
  })

  test("a session that cannot be resumed fails the turn instead of starting a new session", async () => {
    const out = await runTest(
      Effect.gen(function* () {
        const driver = yield* TestDriver
        yield* driver.failResumeOf(SESSION)
        const bot = yield* linkedBot
        yield* send(bot.directConversationId, "where were we?")
        yield* settled(bot.directConversationId)
        return {
          opened: yield* driver.opened,
          turns: yield* turnsOf(bot.directConversationId),
          session: yield* Effect.orDie((yield* BotRepo).getSession(bot.id)),
        }
      }),
      appLayer(),
    )
    expect(out.opened.map((o) => o.nativeSessionId)).toEqual([SESSION])
    expect(out.turns.map((t) => t.status)).toEqual(["failed"])
    expect(Option.getOrThrow(out.session).nativeSessionId).toBe(SESSION)
  })

  test("New session and a move to another account are refused, so the link is never lost", async () => {
    const out = await runTest(
      Effect.gen(function* () {
        const bots = yield* BotService
        const driver = yield* TestDriver
        yield* (yield* HarnessRegistry).register({ ...driver.driver, profileId: "work" })
        const bot = yield* linkedBot
        return {
          newSession: yield* Effect.flip(bots.newSession(bot.id)),
          move: yield* Effect.flip(bots.update(bot.id, { harness: { kind: "fake", profileId: "work" } })),
          session: yield* Effect.orDie((yield* BotRepo).getSession(bot.id)),
        }
      }),
      appLayer(),
    )
    expect(out.newSession._tag).toBe("Conflict")
    expect(out.move._tag).toBe("Conflict")
    expect(Option.getOrThrow(out.session).nativeSessionId).toBe(SESSION)
  })
})
