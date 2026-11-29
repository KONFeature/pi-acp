import type {
  ContentBlock,
  McpServer,
  Notice,
  PermissionOption,
  SessionUpdate,
  ToolCallContent,
  ToolCallLocation,
  ToolKind
} from '@agentclientprotocol/sdk'
import { RequestError } from '@agentclientprotocol/sdk'
import { NO_CLIENT_FEATURES, type AcpClient, type ClientFeatures } from './client.js'
import { readFileSync } from 'node:fs'
import { isAbsolute, resolve as resolvePath } from 'node:path'
import {
  PiRpcProcess,
  PiRpcSpawnError,
  SESSION_STATS_TIMEOUT_MS,
  type PiExitInfo,
  type PiPromptDisposition,
  type PiRpcEvent,
  type PiSessionStats
} from '../pi-rpc/process.js'
import { maybeAuthRequiredError } from './auth-required.js'
import { SessionStore } from './session-store.js'
import { expandSlashCommand, type FileSlashCommand } from './slash-commands.js'
import {
  bashCommand,
  bashExitCode,
  bashOutputDelta,
  bashResultText,
  bashTerminalContent,
  bashTerminalExitMeta,
  bashTerminalInfoMeta,
  bashTerminalOutputMeta,
  isBashTool
} from './translate/bash.js'
import {
  DEFAULT_NOTIFY_TITLE,
  autoRetryEndFallback,
  autoRetrySucceededNotice,
  autoRetryStartNotice,
  extensionNotifyNotice,
  formatAutoRetryMessage,
  unsupportedUiRequestNotice
} from './translate/notice.js'
import { toolResultToText } from './translate/pi-tools.js'
import { dialogTimeoutMs, extensionDialogForm, type ExtensionDialogForm } from './translate/elicitation.js'
import { planUpdate, todoPlanEntries } from './translate/plan.js'
import {
  COMPACTION_START_TEXT,
  compactionFallbackEndText,
  compactionInProgressUpdate,
  compactionOutcomeUpdate,
  isManualCompactionEvent,
  parseCompactionEnd
} from './translate/pi-compaction.js'

type SessionCreateParams = {
  cwd: string
  mcpServers: McpServer[]
  conn: AcpClient
  clientFeatures?: ClientFeatures
  fileCommands?: import('./slash-commands.js').FileSlashCommand[]
  piCommand?: string
}

export type StopReason = 'end_turn' | 'cancelled' | 'error'

type PendingTurn = {
  title?: string
  resolve: (reason: StopReason) => void
  reject: (err: unknown) => void
}

type QueuedTurn = {
  message: string
  images: unknown[]
  title?: string
  resolve: (reason: StopReason) => void
  reject: (err: unknown) => void
}

type PermissionResponse = Awaited<ReturnType<AcpClient['requestPermission']>>

type HeldNotice = { notice: Notice; fallback?: { text: string; _meta?: Record<string, unknown> } }

const CONFIRM_PERMISSION_OPTIONS: PermissionOption[] = [
  { optionId: 'yes', name: 'Yes', kind: 'allow_once' },
  { optionId: 'no', name: 'No', kind: 'reject_once' }
]
const EXTENSION_UI_RAW_INPUT_KEYS = ['title', 'message', 'options', 'placeholder', 'prefill'] as const
const CHOICE_OPTION_PREFIX = 'choice-'

/**
 * Map pi's `stats.contextUsage` to an ACP `usage_update`. Returns null whenever pi
 * reports no trustworthy token count (e.g. `tokens: null` right after compaction) or
 * the values are not usable integers.
 */
function toUsageUpdate(stats: PiSessionStats | null | undefined): SessionUpdate | null {
  const used = stats?.contextUsage?.tokens
  const size = stats?.contextUsage?.contextWindow

  if (typeof used !== 'number' || !Number.isSafeInteger(used) || used < 0) return null
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0) return null

  return { sessionUpdate: 'usage_update', used, size }
}

function findUniqueLineNumber(text: string, needle: string): number | undefined {
  if (!needle) return undefined

  const first = text.indexOf(needle)
  if (first < 0) return undefined

  const second = text.indexOf(needle, first + needle.length)
  if (second >= 0) return undefined

  let line = 1
  for (let i = 0; i < first; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1
  }
  return line
}

function getToolPath(args: unknown): string | undefined {
  const record = args as { path?: unknown; file_path?: unknown } | null | undefined
  if (typeof record?.path === 'string') return record.path
  if (typeof record?.file_path === 'string') return record.file_path
  return undefined
}

// Match pi's current edit schema: { path, edits: [{ oldText, newText }] }, with
// legacy top-level oldText/newText still accepted. Pi also normalizes stringified edits.
// https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/src/core/tools/edit.ts
function getParsedEdits(args: unknown): Array<{ oldText: string; newText: string }> {
  const record = args as { oldText?: unknown; newText?: unknown; edits?: unknown } | null | undefined
  const parsed: Array<{ oldText: string; newText: string }> = []

  if (typeof record?.oldText === 'string' && typeof record?.newText === 'string') {
    parsed.push({ oldText: record.oldText, newText: record.newText })
  }

  let edits = record?.edits
  if (typeof edits === 'string') {
    try {
      edits = JSON.parse(edits) as unknown
    } catch {
      edits = undefined
    }
  }

  if (Array.isArray(edits)) {
    for (const edit of edits) {
      const item = edit as { oldText?: unknown; newText?: unknown } | null | undefined
      if (typeof item?.oldText === 'string' && typeof item?.newText === 'string') {
        parsed.push({ oldText: item.oldText, newText: item.newText })
      }
    }
  }

  return parsed
}

