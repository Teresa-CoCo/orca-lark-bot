import { spawn, type ChildProcessWithOutputStreams } from 'node:child_process'
import { access } from 'node:fs/promises'
import { join } from 'node:path'

const DEFAULT_CLI_TIMEOUT_MS = 10_000
export const POLL_CLI_TIMEOUT_MS = 6_000
export const MAX_CONCURRENT_CLI = 2
const AUTOMATION_CACHE_TTL_MS = 60_000
const BOT_WORK_CACHE_TTL_MS = 15_000
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SQLITE_UTC_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/

export interface LocalOrcaBotInfo {
  name: string
  id?: string
}

export type OrcaChatCheckResult =
  | { status: 'ready' }
  | { status: 'closed_or_missing'; reason: string }
  | { status: 'cli_unavailable'; reason: string }

export type OrcaSendToChatResult =
  | { ok: true; requestId?: string; delivery?: string }
  | { ok: false; code: 'closed_or_missing' | 'cli_unavailable' | 'send_failed'; error: string }

export interface OrcaSessionTranscriptEntry {
  kind: string
  role?: string
  text?: string
  name?: string
  state?: string
  shortened?: boolean
}

export interface OrcaSessionReadResult {
  ok: boolean
  cliUnavailable?: boolean
  notFound?: boolean
  error?: string
  orcaSessionId?: string
  /** `'working' | 'done' | undefined` — never assume `undefined` means `'done'`. */
  state?: string
  limited?: boolean
  entries: OrcaSessionTranscriptEntry[]
}

export interface OrcaSessionShowResult {
  ok: boolean
  cliUnavailable?: boolean
  notFound?: boolean
  error?: string
  places: Array<{ state?: string; updatedAt?: number }>
}

export interface OrcaWebhookRunStatus {
  id: string
  runNumber?: number
  status: string
  chatSessionId?: string
  error?: string | null
  outputSnapshotText?: string
  startedAt?: number
  dispatchedAt?: number
}

export interface OrcaActiveWorkerInfo {
  dispatchId: string
  taskId: string
  runId?: string
  workerState?: string
  dispatchStatus?: string
  terminalState?: string
  parentTaskId?: string | null
  providerId?: string
  model?: string
  workspace?: string
  stageActivity?: string
  stageDetail?: string
  outcome?: string
  livenessObservedAt?: number
  evidenceLastObservedAt?: number
  attentionRequiresAction?: boolean
  attentionCategories?: string[]
}

export interface OrcaDispatchLineageInfo {
  dispatchId: string
  taskId: string
  runId?: string
  assigneeOrcaSessionId?: string | null
  creatorOrcaSessionId: string | null
  creatorDispatchId: string | null
  depth: number
  status?: string
  createdAtMs: number | null
  dispatchedAtMs: number | null
  completedAtMs: number | null
  progressNote?: string
  progressUpdatedAtMs?: number | null
}

export interface OrcaBotWorkItem {
  dispatchId: string
  title?: string
  agent?: string
  state?: string
  progressNote?: string
  progressUpdatedAtMs?: number | null
  workspace?: string
  startedAtMs?: number | null
}

export interface OrcaWorkerTranscriptBlock {
  type: string
  name?: string
  input?: Record<string, unknown>
  state?: string
  text?: string
  isError?: boolean
  output?: string
}

export interface OrcaWorkerTranscriptMessage {
  timestamp?: number
  role?: string
  blocks: OrcaWorkerTranscriptBlock[]
}

export interface OrcaWorkerReadResult {
  ok: boolean
  cliUnavailable?: boolean
  sourceChanged?: boolean
  notFound?: boolean
  error?: string
  source?: string
  cursor?: string
  waitingOnHuman?: boolean
  messages: OrcaWorkerTranscriptMessage[]
  terminalLines: string[]
  terminalOutput?: string
}

export interface OrcaSessionClient {
  listLocalBots(): Promise<LocalOrcaBotInfo[]>
  resolveChatIdFromWebhookRun(params: {
    targetBot: string
    requestId: string
    conversationKey?: string
  }): Promise<string | null>
  checkOrReopenChat(params: {
    targetBot: string
    chatSessionId: string
  }): Promise<OrcaChatCheckResult>
  sendToChat(params: {
    chatSessionId: string
    text: string
    retryRequestId?: string
  }): Promise<OrcaSendToChatResult>

