import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { isReplyMode, type ReplyMode } from '../types'

export interface CallbackOutcome {
  ok: boolean
  /** `delivery_failed`: the result was recorded but could not be posted to Feishu yet (retried on reconnect). */
  code?: 'not_found' | 'already_settled' | 'invalid_params' | 'forbidden' | 'unavailable' | 'delivery_failed'
  message?: string
  /** `new_message`: delivered as a fresh Feishu message (proactive notify or late complete/fail after timeout). */
  delivery?: 'new_message'
  /** Opaque id of a proactive notify record (shown in the panel request flow). */
  notify_id?: string
  /** How a group answer was placed (`inline` in the group, or inside a `thread`). */
  reply_mode?: ReplyMode
  /** Bound thread: its conversation_key (`thread:<id>` rule), Feishu thread id and AppLink. */
  conversation_key?: string
  thread_id?: string
  thread_link?: string
  /** `lark_bridge_open_thread` on a request whose thread is already open: nothing new was posted. */
  already_open?: boolean
  /** Feishu message posted or patched (item card / decision card / thread intro). */
  message_id?: string
  item_card_message_id?: string
  /** `lark_bridge_item_card`: true when the card was posted (first call), false when patched. */
  created?: boolean
  question_id?: string
}

export interface CallbackHandlers {
  onProgress(input: { requestId: string; text: string; stage?: string }): Promise<CallbackOutcome>
  onComplete(input: { requestId: string; answer: string; replyMode?: ReplyMode }): Promise<CallbackOutcome>
  onFail(input: { requestId: string; error: string }): Promise<CallbackOutcome>
  onNotify(input: { conversationKey: string; text: string }): Promise<CallbackOutcome>
  onOpenThread(input: { requestId: string; introMarkdown: string; itemCard?: unknown }): Promise<CallbackOutcome>
  onItemCard(input: { conversationKey: string; card: unknown }): Promise<CallbackOutcome>
  onAsk(input: { conversationKey: string; args: Record<string, unknown> }): Promise<CallbackOutcome>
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

type CallbackKind = 'progress' | 'complete' | 'fail' | 'notify' | 'open-thread' | 'item-card' | 'ask'

/** MCP tool name -> callback kind (also the `/callback/<kind>` HTTP route). */
const TOOL_KINDS: Record<string, CallbackKind> = {
  lark_bridge_report_progress: 'progress',
  lark_bridge_complete: 'complete',
  lark_bridge_fail: 'fail',
  lark_bridge_notify: 'notify',
  lark_bridge_open_thread: 'open-thread',
  lark_bridge_item_card: 'item-card',
  lark_bridge_ask: 'ask'
}
const CALLBACK_ROUTES = new Set<string>(Object.values(TOOL_KINDS).map((kind) => `/callback/${kind}`))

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

const ITEM_CARD_SCHEMA = {
  type: 'object',
  description: 'Item card content: what the Orca item side panel shows.',
  properties: {
    title: { type: 'string', description: 'Item title: the thing itself.' },
    status: {
      type: 'string',
      enum: ['planned', 'in_progress', 'needs_you', 'waiting', 'done', 'canceled'],
      description: 'Item status. done / canceled hide the 完成 / 暂缓 / 取消 buttons (only 重开 remains).'
    },
    done_means: { type: 'string', description: 'Done-when criteria.' },
    description: { type: 'string', description: 'Optional one-line description.' },
    links: {
      type: 'array',
      description: 'Links (Orca item, worker, PR, files...). http(s) URLs are clickable.',
      items: {
        type: 'object',
        properties: { label: { type: 'string' }, url: { type: 'string' } },
        required: ['url']
      }
    },
    question: { type: 'string', description: 'The open question the item is waiting on, if any.' }
  },
  required: ['title', 'status']
}

export const MCP_TOOLS = [
  {
    name: 'lark_bridge_report_progress',
    description:
      'Report interim progress for `request_id`. DMs (and Owner-DM mode) update the progress card. In groups nothing is posted before you choose how to answer (the progress stays in the plugin panel); once a thread is open, progress goes to a card in that thread.',
    inputSchema: {
      type: 'object',
      properties: {
        request_id: { type: 'string', description: 'Opaque request_id from the Feishu webhook payload.' },
        text: { type: 'string', description: 'Concise progress update shown on the Feishu card.' },
        stage: { type: 'string', description: 'Optional short stage label (e.g. Analyzing, Testing).' }
      },
      required: ['request_id', 'text']
    }
  },
  {
    name: 'lark_bridge_complete',
    description:
      'Finish a Feishu request by delivering the final Markdown answer for `request_id`. In a group, `reply_mode` chooses where: "inline" (default) replies to the original message in the group, no thread; "thread" answers inside a thread under it, opening and binding one if needed (the result then carries the thread conversation_key and thread_link). Messages that already sit in a thread are answered in that thread. If the request already timed out, the answer is posted to the same conversation as a new message.',
    inputSchema: {
      type: 'object',
      properties: {
        request_id: { type: 'string', description: 'Opaque request_id from the Feishu webhook payload.' },
        answer: { type: 'string', description: 'Final Markdown answer to post back to Feishu.' },
        reply_mode: {
          type: 'string',
          enum: ['inline', 'thread'],
          description: 'Groups only: inline quick answer (default) or answer in a thread. Ignored for DMs.'
        }
      },
      required: ['request_id', 'answer']
    }
  },
  {
    name: 'lark_bridge_fail',
    description:
      'Mark a Feishu request as failed and show a clear error for `request_id`. If the request already timed out, the error is posted to the same conversation as a new message.',
    inputSchema: {
      type: 'object',
      properties: {
        request_id: { type: 'string', description: 'Opaque request_id from the Feishu webhook payload.' },
        error: { type: 'string', description: 'Human-readable failure reason.' }
      },
      required: ['request_id', 'error']
    }
  },
  {
    name: 'lark_bridge_notify',
    description:
      'Proactively send a new Markdown message to the Feishu conversation identified by `conversation_key`, at any time (no active request needed: after complete, timeout, or plugin restart). A thread conversation_key posts into that thread. Only the paired Owner DM and groups still in the allowlist are reachable.',
    inputSchema: {
      type: 'object',
      properties: {
        conversation_key: {
          type: 'string',
          description: 'Opaque conversation_key from an earlier Feishu webhook payload or lark_bridge_open_thread.'
        },
        text: { type: 'string', description: 'Markdown message to post into that Feishu conversation.' }
      },
      required: ['conversation_key', 'text']
    }
  },
  {
    name: 'lark_bridge_open_thread',
    description:
      'Group requests only: open a Feishu thread under the original message, post `intro_markdown` there (with `item_card` first, when given, so it sits at the top) and bind the thread. Returns { conversation_key, thread_link, thread_id }: every later message in that thread maps to this conversation_key, and the paired Owner can reply there without @bot. Use it for work that needs follow-up (an Orca item). Calling it again for the same request returns the same thread (already_open).',
    inputSchema: {
      type: 'object',
      properties: {
        request_id: { type: 'string', description: 'Opaque request_id of the group request.' },
        intro_markdown: { type: 'string', description: 'First reply in the thread (Markdown).' },
        item_card: ITEM_CARD_SCHEMA
      },
      required: ['request_id', 'intro_markdown']
    }
  },
  {
    name: 'lark_bridge_item_card',
    description:
      'Create or update the item card of a thread opened with lark_bridge_open_thread: the first call posts it into the thread, later calls patch the same message in place. Its buttons (完成 / 暂缓 / 取消, or 重开 once done/canceled) come back as a webhook call in that thread with text "[按钮] 完成" etc. and action done | snooze | cancel | reopen; update the card after handling one.',
    inputSchema: {
      type: 'object',
      properties: {
        conversation_key: { type: 'string', description: 'conversation_key of the bound thread.' },
        card: ITEM_CARD_SCHEMA
      },
      required: ['conversation_key', 'card']
    }
  },
  {
    name: 'lark_bridge_ask',
    description:
      'Post a decision card into the conversation of `conversation_key` (usually an item thread): one button per option with the recommended one highlighted, or checkboxes plus a submit button when multi is true. The paired Owner\'s answer comes back as a webhook call in that conversation with text "[按钮] 选择：<labels>", action "answer", question_id and option_labels; the card then shows who chose what and when and cannot be answered twice. The Owner may also just type an answer.',
    inputSchema: {
      type: 'object',
      properties: {
        conversation_key: { type: 'string', description: 'Opaque conversation_key (thread, DM or group conversation).' },
        question: { type: 'string', description: 'The question (Markdown).' },
        options: {
          type: 'array',
          description: '1-10 options.',
          items: {
            type: 'object',
            properties: {
              label: { type: 'string', description: 'Button text (short).' },
              detail: { type: 'string', description: 'Optional one-line explanation.' }
            },
            required: ['label']
          }
        },
        recommended_index: { type: 'integer', description: '0-based index of the recommended option.' },
        multi: { type: 'boolean', description: 'Allow choosing several options (default false).' }
      },
      required: ['conversation_key', 'question', 'options']
    }
  }
]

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