function getEditOldTexts(args: unknown): string[] {
  const record = args as { oldText?: unknown; edits?: unknown } | null | undefined
  const oldTexts = getParsedEdits(args).map(edit => edit.oldText)

  if (typeof record?.oldText === 'string' && !oldTexts.includes(record.oldText)) oldTexts.push(record.oldText)

  let edits = record?.edits
  if (typeof edits === 'string') {
    try {
      edits = JSON.parse(edits) as unknown
    } catch {
      edits = undefined
    }
  }

  if (Array.isArray(edits)) {
    for (const edit of edits) {
      const oldText = (edit as { oldText?: unknown } | null | undefined)?.oldText
      if (typeof oldText === 'string' && !oldTexts.includes(oldText)) oldTexts.push(oldText)
    }
  }

  return oldTexts
}

function toToolCallLocations(args: unknown, cwd: string, line?: number): ToolCallLocation[] | undefined {
  const path = getToolPath(args)
  if (!path) return undefined

  const resolvedPath = isAbsolute(path) ? path : resolvePath(cwd, path)
  return [{ path: resolvedPath, ...(typeof line === 'number' ? { line } : {}) }]
}

/** A session touched this recently is never evicted: it was likely just created or configured. */
export const IDLE_EVICTION_GRACE_MS = 60_000

/**
 * Idle sessions (and their pi processes) kept alive besides the current one.
 * `PI_ACP_MAX_IDLE_SESSIONS`, default 0: only the latest session stays warm, as upstream.
 */
export function getMaxIdleSessions(raw: string | undefined = process.env.PI_ACP_MAX_IDLE_SESSIONS): number {
  if (raw === undefined || raw.trim() === '') return 0
  const n = Number(raw)
  return Number.isSafeInteger(n) && n >= 0 ? n : 0
}

function onProcExit(proc: PiRpcProcess, handler: (info: PiExitInfo) => void): void {
  // Test doubles may not implement it.
  if (typeof proc.onExit === 'function') proc.onExit(handler)
}

export class SessionManager {
  private sessions = new Map<string, PiAcpSession>()
  private readonly store = new SessionStore()

  constructor(private readonly maxIdleSessions = getMaxIdleSessions()) {}

  /** Dispose all sessions and their underlying pi subprocesses. */
  disposeAll(): void {
    for (const [id] of this.sessions) this.close(id)
  }

  /** Get a registered session if it exists (no throw). */
  maybeGet(sessionId: string): PiAcpSession | undefined {
    return this.sessions.get(sessionId)
  }

  /**
   * Dispose a session's underlying pi process and remove it from the manager.
   * Used when clients explicitly reload a session and we want a fresh pi subprocess.
   */
  close(sessionId: string): void {
    const s = this.sessions.get(sessionId)
    if (!s) return
    try {
      s.proc.dispose?.()
    } catch {
      // ignore
    }
    this.sessions.delete(sessionId)
  }

  /**
   * Free pi processes of sessions the client left behind, least recently used first,
   * keeping `maxIdleSessions` of them besides `keepSessionId`. A busy or recently used
   * session is never closed, so concurrent sessions on one connection keep running.
   * A closed session is restored from its file on its next request.
   */
  evictIdleSessions(keepSessionId: string, now = Date.now()): void {
    const idle = [...this.sessions.values()]
      .filter(s => s.sessionId !== keepSessionId && !s.isBusy())
      .sort((a, b) => a.lastActivityAt - b.lastActivityAt)

    let excess = idle.length - this.maxIdleSessions
    for (const s of idle) {
      if (excess <= 0) break
      if (now - s.lastActivityAt < IDLE_EVICTION_GRACE_MS) continue
      this.close(s.sessionId)
      excess -= 1
    }
  }

  private register(session: PiAcpSession): void {
    this.sessions.set(session.sessionId, session)
    // A dead pi process is never reused: the next request on the session restores it.
    onProcExit(session.proc, () => {
      if (this.sessions.get(session.sessionId) === session) this.sessions.delete(session.sessionId)
    })
  }

  async create(params: SessionCreateParams): Promise<PiAcpSession> {
    // Let pi manage session persistence in its default location (~/.pi/agent/sessions/...)
    // so sessions are visible to the regular `pi` CLI.
    let proc: PiRpcProcess
    try {
      proc = await PiRpcProcess.spawn({
        cwd: params.cwd,
        piCommand: params.piCommand
      })
    } catch (e) {
      if (e instanceof PiRpcSpawnError) {
        throw RequestError.internalError({ code: e.code }, e.message)
      }
      throw e
    }

    let state: any = null
    try {
      state = (await proc.getState()) as any
    } catch {
      state = null
    }

    const sessionId = typeof state?.sessionId === 'string' ? state.sessionId : crypto.randomUUID()
    const sessionFile = typeof state?.sessionFile === 'string' ? state.sessionFile : null

    if (sessionFile) {
      this.store.upsert({ sessionId, cwd: params.cwd, sessionFile })
    }

    const session = new PiAcpSession({
      sessionId,
      cwd: params.cwd,
      mcpServers: params.mcpServers,
      proc,
      conn: params.conn,
      clientFeatures: params.clientFeatures,
      fileCommands: params.fileCommands ?? [],
      autoTitle: true,
      announced: false
    })

    this.register(session)
    return session
  }

  get(sessionId: string): PiAcpSession {
    const s = this.sessions.get(sessionId)
    if (!s) throw RequestError.invalidParams(`Unknown sessionId: ${sessionId}`)
    return s
  }

  /**
   * Used by session/load: create a session object bound to an existing sessionId/proc
   * if it isn't already registered.
   */
  getOrCreate(sessionId: string, params: SessionCreateParams & { proc: PiRpcProcess }): PiAcpSession {
    const existing = this.sessions.get(sessionId)
    if (existing) return existing

    const session = new PiAcpSession({
      sessionId,
      cwd: params.cwd,
      mcpServers: params.mcpServers,
      proc: params.proc,
      conn: params.conn,
      clientFeatures: params.clientFeatures,
      fileCommands: params.fileCommands ?? [],
      autoTitle: false
    })

    this.register(session)
    return session
  }
}

