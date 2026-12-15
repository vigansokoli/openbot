import { NotFound, TERMINAL_SESSIONS_LIMIT, type TerminalSession, type TerminalTranscript } from "@openbot/contracts"
import {
  canonicalClaudeDir,
  claudeTerminalSessionVersion,
  listClaudeTerminalSessions,
  readClaudeTerminalSession,
} from "@openbot/harness-claude"
import { Context, Effect, Layer } from "effect"
import { resolve } from "node:path"
import { HarnessProfiles } from "./profiles.ts"

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const CACHED_TRANSCRIPTS = 20

export interface TerminalSessionReader {
  readonly list: (configDir: string) => Promise<ReadonlyArray<TerminalSession>>
  readonly read: (configDir: string, sessionId: string) => Promise<TerminalTranscript | undefined>
  readonly version: (configDir: string, sessionId: string) => Promise<string | undefined>
}

const liveReader: TerminalSessionReader = {
  list: (configDir) => listClaudeTerminalSessions(configDir),
  read: (configDir, sessionId) => readClaudeTerminalSession(configDir, sessionId),
  version: claudeTerminalSessionVersion,
}

interface HeldCopy {
  readonly configDir: string
  readonly version: string
}

const newest = (transcripts: ReadonlyArray<TerminalTranscript | undefined>): TerminalTranscript | undefined =>
  transcripts.reduce<TerminalTranscript | undefined>(
    (best, next) =>
      next !== undefined && (best === undefined || best.session.lastModified < next.session.lastModified) ? next : best,
    undefined,
  )

export interface TerminalSessionsShape {
  readonly list: Effect.Effect<ReadonlyArray<TerminalSession>>
  readonly read: (sessionId: string) => Effect.Effect<TerminalTranscript, NotFound>
}

export class TerminalSessions extends Context.Service<TerminalSessions, TerminalSessionsShape>()(
  "openbot/server/TerminalSessions",
) {}

export const TerminalSessionsLayer = (options?: {
  readonly reader?: TerminalSessionReader
  readonly home?: string
}): Layer.Layer<TerminalSessions, never, HarnessProfiles> =>
  Layer.effect(
    TerminalSessions,
    Effect.gen(function* () {
      const profiles = yield* HarnessProfiles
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

      const readCopies = async (copies: ReadonlyArray<HeldCopy>, sessionId: string) => {
        const failures: Array<{ readonly configDir: string; readonly error: unknown }> = []
        const transcripts = await Promise.all(
          copies.map(({ configDir }) =>
            reader.read(configDir, sessionId).catch((error: unknown) => {
              failures.push({ configDir, error })
              return undefined
            }),
          ),
        )
        return { transcript: newest(transcripts), failures }
      }

      const inFlight = new Map<string, ReturnType<typeof readCopies>>()
      const cached = new Map<
        string,
        { readonly key: string; readonly readNumber: number; readonly transcript: TerminalTranscript }
      >()
      let readsStarted = 0

      const readShared = (key: string, copies: ReadonlyArray<HeldCopy>, sessionId: string) => {
        const running = inFlight.get(key)
        if (running !== undefined) return running
        const readNumber = readsStarted++
        const started = readCopies(copies, sessionId)
          .then((result) => {
            if (result.transcript !== undefined && result.failures.length === 0)
              remember(sessionId, key, readNumber, result.transcript)
            return result
          })
          .finally(() => inFlight.delete(key))
        inFlight.set(key, started)
        return started
      }

      const remember = (sessionId: string, key: string, readNumber: number, transcript: TerminalTranscript) => {
        const known = cached.get(sessionId)
        if (known !== undefined && known.readNumber > readNumber) return
        cached.delete(sessionId)
        cached.set(sessionId, { key, readNumber, transcript })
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
        const found = yield* Effect.forEach(dirs, listDir, { concurrency: "unbounded" })
        const byId = new Map<string, TerminalSession>()
        for (const session of found.flat()) {
          const known = byId.get(session.id)
          if (known === undefined || known.lastModified < session.lastModified) byId.set(session.id, session)
        }
        return [...byId.values()].sort((a, b) => b.lastModified - a.lastModified).slice(0, TERMINAL_SESSIONS_LIMIT)
      })

      const read = (sessionId: string) =>
        Effect.gen(function* () {
          const missing = new NotFound({ entity: "terminal session", id: sessionId })
          if (!SESSION_ID.test(sessionId)) return yield* Effect.fail(missing)
          const copies = yield* heldCopies(yield* configDirs, sessionId)
          if (copies.length === 0) return yield* Effect.fail(missing)
          const key = `${sessionId}|${copies.map((c) => `${c.configDir}=${c.version}`).join("|")}`
          const known = cached.get(sessionId)
          if (known?.key === key) return known.transcript
          const { transcript, failures } = yield* Effect.promise(() => readShared(key, copies, sessionId))
          for (const { configDir, error } of failures)
            yield* Effect.logWarning(`Could not read terminal session ${sessionId} in ${configDir}`, error)
          if (transcript === undefined) return yield* Effect.fail(missing)
          return transcript
        })

      return { list, read }
    }),
  )
