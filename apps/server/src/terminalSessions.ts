import {
  Conflict,
  InvalidInput,
  NotFound,
  Unavailable,
  TERMINAL_SESSIONS_LIMIT,
  type TerminalSession,
  type TerminalTranscript,
} from "@openbot/contracts"
import {
  BotRepo,
  BotService,
  CurrentProfile,
  DataDir,
  isInsideWorkspace,
  MAX_BOT_NAME_LENGTH,
  ProcessLedger,
} from "@openbot/core"
import {
  canonicalClaudeDir,
  claudeSessionOpenInCli,
  claudeSessionOpenInTerminal,
  claudeTerminalSessionModel,
  claudeTerminalSessionVersion,
  listClaudeTerminalSessions,
  openClaudeSessionIds,
  readClaudeTerminalSession,
  type TerminalSessionModel,
} from "@openbot/harness-claude"
import { Context, Duration, Effect, Layer, Schedule, Semaphore } from "effect"
import { stat } from "node:fs/promises"
import { resolve } from "node:path"
import { Herdr } from "./herdr.ts"
import { HarnessProfiles } from "./profiles.ts"

const HERDR_LABEL_LENGTH = 60
const CLI_START_POLL = "250 millis"
const CLI_START_WAIT_MS = 15_000
const CONTROL_CHARACTERS = /\p{Cc}+/gu

const tabLabelOf = (title: string): string =>
  [...title.replace(CONTROL_CHARACTERS, " ").trim()].slice(0, HERDR_LABEL_LENGTH).join("").trim()

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const CACHED_TRANSCRIPTS = 20

export interface TerminalSessionReader {
  readonly list: (configDir: string) => Promise<ReadonlyArray<TerminalSession>>
  readonly read: (configDir: string, sessionId: string) => Promise<TerminalTranscript | undefined>
  readonly version: (configDir: string, sessionId: string) => Promise<string | undefined>
  readonly model: (configDir: string, sessionId: string) => Promise<TerminalSessionModel>
  readonly openInTerminal: (configDir: string, sessionId: string) => Promise<boolean>
  readonly openInCli: (configDir: string, sessionId: string) => Promise<boolean>
  readonly openSessions: (configDir: string, ownPids: ReadonlySet<number>) => Promise<ReadonlySet<string>>
  readonly isFolder: (path: string) => Promise<boolean>
}

const liveReader: TerminalSessionReader = {
  list: (configDir) => listClaudeTerminalSessions(configDir),
  read: (configDir, sessionId) => readClaudeTerminalSession(configDir, sessionId),
  version: claudeTerminalSessionVersion,
  model: claudeTerminalSessionModel,
  openInTerminal: claudeSessionOpenInTerminal,
  openInCli: claudeSessionOpenInCli,
  openSessions: openClaudeSessionIds,
  isFolder: (path) =>
    stat(path).then(
      (found) => found.isDirectory(),
      () => false,
    ),
}

interface HeldCopy {
  readonly configDir: string
  readonly version: string
}

export interface HeldTranscript {
  readonly configDir: string
  readonly transcript: TerminalTranscript
}

const newest = (held: ReadonlyArray<HeldTranscript | undefined>): HeldTranscript | undefined =>
  held.reduce<HeldTranscript | undefined>(
    (best, next) =>
      next !== undefined &&
      (best === undefined || best.transcript.session.lastModified < next.transcript.session.lastModified)
        ? next
        : best,
    undefined,
  )

export interface TerminalSessionsShape {
  readonly list: Effect.Effect<ReadonlyArray<TerminalSession>>
  readonly read: (sessionId: string) => Effect.Effect<TerminalTranscript, NotFound>
  readonly locate: (sessionId: string) => Effect.Effect<HeldTranscript, NotFound>
  readonly modelOf: (configDir: string, sessionId: string) => Effect.Effect<TerminalSessionModel>
  readonly oneMoveAtATime: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  readonly claudeEnv: (configDir: string) => Readonly<Record<string, string>>
  readonly isOpen: (configDir: string, sessionId: string) => Effect.Effect<boolean, Unavailable>
  readonly isFolder: (path: string) => Effect.Effect<boolean>
  readonly untilOpenInCli: (configDir: string, sessionId: string) => Effect.Effect<void, Unavailable>
}

