import { type HerdrTab, type HerdrTabs, Unavailable } from "@openbot/contracts"
import { Context, Effect, Layer, Schema } from "effect"
import { homedir } from "node:os"
import { join } from "node:path"

const ANSWER_TIMEOUT_MS = 3_000
const MAX_ANSWER_BYTES = 4 * 1024 * 1024
const NEWLINE = 10
const NOT_RUNNING: HerdrTabs = { running: false, tabs: [] }

export const herdrSocketPath = (env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string =>
  env.HERDR_SOCKET_PATH ?? join(home, ".config", "herdr", "herdr.sock")

const Answer = Schema.Struct({
  result: Schema.optionalKey(Schema.Unknown),
  error: Schema.optionalKey(Schema.Struct({ code: Schema.String, message: Schema.String })),
})
const decodeAnswer = Schema.decodeUnknownSync(Schema.fromJsonString(Answer))

const resultOf = (method: string, line: string): unknown => {
  const { result, error } = decodeAnswer(line)
  if (error !== undefined) throw new Error(`herdr refused ${method}: ${error.message}`)
  return result
}

export const askHerdr = (socketPath: string, method: string, params: object): Promise<unknown> =>
  new Promise((resolve, reject) => {
    const received: Array<Buffer> = []
    let receivedBytes = 0
    let settled = false
    let hangUp = () => {}
    const settle = (outcome: () => unknown) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      hangUp()
      try {
        resolve(outcome())
      } catch (error) {
        reject(error)
      }
    }
    const fail = (error: unknown) =>
      settle(() => {
        throw error
      })
    const timer = setTimeout(() => fail(new Error(`herdr did not answer ${method}`)), ANSWER_TIMEOUT_MS)
    Bun.connect({
      unix: socketPath,
      socket: {
        open: (socket) => {
          if (settled) return void socket.end()
          hangUp = () => socket.end()
          socket.write(`${JSON.stringify({ id: method, method, params })}\n`)
        },
        data: (_socket, chunk) => {
          const end = chunk.indexOf(NEWLINE)
          received.push(end === -1 ? chunk : chunk.subarray(0, end))
          receivedBytes += chunk.length
          if (end !== -1) settle(() => resultOf(method, Buffer.concat(received).toString("utf8")))
          else if (receivedBytes > MAX_ANSWER_BYTES) fail(new Error(`herdr's answer to ${method} is too long`))
        },
        close: () => fail(new Error(`herdr closed the connection during ${method}`)),
        error: (_socket, error) => fail(error),
      },
    }).catch(fail)
  })

const PaneList = Schema.Struct({
  panes: Schema.Array(
    Schema.Struct({
      pane_id: Schema.String,
      tab_id: Schema.String,
      agent: Schema.optionalKey(Schema.NullOr(Schema.String)),
      agent_status: Schema.String,
      agent_session: Schema.optionalKey(
        Schema.NullOr(Schema.Struct({ agent: Schema.String, kind: Schema.String, value: Schema.String })),
      ),
    }),
  ),
})
const TabList = Schema.Struct({
  tabs: Schema.Array(Schema.Struct({ tab_id: Schema.String, label: Schema.optionalKey(Schema.NullOr(Schema.String)) })),
})
const TabCreated = Schema.Struct({ root_pane: Schema.Struct({ pane_id: Schema.String }) })
const decodePanes = Schema.decodeUnknownSync(PaneList)
const anything = (result: unknown) => result
const NOT_LISTENING = new Set(["ENOENT", "ECONNREFUSED"])

const notListening = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "code" in error && NOT_LISTENING.has(String(error.code))

const unavailable = (error: unknown) =>
  new Unavailable({ message: error instanceof Error ? error.message : String(error) })

const claudeSessionOf = (pane: (typeof PaneList.Type)["panes"][number]): string | undefined => {
  const session = pane.agent_session
  return pane.agent === "claude" && session?.agent === "claude" && session.kind === "id" ? session.value : undefined
}

export interface HerdrOpenInput {
  readonly sessionId: string
  readonly cwd: string
  readonly label: string
  readonly env: Readonly<Record<string, string>>
}

export interface HerdrShape {
  readonly tabs: Effect.Effect<HerdrTabs, Unavailable>
  readonly closeSession: (sessionId: string) => Effect.Effect<void, Unavailable>
  readonly openSession: (input: HerdrOpenInput) => Effect.Effect<void, Unavailable>
}

export class Herdr extends Context.Service<Herdr, HerdrShape>()("openbot/server/Herdr") {}

export const HerdrLayer = (options?: { readonly socketPath?: string }): Layer.Layer<Herdr> =>
  Layer.sync(Herdr, () => {
    const socketPath = options?.socketPath ?? herdrSocketPath()
    const askOrError = <A>(method: string, params: object, decode: (result: unknown) => A) =>
      Effect.tryPromise({
        try: async () => decode(await askHerdr(socketPath, method, params)),
        catch: (error) => error,
      })
    const ask = <A>(method: string, params: object, decode: (result: unknown) => A) =>
      Effect.mapError(askOrError(method, params, decode), unavailable)

    const tabs = Effect.gen(function* () {
      const [{ panes }, { tabs }] = yield* Effect.all(
        [askOrError("pane.list", {}, decodePanes), askOrError("tab.list", {}, Schema.decodeUnknownSync(TabList))],
        { concurrency: 2 },
      )
      const labels = new Map(tabs.map((tab) => [tab.tab_id, tab.label ?? ""]))
      return {
        running: true,
        tabs: panes.flatMap((pane): Array<HerdrTab> => {
          const sessionId = claudeSessionOf(pane)
          if (sessionId === undefined) return []
          return [{ sessionId, label: labels.get(pane.tab_id) || pane.tab_id, status: pane.agent_status }]
        }),
      }
    }).pipe(
      Effect.catchIf(notListening, () => Effect.succeed(NOT_RUNNING)),
      Effect.mapError(unavailable),
    )

    const closeSession = (sessionId: string) =>
      Effect.gen(function* () {
        const { panes } = yield* askOrError("pane.list", {}, decodePanes).pipe(
          Effect.catchIf(notListening, () => Effect.succeed({ panes: [] })),
          Effect.mapError(unavailable),
        )
        for (const pane of panes.filter((candidate) => claudeSessionOf(candidate) === sessionId))
          yield* ask("pane.close", { pane_id: pane.pane_id }, anything).pipe(
            Effect.mapError(
              (error) =>
                new Unavailable({
                  message: `herdr did not close the tab: ${error.message}. Close it in herdr, then press Continue again.`,
                }),
            ),
          )
      })

    const openSession = (input: HerdrOpenInput) =>
      Effect.gen(function* () {
        const created = yield* ask(
          "tab.create",
          { cwd: input.cwd, label: input.label, env: input.env, focus: true },
          Schema.decodeUnknownSync(TabCreated),
        )
        const paneId = created.root_pane.pane_id
        yield* ask(
          "pane.send_input",
          { pane_id: paneId, text: `claude --resume ${input.sessionId}`, keys: ["Enter"] },
          anything,
        ).pipe(
          Effect.catch((error) =>
            Effect.andThen(Effect.ignore(ask("pane.close", { pane_id: paneId }, anything)), Effect.fail(error)),
          ),
        )
      })

    return { tabs, closeSession, openSession }
  })