export class PiAcpSession {
  readonly sessionId: string
  readonly cwd: string
  readonly mcpServers: McpServer[]

  private startupInfo: string | null = null
  private startupInfoSent = false
  private initialTitlePending: boolean
  private lastPublishedTitle: string | null | undefined
  private titleUpdateQueue: Promise<void> = Promise.resolve()

  readonly proc: PiRpcProcess
  private readonly conn: AcpClient
  readonly clientFeatures: ClientFeatures
  private readonly fileCommands: FileSlashCommand[]
  private readonly createdAt = Date.now()
  private processExited = false

  // Used to map abort semantics to ACP stopReason.
  // Applies to the currently running turn.
  private cancelRequested = false

  // Current in-flight turn (if any). Additional prompts are queued.
  private pendingTurn: PendingTurn | null = null
  private readonly turnQueue: QueuedTurn[] = []
  // Track tool call statuses and ensure they are monotonic (pending -> in_progress -> completed).
  // Some pi events can arrive out of order (e.g. late toolcall_* deltas after execution starts),
  // and clients may hide progress if we ever downgrade back to `pending`.
  private currentToolCalls = new Map<string, 'pending' | 'in_progress'>()

  // Native compaction entry opened by `compaction_start`, closed by `compaction_end`.
  private activeCompactionId: string | null = null

  // pi can emit multiple `turn_end` and `agent_end` events for a single user prompt
  // when retry, compaction, or queued continuations run. The session-level prompt
  // completes only when `agent_settled` is emitted.
  private inAgentLoop = false

  // For ACP diff support: capture file contents before edit/write mutations,
  // then emit ToolCallContent {type:"diff"}. Compatible structured edit/write
  // events may need to be implemented in pi in the future.
  private fileSnapshots = new Map<string, { path: string; oldText: string | null }>()
  private fileMutationToolCallIds = new Set<string>()
  private bashToolCallIds = new Set<string>()
  private bashOutputSnapshots = new Map<string, string>()

  // Ensure `session/update` notifications are sent in order and can be awaited
  // before completing a `session/prompt` request.
  private lastEmit: Promise<void> = Promise.resolve()

  // Clients drop updates for a sessionId they don't know yet: notices raised while
  // session/new is still running are held until `markAnnounced()`.
  private announced: boolean
  private heldNotices: HeldNotice[] = []

  // Extension notifications raised before pi acknowledges a prompt. If pi reports the
  // prompt as `handled` (an extension command), they are that command's output.
  private promptAckPending = false
  private ackNotices: HeldNotice[] = []

  private readonly executingTools = new Map<string, string>()
  private readonly openDialogs = new Set<AbortController>()

  /** pi's auto-retry setting as last known by the adapter (get_state does not report it). */
  autoRetryEnabled: boolean | null = null

  constructor(opts: {
    sessionId: string
    cwd: string
    mcpServers: McpServer[]
    proc: PiRpcProcess
    conn: AcpClient
    clientFeatures?: ClientFeatures
    fileCommands?: FileSlashCommand[]
    autoTitle?: boolean
    announced?: boolean
  }) {
    this.sessionId = opts.sessionId
    this.cwd = opts.cwd
    this.mcpServers = opts.mcpServers
    this.proc = opts.proc
    this.conn = opts.conn
    this.clientFeatures = opts.clientFeatures ?? NO_CLIENT_FEATURES
    this.fileCommands = opts.fileCommands ?? []
    this.initialTitlePending = opts.autoTitle ?? false
    this.announced = opts.announced ?? true

    this.proc.onEvent(ev => this.handlePiEvent(ev))
    onProcExit(this.proc, info => this.handleProcessExit(info))
  }

  /** Running or queued work, in-flight RPC included: closing the session would lose it. */
  isBusy(): boolean {
    if (this.pendingTurn || this.turnQueue.length > 0 || this.inAgentLoop) return true
    return typeof this.proc.hasPendingRequests === 'function' && this.proc.hasPendingRequests()
  }

  get lastActivityAt(): number {
    const procActivity = typeof this.proc.lastActivityAt === 'number' ? this.proc.lastActivityAt : 0
    return Math.max(this.createdAt, procActivity)
  }

  /**
   * Settle the turn of a pi process that is gone (crash, kill, session close): without
   * this the ACP `session/prompt` would never be answered.
   */
  private handleProcessExit(info: PiExitInfo): void {
    this.processExited = true
    this.inAgentLoop = false
    this.cancelActiveCompaction()
    this.closeOpenDialogs()

    for (const t of this.turnQueue.splice(0, this.turnQueue.length)) t.resolve('cancelled')

    const turn = this.pendingTurn
    if (!turn) return
    this.pendingTurn = null

    void this.flushEmits().finally(() => {
      if (this.cancelRequested) {
        turn.resolve('cancelled')
        return
      }
      turn.reject(
        RequestError.internalError(
          { exitCode: info.code, signal: info.signal },
          `pi process exited during the turn (code=${info.code}, signal=${info.signal})`
        )
      )
    })
  }

  setStartupInfo(text: string) {
    this.startupInfo = text
    this.startupInfoSent = false
  }