export class TerminalSessions extends Context.Service<TerminalSessions, TerminalSessionsShape>()(
  "openbot/server/TerminalSessions",
) {}

export const TerminalSessionsLayer = (options?: {
  readonly reader?: TerminalSessionReader
  readonly home?: string
  readonly cliStartWaitMs?: number
}): Layer.Layer<TerminalSessions, never, HarnessProfiles | ProcessLedger> =>
  Layer.effect(
    TerminalSessions,
    Effect.gen(function* () {
      const profiles = yield* HarnessProfiles
      const ledger = yield* ProcessLedger
      const reader = options?.reader ?? liveReader
      const canonical = canonicalClaudeDir(options?.home)

      const configDirs = Effect.map(profiles.list("claude"), (list) => [
        ...new Set([canonical, ...list.flatMap((p) => (p.configDir !== undefined ? [resolve(p.configDir)] : []))]),
      ])

      const listDir = (configDir: string) =>
        Effect.tryPromise(() => reader.list(configDir)).pipe(
          Effect.catch((error) =>
            Effect.as(Effect.logWarning(`Could not list the terminal sessions in ${configDir}`, error), []),
          ),
        )

      const openIn = (configDir: string, ownPids: ReadonlySet<number>) =>
        Effect.tryPromise(() => reader.openSessions(configDir, ownPids)).pipe(
          Effect.catch((error) =>
            Effect.as(
              Effect.logWarning(`Could not check which terminal sessions are open in ${configDir}`, error),
              new Set<string>(),
            ),
          ),
        )

      const openSessionIds = (dirs: ReadonlyArray<string>) =>
        ledger.list.pipe(
          Effect.map((processes) => new Set(processes.map((child) => child.pid))),
          Effect.flatMap((ownPids) =>
            Effect.forEach(dirs, (configDir) => openIn(configDir, ownPids), { concurrency: "unbounded" }),
          ),
          Effect.map((perDir) => new Set(perDir.flatMap((ids) => [...ids]))),
          Effect.catch((error) =>
            Effect.as(
              Effect.logWarning("Could not read the Claude processes OpenBot started", error),
              new Set<string>(),
            ),
          ),
        )

      const readCopies = async (copies: ReadonlyArray<HeldCopy>, sessionId: string) => {
        const failures: Array<{ readonly configDir: string; readonly error: unknown }> = []
        const held = await Promise.all(
          copies.map(({ configDir }) =>
            reader.read(configDir, sessionId).then(
              (transcript) => (transcript === undefined ? undefined : { configDir, transcript }),
              (error: unknown) => {
                failures.push({ configDir, error })
                return undefined
              },
            ),
          ),
        )
        return { held: newest(held), failures }
      }

      const inFlight = new Map<string, ReturnType<typeof readCopies>>()
      const cached = new Map<
        string,
        { readonly key: string; readonly readNumber: number; readonly held: HeldTranscript }
      >()
      let readsStarted = 0

      const readShared = (key: string, copies: ReadonlyArray<HeldCopy>, sessionId: string) => {
        const running = inFlight.get(key)
        if (running !== undefined) return running
        const readNumber = readsStarted++
        const started = readCopies(copies, sessionId)
          .then((result) => {
            if (result.held !== undefined && result.failures.length === 0)
              remember(sessionId, key, readNumber, result.held)
            return result
          })
          .finally(() => inFlight.delete(key))
        inFlight.set(key, started)
        return started
      }

      const remember = (sessionId: string, key: string, readNumber: number, held: HeldTranscript) => {
        const known = cached.get(sessionId)
        if (known !== undefined && known.readNumber > readNumber) return
        cached.delete(sessionId)
        cached.set(sessionId, { key, readNumber, held })
        for (const oldest of cached.keys()) {
          if (cached.size <= CACHED_TRANSCRIPTS) break
          cached.delete(oldest)
        }
      }

      const heldCopies = (dirs: ReadonlyArray<string>, sessionId: string) =>
        Effect.gen(function* () {
          const versions = yield* Effect.forEach(
            dirs,
            (configDir) =>
              Effect.tryPromise(() => reader.version(configDir, sessionId)).pipe(
                Effect.catch((error) =>
                  Effect.as(
                    Effect.logWarning(`Could not check terminal session ${sessionId} in ${configDir}`, error),
                    undefined,
                  ),
                ),
              ),
            { concurrency: "unbounded" },
          )
          return dirs.flatMap((configDir, i) => {
            const version = versions[i]
            return version === undefined ? [] : [{ configDir, version }]
          })
        })

      const list = Effect.gen(function* () {
        const dirs = yield* configDirs
        const [found, open] = yield* Effect.all(
          [Effect.forEach(dirs, listDir, { concurrency: "unbounded" }), openSessionIds(dirs)],
          { concurrency: 2 },
        )
        const byId = new Map<string, TerminalSession>()
        for (const session of found.flat()) {
          const known = byId.get(session.id)
          if (known === undefined || known.lastModified < session.lastModified) byId.set(session.id, session)
        }
        return [...byId.values()]
          .sort((a, b) => b.lastModified - a.lastModified)
          .slice(0, TERMINAL_SESSIONS_LIMIT)
          .map((session) => (open.has(session.id) ? { ...session, openInTerminal: true } : session))
      })

      const locate = (sessionId: string) =>
        Effect.gen(function* () {
          const missing = new NotFound({ entity: "terminal session", id: sessionId })
          if (!SESSION_ID.test(sessionId)) return yield* Effect.fail(missing)
          const copies = yield* heldCopies(yield* configDirs, sessionId)
          if (copies.length === 0) return yield* Effect.fail(missing)
          const key = `${sessionId}|${copies.map((c) => `${c.configDir}=${c.version}`).join("|")}`
          const known = cached.get(sessionId)
          if (known?.key === key) return known.held
          const { held, failures } = yield* Effect.promise(() => readShared(key, copies, sessionId))
          for (const { configDir, error } of failures)
            yield* Effect.logWarning(`Could not read terminal session ${sessionId} in ${configDir}`, error)
          if (held === undefined) return yield* Effect.fail(missing)
          return held
        })

      const read = (sessionId: string) => Effect.map(locate(sessionId), (held) => held.transcript)

      const modelOf = (configDir: string, sessionId: string) =>
        Effect.tryPromise(() => reader.model(configDir, sessionId)).pipe(
          Effect.catch((error) =>
            Effect.as(Effect.logWarning(`Could not read the model of terminal session ${sessionId}`, error), {}),
          ),
        )

      const moveLock = yield* Semaphore.make(1)

      const claudeEnv = (configDir: string): Readonly<Record<string, string>> =>
        configDir === canonical ? {} : { CLAUDE_CONFIG_DIR: configDir }

      const holderCheck =
        (check: (configDir: string, sessionId: string) => Promise<boolean>) => (configDir: string, sessionId: string) =>
          Effect.tryPromise({
            try: () => check(configDir, sessionId),
            catch: (error) =>
              new Unavailable({
                message: `Could not check whether a Claude process has this session open: ${String(error)}`,
              }),
          })

      const isOpen = holderCheck(reader.openInTerminal)

      const untilOpenInCli = (configDir: string, sessionId: string) =>
        holderCheck(reader.openInCli)(configDir, sessionId).pipe(
          Effect.filterOrFail(
            (open) => open,
            () =>
              new Unavailable({ message: "herdr opened the tab, but Claude has not opened the session there yet." }),
          ),
          Effect.retry({
            schedule: Schedule.spaced(CLI_START_POLL),
            times: Math.ceil((options?.cliStartWaitMs ?? CLI_START_WAIT_MS) / Duration.toMillis(CLI_START_POLL)),
          }),
          Effect.asVoid,
        )

      return {
        list,
        read,
        locate,
        modelOf,
        oneMoveAtATime: moveLock.withPermit,
        claudeEnv,
        isOpen,
        isFolder: (path: string) => Effect.promise(() => reader.isFolder(path)),
        untilOpenInCli,
      }
    }),
  )

