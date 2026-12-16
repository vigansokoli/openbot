import {
  TERMINAL_SESSIONS_LIMIT,
  TERMINAL_TRANSCRIPT_LIMIT,
  TerminalSession,
  type TerminalSession as TerminalSessionType,
  TerminalTranscript,
  type TerminalTranscript as TerminalTranscriptType,
} from "@openbot/contracts"
import { Schema } from "effect"
import { lstat, open, readdir, readFile, stat } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { profileEnv } from "./profile.ts"

const READER = fileURLToPath(new URL("./terminalSessionsReader.ts", import.meta.url))
const READER_TIMEOUT_MS = 15_000

type Env = Readonly<Record<string, string | undefined>>

const runReader = async (configDir: string, args: ReadonlyArray<string>, env: Env): Promise<unknown> => {
  const childEnv: Record<string, string> = {}
  for (const [key, value] of Object.entries(profileEnv(env, { configDir })))
    if (value !== undefined) childEnv[key] = value
  const proc = Bun.spawn([process.execPath, READER, ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: childEnv,
  })
  const timer = setTimeout(() => proc.kill("SIGKILL"), READER_TIMEOUT_MS)
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    if (code !== 0) throw new Error(`The terminal sessions reader exited with ${code}: ${stderr.trim().slice(0, 500)}`)
    return JSON.parse(stdout)
  } finally {
    clearTimeout(timer)
  }
}

const decodeSessions = Schema.decodeUnknownSync(Schema.Array(TerminalSession))
const decodeTranscript = Schema.decodeUnknownSync(Schema.NullOr(TerminalTranscript))

export const listClaudeTerminalSessions = async (
  configDir: string,
  env: Env = process.env,
): Promise<ReadonlyArray<TerminalSessionType>> =>
  decodeSessions(await runReader(configDir, ["list", "", String(TERMINAL_SESSIONS_LIMIT)], env))

export const readClaudeTerminalSession = async (
  configDir: string,
  sessionId: string,
  env: Env = process.env,
): Promise<TerminalTranscriptType | undefined> =>
  decodeTranscript(await runReader(configDir, ["read", sessionId, String(TERMINAL_TRANSCRIPT_LIMIT)], env)) ?? undefined

const ABSENT = new Set(["ENOENT", "ENOTDIR"])

const isAbsent = (error: unknown): boolean => {
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined
  return typeof code === "string" && ABSENT.has(code)
}

const sessionFiles = async (configDir: string, sessionId: string) => {
  const projects = join(configDir, "projects")
  const folders = await readdir(projects).catch((error: unknown) => {
    if (isAbsent(error)) return []
    throw error
  })
  let firstFailure: unknown
  const files: Array<{ readonly path: string; readonly size: number; readonly version: string }> = []
  for (const folder of folders) {
    const path = join(projects, folder, `${sessionId}.jsonl`)
    const file = await stat(path).catch((error: unknown) => {
      if (!isAbsent(error)) firstFailure ??= error
      return undefined
    })
    if (file?.isFile() && file.size > 0) files.push({ path, size: file.size, version: `${file.mtimeMs}:${file.size}` })
  }
  if (files.length === 0 && firstFailure !== undefined) throw firstFailure
  return files.length === 1 ? files[0] : undefined
}

const PROGRAMMATIC_ENTRYPOINTS = new Set(["sdk-cli", "sdk-ts", "sdk-py"])
const DAEMON_SESSION_KINDS = new Set(["daemon", "daemon-worker"])
const END_BYTES = 65_536
const LAST_REPLY_BYTES = 1_048_576

const readRange = async (path: string, from: number, length: number): Promise<string> => {
  const handle = await open(path, "r")
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(length), 0, length, from)
    return buffer.subarray(0, bytesRead).toString("utf8")
  } finally {
    await handle.close()
  }
}

const stringFields = (text: string, field: string): Array<string> =>
  [...text.matchAll(new RegExp(`"${field}": ?"((?:[^"\\\\]|\\\\.)*)"`, "g"))].map((match) => match[1]!)

const startedInATerminal = async (path: string, size: number): Promise<boolean> => {
  const head = await readRange(path, 0, END_BYTES)
  const tail = size > END_BYTES ? await readRange(path, size - END_BYTES, END_BYTES) : head
  const entrypoint = stringFields(head, "entrypoint")[0] ?? stringFields(tail, "entrypoint").at(-1)
  const firstEntry = head.split("\n").find((line) => line.includes('"parentUuid":')) ?? head
  const kind = stringFields(firstEntry, "sessionKind")[0]
  return !PROGRAMMATIC_ENTRYPOINTS.has(entrypoint ?? "") && !DAEMON_SESSION_KINDS.has(kind ?? "")
}

