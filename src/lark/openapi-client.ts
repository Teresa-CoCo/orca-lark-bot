import { buildPrefillUrl } from './app-registration'
import { buildMarkdownCard } from './cards'
import { BOT_INFO_TIMEOUT_MS, FEISHU_HTTP_TIMEOUT_MS, type LarkBotInfo } from './types'

const SAFE_PATH_SEGMENT_RE = /^[A-Za-z0-9_.-]{1,128}$/
const TOKEN_INVALID_CODES = new Set([99991663, 99991668, 99991664])
const PERMISSION_DENIED_CODE = 99991672

export interface FeishuOpenApiClientOptions {
  botId?: string
  appId: string
  appSecret: string
  domain: string
  fetchImpl?: typeof fetch
  now?: () => number
  log?: (msg: string) => void
}

interface TenantTokenCache {
  token: string
  expiresAt: number
}

interface FeishuErrorDetail {
  permission_violations?: Array<{ subject?: string; type?: string }>
  helps?: Array<{ description?: string; url?: string }>
  field_violations?: Array<{ field?: string; description?: string }>
}

interface FeishuApiEnvelope<T = unknown> {
  code?: number
  msg?: string
  data?: T
  error?: FeishuErrorDetail
}

export class FeishuOpenApiError extends Error {
  readonly httpStatus: number
  readonly feishuCode?: number
  readonly feishuMsg?: string
  readonly permissionViolations: string[]
  readonly helpUrls: string[]

  constructor(params: {
    message: string
    httpStatus: number
    feishuCode?: number
    feishuMsg?: string
    permissionViolations?: string[]
    helpUrls?: string[]
  }) {
    super(params.message)
    this.name = 'FeishuOpenApiError'
    this.httpStatus = params.httpStatus
    this.feishuCode = params.feishuCode
    this.feishuMsg = params.feishuMsg
    this.permissionViolations = params.permissionViolations ?? []
    this.helpUrls = params.helpUrls ?? []
  }
}

export interface ParsedFeishuApiError {
  ok: false
  code: 'permission_denied' | 'invalid_params' | 'api_error'
  feishu_code?: number
  bot_id?: string
  missing_scopes?: string[]
  apply_url?: string
  message: string
}

/** Validates a Feishu OpenAPI path parameter (chat_id, message_id, user_id) against traversal/injection. */
export function assertSafePathSegment(value: string, fieldName: string): string {
  const trimmed = value.trim()
  if (!trimmed || !SAFE_PATH_SEGMENT_RE.test(trimmed) || trimmed === '.' || trimmed === '..' || trimmed.includes('..')) {
    throw Object.assign(
      new Error(`Invalid ${fieldName}: contains disallowed characters`),
      { code: 'invalid_params' }
    )
  }
  return encodeURIComponent(trimmed)
}