  // Optional observability methods for LiveProgressPoller and fail-fast/keepalive/missed-complete.
  readSession?(params: { chatSessionId: string; limit?: number }): Promise<OrcaSessionReadResult>
  showSession?(params: { chatSessionId: string }): Promise<OrcaSessionShowResult>
  getWebhookRunStatus?(params: { targetBot: string; requestId: string }): Promise<OrcaWebhookRunStatus | null>
  listActiveWorkers?(): Promise<{ ok: boolean; cliUnavailable?: boolean; workers: OrcaActiveWorkerInfo[] }>
  getDispatchLineage?(params: {
    taskId: string
  }): Promise<{ ok: boolean; cliUnavailable?: boolean; lineage?: OrcaDispatchLineageInfo; error?: string }>
  getWorkerParentTaskId?(params: { dispatchId: string }): Promise<string | null>
  listBotWork?(params: { targetBot: string }): Promise<OrcaBotWorkItem[]>
  readWorker?(params: { dispatchId: string; cursor?: string; limit?: number }): Promise<OrcaWorkerReadResult>
}

export interface CliCommandResult {
  ok: boolean
  code: number | null
  stdout: string
  stderr: string
  spawnErrorCode?: string
  timedOut?: boolean
}

export interface CliOrcaSessionClientOptions {
  cliCommand?: string
  timeoutMs?: number
  pollTimeoutMs?: number
  maxConcurrentCli?: number
  now?: () => number
  log?: (msg: string) => void
  /** Test seam to replace actual subprocess invocation. */
  runCommand?: (bin: string, args: readonly string[], timeoutMs: number) => Promise<CliCommandResult>
}

class Semaphore {
  private active = 0
  private readonly queue: Array<() => void> = []

  constructor(private readonly maxConcurrency: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.maxConcurrency) {
      await new Promise<void>((resolve) => this.queue.push(resolve))
    }
    this.active++
    try {
      return await fn()
    } finally {
      this.active--
      const next = this.queue.shift()
      if (next) next()
    }
  }
}

/**
 * Extracts a validated Orca chat session UUID from an optional header or env hint
 * (accepts raw UUID, `orca_session_id:<uuid>`, or `chat:orca_session_id:<uuid>`).
 */
export function parseOrcaSessionIdHint(raw: string | undefined | null): string | null {
  if (!raw || typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const stripped = trimmed.replace(/^(?:chat:)?orca_session_id:/i, '')
  return UUID_RE.test(stripped) ? stripped.toLowerCase() : null
}

/** Parses epoch ms, ISO-8601 strings, or SQLite UTC `YYYY-MM-DD HH:MM:SS` strings. */
export function parseOrcaTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const normalized = SQLITE_UTC_RE.test(trimmed) ? `${trimmed.replace(' ', 'T')}Z` : trimmed
  const ms = Date.parse(normalized)
  return Number.isFinite(ms) ? ms : null
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function readOptionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function extractWorkspaceShortName(workspaceObj: unknown): string | undefined {
  if (typeof workspaceObj === 'string' && workspaceObj.trim()) {
    const cleaned = workspaceObj.trim()
    const pathPart = cleaned.includes('::') ? cleaned.slice(cleaned.indexOf('::') + 2) : cleaned
    const segs = pathPart.replace(/\\/g, '/').split('/').filter(Boolean)
    return segs[segs.length - 1] || cleaned
  }
  if (!isObject(workspaceObj)) return undefined
  const name = readOptionalString(workspaceObj.name)
  if (name) return name
  const id = readOptionalString(workspaceObj.id)
  if (!id) return undefined
  const pathPart = id.includes('::') ? id.slice(id.indexOf('::') + 2) : id
  const segs = pathPart.replace(/\\/g, '/').split('/').filter(Boolean)
  return segs[segs.length - 1] || id
}

function parseJsonLoose(stdout: string): Record<string, unknown> | null {
  const trimmed = stdout.trim()
  if (!trimmed) return null
  try {
    const parsed = JSON.parse(trimmed) as unknown
    return isObject(parsed) ? parsed : null
  } catch {
    // Some CLI outputs may print leading diagnostic lines before the JSON envelope.
    const start = trimmed.indexOf('{')
    const end = trimmed.lastIndexOf('}')
    if (start >= 0 && end > start) {
      try {
        const parsed = JSON.parse(trimmed.slice(start, end + 1)) as unknown
        return isObject(parsed) ? parsed : null
      } catch {
        return null
      }
    }
    return null
  }
}

function readErrorInfo(parsed: Record<string, unknown> | null): { code?: string; message?: string } {
  if (!parsed) return {}
  if (isObject(parsed.error)) {
    return {
      code: typeof parsed.error.code === 'string' ? parsed.error.code : undefined,
      message: typeof parsed.error.message === 'string' ? parsed.error.message : undefined
    }
  }
  if (typeof parsed.error === 'string') {
    return { message: parsed.error }
  }
  return {}
}

function defaultRunCommand(
  bin: string,
  args: readonly string[],
  timeoutMs: number
): Promise<CliCommandResult> {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false

    let child: ChildProcessWithOutputStreams
    try {
      child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (err) {
      const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : 'SPAWN_ERROR'
      resolve({
        ok: false,
        code: null,
        stdout: '',
        stderr: err instanceof Error ? err.message : String(err),
        spawnErrorCode: code
      })
      return
    }

    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })

    const timer = setTimeout(() => {
      if (settled) return
      timedOut = true
      try {
        child.kill('SIGTERM')
      } catch {
        // ignore
      }
      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // ignore
        }
      }, 1_000)
      const maybeUnref = killTimer as unknown as { unref?: () => void }
      maybeUnref.unref?.()
    }, timeoutMs)
    const maybeUnref = timer as unknown as { unref?: () => void }
    maybeUnref.unref?.()

    const finish = (result: CliCommandResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }

    child.on('error', (err) => {
      const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : 'SPAWN_ERROR'
      finish({
        ok: false,
        code: null,
        stdout,
        stderr: stderr || err.message,
        spawnErrorCode: code,
        timedOut
      })
    })

    child.on('close', (code) => {
      finish({
        ok: code === 0 && !timedOut,
        code,
        stdout,
        stderr,
        timedOut
      })
    })
  })
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