export const claudeTerminalSessionVersion = async (
  configDir: string,
  sessionId: string,
): Promise<string | undefined> => {
  const file = await sessionFiles(configDir, sessionId)
  return file !== undefined && (await startedInATerminal(file.path, file.size)) ? file.version : undefined
}

export interface TerminalSessionModel {
  readonly model?: string
  readonly effort?: string
}

const LastReply = Schema.Struct({
  type: Schema.Literal("assistant"),
  effort: Schema.optionalKey(Schema.String),
  message: Schema.Struct({ model: Schema.String }),
})
const decodeLastReply = Schema.decodeUnknownOption(Schema.fromJsonString(LastReply))

export const claudeTerminalSessionModel = async (
  configDir: string,
  sessionId: string,
): Promise<TerminalSessionModel> => {
  const file = await sessionFiles(configDir, sessionId)
  if (file === undefined) return {}
  const from = Math.max(0, file.size - LAST_REPLY_BYTES - 1)
  const lines = (await readRange(file.path, from, LAST_REPLY_BYTES + 1)).split("\n").slice(from > 0 ? 1 : 0)
  for (let i = lines.length - 1; i >= 0; i--) {
    const reply = decodeLastReply(lines[i]!)
    if (reply._tag === "None" || reply.value.message.model === "<synthetic>") continue
    const { model } = reply.value.message
    return reply.value.effort === undefined ? { model } : { model, effort: reply.value.effort }
  }
  return {}
}

const processStartOf = async (pid: number): Promise<string | undefined> => {
  const line = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => undefined)
  return line?.slice(line.lastIndexOf(")") + 2).split(" ")[19]
}

const isRunning = async (pid: number, procStart: unknown): Promise<boolean> => {
  const started = await processStartOf(pid)
  if (started !== undefined) return procStart === undefined || String(procStart) === started
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const MAX_MARKER_BYTES = 65_536

type SessionMarker = Readonly<Record<string, unknown>> & { readonly pid: number }

const runningMarkers = async (
  configDir: string,
  wanted: (marker: SessionMarker) => boolean,
): Promise<Array<SessionMarker>> => {
  const markers = join(configDir, "sessions")
  const names = await readdir(markers).catch((error: unknown) => {
    if (isAbsent(error)) return []
    throw error
  })
  const running: Array<SessionMarker> = []
  for (const name of names) {
    if (!name.endsWith(".json")) continue
    const path = join(markers, name)
    const file = await lstat(path).catch(() => undefined)
    if (!file?.isFile() || file.size > MAX_MARKER_BYTES) continue
    const marker: unknown = await readFile(path, "utf8")
      .then((text) => JSON.parse(text))
      .catch(() => undefined)
    if (typeof marker !== "object" || marker === null) continue
    const fields = marker as Record<string, unknown>
    if (typeof fields.pid !== "number") continue
    const withPid = fields as SessionMarker
    if (wanted(withPid) && (await isRunning(withPid.pid, withPid.procStart))) running.push(withPid)
  }
  return running
}

const runningHolders = (configDir: string, sessionId: string, ownPids: ReadonlySet<number> = new Set()) =>
  runningMarkers(configDir, (marker) => marker.sessionId === sessionId && !ownPids.has(marker.pid))

export const claudeSessionOpenInTerminal = async (
  configDir: string,
  sessionId: string,
  ownPids: ReadonlySet<number> = new Set(),
): Promise<boolean> => (await runningHolders(configDir, sessionId, ownPids)).length > 0

const startedFromACommandLine = ({ entrypoint }: SessionMarker): boolean =>
  typeof entrypoint !== "string" || !PROGRAMMATIC_ENTRYPOINTS.has(entrypoint)

export const claudeSessionOpenInCli = async (configDir: string, sessionId: string): Promise<boolean> =>
  (await runningHolders(configDir, sessionId)).some(startedFromACommandLine)

export const claudeSessionIdsOpenInCli = async (configDir: string): Promise<ReadonlySet<string>> => {
  const held = await runningMarkers(
    configDir,
    (marker) => typeof marker.sessionId === "string" && startedFromACommandLine(marker),
  )
  return new Set(held.map((marker) => String(marker.sessionId)))
}