function withDeadline(signal: AbortSignal | undefined, ms = FEISHU_HTTP_TIMEOUT_MS): AbortSignal {
  const timeout = AbortSignal.timeout(ms)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function extractScopesFromErrorText(text: string): string[] {
  const matches = text.match(/\b(?:im|contact|docx|drive|bitable|calendar|task):[a-z0-9_.:-]+\b/gi)
  if (!matches) return []
  return Array.from(new Set(matches))
}

/**
 * Converts a Feishu OpenAPI failure (especially `99991672` missing tenant scope) into a structured,
 * user- and Bot-friendly payload with `missing_scopes` and a direct `apply_url`.
 */
export function parseFeishuApiError(
  err: unknown,
  ctx: { botId?: string; domain: string; appId: string; fallbackScopes?: readonly string[] }
): ParsedFeishuApiError {
  if (err && typeof err === 'object' && 'code' in err && (err as { code?: unknown }).code === 'invalid_params') {
    return {
      ok: false,
      code: 'invalid_params',
      ...(ctx.botId ? { bot_id: ctx.botId } : {}),
      message: err instanceof Error ? err.message : String(err)
    }
  }

  const botLabel = ctx.botId || ctx.appId || 'default'
  if (err instanceof FeishuOpenApiError) {
    if (err.feishuCode === PERMISSION_DENIED_CODE) {
      const fromViolations = err.permissionViolations.filter((s) => s.trim().length > 0)
      const fromMsg = extractScopesFromErrorText(err.feishuMsg ?? err.message)
      const missingScopes =
        fromViolations.length > 0
          ? fromViolations
          : fromMsg.length > 0
            ? fromMsg
            : [...(ctx.fallbackScopes ?? [])]

      const directHelp = err.helpUrls.find((u) => /^https?:\/\//i.test(u))
      const applyUrl =
        directHelp ||
        (ctx.appId && missingScopes.length > 0
          ? buildPrefillUrl(ctx.domain, ctx.appId, { scopes: { tenant: missingScopes, user: [] } })
          : undefined)

      const scopeText = missingScopes.length > 0 ? `[${missingScopes.join(', ')}]` : '接口所需租户权限'
      return {
        ok: false,
        code: 'permission_denied',
        feishu_code: err.feishuCode,
        ...(ctx.botId ? { bot_id: ctx.botId } : {}),
        ...(missingScopes.length > 0 ? { missing_scopes: missingScopes } : {}),
        ...(applyUrl ? { apply_url: applyUrl } : {}),
        message: `飞书应用 (${botLabel}) 缺少接口所需权限：${scopeText}。请在飞书开发者后台开通上述权限并发布新版本后重试。`
      }
    }

    const hintByCode: Record<number, string> = {
      99991663: 'tenant_access_token 无效或已过期，请检查 App ID / App Secret。',
      99991668: '应用凭证校验失败，请检查 App ID / App Secret 是否有效。',
      230001: '飞书接口参数错误（230001），请检查接收方 ID 或消息格式。',
      232001: '机器人不在目标群聊中或无权操作该群（232001），请先将机器人拉入群聊。'
    }
    const hint = err.feishuCode !== undefined ? hintByCode[err.feishuCode] : undefined
    return {
      ok: false,
      code: 'api_error',
      ...(err.feishuCode !== undefined ? { feishu_code: err.feishuCode } : {}),
      ...(ctx.botId ? { bot_id: ctx.botId } : {}),
      message: hint ? `${hint} (${err.feishuMsg ?? err.message})` : err.message
    }
  }

  return {
    ok: false,
    code: 'api_error',
    ...(ctx.botId ? { bot_id: ctx.botId } : {}),
    message: err instanceof Error ? err.message : String(err)
  }
}

function buildQuery(params: Record<string, string | number | boolean | undefined>): string {
  const qs = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === '') continue
    qs.set(key, String(value))
  }
  const encoded = qs.toString()
  return encoded ? `?${encoded}` : ''
}

function normalizeMessagePayload(
  msgType: string | undefined,
  content: unknown
): { msg_type: string; content: string } {
  const normalizedType = (msgType?.trim() || 'text').toLowerCase()
  if (normalizedType === 'markdown') {
    const mdText = typeof content === 'string' ? content : JSON.stringify(content ?? '')
    return { msg_type: 'interactive', content: JSON.stringify(buildMarkdownCard(mdText)) }
  }
  if (normalizedType === 'text') {
    if (typeof content === 'string') {
      try {
        const parsed = JSON.parse(content) as unknown
        if (isObject(parsed) && typeof parsed.text === 'string') {
          return { msg_type: 'text', content }
        }
      } catch {
        // Plain text string: wrap into Feishu text JSON envelope.
      }
      return { msg_type: 'text', content: JSON.stringify({ text: content }) }
    }
    return { msg_type: 'text', content: JSON.stringify(content ?? { text: '' }) }
  }
  if (typeof content === 'string') {
    return { msg_type: normalizedType, content }
  }
  return { msg_type: normalizedType, content: JSON.stringify(content ?? {}) }
}

/**
 * Zero-dependency Feishu OpenAPI REST client with per-bot `tenant_access_token` caching,
 * strict path-parameter validation, and structured permission-error reporting.
 */
export class FeishuOpenApiClient {
  readonly botId?: string
  readonly appId: string
  readonly domain: string
  private readonly appSecret: string
  private readonly fetchImpl: typeof fetch
  private readonly now: () => number
  private readonly log: (msg: string) => void
  private tokenCache: TenantTokenCache | null = null

  constructor(options: FeishuOpenApiClientOptions) {
    this.botId = options.botId
    this.appId = options.appId
    this.appSecret = options.appSecret
    this.domain = options.domain.replace(/\/+$/, '')
    this.fetchImpl = options.fetchImpl ?? fetch
    this.now = options.now ?? Date.now
    this.log = options.log ?? (() => undefined)
  }

