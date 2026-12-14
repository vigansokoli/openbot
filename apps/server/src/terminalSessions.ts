import { NotFound, TERMINAL_SESSIONS_LIMIT, type TerminalSession, type TerminalTranscript } from "@openbot/contracts"
import { canonicalClaudeDir, listClaudeTerminalSessions, readClaudeTerminalSession } from "@openbot/harness-claude"
import { Context, Effect, Layer } from "effect"
import { resolve } from "node:path"
import { HarnessProfiles } from "./profiles.ts"

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface TerminalSessionReader {
  readonly list: (configDir: string) => Promise<ReadonlyArray<TerminalSession>>
  readonly read: (configDir: string, sessionId: string) => Promise<TerminalTranscript | undefined>
}

const liveReader: TerminalSessionReader = {
  list: (configDir) => listClaudeTerminalSessions(configDir),
  read: (configDir, sessionId) => readClaudeTerminalSession(configDir, sessionId),
}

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

      const readDir = (configDir: string, sessionId: string) =>
        Effect.tryPromise(() => reader.read(configDir, sessionId)).pipe(
          Effect.catch((error) =>
            Effect.as(
              Effect.logWarning(`Could not read terminal session ${sessionId} in ${configDir}`, error),
              undefined,
            ),
          ),
        )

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
          for (const configDir of yield* configDirs) {
            const transcript = yield* readDir(configDir, sessionId)
            if (transcript !== undefined) return transcript
          }
          return yield* Effect.fail(missing)
        })

      return { list, read }
    }),
  )