/**
 * Discovers the local `orca` CLI binary and runs shell-free JSON commands to resolve,
 * inspect/reopen, send follow-up turns, and observe active sessions & orchestration workers.
 */
export class CliOrcaSessionClient implements OrcaSessionClient {
  private readonly explicitCommand?: string
  private readonly timeoutMs: number
  private readonly pollTimeoutMs: number
  private readonly now: () => number
  private readonly log: (msg: string) => void
  private readonly runCommandImpl: (bin: string, args: readonly string[], timeoutMs: number) => Promise<CliCommandResult>
  private readonly semaphore: Semaphore

  private cachedBin: string | null = null
  private automationCache = new Map<string, { automationIds: string[]; fetchedAt: number }>()
  private botWorkCache = new Map<string, { items: OrcaBotWorkItem[]; fetchedAt: number }>()

  constructor(options: CliOrcaSessionClientOptions = {}) {
    this.explicitCommand = options.cliCommand?.trim() || undefined
    this.timeoutMs = options.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS
    this.pollTimeoutMs = options.pollTimeoutMs ?? POLL_CLI_TIMEOUT_MS
    this.now = options.now ?? Date.now
    this.log = options.log ?? (() => undefined)
    this.runCommandImpl = options.runCommand ?? defaultRunCommand
    this.semaphore = new Semaphore(Math.max(1, options.maxConcurrentCli ?? MAX_CONCURRENT_CLI))
  }

  async resolveBinary(forceRefresh = false): Promise<string> {
    if (this.explicitCommand) return this.explicitCommand
    if (this.cachedBin && !forceRefresh) return this.cachedBin

    const binName = process.platform === 'win32' ? 'orca.exe' : 'orca'
    const candidates: string[] = []
    if (process.env.ORCA_CLI_COMMAND?.trim()) {
      candidates.push(process.env.ORCA_CLI_COMMAND.trim())
    }
    if (process.env.ORCA_CLI_BIN_DIR?.trim()) {
      candidates.push(join(process.env.ORCA_CLI_BIN_DIR.trim(), binName))
    }
    if (process.platform !== 'win32') {
      candidates.push(
        '/Applications/Orca.app/Contents/Resources/bin/orca',
        '/opt/homebrew/bin/orca',
        '/usr/local/bin/orca'
      )
    }

    for (const candidate of candidates) {
      if (candidate === 'orca' || candidate === 'orca.exe') {
        this.cachedBin = candidate
        return candidate
      }
      if (await fileExists(candidate)) {
        this.cachedBin = candidate
        return candidate
      }
    }

    this.cachedBin = binName
    return binName
  }

  private async runJson(
    args: readonly string[],
    timeoutOverrideMs?: number
  ): Promise<{
    parsed: Record<string, unknown> | null
    cliUnavailable: boolean
    rawError?: string
  }> {
    const effectiveTimeout = timeoutOverrideMs ?? this.timeoutMs
    return this.semaphore.run(async () => {
      let bin = await this.resolveBinary(false)
      let res = await this.runCommandImpl(bin, args, effectiveTimeout)
      if (res.spawnErrorCode === 'ENOENT' && !this.explicitCommand) {
        bin = await this.resolveBinary(true)
        res = await this.runCommandImpl(bin, args, effectiveTimeout)
      }
      if (res.spawnErrorCode || res.timedOut) {
        return {
          parsed: null,
          cliUnavailable: true,
          rawError: res.timedOut ? `orca CLI timed out after ${effectiveTimeout}ms` : (res.stderr || res.spawnErrorCode)
        }
      }
      const parsed = parseJsonLoose(res.stdout)
      if (!parsed) {
        return {
          parsed: null,
          cliUnavailable: !res.ok,
          rawError: res.stderr.trim() || `orca CLI returned non-JSON output (exit ${res.code})`
        }
      }
      return { parsed, cliUnavailable: false }
    })
  }

