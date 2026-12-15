import { afterEach, describe, expect, test } from "bun:test"
import { Cause, Effect, Exit, Option } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { askHerdr, Herdr, HerdrLayer, herdrSocketPath } from "../src/herdr.ts"

const SESSION_A = "11111111-1111-4111-8111-111111111111"
const SESSION_B = "22222222-2222-4222-8222-222222222222"

interface Request {
  readonly method: string
  readonly params: Record<string, unknown>
}

type Answer = { readonly result: unknown } | { readonly error: { readonly code: string; readonly message: string } }

const claudePane = (paneId: string, tabId: string, sessionId: string, status = "idle") => ({
  pane_id: paneId,
  tab_id: tabId,
  agent: "claude",
  agent_status: status,
  agent_session: { agent: "claude", kind: "id", source: "herdr:claude", value: sessionId },
})

const PANES = [
  claudePane("w1:p1", "w1:t1", SESSION_A, "working"),
  claudePane("w1:p2", "w1:t2", SESSION_B),
  claudePane("w1:p3", "w1:t3", SESSION_A),
  { pane_id: "w1:p4", tab_id: "w1:t4", agent_status: "unknown" },
  { ...claudePane("w1:p5", "w1:t4", SESSION_B), agent_session: { agent: "codex", kind: "id", value: SESSION_B } },
  { ...claudePane("w1:p6", "w1:t4", SESSION_B), agent_session: { agent: "claude", kind: "path", value: "/x" } },
]
const TABS = [
  { tab_id: "w1:t1", label: "pr thingy check" },
  { tab_id: "w1:t2", label: "the byte bug" },
  { tab_id: "w1:t3", label: null },
]

const folders: Array<string> = []
const servers: Array<{ stop: () => void }> = []

afterEach(() => {
  for (const server of servers.splice(0)) server.stop()
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
})

const fakeHerdr = (answer: (request: Request) => Answer | undefined) => {
  const folder = mkdtempSync(join(tmpdir(), "herdr-test-"))
  folders.push(folder)
  const socketPath = join(folder, "herdr.sock")
  const requests: Array<Request> = []
  const server = Bun.listen<{ received: string }>({
    unix: socketPath,
    socket: {
      open: (socket) => {
        socket.data = { received: "" }
      },
      data: (socket, chunk) => {
        socket.data.received += chunk.toString()
        const end = socket.data.received.indexOf("\n")
        if (end === -1) return
        const { id, method, params } = JSON.parse(socket.data.received.slice(0, end))
        requests.push({ method, params })
        const reply = answer({ method, params })
        if (reply !== undefined) socket.write(`${JSON.stringify({ id, ...reply })}\n`)
      },
    },
  })
  servers.push(server)
  return { socketPath, requests }
}

const listing = (request: Request): Answer | undefined => {
  if (request.method === "pane.list") return { result: { type: "pane_list", panes: PANES } }
  if (request.method === "tab.list") return { result: { type: "tab_list", tabs: TABS } }
  if (request.method === "tab.create")
    return { result: { type: "tab_created", tab: { tab_id: "w1:t9" }, root_pane: { pane_id: "w1:p9" } } }
  return { result: { type: "ok" } }
}

const rawHerdr = (parts: ReadonlyArray<Uint8Array>) => {
  const folder = mkdtempSync(join(tmpdir(), "herdr-test-"))
  folders.push(folder)
  const socketPath = join(folder, "herdr.sock")
  const server = Bun.listen({
    unix: socketPath,
    socket: {
      data: async (socket) => {
        for (const part of parts) {
          for (let sent = 0; sent < part.length;) {
            const written = socket.write(part.subarray(sent))
            sent += Math.max(written, 0)
            await Bun.sleep(written > 0 ? 0 : 1)
          }
          await Bun.sleep(20)
        }
      },
    },
  })
  servers.push(server)
  return socketPath
}

const opening = (listingsBeforeClaude: number | undefined) => {
  let typed = false
  let listings = 0
  return (request: Request): Answer | undefined => {
    if (request.method === "pane.send_input") typed = true
    if (
      request.method === "pane.list" &&
      typed &&
      listingsBeforeClaude !== undefined &&
      listings++ >= listingsBeforeClaude
    )
      return { result: { type: "pane_list", panes: [...PANES, claudePane("w1:p9", "w1:t9", SESSION_A)] } }
    return listing(request)
  }
}

const withHerdr = <A, E>(socketPath: string, use: Effect.Effect<A, E, Herdr>) =>
  Effect.runPromiseExit(use.pipe(Effect.provide(HerdrLayer({ socketPath, startWaitMs: 300 }))))

const errorOf = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) ? Option.getOrUndefined(Cause.findErrorOption(exit.cause)) : undefined

