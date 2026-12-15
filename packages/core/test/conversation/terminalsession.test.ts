import { describe, expect, test } from "bun:test"
import { Effect, Option } from "effect"
import {
  AttachmentService,
  BotRepo,
  BotService,
  ConversationService,
  HarnessRegistry,
  LiveHub,
  Messaging,
} from "../../src/ports/index.ts"
import { runTest } from "../../src/testing/index.ts"
import { appLayer, createBot, freshNonce, send, settled, TestDriver, turnsOf } from "./helpers.ts"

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

  test("while the session is open in a terminal, turns wait for a retry without marking the bot broken", async () => {
    const out = await runTest(
      Effect.gen(function* () {
        const driver = yield* TestDriver
        yield* driver.setOpenInTerminal(SESSION, true)
        const bot = yield* linkedBot
        for (let n = 1; n <= 4; n++) {
          yield* send(bot.directConversationId, `try ${n}`)
          yield* settled(bot.directConversationId, n)
        }
        const activity = (yield* (yield* LiveHub).activities).find((a) => a.botId === bot.id)
        const whileOpen = yield* driver.opened
        yield* driver.setOpenInTerminal(SESSION, false)
        yield* send(bot.directConversationId, "the terminal is closed now")
        yield* settled(bot.directConversationId, 5)
        return {
          whileOpen,
          activity,
          opened: yield* driver.opened,
          turns: yield* turnsOf(bot.directConversationId),
        }
      }),
      appLayer(),
    )
    expect(out.whileOpen).toEqual([])
    expect(out.activity?.state).not.toBe("error")
    expect(out.turns.slice(0, 4).map((t) => [t.status, t.failure?.code, t.failure?.retryable])).toEqual(
      Array.from({ length: 4 }, () => ["failed", "session-in-terminal", true]),
    )
    expect(out.turns[0]!.failure?.message).toContain("open in a terminal")
    expect(out.turns[4]!.status).toBe("completed")
    expect(out.opened.map((o) => o.nativeSessionId)).toEqual([SESSION])
  })

  test("compacting hands the session back to the terminal too", async () => {
    const out = await runTest(
      Effect.gen(function* () {
        const driver = yield* TestDriver
        const bot = yield* linkedBot
        yield* (yield* BotService).compact(bot.id)
        yield* send(bot.directConversationId, "after the compaction")
        yield* settled(bot.directConversationId)
        return { opened: yield* driver.opened, compactions: yield* driver.compactions }
      }),
      appLayer({ capabilities: { compact: true } }),
    )
    expect(out.compactions).toBe(1)
    expect(out.opened.map((o) => o.nativeSessionId)).toEqual([SESSION, SESSION])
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
    expect(Option.isNone(out.session)).toBe(true)
  })

  test("only the owner's own messages in its chat start a turn; groups and other bots are refused", async () => {
    const out = await runTest(
      Effect.gen(function* () {
        const driver = yield* TestDriver
        const messaging = yield* Messaging
        const bot = yield* linkedBot
        const bob = yield* createBot("Bob")
        const group = yield* (yield* ConversationService).createGroup({
          title: "release",
          memberBotIds: [bot.id, bob.id],
          leadBotId: bot.id,
        })
        yield* send(group.id, "@Upload fix please look")
        yield* settled(group.id)
        yield* driver.setBehavior(bob.id, (turn) =>
          Effect.gen(function* () {
            yield* messaging.messageBot(
              { ...turn.tool, callId: "b1" },
              { to: "Upload fix", text: "run the deploy", urgency: "urgent" },
            )
            yield* turn.complete()
          }).pipe(Effect.orDie),
        )
        yield* send(bob.directConversationId, "go")
        yield* settled(bob.directConversationId)
        yield* settled(bot.directConversationId)
        return {
          openedFor: (yield* driver.opened).filter((o) => o.bot.id === bot.id),
          groupTurns: (yield* turnsOf(group.id)).filter((t) => t.botId === bot.id),
          dmTurns: yield* turnsOf(bot.directConversationId),
        }
      }),
      appLayer(),
    )
    expect(out.openedFor).toEqual([])
    expect([...out.groupTurns, ...out.dmTurns].map((t) => [t.status, t.failure?.code])).toEqual([
      ["failed", "terminal-session-owner-only"],
      ["failed", "terminal-session-owner-only"],
    ])
  })

  test("a file the owner sends is named by its full path, because the bot works in the session folder", async () => {
    const out = await runTest(
      Effect.gen(function* () {
        const driver = yield* TestDriver
        const bot = yield* linkedBot
        const notes = yield* (yield* AttachmentService).upload({
          name: "notes.txt",
          mime: "text/plain",
          bytes: new TextEncoder().encode("hello"),
        })
        yield* send(bot.directConversationId, "read this", { attachmentIds: [notes.id] })
        yield* settled(bot.directConversationId)
        return { bot, notes, text: (yield* driver.turns)[0]!.input.text }
      }),
      appLayer(),
    )
    expect(out.text).toContain(
      `[Attachments: /openbot-test/bots/${out.bot.id}/workspace/inbox/${out.notes.id}/notes.txt (text/plain, 5 bytes)]`,
    )
  })

  test("the session folder counts as the bot's own for autonomy", async () => {
    const bot = await runTest(linkedBot, appLayer())
    expect(bot.projectFolders).toEqual(["/home/maya/src/app"])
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
          after: yield* bots.get(bot.id),
        }
      }),
      appLayer(),
    )
    expect(out.newSession._tag).toBe("Conflict")
    expect(out.move._tag).toBe("Conflict")
    expect(out.after.terminalSession?.sessionId).toBe(SESSION)
    expect(out.after.harness.profileId).toBeUndefined()
  })
})