  invalidateToken(): void {
    this.tokenCache = null
  }

  async getTenantAccessToken(signal: AbortSignal): Promise<string> {
    const now = this.now()
    if (this.tokenCache && now < this.tokenCache.expiresAt - 60_000) {
      return this.tokenCache.token
    }
    const res = await this.fetchImpl(
      `${this.domain}/open-apis/auth/v3/tenant_access_token/internal`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ app_id: this.appId, app_secret: this.appSecret }),
        signal
      }
    )
    const body = (await res.json()) as {
      code?: number
      msg?: string
      tenant_access_token?: string
      expire?: number
    }
    if (!res.ok || body.code !== 0 || !body.tenant_access_token) {
      throw new FeishuOpenApiError({
        message: `Feishu tenant_access_token failed (HTTP ${res.status}, code=${body.code}): ${body.msg ?? 'unknown'}`,
        httpStatus: res.status,
        feishuCode: body.code,
        feishuMsg: body.msg
      })
    }
    this.tokenCache = {
      token: body.tenant_access_token,
      expiresAt: now + (body.expire ?? 7200) * 1000
    }
    return this.tokenCache.token
  }

  async request<T>(
    method: string,
    path: string,
    payload?: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<T> {
    const deadline = withDeadline(signal)
    deadline.throwIfAborted()
    const token = await this.getTenantAccessToken(deadline)
    deadline.throwIfAborted()

    const res = await this.fetchImpl(`${this.domain}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json; charset=utf-8'
      },
      body: payload ? JSON.stringify(payload) : undefined,
      signal: deadline
    })

    const body = (await res.json()) as FeishuApiEnvelope<T> & T
    if (!res.ok || typeof body?.code !== 'number' || body.code !== 0) {
      if (typeof body?.code === 'number' && TOKEN_INVALID_CODES.has(body.code)) {
        this.invalidateToken()
      }
      const violations = (body?.error?.permission_violations ?? [])
        .map((v) => v.subject ?? '')
        .filter((s) => s.length > 0)
      const helps = (body?.error?.helps ?? [])
        .map((h) => h.url ?? '')
        .filter((u) => u.length > 0)
      throw new FeishuOpenApiError({
        message: `Feishu API ${method} ${path} failed (HTTP ${res.status}, code=${body?.code}): ${body?.msg ?? 'unknown'}`,
        httpStatus: res.status,
        feishuCode: body?.code,
        feishuMsg: body?.msg,
        permissionViolations: violations,
        helpUrls: helps
      })
    }
    return (body.data ?? body) as T
  }

  async getBotInfo(signal?: AbortSignal): Promise<LarkBotInfo> {
    const data = await this.request<{ bot?: { open_id?: string; app_name?: string } }>(
      'GET',
      '/open-apis/bot/v3/info',
      undefined,
      signal ?? AbortSignal.timeout(BOT_INFO_TIMEOUT_MS)
    )
    return {
      openId: data.bot?.open_id,
      appName: data.bot?.app_name
    }
  }

  async listChats(params: {
    pageSize?: number
    pageToken?: string
    sortType?: string
  } = {}): Promise<{
    items: Array<{ chat_id?: string; name?: string; description?: string; avatar?: string; owner_id?: string }>
    page_token?: string
    has_more?: boolean
  }> {
    const query = buildQuery({
      page_size: params.pageSize ?? 50,
      page_token: params.pageToken,
      sort_type: params.sortType
    })
    const data = await this.request<{
      items?: Array<{ chat_id?: string; name?: string; description?: string; avatar?: string; owner_id?: string }>
      page_token?: string
      has_more?: boolean
    }>('GET', `/open-apis/im/v1/chats${query}`)
    return {
      items: Array.isArray(data.items) ? data.items : [],
      page_token: data.page_token,
      has_more: Boolean(data.has_more)
    }
  }

  async createChat(params: {
    name: string
    description?: string
    userIdList?: string[]
    botIdList?: string[]
    ownerId?: string
    userIdType?: string
    chatMode?: string
    chatType?: string
    external?: boolean
  }): Promise<Record<string, unknown>> {
    const query = buildQuery({ user_id_type: params.userIdType })
    const body: Record<string, unknown> = { name: params.name }
    if (params.description !== undefined) body.description = params.description
    if (params.userIdList && params.userIdList.length > 0) body.user_id_list = params.userIdList
    if (params.botIdList && params.botIdList.length > 0) body.bot_id_list = params.botIdList
    if (params.ownerId) body.owner_id = params.ownerId
    if (params.chatMode) body.chat_mode = params.chatMode
    if (params.chatType) body.chat_type = params.chatType
    if (typeof params.external === 'boolean') body.external = params.external
    return this.request<Record<string, unknown>>('POST', `/open-apis/im/v1/chats${query}`, body)
  }

  async addChatMembers(params: {
    chatId: string
    idList: string[]
    memberIdType?: string
    succeedType?: number
  }): Promise<Record<string, unknown>> {
    const safeChatId = assertSafePathSegment(params.chatId, 'chat_id')
    const query = buildQuery({
      member_id_type: params.memberIdType,
      succeed_type: params.succeedType
    })
    return this.request<Record<string, unknown>>(
      'POST',
      `/open-apis/im/v1/chats/${safeChatId}/members${query}`,
      { id_list: params.idList }
    )
  }

  async getChat(params: { chatId: string; userIdType?: string }): Promise<Record<string, unknown>> {
    const safeChatId = assertSafePathSegment(params.chatId, 'chat_id')
    const query = buildQuery({ user_id_type: params.userIdType })
    return this.request<Record<string, unknown>>('GET', `/open-apis/im/v1/chats/${safeChatId}${query}`)
  }

  async listChatMembers(params: {
    chatId: string
    memberIdType?: string
    pageSize?: number
    pageToken?: string
  }): Promise<Record<string, unknown>> {
    const safeChatId = assertSafePathSegment(params.chatId, 'chat_id')
    const query = buildQuery({
      member_id_type: params.memberIdType,
      page_size: params.pageSize,
      page_token: params.pageToken
    })
    return this.request<Record<string, unknown>>('GET', `/open-apis/im/v1/chats/${safeChatId}/members${query}`)
  }

  async sendMessage(params: {
    receiveId: string
    receiveIdType?: string
    msgType?: string
    content: unknown
    uuid?: string
  }): Promise<Record<string, unknown>> {
    const receiveIdType = params.receiveIdType?.trim() || 'chat_id'
    const query = buildQuery({ receive_id_type: receiveIdType })
    const normalized = normalizeMessagePayload(params.msgType, params.content)
    return this.request<Record<string, unknown>>('POST', `/open-apis/im/v1/messages${query}`, {
      receive_id: params.receiveId,
      msg_type: normalized.msg_type,
      content: normalized.content,
      ...(params.uuid ? { uuid: params.uuid } : {})
    })
  }

  async replyMessage(params: {
    messageId: string
    msgType?: string
    content: unknown
    replyInThread?: boolean
    uuid?: string
  }): Promise<Record<string, unknown>> {
    const safeMessageId = assertSafePathSegment(params.messageId, 'message_id')
    const normalized = normalizeMessagePayload(params.msgType, params.content)
    return this.request<Record<string, unknown>>('POST', `/open-apis/im/v1/messages/${safeMessageId}/reply`, {
      msg_type: normalized.msg_type,
      content: normalized.content,
      ...(typeof params.replyInThread === 'boolean' ? { reply_in_thread: params.replyInThread } : {}),
      ...(params.uuid ? { uuid: params.uuid } : {})
    })
  }

  async batchGetUserId(params: {
    emails?: string[]
    mobiles?: string[]
    userIdType?: string
    includeResigned?: boolean
  }): Promise<Record<string, unknown>> {
    const query = buildQuery({ user_id_type: params.userIdType })
    const body: Record<string, unknown> = {}
    if (params.emails && params.emails.length > 0) body.emails = params.emails
    if (params.mobiles && params.mobiles.length > 0) body.mobiles = params.mobiles
    if (typeof params.includeResigned === 'boolean') body.include_resigned = params.includeResigned
    return this.request<Record<string, unknown>>('POST', `/open-apis/contact/v3/users/batch_get_id${query}`, body)
  }

  async getUser(params: { userId: string; userIdType?: string }): Promise<Record<string, unknown>> {
    const safeUserId = assertSafePathSegment(params.userId, 'user_id')
    const query = buildQuery({ user_id_type: params.userIdType })
    return this.request<Record<string, unknown>>('GET', `/open-apis/contact/v3/users/${safeUserId}${query}`)
  }

  logDebug(msg: string): void {
    this.log(msg)
  }
}