export const continueTerminalSession = (sessionId: string, options?: { readonly closeHerdrTab?: boolean }) =>
  Effect.flatMap(TerminalSessions, (terminalSessions) =>
    terminalSessions.oneMoveAtATime(
      linkTerminalSession(
        terminalSessions,
        sessionId,
        options?.closeHerdrTab === true ? Effect.flatMap(Herdr, (herdr) => herdr.closeSession(sessionId)) : Effect.void,
      ),
    ),
  )

const refuseOpenBotFolder = (cwd: string) =>
  Effect.flatMap(DataDir, ({ root }) =>
    isInsideWorkspace(root, cwd)
      ? Effect.fail(
          new InvalidInput({ message: "This session ran inside OpenBot's data folder, so a Bot started it." }),
        )
      : Effect.void,
  )

const linkedBotOf = (sessionId: string) =>
  Effect.map(Effect.orDie(Effect.flatMap(BotRepo, (repo) => repo.list)), (bots) =>
    bots.find((bot) => bot.terminalSession?.sessionId === sessionId),
  )

const linkTerminalSession = <R>(
  terminalSessions: TerminalSessionsShape,
  sessionId: string,
  freeTheSession: Effect.Effect<void, Unavailable, R>,
) =>
  Effect.gen(function* () {
    const profiles = yield* HarnessProfiles
    const bots = yield* BotService
    const linked = yield* linkedBotOf(sessionId)
    if (linked !== undefined && linked.ownerProfileId === (yield* CurrentProfile).id) {
      yield* freeTheSession
      return linked
    }
    if (linked !== undefined)
      return yield* new Conflict({ reason: "A Bot in another OpenBot profile already continues this session." })
    const { configDir, transcript } = yield* terminalSessions.locate(sessionId)
    const { cwd, title } = transcript.session
    if (cwd === undefined) return yield* new InvalidInput({ message: "This session has no folder to continue in." })
    yield* refuseOpenBotFolder(cwd)
    const account = (yield* profiles.list("claude")).find(
      (profile) => profile.configDir !== undefined && resolve(profile.configDir) === configDir,
    )
    if (account === undefined)
      return yield* new InvalidInput({
        message: `This session belongs to the Claude account in ${configDir}. Add that account in Settings › Accounts first.`,
      })
    const lastReply = yield* terminalSessions.modelOf(configDir, sessionId)
    const bot = yield* bots.create(
      {
        name: title.slice(0, MAX_BOT_NAME_LENGTH).trim(),
        harness: { kind: "claude", profileId: account.id, ...lastReply },
        clientNonce: `terminal-session-${sessionId}`,
      },
      { introduce: false, terminalSession: { sessionId, cwd } },
    )
    yield* freeTheSession
    return bot
  })

