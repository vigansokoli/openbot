import { ChevronLeft, SquareTerminal, X } from "lucide-react"
import { type ReactNode, useEffect, useLayoutEffect, useRef } from "react"
import { useAtomRefresh, useAtomValue } from "@effect/atom-react"
import { Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { TerminalItem, TerminalSession } from "@openbot/contracts"
import { formatTimestamp } from "@openbot/app-model"
import { terminalSessionsAtom, terminalTranscriptAtom } from "@openbot/client"
import { Icon, IconButton, Spinner, cn } from "@openbot/ui"
import { Markdown } from "../chat/Markdown.tsx"
import { useLayoutMode } from "../app/layout.ts"

const LIST_REFRESH_MS = 10_000
const TRANSCRIPT_REFRESH_MS = 3_000
const NEAR_BOTTOM_PX = 120

function useRefreshEvery(refresh: () => void, ms: number, busy: boolean): void {
  useEffect(() => {
    if (busy) return
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") refresh()
    }, ms)
    return () => clearInterval(timer)
  }, [refresh, ms, busy])
}

const lastGood = <A, E>(result: AsyncResult.AsyncResult<A, E>): A | undefined =>
  Option.getOrUndefined(AsyncResult.value(result))

const folderOf = (cwd: string | undefined): string | undefined => cwd?.replace(/^\/home\/[^/]+/, "~")

function Header({
  title,
  subtitle,
  onBack,
  onClose,
}: {
  readonly title: string
  readonly subtitle?: string | undefined
  readonly onBack?: (() => void) | undefined
  readonly onClose?: (() => void) | undefined
}): ReactNode {
  const mode = useLayoutMode()
  const phone = mode === "phone"
  return (
    <div
      className={cn(
        "mx-auto flex w-full max-w-[992px] shrink-0 items-center gap-2 px-4 pb-2.5",
        phone
          ? "pt-[calc(6px+env(safe-area-inset-top))]"
          : mode === "tablet"
            ? "pt-[calc(12px+env(safe-area-inset-top))]"
            : "pt-4",
      )}
    >
      {onBack && <IconButton icon={ChevronLeft} label="Back" size={44} className="-ms-2" onClick={onBack} />}
      <Icon icon={SquareTerminal} size="md" className="shrink-0 text-icon-secondary" />
      <div className="min-w-0 flex-1">
        <h1 className="truncate text-base font-medium text-fg">{title}</h1>
        {subtitle && <p className="truncate text-xs text-fg-tertiary">{subtitle}</p>}
      </div>
      {onClose && <IconButton icon={X} label="Close" size={36} onClick={onClose} data-testid="terminal-close" />}
    </div>
  )
}

const Centered = ({ children }: { readonly children: ReactNode }) => (
  <div className="flex justify-center px-3 py-16 text-center text-sm text-fg-tertiary">{children}</div>
)

function SessionRow({
  session,
  onOpen,
}: {
  readonly session: TerminalSession
  readonly onOpen: () => void
}): ReactNode {
  const folder = folderOf(session.cwd)
  return (
    <button
      type="button"
      onClick={onOpen}
      className="flex w-full flex-col gap-0.5 rounded-lg px-3 py-2.5 text-start transition-colors duration-100 hover:bg-hover focus-visible:bg-hover focus-visible:outline-none"
      data-testid="terminal-session-row"
    >
      <span className="flex items-baseline gap-2">
        <span className="min-w-0 flex-1 truncate text-sm text-fg">{session.title}</span>
        <span className="shrink-0 text-xs text-fg-tertiary">{formatTimestamp(session.lastModified)}</span>
      </span>
      {folder && (
        <span className="truncate font-mono text-xs text-fg-tertiary">
          {folder}
          {session.gitBranch && session.gitBranch !== "HEAD" ? ` · ${session.gitBranch}` : ""}
        </span>
      )}
    </button>
  )
}

