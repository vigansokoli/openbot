import { Schema } from "effect"

export const TERMINAL_SESSIONS_LIMIT = 200
export const TERMINAL_TRANSCRIPT_LIMIT = 300

export const TerminalSession = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  cwd: Schema.optionalKey(Schema.String),
  gitBranch: Schema.optionalKey(Schema.String),
  lastModified: Schema.Number,
  createdAt: Schema.optionalKey(Schema.Number),
  openInTerminal: Schema.optionalKey(Schema.Boolean),
})
export type TerminalSession = typeof TerminalSession.Type

export const TerminalItem = Schema.Struct({
  key: Schema.String,
  kind: Schema.Literals(["user", "assistant", "tool"]),
  text: Schema.String,
  toolName: Schema.optionalKey(Schema.String),
  at: Schema.optionalKey(Schema.Number),
})
export type TerminalItem = typeof TerminalItem.Type

export const TerminalTranscript = Schema.Struct({
  session: TerminalSession,
  items: Schema.Array(TerminalItem),
  earlierOmitted: Schema.Number,
})
export type TerminalTranscript = typeof TerminalTranscript.Type

export const HerdrTab = Schema.Struct({
  sessionId: Schema.String,
  label: Schema.String,
  status: Schema.String,
})
export type HerdrTab = typeof HerdrTab.Type

export const HerdrTabs = Schema.Struct({
  running: Schema.Boolean,
  tabs: Schema.Array(HerdrTab),
})
export type HerdrTabs = typeof HerdrTabs.Type
