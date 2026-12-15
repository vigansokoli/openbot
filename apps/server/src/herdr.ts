import { type HerdrTab, type HerdrTabs, Unavailable } from "@openbot/contracts"
import { Context, Effect, Layer, Schema } from "effect"
import { homedir } from "node:os"
import { join } from "node:path"

const ANSWER_TIMEOUT_MS = 3_000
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
    let received = ""
    let hangUp = () => {}
    const fail = (error: unknown) => {
      clearTimeout(timer)
      hangUp()
      reject(error)
    }
    const timer = setTimeout(() => fail(new Error(`herdr did not answer ${method}`)), ANSWER_TIMEOUT_MS)
    Bun.connect({
      unix: socketPath,
      socket: {
        open: (socket) => {
          hangUp = () => socket.end()
          socket.write(`${JSON.stringify({ id: method, method, params })}\n`)
        },
        data: (socket, chunk) => {
          received += chunk.toString()
          const end = received.indexOf("\n")
          if (end === -1) return
          clearTimeout(timer)
          try {
            resolve(resultOf(method, received.slice(0, end)))
          } catch (error) {
            reject(error)
          }
          socket.end()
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
const anything = (result: unknown) => result

interface ClaudePane {
  readonly paneId: string
  readonly tab: HerdrTab
}

export interface HerdrOpenInput {
  readonly sessionId: string
  readonly cwd: string
  readonly label: string
  readonly env: Readonly<Record<string, string>>
}

export interface HerdrShape {
  readonly tabs: Effect.Effect<HerdrTabs>
  readonly closeSession: (sessionId: string) => Effect.Effect<void, Unavailable>
  readonly openSession: (input: HerdrOpenInput) => Effect.Effect<void, Unavailable>
}

export class Herdr extends Context.Service<Herdr, HerdrShape>()("openbot/server/Herdr") {}

export const HerdrLayer = (options?: { readonly socketPath?: string }): Layer.Layer<Herdr> =>
  Layer.sync(Herdr, () => {
    const socketPath = options?.socketPath ?? herdrSocketPath()
    const ask = <A>(method: string, params: object, decode: (result: unknown) => A) =>
      Effect.tryPromise({
        try: async () => decode(await askHerdr(socketPath, method, params)),
        catch: (error) => new Unavailable({ message: error instanceof Error ? error.message : String(error) }),
      })

    const claudePanes = Effect.gen(function* () {
      const [{ panes }, { tabs }] = yield* Effect.all(
        [
          ask("pane.list", {}, Schema.decodeUnknownSync(PaneList)),
          ask("tab.list", {}, Schema.decodeUnknownSync(TabList)),
        ],
        { concurrency: 2 },
      )
      const labels = new Map(tabs.map((tab) => [tab.tab_id, tab.label ?? ""]))
      return panes.flatMap((pane): Array<ClaudePane> => {
        const session = pane.agent_session
        if (session?.agent !== "claude" || session.kind !== "id") return []
        const label = labels.get(pane.tab_id) || pane.tab_id
        return [{ paneId: pane.pane_id, tab: { sessionId: session.value, label, status: pane.agent_status } }]
      })
    })

    const tabs = claudePanes.pipe(
      Effect.map((panes): HerdrTabs => ({ running: true, tabs: panes.map((pane) => pane.tab) })),
      Effect.catch((error) => Effect.as(Effect.logDebug("herdr is not available", error), NOT_RUNNING)),
    )

    const closeSession = (sessionId: string) =>
      Effect.gen(function* () {
        const holding = (yield* claudePanes).filter((pane) => pane.tab.sessionId === sessionId)
        for (const pane of holding) yield* ask("pane.close", { pane_id: pane.paneId }, anything)
      })

    const openSession = (input: HerdrOpenInput) =>
      Effect.gen(function* () {
        const created = yield* ask(
          "tab.create",
          { cwd: input.cwd, label: input.label, env: input.env, focus: true },
          Schema.decodeUnknownSync(TabCreated),
        )
        yield* ask(
          "pane.send_input",
          { pane_id: created.root_pane.pane_id, text: `claude --resume ${input.sessionId}`, keys: ["Enter"] },
          anything,
        )
      })

    return { tabs, closeSession, openSession }
  })