  async listLocalBots(): Promise<LocalOrcaBotInfo[]> {
    const { parsed } = await this.runJson(['bot', 'list', '--json'])
    if (!parsed || parsed.ok !== true) return []
    const result = isObject(parsed.result) ? parsed.result : parsed
    const botsRaw = Array.isArray(result.bots) ? result.bots : Array.isArray(parsed.result) ? parsed.result : []
    const bots: LocalOrcaBotInfo[] = []
    for (const item of botsRaw) {
      if (!isObject(item)) continue
      const name = typeof item.name === 'string' ? item.name.trim() : ''
      if (!name) continue
      const id = typeof item.id === 'string' ? item.id.trim() : undefined
      bots.push({ name, ...(id ? { id } : {}) })
    }
    return bots
  }

  private async getAutomationIdsForBot(targetBot: string): Promise<string[]> {
    const key = targetBot.trim().toLowerCase()
    const cached = this.automationCache.get(key)
    const now = this.now()
    if (cached && now - cached.fetchedAt < AUTOMATION_CACHE_TTL_MS) {
      return cached.automationIds
    }
    const { parsed } = await this.runJson(['webhooks', 'list', '--bot', targetBot, '--json'], this.pollTimeoutMs)
    if (!parsed || parsed.ok !== true) return []
    const result = isObject(parsed.result) ? parsed.result : parsed
    const hooksRaw = Array.isArray(result.hooks)
      ? result.hooks
      : Array.isArray(result.webhooks)
        ? result.webhooks
        : Array.isArray(parsed.result)
          ? parsed.result
          : []
    const ids = new Set<string>()
    for (const hook of hooksRaw) {
      if (!isObject(hook)) continue
      const autoId =
        typeof hook.automationId === 'string'
          ? hook.automationId.trim()
          : typeof hook.automation_id === 'string'
            ? hook.automation_id.trim()
            : ''
      if (autoId) ids.add(autoId)
    }
    const automationIds = Array.from(ids)
    this.automationCache.set(key, { automationIds, fetchedAt: now })
    return automationIds
  }

  async getWebhookRunStatus(params: {
    targetBot: string
    requestId: string
  }): Promise<OrcaWebhookRunStatus | null> {
    const automationIds = await this.getAutomationIdsForBot(params.targetBot)
    if (automationIds.length === 0) return null

    for (const autoId of automationIds) {
      const { parsed } = await this.runJson(
        ['automations', 'runs', '--id', autoId, '--limit', '15', '--json'],
        this.pollTimeoutMs
      )
      if (!parsed || parsed.ok !== true) continue
      const result = isObject(parsed.result) ? parsed.result : parsed
      const runsRaw = Array.isArray(result.runs)
        ? result.runs
        : Array.isArray(parsed.result)
          ? parsed.result
          : []
      for (const run of runsRaw) {
        if (!isObject(run)) continue
        const event = isObject(run.event) ? run.event : null
        const subject = event && typeof event.subject === 'string' ? event.subject : ''
        const text = event && typeof event.text === 'string' ? event.text : ''
        if (subject !== params.requestId && !text.includes(params.requestId)) continue

        const chatSessionId =
          typeof run.chatSessionId === 'string' && run.chatSessionId.trim()
            ? run.chatSessionId.trim()
            : typeof run.chat_session_id === 'string' && run.chat_session_id.trim()
              ? run.chat_session_id.trim()
              : undefined
        const outputSnapshot = isObject(run.outputSnapshot) ? run.outputSnapshot : null
        const outputSnapshotText =
          outputSnapshot && typeof outputSnapshot.content === 'string' ? outputSnapshot.content : undefined
        return {
          id: readOptionalString(run.id) ?? '',
          runNumber: readOptionalNumber(run.runNumber),
          status: readOptionalString(run.status) ?? 'unknown',
          ...(chatSessionId ? { chatSessionId } : {}),
          error: typeof run.error === 'string' ? run.error : run.error === null ? null : undefined,
          ...(outputSnapshotText !== undefined ? { outputSnapshotText } : {}),
          startedAt: readOptionalNumber(run.startedAt),
          dispatchedAt: readOptionalNumber(run.dispatchedAt)
        }
      }
    }
    return null
  }

  async resolveChatIdFromWebhookRun(params: {
    targetBot: string
    requestId: string
    conversationKey?: string
  }): Promise<string | null> {
    const run = await this.getWebhookRunStatus({
      targetBot: params.targetBot,
      requestId: params.requestId
    })
    return run?.chatSessionId ?? null
  }

