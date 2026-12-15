import {
  TERMINAL_SESSIONS_LIMIT,
  TERMINAL_TRANSCRIPT_LIMIT,
  TerminalSession,
  type TerminalSession as TerminalSessionType,
  TerminalTranscript,
  type TerminalTranscript as TerminalTranscriptType,
} from "@openbot/contracts"
import { Schema } from "effect"
import { readdir, stat } from "node:fs/promises"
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