describe("herdr tabs", () => {
  test("lists each Claude pane by its session, with its tab label and status", async () => {
    const herdr = fakeHerdr(listing)
    const exit = await withHerdr(
      herdr.socketPath,
      Effect.flatMap(Herdr, (h) => h.tabs),
    )
    expect(Exit.isSuccess(exit) && exit.value).toEqual({
      running: true,
      tabs: [
        { sessionId: SESSION_A, label: "pr thingy check", status: "working" },
        { sessionId: SESSION_B, label: "the byte bug", status: "idle" },
        { sessionId: SESSION_A, label: "w1:t3", status: "idle" },
      ],
    })
  })

  test("no herdr socket means herdr is not running", async () => {
    const folder = mkdtempSync(join(tmpdir(), "herdr-test-"))
    folders.push(folder)
    const exit = await withHerdr(
      join(folder, "missing.sock"),
      Effect.flatMap(Herdr, (h) => h.tabs),
    )
    expect(Exit.isSuccess(exit) && exit.value).toEqual({ running: false, tabs: [] })
  })

  test("a herdr that refuses the listing counts as not running", async () => {
    const herdr = fakeHerdr(() => ({ error: { code: "internal", message: "broken" } }))
    const exit = await withHerdr(
      herdr.socketPath,
      Effect.flatMap(Herdr, (h) => h.tabs),
    )
    expect(Exit.isSuccess(exit) && exit.value).toEqual({ running: false, tabs: [] })
  })

  test("an answer split inside a character reads whole", async () => {
    const answer = JSON.stringify({ id: "pane.list", result: { panes: [], title: "✳ Upload" } })
    const cut = Buffer.from(answer).indexOf(Buffer.from("✳")) + 1
    const bytes = Buffer.from(`${answer}\n`)
    const socketPath = rawHerdr([bytes.subarray(0, cut), bytes.subarray(cut)])
    expect(await askHerdr(socketPath, "pane.list", {})).toEqual({ panes: [], title: "✳ Upload" })
  })

  test("an answer that never ends stops at the size limit", async () => {
    const socketPath = rawHerdr([Buffer.alloc(3 * 1024 * 1024, "x"), Buffer.alloc(3 * 1024 * 1024, "x")])
    await expect(askHerdr(socketPath, "pane.list", {})).rejects.toThrow("too long")
  })

  test("the socket path follows HERDR_SOCKET_PATH, else the default session", () => {
    expect(herdrSocketPath({ HERDR_SOCKET_PATH: "/run/h.sock" }, "/home/maya")).toBe("/run/h.sock")
    expect(herdrSocketPath({}, "/home/maya")).toBe("/home/maya/.config/herdr/herdr.sock")
  })
})

describe("closing a session in herdr", () => {
  test("closes every pane that holds the session and no other pane", async () => {
    const herdr = fakeHerdr(listing)
    const exit = await withHerdr(
      herdr.socketPath,
      Effect.flatMap(Herdr, (h) => h.closeSession(SESSION_A)),
    )
    expect(Exit.isSuccess(exit)).toBe(true)
    expect(herdr.requests.filter((r) => r.method === "pane.close").map((r) => r.params)).toEqual([
      { pane_id: "w1:p1" },
      { pane_id: "w1:p3" },
    ])
  })

  test("a refused close is an Unavailable error", async () => {
    const herdr = fakeHerdr((request) =>
      request.method === "pane.close" ? { error: { code: "pane_not_found", message: "gone" } } : listing(request),
    )
    const exit = await withHerdr(
      herdr.socketPath,
      Effect.flatMap(Herdr, (h) => h.closeSession(SESSION_B)),
    )
    expect(errorOf(exit)).toMatchObject({ _tag: "Unavailable", message: "herdr refused pane.close: gone" })
  })
})

describe("opening a session in herdr", () => {
  const open = (socketPath: string) =>
    withHerdr(
      socketPath,
      Effect.flatMap(Herdr, (h) =>
        h.openSession({ sessionId: SESSION_A, cwd: "/home/maya/src/app", label: "Fix it", env: { A: "b" } }),
      ),
    )

  test("creates a focused tab in the folder, types the resume command, and waits for Claude to hold the session", async () => {
    const herdr = fakeHerdr(opening(0))
    const exit = await open(herdr.socketPath)
    expect(Exit.isSuccess(exit)).toBe(true)
    expect(herdr.requests.slice(0, 2)).toEqual([
      {
        method: "tab.create",
        params: { cwd: "/home/maya/src/app", label: "Fix it", env: { A: "b" }, focus: true },
      },
      {
        method: "pane.send_input",
        params: { pane_id: "w1:p9", text: `claude --resume ${SESSION_A}`, keys: ["Enter"] },
      },
    ])
    expect(herdr.requests.some((r) => r.method === "pane.close")).toBe(false)
  })

  test("Claude that takes the session a moment later is waited for", async () => {
    const herdr = fakeHerdr(opening(1))
    const exit = await open(herdr.socketPath)
    expect(Exit.isSuccess(exit)).toBe(true)
    expect(herdr.requests.some((r) => r.method === "pane.close")).toBe(false)
  })

  test("a tab where Claude never takes the session is closed again", async () => {
    const herdr = fakeHerdr(opening(undefined))
    const exit = await open(herdr.socketPath)
    expect(errorOf(exit)).toMatchObject({ _tag: "Unavailable" })
    expect(herdr.requests.filter((r) => r.method === "pane.close").map((r) => r.params)).toEqual([{ pane_id: "w1:p9" }])
  })

  test("a tab that cannot take the command is closed again", async () => {
    const herdr = fakeHerdr((request) =>
      request.method === "pane.send_input" ? { error: { code: "pane_not_found", message: "no" } } : listing(request),
    )
    const exit = await open(herdr.socketPath)
    expect(errorOf(exit)).toMatchObject({ _tag: "Unavailable" })
    expect(herdr.requests.filter((r) => r.method === "pane.close").map((r) => r.params)).toEqual([{ pane_id: "w1:p9" }])
  })

  test("a tab herdr does not create gets no input", async () => {
    const herdr = fakeHerdr((request) =>
      request.method === "tab.create" ? { error: { code: "tab_create_failed", message: "no" } } : listing(request),
    )
    const exit = await open(herdr.socketPath)
    expect(Exit.isFailure(exit)).toBe(true)
    expect(herdr.requests.map((r) => r.method)).toEqual(["tab.create"])
  })
})