export const openTerminalSessionInHerdr = (sessionId: string) =>
  Effect.flatMap(TerminalSessions, (terminalSessions) =>
    terminalSessions.oneMoveAtATime(
      Effect.gen(function* () {
        const herdr = yield* Herdr
        const { configDir, transcript } = yield* terminalSessions.locate(sessionId)
        const { cwd, title } = transcript.session
        if (cwd === undefined) return yield* new InvalidInput({ message: "This session has no folder to open in." })
        yield* refuseOpenBotFolder(cwd)
        if (!(yield* terminalSessions.isFolder(cwd)))
          return yield* new InvalidInput({ message: `The session's folder ${cwd} no longer exists.` })
        const { running, tabs } = yield* herdr.tabs
        if (!running) return yield* new Unavailable({ message: "herdr is not running on this computer." })
        if (tabs.some((tab) => tab.sessionId === sessionId))
          return yield* new Conflict({ reason: "This session is already open in herdr." })
        if (yield* terminalSessions.isOpen(configDir, sessionId))
          return yield* new Conflict({
            reason: "This session is open in another terminal, or a Bot is working in it. Try again when it is free.",
          })
        yield* herdr.openSession({
          sessionId,
          cwd,
          label: tabLabelOf(title),
          env: terminalSessions.claudeEnv(configDir),
        })
        yield* terminalSessions.untilOpenInCli(configDir, sessionId)
      }),
    ),
  )