  /**
   * Best-effort attempt to send startup info outside of a prompt turn.
   * Some clients (e.g. Zed) may only render agent messages once the UI is ready;
   * callers can invoke this shortly after session/new returns.
   */
  sendStartupInfoIfPending(): void {
    if (this.startupInfoSent || !this.startupInfo) return
    this.startupInfoSent = true

    this.emit({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: this.startupInfo }
    })
  }

  async prompt(message: string, images: unknown[] = [], title?: string): Promise<StopReason> {
    if (this.processExited) {
      throw RequestError.internalError({}, `pi process for session ${this.sessionId} is not running`)
    }

    // pi RPC mode disables slash command expansion, so we do it here.
    const expandedMessage = expandSlashCommand(message, this.fileCommands)

    const turnPromise = new Promise<StopReason>((resolve, reject) => {
      const queued: QueuedTurn = { message: expandedMessage, images, title, resolve, reject }

      // If a turn is already running, enqueue.
      if (this.pendingTurn) {
        this.turnQueue.push(queued)

        const queuedText = `Queued message (position ${this.turnQueue.length}).`
        this.notify({ severity: 'info', title: queuedText }, { text: queuedText })

        // Also publish queue depth via session info metadata.
        // This also not visible in the client
        this.emit({
          sessionUpdate: 'session_info_update',
          _meta: { piAcp: { queueDepth: this.turnQueue.length, running: true } }
        })

        return
      }

      // No turn is running; start immediately.
      this.startTurn(queued)
    })

    return turnPromise
  }

  async cancel(): Promise<void> {
    // Cancel current and clear any queued prompts.
    this.cancelRequested = true
    this.closeOpenDialogs()

    if (this.turnQueue.length) {
      const queued = this.turnQueue.splice(0, this.turnQueue.length)
      for (const t of queued) t.resolve('cancelled')

      this.notify({ severity: 'info', title: 'Cleared queued prompts.' }, { text: 'Cleared queued prompts.' })
      this.emit({
        sessionUpdate: 'session_info_update',
        _meta: { piAcp: { queueDepth: 0, running: Boolean(this.pendingTurn) } }
      })
    }

    // Abort the currently running turn (if any). If nothing is running, this is a no-op.
    await this.proc.abort()
  }

  wasCancelRequested(): boolean {
    return this.cancelRequested
  }

  async setSessionName(name: string): Promise<void> {
    return this.enqueueTitleUpdate(async () => {
      await this.proc.setSessionName(name)
      this.publishTitle(name)
    })
  }

  private enqueueTitleUpdate(update: () => Promise<void>): Promise<void> {
    const result = this.titleUpdateQueue.then(update)
    this.titleUpdateQueue = result.catch(() => {})
    return result
  }

  publishTitle(title: string | null, updatedAt: string | null = new Date().toISOString()): Promise<void> {
    if (this.lastPublishedTitle === title) return this.lastEmit
    this.lastPublishedTitle = title
    this.emit({
      sessionUpdate: 'session_info_update',
      title,
      ...(updatedAt ? { updatedAt } : {})
    })
    return this.lastEmit
  }

  private async maybeAutoTitle(title?: string): Promise<void> {
    if (!this.initialTitlePending || !title) return
    this.initialTitlePending = false

    try {
      await this.enqueueTitleUpdate(async () => {
        const state = (await this.proc.getState()) as { sessionName?: unknown } | null
        const currentTitle = typeof state?.sessionName === 'string' ? state.sessionName.trim() : ''
        if (currentTitle) {
          this.publishTitle(currentTitle)
          return
        }
        if (this.lastPublishedTitle) return

        await this.proc.setSessionName(title)
        this.publishTitle(title)
      })
    } catch {
      // Auto-titling is best-effort and must not fail the completed prompt.
    }
  }

  /** Sends `notice` to clients that support notices, else `fallback` (if any) as an agent message. */
  notify(notice: Notice, fallback?: { text: string; _meta?: Record<string, unknown> }): void {
    if (!this.announced) {
      this.heldNotices.push({ notice, fallback })
      return
    }
    if (this.clientFeatures.notices) {
      this.emit({ sessionUpdate: 'notice', ...notice })
      return
    }
    if (!fallback) return
    this.emit({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: fallback.text } satisfies ContentBlock,
      ...(fallback._meta ? { _meta: fallback._meta } : {})
    })
  }

  /** The client now knows the sessionId: deliver the notices held until then. */
  markAnnounced(): void {
    if (this.announced) return
    this.announced = true
    for (const { notice, fallback } of this.heldNotices.splice(0)) this.notify(notice, fallback)
  }

  private emitText(text: string, _meta?: Record<string, unknown>): void {
    this.emit({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text } satisfies ContentBlock,
      ...(_meta ? { _meta } : {})
    })
  }

  private emit(update: SessionUpdate): void {
    // Serialize update delivery.
    this.lastEmit = this.lastEmit
      .then(() =>
        this.conn.sessionUpdate({
          sessionId: this.sessionId,
          update
        })
      )
      .catch(() => {
        // Ignore notification errors (client may have gone away). We still want
        // prompt completion.
      })
  }

  private cancelActiveCompaction(): void {
    if (!this.activeCompactionId) return
    this.emit(compactionOutcomeUpdate(this.activeCompactionId, { status: 'cancelled' }))
    this.activeCompactionId = null
  }

  private handleCompactionStart(ev: PiRpcEvent): void {
    if (this.clientFeatures.compaction) {
      this.cancelActiveCompaction()
      this.activeCompactionId = crypto.randomUUID()
      this.emit(compactionInProgressUpdate(this.activeCompactionId))
      return
    }

    // Manual /compact reports its own result text.
    if (isManualCompactionEvent(ev)) return
    this.emit({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: COMPACTION_START_TEXT } satisfies ContentBlock
    })
  }

  private handleCompactionEnd(ev: PiRpcEvent): void {
    const outcome = parseCompactionEnd(ev)

    if (this.clientFeatures.compaction) {
      const compactionId = this.activeCompactionId ?? crypto.randomUUID()
      this.activeCompactionId = null
      this.emit(compactionOutcomeUpdate(compactionId, outcome))
    } else if (!isManualCompactionEvent(ev)) {
      this.emit({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: compactionFallbackEndText(outcome) } satisfies ContentBlock
      })
    }
  }

  private async flushEmits(): Promise<void> {
    await this.lastEmit
  }

  /**
   * Best-effort: publish the real pi context-window occupancy as ACP `usage_update`.
   * Queued updates are flushed even when the stats query fails or times out, so callers
   * can await this before resolving `session/prompt`.
   */
  async publishContextUsage(): Promise<void> {
    try {
      // Older/stubbed pi processes may not expose the stats RPC at all.
      if (typeof this.proc.getSessionStats === 'function') {
        const update = toUsageUpdate(await this.proc.getSessionStats(SESSION_STATS_TIMEOUT_MS))
        if (update) this.emit(update)
      }
    } catch {
      // Context usage is auxiliary; never fail or delay the turn because of it.
    }

    await this.flushEmits()
  }

  private async settleTurn(): Promise<void> {
    // Ensure all updates derived from pi events (plus the final usage update) are
    // delivered before we resolve the ACP `session/prompt` request.
    await this.publishContextUsage()

    const reason: StopReason = this.cancelRequested ? 'cancelled' : 'end_turn'
    this.pendingTurn?.resolve(reason)
    this.pendingTurn = null
    this.inAgentLoop = false

    // Start next queued prompt, if any.
    const next = this.turnQueue.shift()
    if (next) {
      this.emit({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `Starting queued message. (${this.turnQueue.length} remaining)` }
      })
      this.startTurn(next)
    } else {
      this.emit({
        sessionUpdate: 'session_info_update',
        _meta: { piAcp: { queueDepth: 0, running: false } }
      })
    }
  }

  private emitBashToolCall(params: {
    sessionUpdate: 'tool_call' | 'tool_call_update'
    toolCallId: string
    toolName: string
    args: unknown
    status: 'pending' | 'in_progress'
    locations?: ToolCallLocation[]
    includeTerminal: boolean
  }): void {
    this.bashToolCallIds.add(params.toolCallId)
    this.emit({
      sessionUpdate: params.sessionUpdate,
      toolCallId: params.toolCallId,
      title: bashCommand(params.args) ?? params.toolName,
      kind: 'execute',
      status: params.status,
      locations: params.locations,
      ...(params.includeTerminal ? { content: bashTerminalContent(params.toolCallId) } : {}),
      ...(params.includeTerminal ? { _meta: bashTerminalInfoMeta(params.toolCallId, this.cwd) } : {})
    })
  }

  private emitBashOutputUpdate(params: {
    toolCallId: string
    status: 'in_progress' | 'completed' | 'failed'
    result: unknown
    isError?: boolean
  }): void {
    const text = bashResultText(params.result)
    const previous = this.bashOutputSnapshots.get(params.toolCallId) ?? ''
    const delta = bashOutputDelta(previous, text)
    this.bashOutputSnapshots.set(params.toolCallId, text)

    this.emit({
      sessionUpdate: 'tool_call_update',
      toolCallId: params.toolCallId,
      status: params.status,
      _meta: {
        ...(delta ? bashTerminalOutputMeta(params.toolCallId, delta) : {}),
        ...(params.status === 'completed' || params.status === 'failed'
          ? bashTerminalExitMeta(params.toolCallId, bashExitCode(params.result, Boolean(params.isError)))
          : {})
      }
    })
  }

  private cleanupToolCall(toolCallId: string): void {
    this.executingTools.delete(toolCallId)
    this.currentToolCalls.delete(toolCallId)
    this.fileSnapshots.delete(toolCallId)
    this.fileMutationToolCallIds.delete(toolCallId)
    this.bashToolCallIds.delete(toolCallId)
    this.bashOutputSnapshots.delete(toolCallId)
  }

  private startTurn(t: QueuedTurn): void {
    this.cancelRequested = false
    this.inAgentLoop = false

    this.pendingTurn = { title: t.title, resolve: t.resolve, reject: t.reject }
    void this.maybeAutoTitle(t.title)

    // Publish queue depth (0 because we're starting the turn now).
    this.emit({
      sessionUpdate: 'session_info_update',
      _meta: { piAcp: { queueDepth: this.turnQueue.length, running: true } }
    })

    // Kick off pi, but completion is determined by pi events, not the RPC response.
    // The prompt RPC only acknowledges acceptance; retry, compaction, or queued
    // continuations may emit multiple `agent_end` events before `agent_settled`.
    this.promptAckPending = true
    const accepted = this.proc.prompt(t.message, t.images)
    accepted
      .then(disposition => this.handlePromptAccepted(disposition))
      .catch(() => {
        // A rejected prompt is handled below; settling a handled command is best-effort.
      })
    accepted.catch(err => {
      this.releaseAckNotices(false)
      // A dead process settles the turn in handleProcessExit.
      if (this.processExited || this.proc.exited === true) return
      // If the subprocess errors before we get `agent_settled`, treat as error unless cancelled.
      // Also ensure we flush any already-enqueued updates first.
      void this.flushEmits().finally(() => {
        // If this looks like an auth/config issue, surface AUTH_REQUIRED so clients can offer terminal login.
        const authErr = maybeAuthRequiredError(err)
        if (authErr) {
          this.pendingTurn?.reject(authErr)
        } else {
          const reason: StopReason = this.cancelRequested ? 'cancelled' : 'error'
          this.pendingTurn?.resolve(reason)
        }

        this.pendingTurn = null
        this.inAgentLoop = false

        // If the prompt failed, do not automatically proceed—pi may be unhealthy.
        // But we still clear the queueDepth metadata.
        this.emit({
          sessionUpdate: 'session_info_update',
          _meta: { piAcp: { queueDepth: this.turnQueue.length, running: false } }
        })
      })
      void err
    })
  }

  private releaseAckNotices(asCommandOutput: boolean): void {
    this.promptAckPending = false
    for (const { notice, fallback } of this.ackNotices.splice(0)) {
      if (asCommandOutput && fallback) this.emitText(fallback.text, fallback._meta)
      else this.notify(notice, fallback)
    }
  }

  /**
   * pi answers an extension command (`/blackhole`, ...) with `handled` and emits no
   * `agent_settled` unless the command started a run, so end the turn here.
   */
  private async handlePromptAccepted(disposition: PiPromptDisposition): Promise<void> {
    const handled = disposition === 'handled'
    this.releaseAckNotices(handled)
    if (!handled) return

    const turn = this.pendingTurn
    if (!turn || this.inAgentLoop) return
    try {
      const state = (await this.proc.getState()) as { isStreaming?: unknown } | null
      if (state?.isStreaming === true) return
    } catch {
      // Without pi's state, assume the command did not start a run.
    }
    if (this.pendingTurn === turn && !this.inAgentLoop) await this.settleTurn()
  }

  private handlePiEvent(ev: PiRpcEvent) {
    const type = String((ev as any).type ?? '')

    switch (type) {
      case 'session_info_changed': {
        const name = (ev as { name?: unknown }).name
        if (typeof name === 'string' || name === undefined) this.publishTitle(name ?? null)
        break
      }

      case 'message_update': {
        const ame = (ev as any).assistantMessageEvent

        // Stream assistant text.
        if (ame?.type === 'text_delta' && typeof ame.delta === 'string') {
          this.emit({
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: ame.delta } satisfies ContentBlock
          })
          break
        }

        if (ame?.type === 'thinking_delta' && typeof ame.delta === 'string') {
          this.emit({
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: ame.delta } satisfies ContentBlock
          })
          break
        }

        // Surface tool calls ASAP so clients (e.g. Zed) can show a tool-in-use/loading UI
        // while the model is still streaming tool call args.
        if (ame?.type === 'toolcall_start' || ame?.type === 'toolcall_delta' || ame?.type === 'toolcall_end') {
          const toolCall =
            // pi sometimes includes the tool call directly on the event
            (ame as any)?.toolCall ??
            // ...and always includes it in the partial assistant message at contentIndex
            (ame as any)?.partial?.content?.[(ame as any)?.contentIndex ?? 0]

          const toolCallId = String((toolCall as any)?.id ?? '')
          const toolName = String((toolCall as any)?.name ?? 'tool')

          if (toolCallId) {
            const rawInput =
              (toolCall as any)?.arguments && typeof (toolCall as any).arguments === 'object'
                ? (toolCall as any).arguments
                : (() => {
                    const s = String((toolCall as any)?.partialArgs ?? '')
                    if (!s) return undefined
                    try {
                      return JSON.parse(s)
                    } catch {
                      return { partialArgs: s }
                    }
                  })()

            const locations = toToolCallLocations(rawInput, this.cwd)
            const existingStatus = this.currentToolCalls.get(toolCallId)
            // IMPORTANT: never downgrade status (e.g. if we already marked in_progress via tool_execution_start).
            const status = existingStatus ?? 'pending'

            if (isBashTool(toolName)) {
              if (!existingStatus) this.currentToolCalls.set(toolCallId, 'pending')
              this.emitBashToolCall({
                sessionUpdate: existingStatus ? 'tool_call_update' : 'tool_call',
                toolCallId,
                toolName,
                args: rawInput,
                status,
                locations,
                includeTerminal: !existingStatus
              })
            } else if (!existingStatus) {
              this.currentToolCalls.set(toolCallId, 'pending')
              this.emit({
                sessionUpdate: 'tool_call',
                toolCallId,
                title: toolName,
                kind: toToolKind(toolName),
                status,
                locations,
                rawInput
              })
            } else {
              // Best-effort: keep rawInput updated while args are streaming.
              // Keep the existing status (pending or in_progress).
              this.emit({
                sessionUpdate: 'tool_call_update',
                toolCallId,
                status,
                locations,
                rawInput
              })
            }
          }

          break
        }

        // Ignore other delta/event types for now.
        break
      }

      case 'tool_execution_start': {
        const toolCallId = String((ev as any).toolCallId ?? crypto.randomUUID())
        const toolName = String((ev as any).toolName ?? 'tool')
        const args = (ev as any).args
        let line: number | undefined
        this.executingTools.set(toolCallId, toolName)

        if (isBashTool(toolName)) {
          const locations = toToolCallLocations(args, this.cwd)
          const existingStatus = this.currentToolCalls.get(toolCallId)
          this.currentToolCalls.set(toolCallId, 'in_progress')
          this.emitBashToolCall({
            sessionUpdate: existingStatus ? 'tool_call_update' : 'tool_call',
            toolCallId,
            toolName,
            args,
            status: 'in_progress',
            locations,
            includeTerminal: !existingStatus
          })
          break
        }

        // Capture pre-mutation file contents so we can emit a structured ACP diff.
        const isFileMutation = toolName === 'edit' || toolName === 'write'
        let snapshotOldText: string | null | undefined
        if (isFileMutation) {
          this.fileMutationToolCallIds.add(toolCallId)
          const p = getToolPath(args)
          if (p) {
            try {
              const abs = isAbsolute(p) ? p : resolvePath(this.cwd, p)
              snapshotOldText = readFileSync(abs, 'utf8')
              this.fileSnapshots.set(toolCallId, { path: p, oldText: snapshotOldText })

              if (toolName === 'edit') {
                for (const needle of getEditOldTexts(args)) {
                  line = findUniqueLineNumber(snapshotOldText, needle)
                  if (typeof line === 'number') break
                }
              }
            } catch {
              snapshotOldText = null
              this.fileSnapshots.set(toolCallId, { path: p, oldText: null })
            }
          }
        }

        const locations = toToolCallLocations(args, this.cwd, line)

        // If we already surfaced the tool call while the model streamed it, just transition.
        if (!this.currentToolCalls.has(toolCallId)) {
          this.currentToolCalls.set(toolCallId, 'in_progress')
          this.emit({
            sessionUpdate: 'tool_call',
            toolCallId,
            title: toolName,
            kind: toToolKind(toolName),
            status: 'in_progress',
            locations,
            rawInput: args
          })
        } else {
          this.currentToolCalls.set(toolCallId, 'in_progress')
          this.emit({
            sessionUpdate: 'tool_call_update',
            toolCallId,
            status: 'in_progress',
            locations,
            rawInput: args
          })
        }

        break
      }

      case 'tool_execution_update': {
        const toolCallId = String((ev as any).toolCallId ?? '')
        if (!toolCallId) break

        const partial = (ev as any).partialResult
        if (this.bashToolCallIds.has(toolCallId)) {
          this.emitBashOutputUpdate({ toolCallId, status: 'in_progress', result: partial })
          break
        }

        const text = this.fileMutationToolCallIds.has(toolCallId) ? '' : toolResultToText(partial)

        this.emit({
          sessionUpdate: 'tool_call_update',
          toolCallId,
          status: 'in_progress',
          content: text
            ? ([{ type: 'content', content: { type: 'text', text } }] satisfies ToolCallContent[])
            : undefined,
          ...(this.fileMutationToolCallIds.has(toolCallId) ? {} : { rawOutput: partial })
        })
        break
      }

      case 'tool_execution_end': {
        const toolCallId = String((ev as any).toolCallId ?? '')
        if (!toolCallId) break

        const result = (ev as any).result
        const isError = Boolean((ev as any).isError)
        if (this.bashToolCallIds.has(toolCallId)) {
          this.emitBashOutputUpdate({
            toolCallId,
            status: isError ? 'failed' : 'completed',
            result,
            isError
          })
          this.cleanupToolCall(toolCallId)
          break
        }

        const text = toolResultToText(result)

        const snapshot = this.fileSnapshots.get(toolCallId)
        let content: ToolCallContent[] | undefined
        let hasStructuredDiff = false

        if (!isError && snapshot) {
          try {
            const abs = isAbsolute(snapshot.path) ? snapshot.path : resolvePath(this.cwd, snapshot.path)
            const newText = readFileSync(abs, 'utf8')
            if (snapshot.oldText === null || newText !== snapshot.oldText) {
              hasStructuredDiff = true
              content = [
                {
                  type: 'diff',
                  path: snapshot.path,
                  oldText: snapshot.oldText,
                  newText
                }
              ]
            }
          } catch {
            // ignore; fall back to text only
          }
        }

        if (!content && !hasStructuredDiff && text) {
          content = [{ type: 'content', content: { type: 'text', text } }] satisfies ToolCallContent[]
        }

        this.emit({
          sessionUpdate: 'tool_call_update',
          toolCallId,
          status: isError ? 'failed' : 'completed',
          content,
          ...(hasStructuredDiff ? {} : { rawOutput: result })
        })

        const toolName = stringProp(ev, 'toolName') ?? this.executingTools.get(toolCallId) ?? ''
        const planEntries = isError ? null : todoPlanEntries(toolName, result)
        if (planEntries) this.emit(planUpdate(planEntries, this.clientFeatures.plan))

        this.cleanupToolCall(toolCallId)
        break
      }

      case 'extension_ui_request': {
        void this.handleExtensionUiRequest(ev).catch(() => {
          const id = stringProp(ev, 'id')
          if (!id) {
            return
          }

          void this.proc.sendExtensionUiResponse({ id, cancelled: true }).catch(() => {})
        })
        break
      }

      case 'auto_retry_start': {
        this.notify(autoRetryStartNotice(ev), { text: formatAutoRetryMessage(ev) })
        break
      }

      case 'auto_retry_end': {
        // A final retry failure decides the turn's outcome: keep it in the transcript, not in a notice.
        if (ev.success === false) {
          this.emit({
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: autoRetryEndFallback(ev) } satisfies ContentBlock
          })
        } else {
          this.notify(autoRetrySucceededNotice(ev), { text: autoRetryEndFallback(ev) })
        }
        break
      }

      case 'compaction_start':
      case 'auto_compaction_start': {
        this.handleCompactionStart(ev)
        break
      }

      case 'compaction_end':
      case 'auto_compaction_end': {
        this.handleCompactionEnd(ev)
        break
      }

      case 'agent_start': {
        this.inAgentLoop = true
        break
      }

      case 'turn_end': {
        // pi uses `turn_end` for sub-steps (e.g. tool_use) and will often start another turn.
        // Do NOT resolve the ACP `session/prompt` here; wait for `agent_settled`.
        break
      }

      case 'agent_end': {
        // One low-level run ended. Pi may still retry, compact, or process a queued
        // continuation, so keep the ACP turn open until `agent_settled`.
        this.inAgentLoop = false
        break
      }

      case 'agent_settled': {
        void this.settleTurn()
        break
      }

      default:
        break
    }
  }

  private async handleExtensionUiRequest(ev: PiRpcEvent): Promise<void> {
    const id = stringProp(ev, 'id')
    const method = stringProp(ev, 'method')
    if (!id) {
      return
    }

    const form = this.clientFeatures.elicitation ? extensionDialogForm(ev) : null
    if (form) {
      await this.handleExtensionDialogForm(id, ev, form)
      return
    }

    if (method === 'select') {
      await this.handleExtensionSelect(ev, id)
      return
    }

    if (method === 'confirm') {
      await this.handleExtensionConfirm(ev, id)
      return
    }

    if (method === 'input' || method === 'editor') {
      this.notify(unsupportedUiRequestNotice(method), {
        text: `Pi ${method} UI request is not supported in ACP yet; cancelling it.`
      })
      await this.proc.sendExtensionUiResponse({ id, cancelled: true })
      return
    }

    if (method === 'notify') {
      const held: HeldNotice = {
        notice: extensionNotifyNotice(ev),
        fallback: {
          text: stringProp(ev, 'message') ?? DEFAULT_NOTIFY_TITLE,
          _meta: { piAcp: { notify: { level: stringProp(ev, 'notifyType') ?? 'info' } } }
        }
      }
      if (this.promptAckPending) this.ackNotices.push(held)
      else this.notify(held.notice, held.fallback)
      await this.proc.sendExtensionUiResponse({ id, cancelled: true })
      return
    }

    await this.proc.sendExtensionUiResponse({ id, cancelled: true })
  }

  private async handleExtensionDialogForm(id: string, ev: PiRpcEvent, form: ExtensionDialogForm): Promise<void> {
    const controller = new AbortController()
    const timeoutMs = dialogTimeoutMs(ev)
    // pi resolves a timed-out dialog itself; close the client's form too.
    const timer = timeoutMs === null ? null : setTimeout(() => controller.abort(), timeoutMs)
    this.openDialogs.add(controller)

    const toolCallId = this.executingTools.size === 1 ? [...this.executingTools.keys()][0] : null
    try {
      const response = await this.conn.createElicitation(
        {
          mode: 'form',
          sessionId: this.sessionId,
          ...(toolCallId ? { toolCallId } : {}),
          message: form.message,
          requestedSchema: form.requestedSchema
        },
        controller.signal
      )
      await this.proc.sendExtensionUiResponse({ id, ...form.toAnswer(response) })
    } catch {
      await this.proc.sendExtensionUiResponse({ id, cancelled: true })
    } finally {
      if (timer) clearTimeout(timer)
      this.openDialogs.delete(controller)
    }
  }

  private closeOpenDialogs(): void {
    for (const controller of this.openDialogs) controller.abort()
    this.openDialogs.clear()
  }

  private async handleExtensionSelect(ev: PiRpcEvent, id: string): Promise<void> {
    const rawOptions = ev.options
    const options = Array.isArray(rawOptions) ? rawOptions.map(option => String(option)) : []
    if (!options.length) {
      await this.proc.sendExtensionUiResponse({ id, cancelled: true })
      return
    }

    const permissionOptions: PermissionOption[] = options.map((name, index) => ({
      optionId: `${CHOICE_OPTION_PREFIX}${index}`,
      name,
      kind: 'allow_once'
    }))

    const selected = await this.requestExtensionPermission(id, ev, permissionOptions)
    if (selected === null) {
      return
    }

    const selectedOptionId = selected.outcome.outcome === 'selected' ? selected.outcome.optionId : null
    const index = selectedOptionId === null ? null : optionIndex(selectedOptionId)
    const value = index === null ? null : (options.at(index) ?? null)
    await this.proc.sendExtensionUiResponse(value === null ? { id, cancelled: true } : { id, value })
  }

  private async handleExtensionConfirm(ev: PiRpcEvent, id: string): Promise<void> {
    const selected = await this.requestExtensionPermission(id, ev, CONFIRM_PERMISSION_OPTIONS)
    if (selected === null) {
      return
    }

    if (selected.outcome.outcome === 'cancelled') {
      await this.proc.sendExtensionUiResponse({ id, cancelled: true })
      return
    }

    await this.proc.sendExtensionUiResponse({ id, confirmed: selected.outcome.optionId === 'yes' })
  }

  private async requestExtensionPermission(
    id: string,
    ev: PiRpcEvent,
    options: PermissionOption[]
  ): Promise<PermissionResponse | null> {
    try {
      return await this.conn.requestPermission({
        sessionId: this.sessionId,
        toolCall: extensionUiToolCall(id, ev),
        options
      })
    } catch {
      await this.proc.sendExtensionUiResponse({ id, cancelled: true })
      return null
    }
  }
}

