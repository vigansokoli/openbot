import { ChevronLeft, CornerUpLeft, MessageSquare, SquareTerminal, X } from "lucide-react"
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react"
import { useAtomRefresh, useAtomValue } from "@effect/atom-react"
import { Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { ConversationId, HerdrTab, HerdrTabs, TerminalItem, TerminalSession } from "@openbot/contracts"
import { formatTimestamp } from "@openbot/app-model"
import { herdrTabsAtom, terminalSessionsAtom, terminalTranscriptAtom } from "@openbot/client"
import { Icon, IconButton, PillButton, Spinner, cn } from "@openbot/ui"
import { Markdown } from "../chat/Markdown.tsx"
import { useLayoutMode } from "../app/layout.ts"
import { ConfirmDialog, ErrorLine, useCommand } from "../details/kit.tsx"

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

const herdrTabsOf = (herdr: HerdrTabs | undefined, sessionId: string): ReadonlyArray<HerdrTab> =>
  herdr?.tabs.filter((tab) => tab.sessionId === sessionId) ?? []

const herdrLine = (tabs: ReadonlyArray<HerdrTab>): string =>
  `Open in herdr: ${tabs.map((tab) => `${tab.label} (${tab.status})`).join(", ")}`

export const openLineOf = (session: TerminalSession, tabs: ReadonlyArray<HerdrTab>): string | undefined =>
  tabs.length > 0 ? herdrLine(tabs) : session.openInTerminal ? "Open in a terminal" : undefined

const tabNames = (tabs: ReadonlyArray<HerdrTab>): string =>
  `${tabs.length === 1 ? "tab" : "tabs"} ${tabs.map((tab) => `"${tab.label}"`).join(", ")}`

function useHerdrTabs(ms: number): HerdrTabs | undefined {
  const result = useAtomValue(herdrTabsAtom)
  useRefreshEvery(useAtomRefresh(herdrTabsAtom), ms, result.waiting)
  return lastGood(result)
}

function Header({
  title,
  subtitle,
  action,
  onBack,
  onClose,
}: {
  readonly title: string
  readonly subtitle?: string | undefined
  readonly action?: ReactNode
  readonly onBack?: (() => void) | undefined
  readonly onClose?: (() => void) | undefined
}): ReactNode {
  const mode = useLayoutMode()
  const phone = mode === "phone"
  return (
    <div
      className={cn(
        "mx-auto flex w-full max-w-[992px] shrink-0 flex-wrap items-center gap-2 px-4 pb-2.5",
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
      {action}
      {onClose && <IconButton icon={X} label="Close" size={36} onClick={onClose} data-testid="terminal-close" />}
    </div>
  )
}

const Centered = ({ children }: { readonly children: ReactNode }) => (
  <div className="flex justify-center px-3 py-16 text-center text-sm text-fg-tertiary">{children}</div>
)

function SessionRow({
  session,
  herdrTabs,
  onOpen,
}: {
  readonly session: TerminalSession
  readonly herdrTabs: ReadonlyArray<HerdrTab>
  readonly onOpen: () => void
}): ReactNode {
  const folder = folderOf(session.cwd)
  const openLine = openLineOf(session, herdrTabs)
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
      {openLine && (
        <span className="truncate text-xs text-fg-secondary" data-testid="terminal-open-line">
          {openLine}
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
  const herdr = useHerdrTabs(LIST_REFRESH_MS)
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
                <SessionRow
                  key={session.id}
                  session={session}
                  herdrTabs={herdrTabsOf(herdr, session.id)}
                  onOpen={() => onOpen(session.id)}
                />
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

function ContinueButton({
  sessionId,
  herdrTabs,
  onContinued,
}: {
  readonly sessionId: string
  readonly herdrTabs: ReadonlyArray<HerdrTab>
  readonly onContinued: (conversationId: ConversationId) => void
}): ReactNode {
  const continueHere = useCommand("terminalSessions.continue", sessionId)
  const [confirming, setConfirming] = useState<ReadonlyArray<HerdrTab>>()
  const run = async (closeHerdrTab: boolean) => {
    const r = await continueHere.run(closeHerdrTab ? { sessionId, closeHerdrTab } : { sessionId })
    if (!r.ok) return
    setConfirming(undefined)
    onContinued(r.value.directConversationId)
  }
  const shown = herdrTabs.length > 0 ? herdrTabs : (confirming ?? [])
  const midTurn = shown.some((tab) => tab.status === "working" || tab.status === "blocked")
  return (
    <>
      <PillButton
        size="md"
        variant="secondary"
        leadingIcon={MessageSquare}
        loading={continueHere.pending && !confirming}
        onClick={() => (herdrTabs.length > 0 ? setConfirming(herdrTabs) : void run(false))}
        data-testid="terminal-continue"
      >
        Continue here
      </PillButton>
      {continueHere.error && !confirming && <ErrorLine className="basis-full">{continueHere.error}</ErrorLine>}
      <ConfirmDialog
        open={confirming !== undefined}
        title="Close the herdr tab and continue here?"
        body={`This session is open in the herdr ${tabNames(shown)}.${
          midTurn ? " Claude is in the middle of a turn there, and closing the tab stops it." : ""
        } OpenBot closes that tab, then continues the session here.`}
        confirmLabel="Close tab and continue"
        danger={midTurn}
        pending={continueHere.pending}
        error={continueHere.error}
        onCancel={() => {
          setConfirming(undefined)
          continueHere.clearError()
        }}
        onConfirm={() => void run(true)}
      />
    </>
  )
}

function BackToHerdrButton({ sessionId, onOpened }: { readonly sessionId: string; readonly onOpened: () => void }) {
  const open = useCommand("terminalSessions.openInHerdr", sessionId)
  return (
    <>
      <PillButton
        size="md"
        variant="ghost"
        leadingIcon={CornerUpLeft}
        loading={open.pending}
        onClick={async () => {
          if ((await open.run({ sessionId })).ok) onOpened()
        }}
        data-testid="terminal-back-to-herdr"
      >
        Back to herdr
      </PillButton>
      {open.error && <ErrorLine className="basis-full">{open.error}</ErrorLine>}
    </>
  )
}

function SessionTranscript({
  sessionId,
  onBack,
  onContinued,
}: {
  readonly sessionId: string
  readonly onBack: () => void
  readonly onContinued: (conversationId: ConversationId) => void
}): ReactNode {
  const atom = terminalTranscriptAtom(sessionId)
  const result = useAtomValue(atom)
  useRefreshEvery(useAtomRefresh(atom), TRANSCRIPT_REFRESH_MS, result.waiting)
  const transcript = lastGood(result)
  const herdr = useHerdrTabs(TRANSCRIPT_REFRESH_MS)
  const refreshHerdr = useAtomRefresh(herdrTabsAtom)
  const herdrTabs = herdrTabsOf(herdr, sessionId)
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
      <Header
        title={transcript?.session.title ?? "Terminal session"}
        subtitle={[folder, herdrTabs.length > 0 && herdrLine(herdrTabs)].filter(Boolean).join(" · ")}
        action={
          <>
            {herdr?.running && herdrTabs.length === 0 && (
              <BackToHerdrButton sessionId={sessionId} onOpened={refreshHerdr} />
            )}
            <ContinueButton sessionId={sessionId} herdrTabs={herdrTabs} onContinued={onContinued} />
          </>
        }
        onBack={onBack}
      />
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
  onContinued,
  onClose,
}: {
  readonly sessionId: string | undefined
  readonly onOpen: (sessionId?: string | undefined) => void
  readonly onContinued: (conversationId: ConversationId) => void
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
        <SessionTranscript
          key={sessionId}
          sessionId={sessionId}
          onBack={() => onOpen(undefined)}
          onContinued={onContinued}
        />
      )}
    </main>
  )
}