function SessionList({
  onOpen,
  onClose,
}: {
  readonly onOpen: (sessionId: string) => void
  readonly onClose: () => void
}): ReactNode {
  const phone = useLayoutMode() === "phone"
  const result = useAtomValue(terminalSessionsAtom)
  useRefreshEvery(useAtomRefresh(terminalSessionsAtom), LIST_REFRESH_MS, result.waiting)
  const sessions = lastGood(result)
  return (
    <>
      <Header
        title="Terminal sessions"
        subtitle="Claude Code sessions on this computer, read-only"
        onBack={phone ? onClose : undefined}
        onClose={phone ? undefined : onClose}
      />
      <div className="min-h-0 flex-1 overflow-y-auto scrollbar-thin">
        <div className="mx-auto flex w-full max-w-[992px] flex-col px-2 pb-8">
          {sessions !== undefined ? (
            sessions.length === 0 ? (
              <Centered>No Claude Code sessions found on this computer.</Centered>
            ) : (
              sessions.map((session) => (
                <SessionRow key={session.id} session={session} onOpen={() => onOpen(session.id)} />
              ))
            )
          ) : AsyncResult.isFailure(result) ? (
            <Centered>The terminal sessions could not be read.</Centered>
          ) : (
            <Centered>
              <Spinner />
            </Centered>
          )}
        </div>
      </div>
    </>
  )
}

function Item({ item }: { readonly item: TerminalItem }): ReactNode {
  if (item.kind === "user")
    return (
      <div className="flex justify-end">
        <div className="max-w-[85%] whitespace-pre-wrap break-words rounded-2xl bg-secondary px-3.5 py-2 text-sm text-fg">
          {item.text}
        </div>
      </div>
    )
  if (item.kind === "tool")
    return (
      <div className="flex min-w-0 items-baseline gap-2 px-1 font-mono text-xs text-fg-tertiary">
        <span className="shrink-0 text-fg-secondary">{item.toolName ?? "tool"}</span>
        <span className="min-w-0 truncate">{item.text}</span>
      </div>
    )
  return <Markdown text={item.text} className="px-1 text-sm text-fg" />
}

function SessionTranscript({
  sessionId,
  onBack,
}: {
  readonly sessionId: string
  readonly onBack: () => void
}): ReactNode {
  const atom = terminalTranscriptAtom(sessionId)
  const result = useAtomValue(atom)
  useRefreshEvery(useAtomRefresh(atom), TRANSCRIPT_REFRESH_MS, result.waiting)
  const transcript = lastGood(result)
  const scroller = useRef<HTMLDivElement>(null)
  const pinned = useRef(true)
  const lastKey = transcript?.items.at(-1)?.key

  useLayoutEffect(() => {
    const el = scroller.current
    if (el && pinned.current && lastKey !== undefined) el.scrollTop = el.scrollHeight
  }, [lastKey])

  const folder = folderOf(transcript?.session.cwd)
  return (
    <>
      <Header title={transcript?.session.title ?? "Terminal session"} subtitle={folder} onBack={onBack} />
      <div
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget
          pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX
        }}
        className="min-h-0 flex-1 overflow-y-auto scrollbar-thin"
        data-testid="terminal-transcript"
      >
        <div className="mx-auto flex w-full max-w-[992px] flex-col gap-3 px-4 pb-8">
          {transcript !== undefined ? (
            <>
              {transcript.earlierOmitted > 0 && (
                <p className="text-center text-xs text-fg-tertiary">
                  {transcript.earlierOmitted} earlier steps are not shown.
                </p>
              )}
              {transcript.items.map((item) => (
                <Item key={item.key} item={item} />
              ))}
            </>
          ) : AsyncResult.isFailure(result) ? (
            <Centered>This session could not be read.</Centered>
          ) : (
            <Centered>
              <Spinner />
            </Centered>
          )}
        </div>
      </div>
    </>
  )
}

export function TerminalView({
  sessionId,
  onOpen,
  onClose,
}: {
  readonly sessionId: string | undefined
  readonly onOpen: (sessionId?: string | undefined) => void
  readonly onClose: () => void
}): ReactNode {
  return (
    <main
      className="relative flex h-full min-w-0 flex-col bg-chrome"
      aria-label="Terminal sessions"
      data-testid="terminal-view"
    >
      {sessionId === undefined ? (
        <SessionList onOpen={onOpen} onClose={onClose} />
      ) : (
        <SessionTranscript key={sessionId} sessionId={sessionId} onBack={() => onOpen(undefined)} />
      )}
    </main>
  )
}