  async checkOrReopenChat(params: {
    targetBot: string
    chatSessionId: string
  }): Promise<OrcaChatCheckResult> {
    const sessionRef = `orca_session_id:${params.chatSessionId}`
    const showRes = await this.runJson(['agent', 'show', sessionRef, '--json'])
    if (showRes.cliUnavailable) {
      return { status: 'cli_unavailable', reason: showRes.rawError ?? 'orca CLI unavailable' }
    }
    const parsed = showRes.parsed
    if (!parsed) {
      return { status: 'cli_unavailable', reason: showRes.rawError ?? 'invalid show response' }
    }
    if (parsed.ok === true) {
      const result = isObject(parsed.result) ? parsed.result : parsed
      const places = Array.isArray(result.places) ? result.places : []
      if (places.length > 0) {
        return { status: 'ready' }
      }
      // Unmounted tab or closed chat: attempt background open without `--focus`.
      const openRes = await this.runJson([
        'bot',
        'chats',
        'open',
        params.chatSessionId,
        '--bot',
        params.targetBot,
        '--json'
      ])
      if (openRes.cliUnavailable) {
        return { status: 'cli_unavailable', reason: openRes.rawError ?? 'orca CLI unavailable' }
      }
      if (openRes.parsed?.ok === true) {
        return { status: 'ready' }
      }
      const openErr = readErrorInfo(openRes.parsed)
      if (
        openErr.code === 'invalid_argument' ||
        openErr.code === 'agent_unknown' ||
        openErr.code === 'not_found'
      ) {
        return { status: 'closed_or_missing', reason: openErr.message ?? openErr.code }
      }
      return { status: 'cli_unavailable', reason: openErr.message ?? 'failed to reopen chat' }
    }

    const err = readErrorInfo(parsed)
    if (err.code === 'agent_unknown' || err.code === 'not_found' || err.code === 'invalid_argument') {
      return { status: 'closed_or_missing', reason: err.message ?? err.code }
    }
    this.log(`orca agent show unexpected error: ${err.code ?? 'unknown'} ${err.message ?? ''}`)
    return { status: 'cli_unavailable', reason: err.message ?? err.code ?? 'orca agent show failed' }
  }

  async sendToChat(params: {
    chatSessionId: string
    text: string
    retryRequestId?: string
  }): Promise<OrcaSendToChatResult> {
    const args = [
      'agent',
      'send',
      '--id',
      `orca_session_id:${params.chatSessionId}`,
      '--text',
      params.text,
      '--json'
    ]
    if (params.retryRequestId) {
      args.push('--retry-request', params.retryRequestId)
    }
    const res = await this.runJson(args)
    if (res.cliUnavailable) {
      return { ok: false, code: 'cli_unavailable', error: res.rawError ?? 'orca CLI unavailable' }
    }
    const parsed = res.parsed
    if (!parsed) {
      return { ok: false, code: 'cli_unavailable', error: res.rawError ?? 'invalid send response' }
    }
    if (parsed.ok === true) {
      const result = isObject(parsed.result) ? parsed.result : parsed
      const receipt = isObject(result.receipt) ? result.receipt : null
      return {
        ok: true,
        requestId: receipt && typeof receipt.requestId === 'string' ? receipt.requestId : undefined,
        delivery: receipt && typeof receipt.delivery === 'string' ? receipt.delivery : undefined
      }
    }
    const err = readErrorInfo(parsed)
    if (err.code === 'agent_unknown' || err.code === 'invalid_argument' || err.code === 'not_found') {
      return { ok: false, code: 'closed_or_missing', error: err.message ?? err.code }
    }
    return { ok: false, code: 'send_failed', error: err.message ?? err.code ?? 'orca agent send failed' }
  }