  private async dispatchCallback(kind: CallbackKind, body: Record<string, unknown>): Promise<CallbackOutcome> {
    if (kind === 'notify' || kind === 'item-card' || kind === 'ask') {
      const conversationKey = typeof body.conversation_key === 'string' ? body.conversation_key.trim() : ''
      if (!conversationKey) {
        return { ok: false, code: 'invalid_params', message: 'Missing required string field: conversation_key' }
      }
      if (kind === 'item-card') {
        if (typeof body.card !== 'object' || body.card === null || Array.isArray(body.card)) {
          return { ok: false, code: 'invalid_params', message: 'Missing required object field: card' }
        }
        return this.handlers.onItemCard({ conversationKey, card: body.card })
      }
      if (kind === 'ask') {
        return this.handlers.onAsk({ conversationKey, args: body })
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
      return this.handlers.onProgress({ requestId, text, stage })
    }
    if (kind === 'complete') {
      const answer = typeof body.answer === 'string' ? body.answer : ''
      if (!answer.trim()) {
        return { ok: false, code: 'invalid_params', message: 'Missing required string field: answer' }
      }
      const rawMode = typeof body.reply_mode === 'string' ? body.reply_mode.trim().toLowerCase() : undefined
      if (rawMode !== undefined && rawMode !== '' && !isReplyMode(rawMode)) {
        return { ok: false, code: 'invalid_params', message: 'reply_mode must be "inline" or "thread"' }
      }
      return this.handlers.onComplete(isReplyMode(rawMode) ? { requestId, answer, replyMode: rawMode } : { requestId, answer })
    }
    if (kind === 'open-thread') {
      const introMarkdown = typeof body.intro_markdown === 'string' ? body.intro_markdown : ''
      if (!introMarkdown.trim()) {
        return { ok: false, code: 'invalid_params', message: 'Missing required string field: intro_markdown' }
      }
      const itemCard = body.item_card === null ? undefined : body.item_card
      return this.handlers.onOpenThread({ requestId, introMarkdown, itemCard })
    }
    const error = typeof body.error === 'string' && body.error.trim() ? body.error.trim() : 'Unknown error'
    return this.handlers.onFail({ requestId, error })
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

  private async handleMcpJsonRpc(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = body.id ?? null
    const method = typeof body.method === 'string' ? body.method : ''
    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'orca-lark-bot-bridge', version: '0.1.0' }
        }
      }
    }
    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} }
    }
    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } }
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

      const kind = TOOL_KINDS[toolName]
      if (!kind) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Unknown tool: ${toolName}` }
        }
      }
      const outcome = await this.dispatchCallback(kind, args)

      return {
        jsonrpc: '2.0',
        id,
        result: {
          isError: !outcome.ok,
          content: [{ type: 'text', text: JSON.stringify(outcome) }]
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

    try {
      if (urlPath === '/callback/hello') {
        // Sent by scripts/mcp-bridge.mjs when the Bot's agent starts the MCP server.
        sendJson(res, 200, { ok: true })
        return
      }
      if (CALLBACK_ROUTES.has(urlPath)) {
        const outcome = await this.dispatchCallback(urlPath.slice('/callback/'.length) as CallbackKind, body)
        sendJson(res, this.mapOutcomeStatus(outcome), outcome as unknown as Record<string, unknown>)
        return
      }
      if (urlPath === '/mcp') {
        const rpcResponse = await this.handleMcpJsonRpc(body)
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
