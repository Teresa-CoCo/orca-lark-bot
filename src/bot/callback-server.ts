import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  ALL_MCP_TOOLS,
  executeOpenApiMcpTool,
  isOpenApiToolName,
  type FeishuMcpToolsProvider
} from './mcp-tools'

export interface CallbackOutcome {
  ok: boolean
  /** `delivery_failed`: the result was recorded but could not be posted to Feishu yet (retried on reconnect). */
  code?: 'not_found' | 'already_settled' | 'invalid_params' | 'forbidden' | 'unavailable' | 'delivery_failed'
  message?: string
  /**
   * `new_message`: delivered as a fresh Feishu message (proactive notify or default late complete/fail after timeout).
   * `patched`: updated the timed-out progress card in place (`patch_only: true`) with zero new messages.
   */
  delivery?: 'new_message' | 'patched'
  /** True when an existing timed-out progress card was updated in place during late delivery. */
  patched_progress_card?: boolean
  /** Opaque id of a proactive notify record (shown in the panel request flow). */
  notify_id?: string
}

export interface CallbackHandlers {
  onProgress(input: {
    requestId: string
    text: string
    stage?: string
    orcaSessionIdHint?: string
  }): Promise<CallbackOutcome>
  onComplete(input: {
    requestId: string
    answer: string
    orcaSessionIdHint?: string
    patchOnly?: boolean
  }): Promise<CallbackOutcome>
  onFail(input: {
    requestId: string
    error: string
    orcaSessionIdHint?: string
    patchOnly?: boolean
  }): Promise<CallbackOutcome>
  onNotify(input: { conversationKey: string; text: string }): Promise<CallbackOutcome>
  /** Optional multi-bot Feishu OpenAPI / takeover provider for MCP tools. */
  openApiProvider?: FeishuMcpToolsProvider
}

export interface CallbackServerOptions {
  port?: number
  token?: string
  runtimeFilePath?: string | null
  handlers: CallbackHandlers
  log?: (msg: string) => void
  /** Called after every request that passed bearer auth (MCP bridge liveness for the setup wizard). */
  onActivity?: () => void
}

export interface CallbackRuntimeDescriptor {
  callbackUrl: string
  token: string
  pid: number
  updatedAt: number
}

const MAX_BODY_BYTES = 1024 * 1024 // 1 MiB

export function defaultRuntimeDescriptorPath(): string {
  return join(homedir(), '.orca-lark-bot-bridge', 'runtime.json')
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = []
    let total = 0
    req.on('data', (chunk) => {
      total += chunk.length
      if (total > MAX_BODY_BYTES) {
        req.destroy()
        reject(new Error('payload_too_large'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) {
        resolve({})
        return
      }
      try {
        const parsed = JSON.parse(raw) as unknown
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          reject(new Error('invalid_json'))
          return
        }
        resolve(parsed as Record<string, unknown>)
      } catch {
        reject(new Error('invalid_json'))
      }
    })
    req.on('error', reject)
  })
}

function sendJson(res: ServerResponse, statusCode: number, body: Record<string, unknown>): void {
  res.statusCode = statusCode
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.end(JSON.stringify(body))
}