function extensionUiToolCall(id: string, ev: PiRpcEvent) {
  const method = stringProp(ev, 'method') ?? 'ui'
  const title = stringProp(ev, 'title') ?? `Pi ${method}`
  const rawInput: Record<string, unknown> = { method }

  for (const key of EXTENSION_UI_RAW_INPUT_KEYS) {
    if (Object.hasOwn(ev, key)) rawInput[key] = ev[key]
  }

  return {
    toolCallId: `pi-ui-${id}`,
    title,
    kind: 'other' as const,
    status: 'pending' as const,
    rawInput
  }
}

function stringProp(source: Record<string, unknown>, key: string): string | null {
  const value = source[key]
  return typeof value === 'string' ? value : null
}

function optionIndex(optionId: string): number | null {
  if (!optionId.startsWith(CHOICE_OPTION_PREFIX)) {
    return null
  }

  const rawIndex = optionId.slice(CHOICE_OPTION_PREFIX.length)
  if (!rawIndex) {
    return null
  }

  const index = Number(rawIndex)
  return Number.isSafeInteger(index) && index >= 0 && String(index) === rawIndex ? index : null
}

function toToolKind(toolName: string): ToolKind {
  switch (toolName) {
    case 'read':
      return 'read'
    case 'write':
    case 'edit':
      return 'edit'
    case 'bash':
      return 'execute'
    default:
      return 'other'
  }
}
