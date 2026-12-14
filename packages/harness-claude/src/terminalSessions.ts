import type { TerminalItem, TerminalSession } from "@openbot/contracts"

const ITEM_TEXT_LIMIT = 8_000
const TOOL_SUMMARY_LIMIT = 200
const SYSTEM_REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/g
const HARNESS_ONLY_PREFIXES = ["<task-notification>"]
const TOOL_SUMMARY_FIELDS = ["description", "command", "file_path", "path", "pattern", "url", "query", "prompt"]

type Fields = Record<string, unknown>

const isFields = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const nonEmpty = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : undefined

const clip = (text: string, limit: number): string => (text.length > limit ? `${text.slice(0, limit)}…` : text)

const timeOf = (value: unknown): number | undefined => {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value !== "string") return undefined
  const parsed = Date.parse(value)
  return Number.isNaN(parsed) ? undefined : parsed
}

export const toTerminalSession = (info: unknown): TerminalSession | undefined => {
  if (!isFields(info)) return undefined
  const id = nonEmpty(info.sessionId)
  const lastModified = timeOf(info.lastModified)
  if (id === undefined || lastModified === undefined) return undefined
  const cwd = nonEmpty(info.cwd)
  const gitBranch = nonEmpty(info.gitBranch)
  const createdAt = timeOf(info.createdAt)
  return {
    id,
    title: nonEmpty(info.customTitle) ?? nonEmpty(info.summary) ?? nonEmpty(info.firstPrompt) ?? "Untitled session",
    ...(cwd !== undefined ? { cwd } : {}),
    ...(gitBranch !== undefined ? { gitBranch } : {}),
    lastModified,
    ...(createdAt !== undefined ? { createdAt } : {}),
  }
}

const ownerText = (raw: string): string | undefined => {
  const text = raw.replace(SYSTEM_REMINDER, "").trim()
  if (text === "" || HARNESS_ONLY_PREFIXES.some((prefix) => text.startsWith(prefix))) return undefined
  return clip(text, ITEM_TEXT_LIMIT)
}

const toolSummary = (input: unknown): string => {
  if (!isFields(input)) return ""
  for (const field of TOOL_SUMMARY_FIELDS) {
    const value = nonEmpty(input[field])
    if (value !== undefined) return clip(value.split("\n")[0] ?? value, TOOL_SUMMARY_LIMIT)
  }
  return ""
}

const userItems = (key: string, content: unknown, at: number | undefined): ReadonlyArray<TerminalItem> => {
  const texts =
    typeof content === "string"
      ? [content]
      : Array.isArray(content)
        ? content.flatMap((block) =>
            isFields(block) && block.type === "text" && typeof block.text === "string" ? [block.text] : [],
          )
        : []
  return texts.flatMap((raw, index) => {
    const text = ownerText(raw)
    return text === undefined
      ? []
      : [{ key: `${key}:${index}`, kind: "user" as const, text, ...(at !== undefined ? { at } : {}) }]
  })
}

const assistantItems = (key: string, content: unknown, at: number | undefined): ReadonlyArray<TerminalItem> => {
  if (!Array.isArray(content)) return []
  const stamp = at !== undefined ? { at } : {}
  return content.flatMap((block, index): ReadonlyArray<TerminalItem> => {
    if (!isFields(block)) return []
    const itemKey = `${key}:${index}`
    if (block.type === "text") {
      const text = nonEmpty(block.text)
      return text === undefined
        ? []
        : [{ key: itemKey, kind: "assistant", text: clip(text, ITEM_TEXT_LIMIT), ...stamp }]
    }
    if (block.type === "tool_use") {
      const toolName = nonEmpty(block.name) ?? "tool"
      return [{ key: itemKey, kind: "tool", text: toolSummary(block.input), toolName, ...stamp }]
    }
    return []
  })
}

export const toTerminalItems = (messages: ReadonlyArray<unknown>): ReadonlyArray<TerminalItem> =>
  messages.flatMap((message, index): ReadonlyArray<TerminalItem> => {
    if (!isFields(message) || nonEmpty(message.parent_tool_use_id) !== undefined) return []
    const body = isFields(message.message) ? message.message : undefined
    if (body === undefined) return []
    const key = nonEmpty(message.uuid) ?? `message-${index}`
    const at = timeOf(message.timestamp)
    if (message.type === "user") return userItems(key, body.content, at)
    if (message.type === "assistant") return assistantItems(key, body.content, at)
    return []
  })