function verifyBearer(header: string | undefined, expectedToken: string): boolean {
  if (!header || !header.startsWith('Bearer ')) return false
  const supplied = header.slice('Bearer '.length).trim()
  const a = Buffer.from(supplied, 'utf8')
  const b = Buffer.from(expectedToken, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

function readSessionIdHeader(req: IncomingMessage): string | undefined {
  const raw = req.headers['x-orca-session-id']
  const val = Array.isArray(raw) ? raw[0] : raw
  return typeof val === 'string' && val.trim() ? val.trim() : undefined
}

const EMPTY_OPENAPI_PROVIDER: FeishuMcpToolsProvider = {
  listBots: () => [],
  resolveBotIdByConversationKey: () => undefined
}

/**
 * Authenticated loopback-only (`127.0.0.1`) callback & Streamable HTTP MCP server.
 * Receives deterministic `request_id`-scoped callbacks from the local Orca Bot via
 * `scripts/mcp-bridge.mjs` (stdio MCP) or direct authenticated HTTP POST.
 */
export class LocalCallbackServer {
  private readonly requestedPort: number
  private readonly token: string
  private readonly runtimeFilePath: string | null
  private readonly handlers: CallbackHandlers
  private readonly log: (msg: string) => void
  private readonly onActivity: () => void

  private server: Server | null = null
  private callbackUrl: string | null = null

  constructor(options: CallbackServerOptions) {
    this.requestedPort = options.port ?? 0
    this.token = options.token ?? randomBytes(32).toString('hex')
    this.runtimeFilePath =
      options.runtimeFilePath === undefined
        ? defaultRuntimeDescriptorPath()
        : options.runtimeFilePath
    this.handlers = options.handlers
    this.log = options.log ?? (() => undefined)
    this.onActivity = options.onActivity ?? (() => undefined)
  }

  getCallbackUrl(): string | null {
    return this.callbackUrl
  }

  getToken(): string {
    return this.token
  }

  getRuntimeFilePath(): string | null {
    return this.runtimeFilePath
  }

  async start(): Promise<{ callbackUrl: string; token: string; runtimeFilePath: string | null }> {
    if (this.server && this.callbackUrl) {
      return {
        callbackUrl: this.callbackUrl,
        token: this.token,
        runtimeFilePath: this.runtimeFilePath
      }
    }

    const server = createServer((req, res) => {
      void this.handleHttp(req, res)
    })

    await new Promise<void>((resolve, reject) => {
      server.on('error', reject)
      server.listen(this.requestedPort, '127.0.0.1', () => {
        resolve()
      })
    })

    server.unref()
    this.server = server
    const addr = server.address()
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to bind local callback server to 127.0.0.1')
    }
    this.callbackUrl = `http://127.0.0.1:${addr.port}`

    if (this.runtimeFilePath) {
      await this.writeRuntimeDescriptor(this.runtimeFilePath, {
        callbackUrl: this.callbackUrl,
        token: this.token,
        pid: process.pid,
        updatedAt: Date.now()
      })
    }

    return {
      callbackUrl: this.callbackUrl,
      token: this.token,
      runtimeFilePath: this.runtimeFilePath
    }
  }

  async stop(): Promise<void> {
    const server = this.server
    const ownedCallbackUrl = this.callbackUrl
    this.server = null
    this.callbackUrl = null
    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
    }
    if (this.runtimeFilePath && ownedCallbackUrl) {
      await this.removeOwnedRuntimeDescriptor(this.runtimeFilePath, ownedCallbackUrl)
    }
  }

  private async removeOwnedRuntimeDescriptor(
    filePath: string,
    ownedCallbackUrl: string
  ): Promise<void> {
    let raw: string
    try {
      raw = await readFile(filePath, 'utf8')
    } catch {
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return
    }
    const rec = parsed as Record<string, unknown>
    if (
      rec.token === this.token &&
      rec.pid === process.pid &&
      rec.callbackUrl === ownedCallbackUrl
    ) {
      await unlink(filePath).catch(() => undefined)
    }
  }

  private async writeRuntimeDescriptor(
    filePath: string,
    descriptor: CallbackRuntimeDescriptor
  ): Promise<void> {
    const dir = dirname(filePath)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const tmpPath = `${filePath}.${process.pid}-${randomUUID()}.tmp`
    try {
      await writeFile(tmpPath, `${JSON.stringify(descriptor, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600
      })
      await chmod(tmpPath, 0o600)
      await rename(tmpPath, filePath)
    } catch (err) {
      await unlink(tmpPath).catch(() => undefined)
      throw err
    }
  }

  private async dispatchCallback(
    kind: 'progress' | 'complete' | 'fail' | 'notify',
    body: Record<string, unknown>,
    orcaSessionIdHint?: string
  ): Promise<CallbackOutcome> {
    if (kind === 'notify') {
      const conversationKey = typeof body.conversation_key === 'string' ? body.conversation_key.trim() : ''
      if (!conversationKey) {
        return { ok: false, code: 'invalid_params', message: 'Missing required string field: conversation_key' }
      }
      const text = typeof body.text === 'string' ? body.text : ''
      if (!text.trim()) {
        return { ok: false, code: 'invalid_params', message: 'Missing required string field: text' }
      }
      return this.handlers.onNotify({ conversationKey, text })
    }
    const requestId = typeof body.request_id === 'string' ? body.request_id.trim() : ''
    if (!requestId) {
      return { ok: false, code: 'invalid_params', message: 'Missing required string field: request_id' }
    }
    if (kind === 'progress') {
      const text = typeof body.text === 'string' ? body.text.trim() : ''
      if (!text) {
        return { ok: false, code: 'invalid_params', message: 'Missing required string field: text' }
      }
      const stage = typeof body.stage === 'string' ? body.stage.trim() : undefined
      return this.handlers.onProgress({ requestId, text, stage, ...(orcaSessionIdHint ? { orcaSessionIdHint } : {}) })
    }
    if (kind === 'complete') {
      const answer = typeof body.answer === 'string' ? body.answer : ''
      if (!answer.trim()) {
        return { ok: false, code: 'invalid_params', message: 'Missing required string field: answer' }
      }
      const patchOnly = body.patch_only === true
      return this.handlers.onComplete({
        requestId,
        answer,
        ...(orcaSessionIdHint ? { orcaSessionIdHint } : {}),
        ...(patchOnly ? { patchOnly: true } : {})
      })
    }
    const error = typeof body.error === 'string' && body.error.trim() ? body.error.trim() : 'Unknown error'
    const patchOnly = body.patch_only === true
    return this.handlers.onFail({
      requestId,
      error,
      ...(orcaSessionIdHint ? { orcaSessionIdHint } : {}),
      ...(patchOnly ? { patchOnly: true } : {})
    })
  }

  private mapOutcomeStatus(outcome: CallbackOutcome): number {
    if (outcome.ok) return 200
    if (outcome.code === 'not_found') return 404
    if (outcome.code === 'already_settled') return 409
    if (outcome.code === 'forbidden') return 403
    if (outcome.code === 'unavailable') return 503
    if (outcome.code === 'delivery_failed') return 502
    return 400
  }

  private async handleMcpJsonRpc(
    body: Record<string, unknown>,
    orcaSessionIdHint?: string
  ): Promise<Record<string, unknown>> {
    const id = body.id ?? null
    const method = typeof body.method === 'string' ? body.method : ''
    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'orca-lark-bot-bridge', version: '0.2.0' }
        }
      }
    }
    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} }
    }
    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: ALL_MCP_TOOLS } }
    }
    if (method === 'tools/call') {
      const params =
        typeof body.params === 'object' && body.params !== null
          ? (body.params as Record<string, unknown>)
          : {}
      const toolName = typeof params.name === 'string' ? params.name : ''
      const args =
        typeof params.arguments === 'object' && params.arguments !== null
          ? (params.arguments as Record<string, unknown>)
          : {}

      let resultPayload: Record<string, unknown>
      if (toolName === 'lark_bridge_report_progress') {
        resultPayload = (await this.dispatchCallback('progress', args, orcaSessionIdHint)) as unknown as Record<string, unknown>
      } else if (toolName === 'lark_bridge_complete') {
        resultPayload = (await this.dispatchCallback('complete', args, orcaSessionIdHint)) as unknown as Record<string, unknown>
      } else if (toolName === 'lark_bridge_fail') {
        resultPayload = (await this.dispatchCallback('fail', args, orcaSessionIdHint)) as unknown as Record<string, unknown>
      } else if (toolName === 'lark_bridge_notify') {
        resultPayload = (await this.dispatchCallback('notify', args, orcaSessionIdHint)) as unknown as Record<string, unknown>
      } else if (toolName === 'lark_bridge_takeover' || isOpenApiToolName(toolName)) {
        resultPayload = await executeOpenApiMcpTool(
          toolName,
          args,
          this.handlers.openApiProvider ?? EMPTY_OPENAPI_PROVIDER,
          { orcaSessionIdHint }
        )
      } else {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Unknown tool: ${toolName}` }
        }
      }

      return {
        jsonrpc: '2.0',
        id,
        result: {
          isError: resultPayload.ok !== true,
          content: [{ type: 'text', text: JSON.stringify(resultPayload) }]
        }
      }
    }
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Unsupported MCP method: ${method}` }
    }
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? 'GET'
    const urlPath = (req.url ?? '/').split('?')[0]

    if (method === 'GET' && urlPath === '/health') {
      sendJson(res, 200, { ok: true, pid: process.pid })
      return
    }

    if (!verifyBearer(req.headers.authorization, this.token)) {
      sendJson(res, 401, { ok: false, error: 'unauthorized' })
      return
    }

    if (method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method_not_allowed' })
      return
    }

    try {
      this.onActivity()
    } catch {
      // Liveness bookkeeping must never break a callback.
    }

    let body: Record<string, unknown>
    try {
      body = await readJsonBody(req)
    } catch (err) {
      const code = err instanceof Error ? err.message : 'invalid_json'
      sendJson(res, code === 'payload_too_large' ? 413 : 400, { ok: false, error: code })
      return
    }

    const orcaSessionIdHint = readSessionIdHeader(req)

    try {
      if (urlPath === '/callback/hello') {
        // Sent by scripts/mcp-bridge.mjs when the Bot's agent starts the MCP server.
        sendJson(res, 200, { ok: true })
        return
      }
      if (urlPath === '/callback/progress') {
        const outcome = await this.dispatchCallback('progress', body, orcaSessionIdHint)
        sendJson(res, this.mapOutcomeStatus(outcome), outcome as unknown as Record<string, unknown>)
        return
      }
      if (urlPath === '/callback/complete') {
        const outcome = await this.dispatchCallback('complete', body, orcaSessionIdHint)
        sendJson(res, this.mapOutcomeStatus(outcome), outcome as unknown as Record<string, unknown>)
        return
      }
      if (urlPath === '/callback/fail') {
        const outcome = await this.dispatchCallback('fail', body, orcaSessionIdHint)
        sendJson(res, this.mapOutcomeStatus(outcome), outcome as unknown as Record<string, unknown>)
        return
      }
      if (urlPath === '/callback/notify') {
        const outcome = await this.dispatchCallback('notify', body, orcaSessionIdHint)
        sendJson(res, this.mapOutcomeStatus(outcome), outcome as unknown as Record<string, unknown>)
        return
      }
      if (urlPath === '/mcp') {
        const rpcResponse = await this.handleMcpJsonRpc(body, orcaSessionIdHint)
        sendJson(res, 200, rpcResponse)
        return
      }
      sendJson(res, 404, { ok: false, error: 'not_found' })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.log(`callback server error on ${urlPath}: ${msg}`)
      sendJson(res, 500, { ok: false, error: msg })
    }
  }
}
