import { getSessionInfo, getSessionMessages, listSessions } from "@anthropic-ai/claude-agent-sdk"
import { toTerminalItems, toTerminalSession } from "./terminalSessions.ts"

const [command, argument, limitArg] = process.argv.slice(2)
const limit = Number(limitArg)

const list = async () => {
  const sessions = await listSessions({ includeProgrammatic: false, limit })
  return sessions.flatMap((info) => {
    const session = toTerminalSession(info)
    return session === undefined ? [] : [session]
  })
}

const startedInATerminal = async (sessionId: string, cwd: string | undefined) => {
  const holds = (sessions: ReadonlyArray<{ readonly sessionId: string }>) =>
    sessions.some((info) => info.sessionId === sessionId)
  if (cwd !== undefined && holds(await listSessions({ dir: cwd, includeProgrammatic: false }))) return true
  return holds(await listSessions({ includeProgrammatic: false }))
}

const read = async (sessionId: string) => {
  const session = toTerminalSession(await getSessionInfo(sessionId))
  if (session === undefined || !(await startedInATerminal(sessionId, session.cwd))) return null
  const items = toTerminalItems(await getSessionMessages(sessionId))
  const kept = items.slice(-limit)
  return { session, items: kept, earlierOmitted: items.length - kept.length }
}

const answer = (): Promise<unknown> => {
  if (command === "list") return list()
  if (command === "read" && argument !== undefined) return read(argument)
  return Promise.reject(new Error(`Unknown terminal sessions command: ${command ?? "none"}`))
}

process.stdout.write(JSON.stringify(await answer()))