  async readSession(params: { chatSessionId: string; limit?: number }): Promise<OrcaSessionReadResult> {
    const limit = Math.max(1, Math.min(200, params.limit ?? 15))
    const res = await this.runJson(
      ['agent', 'read', `orca_session_id:${params.chatSessionId}`, '--limit', String(limit), '--json'],
      this.pollTimeoutMs
    )
    if (res.cliUnavailable || !res.parsed) {
      return { ok: false, cliUnavailable: true, error: res.rawError, entries: [] }
    }
    if (res.parsed.ok !== true) {
      const err = readErrorInfo(res.parsed)
      const notFound = err.code === 'agent_unknown' || err.code === 'not_found' || err.code === 'invalid_argument'
      return { ok: false, notFound, error: err.message ?? err.code, entries: [] }
    }
    const result = isObject(res.parsed.result) ? res.parsed.result : res.parsed
    const rawEntries = Array.isArray(result.entries) ? result.entries : []
    const entries: OrcaSessionTranscriptEntry[] = []
    for (const item of rawEntries) {
      if (!isObject(item)) continue
      const kind = typeof item.kind === 'string' ? item.kind : ''
      if (!kind) continue
      entries.push({
        kind,
        ...(typeof item.role === 'string' ? { role: item.role } : {}),
        ...(typeof item.text === 'string' ? { text: item.text } : {}),
        ...(typeof item.name === 'string' ? { name: item.name } : {}),
        ...(typeof item.state === 'string' ? { state: item.state } : {}),
        ...(typeof item.shortened === 'boolean' ? { shortened: item.shortened } : {})
      })
    }
    return {
      ok: true,
      orcaSessionId: readOptionalString(result.orcaSessionId),
      state: typeof result.state === 'string' ? result.state : undefined,
      limited: typeof result.limited === 'boolean' ? result.limited : undefined,
      entries
    }
  }

  async showSession(params: { chatSessionId: string }): Promise<OrcaSessionShowResult> {
    const res = await this.runJson(
      ['agent', 'show', `orca_session_id:${params.chatSessionId}`, '--json'],
      this.pollTimeoutMs
    )
    if (res.cliUnavailable || !res.parsed) {
      return { ok: false, cliUnavailable: true, error: res.rawError, places: [] }
    }
    if (res.parsed.ok !== true) {
      const err = readErrorInfo(res.parsed)
      const notFound = err.code === 'agent_unknown' || err.code === 'not_found' || err.code === 'invalid_argument'
      return { ok: false, notFound, error: err.message ?? err.code, places: [] }
    }
    const result = isObject(res.parsed.result) ? res.parsed.result : res.parsed
    const placesRaw = Array.isArray(result.places) ? result.places : []
    const places: Array<{ state?: string; updatedAt?: number }> = []
    for (const p of placesRaw) {
      if (!isObject(p)) continue
      places.push({
        ...(typeof p.state === 'string' ? { state: p.state } : {}),
        ...(typeof p.updatedAt === 'number' && Number.isFinite(p.updatedAt) ? { updatedAt: p.updatedAt } : {})
      })
    }
    return { ok: true, places }
  }

  async listActiveWorkers(): Promise<{ ok: boolean; cliUnavailable?: boolean; workers: OrcaActiveWorkerInfo[] }> {
    const res = await this.runJson(
      ['orchestration', 'worker-list', '--terminal-state', 'active', '--full', '--json'],
      this.pollTimeoutMs
    )
    if (res.cliUnavailable || !res.parsed) {
      return { ok: false, cliUnavailable: true, workers: [] }
    }
    if (res.parsed.ok !== true) {
      return { ok: false, workers: [] }
    }
    const result = isObject(res.parsed.result) ? res.parsed.result : res.parsed
    const rawList = Array.isArray(result.workers)
      ? result.workers
      : Array.isArray(result.items)
        ? result.items
        : Array.isArray(res.parsed.result)
          ? res.parsed.result
          : []
    const workers: OrcaActiveWorkerInfo[] = []
    for (const w of rawList) {
      if (!isObject(w)) continue
      const dispatchId = readOptionalString(w.dispatchId) ?? readOptionalString(w.dispatch_id)
      const taskId = readOptionalString(w.taskId) ?? readOptionalString(w.task_id)
      if (!dispatchId || !taskId) continue
      const proj = isObject(w.projection) ? w.projection : null
      const parent = proj && isObject(proj.parent) ? proj.parent : null
      const provider = proj && isObject(proj.provider) ? proj.provider : null
      const stage = proj && isObject(proj.stage) ? proj.stage : null
      const liveness = proj && isObject(proj.liveness) ? proj.liveness : null
      const evidence = proj && isObject(proj.evidence) ? proj.evidence : null
      const attention = proj && isObject(proj.attention) ? proj.attention : null
      const attentionCategories =
        attention && Array.isArray(attention.categories)
          ? attention.categories.filter((c): c is string => typeof c === 'string')
          : undefined
      workers.push({
        dispatchId,
        taskId,
        runId: readOptionalString(w.runId) ?? readOptionalString(w.run_id),
        workerState: readOptionalString(w.workerState),
        dispatchStatus: readOptionalString(w.dispatchStatus),
        terminalState: readOptionalString(w.terminalState),
        parentTaskId: parent ? (readOptionalString(parent.taskId) ?? null) : null,
        providerId: provider ? readOptionalString(provider.id) : undefined,
        model: provider ? readOptionalString(provider.model) : undefined,
        workspace: proj ? extractWorkspaceShortName(proj.workspace) : undefined,
        stageActivity: stage ? readOptionalString(stage.activity) : undefined,
        stageDetail: stage ? readOptionalString(stage.detail) : undefined,
        outcome: proj ? readOptionalString(proj.outcome) : undefined,
        livenessObservedAt: liveness ? readOptionalNumber(liveness.observedAt) : undefined,
        evidenceLastObservedAt: evidence ? readOptionalNumber(evidence.lastObservedAt) : undefined,
        attentionRequiresAction:
          attention && typeof attention.requiresAction === 'boolean' ? attention.requiresAction : undefined,
        attentionCategories
      })
    }
    return { ok: true, workers }
  }

