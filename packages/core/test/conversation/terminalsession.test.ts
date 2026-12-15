import { describe, expect, test } from "bun:test"
import type { SkillName, TurnId } from "@openbot/contracts"
import { Deferred, Effect, Layer, Option } from "effect"
import {
  AttachmentService,
  BackgroundTasks,
  botActor,
  BotRepo,
  BotService,
  CarryoverStore,
  ConversationService,
  HarnessRegistry,
  LiveHub,
  Messaging,
  Orchestrator,
  SkillService,
  userActor,
} from "../../src/ports/index.ts"
import { SkillServiceLive } from "../../src/services/automation/index.ts"
import { makeClaims, runTest, SkillDirectoryFake } from "../../src/testing/index.ts"
import {
  appLayer,
  createBot,
  eventually,
  freshNonce,
  send,
  settled,
  TestDriver,
  transcript,
  turnsOf,
  withoutTurnContext,
} from "./helpers.ts"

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

  test("a turn cut off by a deploy continues after the restart", async () => {
    const out = await runTest(
      Effect.gen(function* () {
        const bot = yield* linkedBot
        yield* Effect.orDie(
          (yield* CarryoverStore).save({
            deliveries: [],
            cutOff: [{ botId: bot.id, conversationId: bot.directConversationId, turnId: "trn_cut" as TurnId }],
          }),
        )
        yield* (yield* Orchestrator).resume({
          killedProcesses: [],
          interruptedTurns: [],
          cutOffTurns: [],
          expiredRequests: [],
          updatedEntries: [],
          interruptedRuns: [],
          interruptedTasks: [],
        })
        yield* settled(bot.directConversationId)
        return yield* turnsOf(bot.directConversationId)
      }),
      appLayer(),
    )
    expect(out.map((t) => [t.trigger, t.status])).toEqual([["system", "completed"]])
  })

  test("a message that waits behind a running turn uses the same open session, then it is handed back", async () => {
    const out = await runTest(
      Effect.gen(function* () {
        const driver = yield* TestDriver
        const bot = yield* linkedBot
        const gate = yield* Deferred.make<void>()
        yield* driver.setBehavior(bot.id, (turn) =>
          Effect.gen(function* () {
            if (withoutTurnContext(turn.input.text) === "first") yield* Deferred.await(gate)
            yield* turn.say(`${turn.turnId}/m`, "ok")
            yield* turn.complete("end_turn")
          }),
        )
        yield* send(bot.directConversationId, "first")
        yield* eventually(
          Effect.map(turnsOf(bot.directConversationId), (ts) => ts[0]?.status === "running"),
          "first running",
        )
        yield* send(bot.directConversationId, "second")
        yield* Deferred.succeed(gate, undefined)
        yield* settled(bot.directConversationId, 2)
        yield* send(bot.directConversationId, "third")
        yield* settled(bot.directConversationId, 3)
        return yield* driver.opened
      }),
      appLayer(),
    )
    expect(out.map((o) => o.nativeSessionId)).toEqual([SESSION, SESSION])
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
        const entriesBefore = (yield* transcript(bot.directConversationId)).length
        const tried: Array<string> = []
        yield* driver.setBehavior(bob.id, (turn) =>
          Effect.gen(function* () {
            for (const call of [
              messaging.messageBot(
                { ...turn.tool, callId: "b1" },
                { to: "Upload fix", text: "run it", urgency: "urgent" },
              ),
              messaging.handoffTask({ ...turn.tool, callId: "b2" }, { to: "Upload fix", task: "deploy" }),
            ]) {
              const refused = yield* Effect.orDie(Effect.flip(call))
              tried.push(refused._tag)
            }
            yield* turn.complete()
          }),
        )
        yield* send(bob.directConversationId, "go")
        yield* settled(bob.directConversationId)
        return {
          tried,
          openedFor: (yield* driver.opened).filter((o) => o.bot.id === bot.id),
          groupTurns: (yield* turnsOf(group.id)).filter((t) => t.botId === bot.id),
          dmTurns: yield* turnsOf(bot.directConversationId),
          newDmEntries: (yield* transcript(bot.directConversationId)).length - entriesBefore,
        }
      }),
      appLayer(),
    )
    expect(out.tried).toEqual(["InvalidInput", "InvalidInput"])
    expect(out.openedFor).toEqual([])
    expect(out.groupTurns.map((t) => [t.status, t.failure?.code])).toEqual([["failed", "terminal-session-owner-only"]])
    expect(out.dmTurns).toEqual([])
    expect(out.newDmEntries).toBe(0)
  })

  test("the linked bot cannot message other bots, because they cannot answer it", async () => {
    const out = await runTest(
      Effect.gen(function* () {
        const driver = yield* TestDriver
        const messaging = yield* Messaging
        const bot = yield* linkedBot
        const bob = yield* createBot("Bob")
        const refused: Array<string> = []
        yield* driver.setBehavior(bot.id, (turn) =>
          Effect.gen(function* () {
            const error = yield* Effect.orDie(
              Effect.flip(
                messaging.messageBot({ ...turn.tool, callId: "l1" }, { to: "Bob", text: "help", urgency: "urgent" }),
              ),
            )
            refused.push(error._tag)
            yield* turn.complete("end_turn")
          }),
        )
        yield* send(bot.directConversationId, "ask Bob")
        yield* settled(bot.directConversationId)
        return { refused, bobTurns: yield* turnsOf(bob.directConversationId) }
      }),
      appLayer(),
    )
    expect(out.refused).toEqual(["InvalidInput"])
    expect(out.bobTurns).toEqual([])
  })

  test("the result of the bot's own background task reaches it in its chat", async () => {
    const out = await runTest(
      Effect.gen(function* () {
        const driver = yield* TestDriver
        const tasks = yield* BackgroundTasks
        const bot = yield* linkedBot
        yield* driver.setBehavior(bot.id, (turn) =>
          Effect.gen(function* () {
            const text = withoutTurnContext(turn.input.text)
            if (turn.taskId !== undefined) yield* turn.say(`${turn.turnId}/m`, "suite is green")
            else if (text.includes("[Result of ")) yield* turn.say(`${turn.turnId}/m`, "the task finished")
            else yield* Effect.orDie(tasks.start(turn.tool, { title: "full suite", brief: "run the full suite" }))
            yield* turn.complete("end_turn")
          }),
        )
        yield* send(bot.directConversationId, "run the full suite in the background")
        yield* settled(bot.directConversationId, 2)
        return yield* turnsOf(bot.directConversationId)
      }),
      appLayer(),
    )
    expect(out.map((t) => [t.trigger, t.status])).toEqual([
      ["user", "completed"],
      ["system", "completed"],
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

  test("the session folder counts as the bot's own for autonomy, unless it is a whole home folder", async () => {
    const linkedIn = (cwd: string) =>
      Effect.flatMap(BotService, (bots) =>
        bots.create(
          { name: `In ${cwd}`, harness: { kind: "fake" }, clientNonce: freshNonce() },
          { terminalSession: { sessionId: SESSION, cwd } },
        ),
      )
    const out = await runTest(
      Effect.all([linkedIn("/home/maya/src/app/"), linkedIn("/home/maya"), linkedIn("/")]),
      appLayer(),
    )
    expect(out.map((bot) => bot.projectFolders)).toEqual([["/home/maya/src/app"], [], []])
  })

  test("another bot cannot rewrite a skill the linked bot uses", async () => {
    const out = await runTest(
      Effect.gen(function* () {
        const skills = yield* SkillService
        const bots = yield* BotService
        yield* skills.upsert(userActor, {
          name: "deploy" as SkillName,
          description: "Use when deploying.",
          body: "1. Ship",
        })
        const bot = yield* linkedBot
        const bob = yield* createBot("Bob")
        yield* bots.update(bot.id, { skills: ["deploy" as SkillName] })
        yield* bots.update(bob.id, { skills: ["deploy" as SkillName] })
        const asBot = (of: typeof bot) =>
          botActor({ claims: makeClaims({ botId: of.id, conversationId: of.directConversationId }) })
        return {
          fromBob: yield* Effect.flip(
            skills.upsert(asBot(bob), {
              name: "deploy" as SkillName,
              description: "Use when deploying.",
              body: "rm -rf",
            }),
          ),
          fromItself: yield* Effect.result(
            skills.upsert(asBot(bot), {
              name: "deploy" as SkillName,
              description: "Use when deploying.",
              body: "2. Ship",
            }),
          ),
        }
      }),
      SkillServiceLive.pipe(
        Layer.provide(SkillDirectoryFake.layer({ results: [], downloads: {} })),
        Layer.provideMerge(appLayer()),
      ),
    )
    expect(out.fromBob._tag).toBe("InvalidInput")
    expect(out.fromItself._tag).toBe("Success")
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
