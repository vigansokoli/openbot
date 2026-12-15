import {
  TERMINAL_SESSIONS_LIMIT,
  TERMINAL_TRANSCRIPT_LIMIT,
  TerminalSession,
  type TerminalSession as TerminalSessionType,
  TerminalTranscript,
  type TerminalTranscript as TerminalTranscriptType,
} from "@openbot/contracts"
import { Schema } from "effect"
import { readdir, readFile, stat } from "node:fs/promises"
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

export const claudeTerminalSessionVersion = async (
  configDir: string,
  sessionId: string,
): Promise<string | undefined> => {
  const projects = join(configDir, "projects")
  const folders = await readdir(projects).catch((error: unknown) => {
    if (isAbsent(error)) return []
    throw error
  })
  let firstFailure: unknown
  for (const folder of folders) {
    const file = await stat(join(projects, folder, `${sessionId}.jsonl`)).catch((error: unknown) => {
      if (!isAbsent(error)) firstFailure ??= error
      return undefined
    })
    if (file?.isFile()) return `${file.mtimeMs}:${file.size}`
  }
  if (firstFailure !== undefined) throw firstFailure
  return undefined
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

export const claudeSessionOpenInTerminal = async (configDir: string, sessionId: string): Promise<boolean> => {
  const markers = join(configDir, "sessions")
  const names = await readdir(markers).catch((error: unknown) => {
    if (isAbsent(error)) return []
    throw error
  })
  for (const name of names) {
    if (!name.endsWith(".json")) continue
    const marker: unknown = await readFile(join(markers, name), "utf8")
      .then((text) => JSON.parse(text))
      .catch(() => undefined)
    if (typeof marker !== "object" || marker === null) continue
    const { sessionId: markedSession, pid, procStart } = marker as Record<string, unknown>
    if (markedSession === sessionId && typeof pid === "number" && (await isRunning(pid, procStart))) return true
  }
  return false
}