  async getDispatchLineage(params: {
    taskId: string
  }): Promise<{ ok: boolean; cliUnavailable?: boolean; lineage?: OrcaDispatchLineageInfo; error?: string }> {
    const res = await this.runJson(
      ['orchestration', 'dispatch-show', '--task', params.taskId, '--json'],
      this.pollTimeoutMs
    )
    if (res.cliUnavailable || !res.parsed) {
      return { ok: false, cliUnavailable: true, error: res.rawError }
    }
    if (res.parsed.ok !== true) {
      const err = readErrorInfo(res.parsed)
      return { ok: false, error: err.message ?? err.code }
    }
    const result = isObject(res.parsed.result) ? res.parsed.result : res.parsed
    const dispatch = isObject(result.dispatch) ? result.dispatch : result
    const dispatchId = readOptionalString(dispatch.id) ?? readOptionalString(dispatch.dispatch_id) ?? ''
    const taskId = readOptionalString(dispatch.task_id) ?? readOptionalString(dispatch.taskId) ?? params.taskId
    const creatorRaw =
      readOptionalString(dispatch.creator_orca_session_id) ?? readOptionalString(dispatch.creatorOrcaSessionId)
    const creatorOrcaSessionId = parseOrcaSessionIdHint(creatorRaw) ?? (creatorRaw ? creatorRaw.toLowerCase() : null)
    const assigneeRaw =
      readOptionalString(dispatch.assignee_orca_session_id) ?? readOptionalString(dispatch.assigneeOrcaSessionId)
    const assigneeOrcaSessionId = parseOrcaSessionIdHint(assigneeRaw) ?? (assigneeRaw ? assigneeRaw.toLowerCase() : null)
    const creatorDispatchId =
      readOptionalString(dispatch.creator_dispatch_id) ?? readOptionalString(dispatch.creatorDispatchId) ?? null
    const depth = typeof dispatch.depth === 'number' && Number.isFinite(dispatch.depth) ? dispatch.depth : 1

    return {
      ok: true,
      lineage: {
        dispatchId,
        taskId,
        runId: readOptionalString(dispatch.run_id) ?? readOptionalString(dispatch.runId),
        assigneeOrcaSessionId,
        creatorOrcaSessionId,
        creatorDispatchId,
        depth,
        status: readOptionalString(dispatch.status),
        createdAtMs: parseOrcaTimestampMs(dispatch.created_at ?? dispatch.createdAt),
        dispatchedAtMs: parseOrcaTimestampMs(dispatch.dispatched_at ?? dispatch.dispatchedAt),
        completedAtMs: parseOrcaTimestampMs(dispatch.completed_at ?? dispatch.completedAt),
        progressNote: readOptionalString(dispatch.progress_note) ?? readOptionalString(dispatch.progressNote),
        progressUpdatedAtMs: parseOrcaTimestampMs(dispatch.progress_updated_at ?? dispatch.progressUpdatedAt)
      }
    }
  }

  async getWorkerParentTaskId(params: { dispatchId: string }): Promise<string | null> {
    const res = await this.runJson(
      ['orchestration', 'worker-show', '--dispatch', params.dispatchId, '--json'],
      this.pollTimeoutMs
    )
    if (res.cliUnavailable || !res.parsed || res.parsed.ok !== true) return null
    const result = isObject(res.parsed.result) ? res.parsed.result : res.parsed
    const worker = isObject(result.worker) ? result.worker : result
    const dispatch = isObject(result.dispatch) ? result.dispatch : null
    return (
      readOptionalString(worker.taskId) ??
      readOptionalString(worker.task_id) ??
      (dispatch ? readOptionalString(dispatch.task_id) ?? readOptionalString(dispatch.taskId) : undefined) ??
      null
    )
  }

