import { spawn, type ChildProcessWithOutputStreams } from 'node:child_process'
import { access } from 'node:fs/promises'
import { join } from 'node:path'

const DEFAULT_CLI_TIMEOUT_MS = 10_000
const AUTOMATION_CACHE_TTL_MS = 60_000
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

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
  now?: () => number
  log?: (msg: string) => void
  /** Test seam to replace actual subprocess invocation. */
  runCommand?: (bin: string, args: readonly string[], timeoutMs: number) => Promise<CliCommandResult>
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

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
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
 * inspect/reopen, and send follow-up turns into existing Orca Bot chat sessions.
 */
export class CliOrcaSessionClient implements OrcaSessionClient {
  private readonly explicitCommand?: string
  private readonly timeoutMs: number
  private readonly now: () => number
  private readonly log: (msg: string) => void
  private readonly runCommandImpl: (bin: string, args: readonly string[], timeoutMs: number) => Promise<CliCommandResult>

  private cachedBin: string | null = null
  private automationCache = new Map<string, { automationIds: string[]; fetchedAt: number }>()

  constructor(options: CliOrcaSessionClientOptions = {}) {
    this.explicitCommand = options.cliCommand?.trim() || undefined
    this.timeoutMs = options.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS
    this.now = options.now ?? Date.now
    this.log = options.log ?? (() => undefined)
    this.runCommandImpl = options.runCommand ?? defaultRunCommand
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

  private async runJson(args: readonly string[]): Promise<{
    parsed: Record<string, unknown> | null
    cliUnavailable: boolean
    rawError?: string
  }> {
    let bin = await this.resolveBinary(false)
    let res = await this.runCommandImpl(bin, args, this.timeoutMs)
    if (res.spawnErrorCode === 'ENOENT' && !this.explicitCommand) {
      bin = await this.resolveBinary(true)
      res = await this.runCommandImpl(bin, args, this.timeoutMs)
    }
    if (res.spawnErrorCode || res.timedOut) {
      return {
        parsed: null,
        cliUnavailable: true,
        rawError: res.timedOut ? `orca CLI timed out after ${this.timeoutMs}ms` : (res.stderr || res.spawnErrorCode)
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
    const { parsed } = await this.runJson(['webhooks', 'list', '--bot', targetBot, '--json'])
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

  async resolveChatIdFromWebhookRun(params: {
    targetBot: string
    requestId: string
    conversationKey?: string
  }): Promise<string | null> {
    const automationIds = await this.getAutomationIdsForBot(params.targetBot)
    if (automationIds.length === 0) return null

    for (const autoId of automationIds) {
      const { parsed } = await this.runJson(['automations', 'runs', '--id', autoId, '--limit', '20', '--json'])
      if (!parsed || parsed.ok !== true) continue
      const result = isObject(parsed.result) ? parsed.result : parsed
      const runsRaw = Array.isArray(result.runs)
        ? result.runs
        : Array.isArray(parsed.result)
          ? parsed.result
          : []
      for (const run of runsRaw) {
        if (!isObject(run)) continue
        const chatSessionId =
          typeof run.chatSessionId === 'string'
            ? run.chatSessionId.trim()
            : typeof run.chat_session_id === 'string'
              ? run.chat_session_id.trim()
              : ''
        if (!chatSessionId) continue
        const event = isObject(run.event) ? run.event : null
        const subject = event && typeof event.subject === 'string' ? event.subject : ''
        const text = event && typeof event.text === 'string' ? event.text : ''
        if (subject === params.requestId || text.includes(params.requestId)) {
          return chatSessionId
        }
      }
    }
    return null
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
}