  async listBotWork(params: { targetBot: string }): Promise<OrcaBotWorkItem[]> {
    const key = params.targetBot.trim().toLowerCase()
    const cached = this.botWorkCache.get(key)
    const now = this.now()
    if (cached && now - cached.fetchedAt < BOT_WORK_CACHE_TTL_MS) {
      return cached.items
    }
    const res = await this.runJson(['bot', 'work', 'list', '--bot', params.targetBot, '--json'], this.pollTimeoutMs)
    if (res.cliUnavailable || !res.parsed || res.parsed.ok !== true) {
      return cached?.items ?? []
    }
    const result = isObject(res.parsed.result) ? res.parsed.result : res.parsed
    const rawItems = Array.isArray(result.items)
      ? result.items
      : Array.isArray(res.parsed.result)
        ? res.parsed.result
        : []
    const items: OrcaBotWorkItem[] = []
    for (const item of rawItems) {
      if (!isObject(item)) continue
      const dispatchId = readOptionalString(item.dispatchId) ?? readOptionalString(item.dispatch_id)
      if (!dispatchId) continue
      items.push({
        dispatchId,
        title: readOptionalString(item.title),
        agent: readOptionalString(item.agent),
        state: readOptionalString(item.state),
        progressNote: readOptionalString(item.progressNote) ?? readOptionalString(item.progress_note),
        progressUpdatedAtMs: parseOrcaTimestampMs(item.progressUpdatedAt ?? item.progress_updated_at),
        workspace: extractWorkspaceShortName(item.workspace),
        startedAtMs: parseOrcaTimestampMs(item.startedAt ?? item.started_at)
      })
    }
    this.botWorkCache.set(key, { items, fetchedAt: now })
    return items
  }

  async readWorker(params: { dispatchId: string; cursor?: string; limit?: number }): Promise<OrcaWorkerReadResult> {
    const limit = Math.max(1, Math.min(50, params.limit ?? 6))
    const args = ['orchestration', 'worker-read', '--dispatch', params.dispatchId]
    if (params.cursor) {
      args.push('--cursor', params.cursor)
    }
    args.push('--limit', String(limit), '--json')
    const res = await this.runJson(args, this.pollTimeoutMs)
    if (res.cliUnavailable || !res.parsed) {
      return { ok: false, cliUnavailable: true, error: res.rawError, messages: [], terminalLines: [] }
    }
    if (res.parsed.ok !== true) {
      const err = readErrorInfo(res.parsed)
      const sourceChanged = err.code === 'source_changed' || /source_changed/i.test(err.message ?? '')
      const notFound = err.code === 'not_found' || err.code === 'invalid_argument'
      return {
        ok: false,
        sourceChanged,
        notFound,
        error: err.message ?? err.code,
        messages: [],
        terminalLines: []
      }
    }
    const result = isObject(res.parsed.result) ? res.parsed.result : res.parsed
    const transcript = isObject(result.transcript) ? result.transcript : null
    const terminal = isObject(result.terminal) ? result.terminal : null
    const cursor =
      readOptionalString(result.cursor) ?? (transcript ? readOptionalString(transcript.nextCursor) : undefined)
    const waitingOnHuman =
      result.waitingOnHuman === true || result.waiting_on_human === true ? true : undefined

    const messages: OrcaWorkerTranscriptMessage[] = []
    if (transcript && Array.isArray(transcript.messages)) {
      for (const msg of transcript.messages) {
        if (!isObject(msg)) continue
        const rawBlocks = Array.isArray(msg.blocks) ? msg.blocks : []
        const blocks: OrcaWorkerTranscriptBlock[] = []
        for (const blk of rawBlocks) {
          if (!isObject(blk)) continue
          const type = typeof blk.type === 'string' ? blk.type : ''
          if (!type) continue
          blocks.push({
            type,
            ...(typeof blk.name === 'string' ? { name: blk.name } : {}),
            ...(isObject(blk.input) ? { input: blk.input } : {}),
            ...(typeof blk.state === 'string' ? { state: blk.state } : {}),
            ...(typeof blk.text === 'string' ? { text: blk.text } : {}),
            ...(typeof blk.isError === 'boolean' ? { isError: blk.isError } : {}),
            ...(typeof blk.output === 'string' ? { output: blk.output } : {})
          })
        }
        messages.push({
          ...(readOptionalNumber(msg.timestamp) !== undefined ? { timestamp: readOptionalNumber(msg.timestamp) } : {}),
          ...(typeof msg.role === 'string' ? { role: msg.role } : {}),
          blocks
        })
      }
    }

    const terminalLines: string[] = []
    if (terminal && Array.isArray(terminal.lines)) {
      for (const line of terminal.lines) {
        if (typeof line === 'string' && line.trim()) {
          terminalLines.push(line)
        }
      }
    }
    const terminalOutput = typeof result.output === 'string' ? result.output : undefined

    return {
      ok: true,
      source: readOptionalString(result.source),
      cursor,
      waitingOnHuman,
      messages,
      terminalLines,
      ...(terminalOutput !== undefined ? { terminalOutput } : {})
    }
  }
}
