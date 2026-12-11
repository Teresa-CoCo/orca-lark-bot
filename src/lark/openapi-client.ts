import { randomUUID } from 'node:crypto'
import { chmod, mkdir, open, readFile, realpath, rename, stat, unlink, type FileHandle } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import { buildPrefillUrl } from './app-registration'
import { buildMarkdownCard } from './cards'
import {
  assertPathWithinDir,
  detectMagicBytes,
  extensionFromContentType,
  MAX_MEDIA_FILE_BYTES,
  MEDIA_PER_FILE_TIMEOUT_MS,
  parseContentDispositionFileName,
  sanitizeMediaFileName
} from './media-store'
import {
  BOT_INFO_TIMEOUT_MS,
  FEISHU_HTTP_TIMEOUT_MS,
  type DownloadedMessageResource,
  type DownloadMessageResourceRequest,
  type LarkBotInfo
} from './types'

const SAFE_PATH_SEGMENT_RE = /^[A-Za-z0-9_.-]{1,128}$/
const TOKEN_INVALID_CODES = new Set([99991663, 99991668, 99991664])
const PERMISSION_DENIED_CODE = 99991672
export const RATE_LIMIT_FEISHU_CODES = new Set([99991400, 11232, 230020])
export const MAX_FEISHU_FILE_BYTES = 30 * 1024 * 1024
export const VALID_FEISHU_FILE_TYPES = ['opus', 'mp4', 'pdf', 'doc', 'xls', 'ppt', 'stream'] as const
export type FeishuUploadFileType = (typeof VALID_FEISHU_FILE_TYPES)[number]

/** Maps a file name or path extension to Feishu `im/v1/files` `file_type`. */
export function inferFeishuFileType(fileNameOrPath: string): FeishuUploadFileType {
  const ext = extname(fileNameOrPath.trim()).toLowerCase()
  switch (ext) {
    case '.pdf':
      return 'pdf'
    case '.doc':
    case '.docx':
      return 'doc'
    case '.xls':
    case '.xlsx':
      return 'xls'
    case '.ppt':
    case '.pptx':
      return 'ppt'
    case '.mp4':
      return 'mp4'
    case '.opus':
      return 'opus'
    default:
      return 'stream'
  }
}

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

function readHeaderValue(
  headers: Headers | Record<string, unknown> | undefined,
  name: string
): string | undefined {
  if (!headers) return undefined
  if (typeof (headers as Headers).get === 'function') {
    const val = (headers as Headers).get(name)
    return typeof val === 'string' && val.trim() ? val.trim() : undefined
  }
  const target = name.toLowerCase()
  for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
    if (k.toLowerCase() !== target) continue
    if (typeof v === 'string' && v.trim()) return v.trim()
    if (typeof v === 'number' && Number.isFinite(v)) return String(v)
    if (Array.isArray(v) && typeof v[0] === 'string' && v[0].trim()) return v[0].trim()
  }
  return undefined
}

/**
 * Parses Feishu `x-ogw-ratelimit-reset` or standard `retry-after` headers into a bounded
 * backoff duration in milliseconds (`[1_000, 60_000]`).
 */
export function parseRetryAfterMs(
  headers: Headers | Record<string, unknown> | undefined,
  nowMs = Date.now()
): number | undefined {
  const raw = readHeaderValue(headers, 'x-ogw-ratelimit-reset') ?? readHeaderValue(headers, 'retry-after')
  if (!raw) return undefined
  const num = Number(raw)
  if (Number.isFinite(num) && num > 0) {
    // Relative seconds (Feishu standard, e.g. 1..3600) vs Unix epoch seconds fallback
    const ms = num > 1_000_000_000 ? num * 1000 - nowMs : num * 1000
    return Math.min(60_000, Math.max(1_000, Math.ceil(ms)))
  }
  const parsedDate = Date.parse(raw)
  if (Number.isFinite(parsedDate)) {
    const ms = parsedDate - nowMs
    if (ms > 0) return Math.min(60_000, Math.max(1_000, Math.ceil(ms)))
  }
  return undefined
}

export class FeishuOpenApiError extends Error {
  readonly httpStatus: number
  readonly feishuCode?: number
  readonly feishuMsg?: string
  readonly isRateLimited: boolean
  readonly retryAfterMs?: number
  readonly permissionViolations: string[]
  readonly helpUrls: string[]

  constructor(params: {
    message: string
    httpStatus: number
    feishuCode?: number
    feishuMsg?: string
    isRateLimited?: boolean
    retryAfterMs?: number
    permissionViolations?: string[]
    helpUrls?: string[]
  }) {
    super(params.message)
    this.name = 'FeishuOpenApiError'
    this.httpStatus = params.httpStatus
    this.feishuCode = params.feishuCode
    this.feishuMsg = params.feishuMsg
    this.isRateLimited =
      params.isRateLimited ??
      (params.httpStatus === 429 ||
        (params.feishuCode !== undefined && RATE_LIMIT_FEISHU_CODES.has(params.feishuCode)))
    this.retryAfterMs = params.retryAfterMs
    this.permissionViolations = params.permissionViolations ?? []
    this.helpUrls = params.helpUrls ?? []
  }
}

export class MediaResourceTooLargeError extends Error {
  readonly maxBytes: number
  readonly actualBytes?: number

  constructor(maxBytes: number, actualBytes?: number) {
    const limitMb = Math.round(maxBytes / (1024 * 1024))
    super(
      actualBytes !== undefined
        ? `Media resource exceeds ${limitMb} MB limit (${actualBytes} > ${maxBytes} bytes)`
        : `Media resource exceeds ${limitMb} MB limit (${maxBytes} bytes)`
    )
    this.name = 'MediaResourceTooLargeError'
    this.maxBytes = maxBytes
    this.actualBytes = actualBytes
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
      40003:
        '通讯录数据权限范围未覆盖目标部门（40003）。请在飞书开发者后台「权限管理 → 数据权限 / 通讯录权限范围」配置为「全部成员」或包含目标部门并发布版本。',
      40004:
        '无权访问目标部门通讯录数据（40004）。请在飞书开发者后台「权限管理 → 数据权限 / 通讯录权限范围」将范围设为「全部成员」或包含目标部门并发布版本。',
      230001: '飞书接口参数错误（230001），请检查接收方 ID 或消息格式。',
      232001: '机器人不在目标群聊中或无权操作该群（232001），请先将机器人拉入群聊。',
      234003: '目标资源不在指定消息中或无权访问（234003），请确认 message_id 与 file_key 对应关系。',
      234043: '飞书接口限制：合并转发内嵌资源暂不支持直接下载，请将目标图片或文件单独转发后重试（234043）。'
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
    const rawText = await res.text()
    let body: {
      code?: number
      msg?: string
      tenant_access_token?: string
      expire?: number
    } | null = null
    if (rawText.trim()) {
      try {
        const parsed = JSON.parse(rawText) as unknown
        if (isObject(parsed)) {
          body = parsed as {
            code?: number
            msg?: string
            tenant_access_token?: string
            expire?: number
          }
        }
      } catch {
        // Non-JSON gateway response: preserve HTTP status & rate-limit headers.
      }
    }
    if (!res.ok || !body || body.code !== 0 || !body.tenant_access_token) {
      const retryAfterMs = parseRetryAfterMs(res.headers, this.now())
      const feishuCode = typeof body?.code === 'number' ? body.code : undefined
      const feishuMsg = body?.msg ?? (!body && rawText.trim() ? rawText.trim().slice(0, 200) : undefined)
      throw new FeishuOpenApiError({
        message: `Feishu tenant_access_token failed (HTTP ${res.status}, code=${feishuCode}): ${feishuMsg ?? 'unknown'}`,
        httpStatus: res.status,
        feishuCode,
        feishuMsg,
        retryAfterMs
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

    const rawText = await res.text()
    let body: (FeishuApiEnvelope<T> & T) | null = null
    if (rawText.trim()) {
      try {
        const parsed = JSON.parse(rawText) as unknown
        if (isObject(parsed)) {
          body = parsed as FeishuApiEnvelope<T> & T
        }
      } catch {
        // Non-JSON gateway response (e.g. 429/502 HTML/text): preserve HTTP status & rate-limit headers.
      }
    }

    if (!res.ok || !body || typeof body.code !== 'number' || body.code !== 0) {
      const feishuCode = typeof body?.code === 'number' ? body.code : undefined
      if (feishuCode !== undefined && TOKEN_INVALID_CODES.has(feishuCode)) {
        this.invalidateToken()
      }
      const retryAfterMs = parseRetryAfterMs(res.headers, this.now())
      const feishuMsg = body?.msg ?? (!body && rawText.trim() ? rawText.trim().slice(0, 200) : undefined)
      const violations = (body?.error?.permission_violations ?? [])
        .map((v) => v.subject ?? '')
        .filter((s) => s.length > 0)
      const helps = (body?.error?.helps ?? [])
        .map((h) => h.url ?? '')
        .filter((u) => u.length > 0)
      throw new FeishuOpenApiError({
        message: `Feishu API ${method} ${path} failed (HTTP ${res.status}, code=${feishuCode}): ${feishuMsg ?? 'unknown'}`,
        httpStatus: res.status,
        feishuCode,
        feishuMsg,
        retryAfterMs,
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

  /** `GET /open-apis/contact/v3/scopes` (tenant_access_token): lists app contact authorization scope. */
  async listContactScopes(params: {
    departmentIdType?: string
    userIdType?: string
    pageSize?: number
    pageToken?: string
  } = {}): Promise<{
    department_ids: string[]
    user_ids: string[]
    group_ids: string[]
    page_token?: string
    has_more: boolean
  }> {
    const query = buildQuery({
      department_id_type: params.departmentIdType,
      user_id_type: params.userIdType,
      page_size: params.pageSize,
      page_token: params.pageToken
    })
    const data = await this.request<{
      department_ids?: string[]
      user_ids?: string[]
      group_ids?: string[]
      page_token?: string
      has_more?: boolean
    }>('GET', `/open-apis/contact/v3/scopes${query}`)
    return {
      department_ids: Array.isArray(data.department_ids) ? data.department_ids : [],
      user_ids: Array.isArray(data.user_ids) ? data.user_ids : [],
      group_ids: Array.isArray(data.group_ids) ? data.group_ids : [],
      page_token: data.page_token,
      has_more: Boolean(data.has_more)
    }
  }

  /** `GET /open-apis/contact/v3/departments/:department_id/children` (tenant_access_token). */
  async listDepartmentChildren(params: {
    departmentId?: string
    departmentIdType?: string
    userIdType?: string
    fetchChild?: boolean
    pageSize?: number
    pageToken?: string
  } = {}): Promise<{
    items: Array<Record<string, unknown>>
    page_token?: string
    has_more: boolean
  }> {
    const safeDeptId = assertSafePathSegment(params.departmentId?.trim() || '0', 'department_id')
    const query = buildQuery({
      department_id_type: params.departmentIdType ?? 'open_department_id',
      user_id_type: params.userIdType,
      fetch_child: params.fetchChild,
      page_size: params.pageSize,
      page_token: params.pageToken
    })
    const data = await this.request<{
      items?: Array<Record<string, unknown>>
      page_token?: string
      has_more?: boolean
    }>('GET', `/open-apis/contact/v3/departments/${safeDeptId}/children${query}`)
    return {
      items: Array.isArray(data.items) ? data.items : [],
      page_token: data.page_token,
      has_more: Boolean(data.has_more)
    }
  }

  /** `GET /open-apis/contact/v3/users/find_by_department` (tenant_access_token). */
  async findUsersByDepartment(params: {
    departmentId: string
    departmentIdType?: string
    userIdType?: string
    pageSize?: number
    pageToken?: string
  }): Promise<{
    items: Array<Record<string, unknown>>
    page_token?: string
    has_more: boolean
  }> {
    const cleanDept = params.departmentId.trim()
    if (!cleanDept) {
      throw Object.assign(new Error('Invalid department_id: cannot be empty'), { code: 'invalid_params' })
    }
    const query = buildQuery({
      department_id: cleanDept,
      department_id_type: params.departmentIdType ?? 'open_department_id',
      user_id_type: params.userIdType ?? 'open_id',
      page_size: params.pageSize,
      page_token: params.pageToken
    })
    const data = await this.request<{
      items?: Array<Record<string, unknown>>
      page_token?: string
      has_more?: boolean
    }>('GET', `/open-apis/contact/v3/users/find_by_department${query}`)
    return {
      items: Array.isArray(data.items) ? data.items : [],
      page_token: data.page_token,
      has_more: Boolean(data.has_more)
    }
  }

  /**
   * Uploads a local file to Feishu via `POST /open-apis/im/v1/files` (`multipart/form-data`,
   * `tenant_access_token`, requires `im:resource`). Validates local file existence, regular file
   * type, non-empty size, and Feishu's 30 MB limit before issuing any network request.
   */
  async uploadFile(
    params: {
      filePath: string
      fileName?: string
      fileType?: string
      duration?: number
    },
    signal?: AbortSignal
  ): Promise<{
    file_key: string
    file_name: string
    file_type: FeishuUploadFileType
    file_size: number
  }> {
    const rawPath = params.filePath?.trim()
    if (!rawPath) {
      throw Object.assign(new Error('Missing required string field: file_path'), { code: 'invalid_params' })
    }

    let resolvedPath: string
    let info: Awaited<ReturnType<typeof stat>>
    try {
      resolvedPath = await realpath(rawPath)
      info = await stat(resolvedPath)
    } catch (err) {
      const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : ''
      if (code === 'ENOENT') {
        throw Object.assign(new Error(`Local file does not exist: ${rawPath}`), { code: 'invalid_params' })
      }
      if (code === 'EACCES' || code === 'EPERM') {
        throw Object.assign(new Error(`Local file is not readable: ${rawPath}`), { code: 'invalid_params' })
      }
      throw Object.assign(
        new Error(`Cannot access local file "${rawPath}": ${err instanceof Error ? err.message : String(err)}`),
        { code: 'invalid_params' }
      )
    }

    if (!info.isFile()) {
      throw Object.assign(
        new Error(`Path is not a regular file (directories and special files cannot be uploaded): ${rawPath}`),
        { code: 'invalid_params' }
      )
    }
    if (info.size <= 0) {
      throw Object.assign(new Error(`Local file is empty (0 bytes) and cannot be uploaded to Feishu: ${rawPath}`), {
        code: 'invalid_params'
      })
    }
    if (info.size > MAX_FEISHU_FILE_BYTES) {
      throw Object.assign(
        new Error(
          `Local file exceeds Feishu 30 MB limit (${MAX_FEISHU_FILE_BYTES} bytes); actual size is ${info.size} bytes: ${rawPath}`
        ),
        { code: 'invalid_params' }
      )
    }

    const resolvedName = params.fileName?.trim() || basename(resolvedPath)
    if (!resolvedName) {
      throw Object.assign(new Error('Unable to determine file_name for upload'), { code: 'invalid_params' })
    }

    let resolvedType: FeishuUploadFileType
    if (params.fileType !== undefined && params.fileType.trim() !== '') {
      const normalized = params.fileType.trim().toLowerCase()
      if (!(VALID_FEISHU_FILE_TYPES as readonly string[]).includes(normalized)) {
        throw Object.assign(
          new Error(`Invalid file_type "${params.fileType}". Allowed: ${VALID_FEISHU_FILE_TYPES.join(', ')}`),
          { code: 'invalid_params' }
        )
      }
      resolvedType = normalized as FeishuUploadFileType
    } else {
      resolvedType = inferFeishuFileType(resolvedName || resolvedPath)
    }

    let bytes: Uint8Array
    try {
      bytes = await readFile(resolvedPath)
    } catch (err) {
      throw Object.assign(
        new Error(`Failed to read local file "${rawPath}": ${err instanceof Error ? err.message : String(err)}`),
        { code: 'invalid_params' }
      )
    }
    if (bytes.byteLength <= 0) {
      throw Object.assign(new Error(`Local file is empty (0 bytes) and cannot be uploaded to Feishu: ${rawPath}`), {
        code: 'invalid_params'
      })
    }
    if (bytes.byteLength > MAX_FEISHU_FILE_BYTES) {
      throw Object.assign(
        new Error(
          `Local file exceeds Feishu 30 MB limit (${MAX_FEISHU_FILE_BYTES} bytes); actual size is ${bytes.byteLength} bytes: ${rawPath}`
        ),
        { code: 'invalid_params' }
      )
    }

    const form = new FormData()
    form.append('file_type', resolvedType)
    form.append('file_name', resolvedName)
    if (typeof params.duration === 'number' && Number.isFinite(params.duration) && params.duration >= 0) {
      form.append('duration', String(Math.round(params.duration)))
    }
    form.append('file', new Blob([new Uint8Array(bytes)]), resolvedName)

    const deadline = withDeadline(signal, Math.max(FEISHU_HTTP_TIMEOUT_MS, 60_000))
    deadline.throwIfAborted()
    const token = await this.getTenantAccessToken(deadline)
    deadline.throwIfAborted()

    const path = '/open-apis/im/v1/files'
    const res = await this.fetchImpl(`${this.domain}${path}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`
      },
      body: form,
      signal: deadline
    })

    const body = (await res.json()) as FeishuApiEnvelope<{ file_key?: string }> & { file_key?: string }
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
        message: `Feishu API POST ${path} failed (HTTP ${res.status}, code=${body?.code}): ${body?.msg ?? 'unknown'}`,
        httpStatus: res.status,
        feishuCode: body?.code,
        feishuMsg: body?.msg,
        permissionViolations: violations,
        helpUrls: helps
      })
    }

    const fileKey = body.data?.file_key ?? body.file_key
    if (typeof fileKey !== 'string' || !fileKey.trim()) {
      throw new FeishuOpenApiError({
        message: 'Feishu file upload succeeded but returned no file_key',
        httpStatus: res.status,
        feishuCode: body.code,
        feishuMsg: body.msg
      })
    }

    return {
      file_key: fileKey.trim(),
      file_name: resolvedName,
      file_type: resolvedType,
      file_size: bytes.byteLength
    }
  }

  /**
   * Streams a Feishu message image/file resource to disk via
   * `GET /open-apis/im/v1/messages/:message_id/resources/:file_key?type=image|file`.
   * Enforces a hard byte limit without buffering large payloads in RAM, distinguishes
   * HTTP 200 JSON API error envelopes from real `.json` user attachments, retries once
   * on expired tenant tokens, and commits atomically with `0o600` permissions.
   */
  async downloadMessageResource(params: DownloadMessageResourceRequest): Promise<DownloadedMessageResource> {
    if (params.type !== 'image' && params.type !== 'file') {
      throw Object.assign(new Error(`Invalid resource type "${String(params.type)}": expected "image" or "file"`), {
        code: 'invalid_params'
      })
    }
    const safeMessageId = assertSafePathSegment(params.messageId, 'message_id')
    const safeFileKey = assertSafePathSegment(params.fileKey, 'file_key')
    const maxBytes = params.maxBytes ?? MAX_MEDIA_FILE_BYTES
    const timeoutMs = params.timeoutMs ?? MEDIA_PER_FILE_TIMEOUT_MS
    const path = `/open-apis/im/v1/messages/${safeMessageId}/resources/${safeFileKey}?type=${params.type}`
    const MAX_JSON_PROBE_BYTES = 64 * 1024

    const buildApiErrorFromEnvelope = (
      res: Response,
      rawText: string,
      parsed: FeishuApiEnvelope | null
    ): FeishuOpenApiError => {
      const feishuCode = typeof parsed?.code === 'number' ? parsed.code : undefined
      const retryAfterMs = parseRetryAfterMs(res.headers, this.now())
      const feishuMsg = parsed?.msg ?? (!parsed && rawText.trim() ? rawText.trim().slice(0, 200) : undefined)
      const violations = (parsed?.error?.permission_violations ?? [])
        .map((v) => v.subject ?? '')
        .filter((s) => s.length > 0)
      const helps = (parsed?.error?.helps ?? [])
        .map((h) => h.url ?? '')
        .filter((u) => u.length > 0)
      return new FeishuOpenApiError({
        message: `Feishu API GET ${path} failed (HTTP ${res.status}, code=${feishuCode}): ${feishuMsg ?? 'unknown'}`,
        httpStatus: res.status,
        feishuCode,
        feishuMsg,
        retryAfterMs,
        permissionViolations: violations,
        helpUrls: helps
      })
    }

    const tryParseEnvelope = (rawText: string): FeishuApiEnvelope | null => {
      if (!rawText.trim()) return null
      try {
        const parsed = JSON.parse(rawText) as unknown
        return isObject(parsed) ? (parsed as FeishuApiEnvelope) : null
      } catch {
        return null
      }
    }

    for (let attempt = 0; attempt < 2; attempt++) {
      const deadline = withDeadline(params.signal, timeoutMs)
      deadline.throwIfAborted()
      const token = await this.getTenantAccessToken(deadline)
      deadline.throwIfAborted()

      const res = await this.fetchImpl(`${this.domain}${path}`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`
        },
        signal: deadline
      })

      if (!res.ok) {
        const errChunks: Uint8Array[] = []
        let errBytes = 0
        if (res.body) {
          const reader = res.body.getReader()
          try {
            while (errBytes < MAX_JSON_PROBE_BYTES) {
              const { done, value } = await reader.read()
              if (done) break
              if (!value || value.byteLength === 0) continue
              const remaining = MAX_JSON_PROBE_BYTES - errBytes
              errChunks.push(value.byteLength > remaining ? value.subarray(0, remaining) : value)
              errBytes += Math.min(value.byteLength, remaining)
              if (errBytes >= MAX_JSON_PROBE_BYTES) {
                await reader.cancel().catch(() => undefined)
                break
              }
            }
          } finally {
            reader.releaseLock()
          }
        } else {
          const fallbackText = (await res.text().catch(() => '')).slice(0, MAX_JSON_PROBE_BYTES)
          errChunks.push(Buffer.from(fallbackText, 'utf8'))
        }
        const rawText = Buffer.concat(errChunks).toString('utf8')
        const parsed = tryParseEnvelope(rawText)
        const feishuCode = typeof parsed?.code === 'number' ? parsed.code : undefined
        if (feishuCode !== undefined && TOKEN_INVALID_CODES.has(feishuCode)) {
          this.invalidateToken()
          if (attempt === 0 && !deadline.aborted) {
            continue
          }
        }
        throw buildApiErrorFromEnvelope(res, rawText, parsed)
      }

      // Pre-check Content-Length before allocating disk or reading stream.
      const clHeader = res.headers.get('content-length')
      if (clHeader) {
        const cl = Number(clHeader)
        if (Number.isFinite(cl) && cl > maxBytes) {
          await res.body?.cancel().catch(() => undefined)
          throw new MediaResourceTooLargeError(maxBytes, cl)
        }
      }

      const rawContentType = (res.headers.get('content-type') ?? '').trim()
      const contentDisposition = (res.headers.get('content-disposition') ?? '').trim()
      const isPotentialJsonError =
        rawContentType.toLowerCase().includes('application/json') && contentDisposition.length === 0

      await mkdir(params.targetDir, { recursive: true, mode: 0o700 })
      const tmpPath = join(params.targetDir, `.${randomUUID()}.part`)
      const headerBuf = new Uint8Array(64)
      let headerLen = 0
      let bytesWritten = 0
      let fh: FileHandle | null = null
      let renamed = false

      const captureHeader = (chunk: Uint8Array): void => {
        if (headerLen >= headerBuf.byteLength || chunk.byteLength === 0) return
        const take = Math.min(headerBuf.byteLength - headerLen, chunk.byteLength)
        headerBuf.set(chunk.subarray(0, take), headerLen)
        headerLen += take
      }

      const writeChunk = async (chunk: Uint8Array): Promise<void> => {
        if (chunk.byteLength === 0) return
        if (bytesWritten + chunk.byteLength > maxBytes) {
          throw new MediaResourceTooLargeError(maxBytes)
        }
        if (!fh) {
          fh = await open(tmpPath, 'wx', 0o600)
        }
        captureHeader(chunk)
        await fh.write(chunk)
        bytesWritten += chunk.byteLength
      }

      let shouldRetryToken = false
      try {
        if (res.body) {
          const reader = res.body.getReader()
          const onAbort = (): void => {
            void reader.cancel(deadline.reason).catch(() => undefined)
          }
          deadline.addEventListener('abort', onAbort, { once: true })
          try {
            if (isPotentialJsonError) {
              const probeChunks: Uint8Array[] = []
              let probeBytes = 0
              let eof = false
              const probeCap = Math.min(MAX_JSON_PROBE_BYTES, maxBytes)

              while (probeBytes <= probeCap) {
                deadline.throwIfAborted()
                const { done, value } = await reader.read()
                if (done) {
                  eof = true
                  break
                }
                if (!value || value.byteLength === 0) continue
                if (probeBytes + value.byteLength > maxBytes) {
                  await reader.cancel().catch(() => undefined)
                  throw new MediaResourceTooLargeError(maxBytes)
                }
                probeChunks.push(value)
                probeBytes += value.byteLength
                if (probeBytes > MAX_JSON_PROBE_BYTES) break
              }

              if (eof) {
                const rawText = Buffer.concat(probeChunks).toString('utf8')
                const parsed = tryParseEnvelope(rawText)
                if (parsed && typeof parsed.code === 'number' && parsed.code !== 0 && typeof parsed.msg === 'string') {
                  if (TOKEN_INVALID_CODES.has(parsed.code)) {
                    this.invalidateToken()
                    if (attempt === 0 && !deadline.aborted) {
                      shouldRetryToken = true
                    } else {
                      throw buildApiErrorFromEnvelope(res, rawText, parsed)
                    }
                  } else {
                    throw buildApiErrorFromEnvelope(res, rawText, parsed)
                  }
                } else {
                  // Genuine user `.json` file: flush probed chunks to disk.
                  for (const chunk of probeChunks) {
                    await writeChunk(chunk)
                  }
                  if (!fh) {
                    fh = await open(tmpPath, 'wx', 0o600)
                  }
                }
              } else {
                // Exceeded 64 KiB without EOF: real `.json` file, stream buffered + remaining chunks.
                for (const chunk of probeChunks) {
                  await writeChunk(chunk)
                }
                while (true) {
                  deadline.throwIfAborted()
                  const { done, value } = await reader.read()
                  if (done) break
                  if (!value || value.byteLength === 0) continue
                  if (bytesWritten + value.byteLength > maxBytes) {
                    await reader.cancel().catch(() => undefined)
                    throw new MediaResourceTooLargeError(maxBytes)
                  }
                  await writeChunk(value)
                }
              }
            } else {
              while (true) {
                deadline.throwIfAborted()
                const { done, value } = await reader.read()
                if (done) break
                if (!value || value.byteLength === 0) continue
                if (bytesWritten + value.byteLength > maxBytes) {
                  await reader.cancel().catch(() => undefined)
                  throw new MediaResourceTooLargeError(maxBytes)
                }
                await writeChunk(value)
              }
              if (!fh) {
                fh = await open(tmpPath, 'wx', 0o600)
              }
            }
          } finally {
            deadline.removeEventListener('abort', onAbort)
            reader.releaseLock()
          }
        } else {
          const buf = new Uint8Array(await res.arrayBuffer())
          if (buf.byteLength > maxBytes) {
            throw new MediaResourceTooLargeError(maxBytes, buf.byteLength)
          }
          if (isPotentialJsonError && buf.byteLength <= MAX_JSON_PROBE_BYTES) {
            const rawText = Buffer.from(buf).toString('utf8')
            const parsed = tryParseEnvelope(rawText)
            if (parsed && typeof parsed.code === 'number' && parsed.code !== 0 && typeof parsed.msg === 'string') {
              if (TOKEN_INVALID_CODES.has(parsed.code)) {
                this.invalidateToken()
                if (attempt === 0 && !deadline.aborted) {
                  shouldRetryToken = true
                } else {
                  throw buildApiErrorFromEnvelope(res, rawText, parsed)
                }
              } else {
                throw buildApiErrorFromEnvelope(res, rawText, parsed)
              }
            }
          }
          if (!shouldRetryToken) {
            await writeChunk(buf)
            if (!fh) {
              fh = await open(tmpPath, 'wx', 0o600)
            }
          }
        }

        if (shouldRetryToken) {
          continue
        }

        if (fh) {
          const handleToClose = fh
          fh = null
          await handleToClose.close()
        }

        const magic = detectMagicBytes(headerBuf.subarray(0, headerLen))
        const cdFileName = parseContentDispositionFileName(contentDisposition)
        const rawName = cdFileName || params.hintFileName
        const headerMime = rawContentType ? rawContentType.split(';')[0]?.trim().toLowerCase() : ''
        const resolvedContentType = magic?.mime || headerMime || 'application/octet-stream'
        const mimeExt = extensionFromContentType(rawContentType)

        const fileName =
          params.type === 'image'
            ? sanitizeMediaFileName({
                rawName,
                prefix: params.fileNamePrefix,
                fallbackBase: 'image',
                forceExt: magic?.ext,
                fallbackExt: mimeExt ?? '.bin'
              })
            : sanitizeMediaFileName({
                rawName,
                prefix: params.fileNamePrefix,
                fallbackBase: 'file',
                fallbackExt: magic?.ext ?? mimeExt ?? (rawName ? undefined : '.bin')
              })

        const finalPath = assertPathWithinDir(params.targetDir, fileName)
        await chmod(tmpPath, 0o600).catch(() => undefined)
        await rename(tmpPath, finalPath)
        renamed = true

        return {
          localPath: finalPath,
          fileName,
          contentType: resolvedContentType,
          sizeBytes: bytesWritten
        }
      } finally {
        if (fh) {
          const handleToClose = fh
          fh = null
          await handleToClose.close().catch(() => undefined)
        }
        if (!renamed) {
          await unlink(tmpPath).catch(() => undefined)
        }
      }
    }

    throw new Error('Feishu downloadMessageResource failed after token refresh retry')
  }

  logDebug(msg: string): void {
    this.log(msg)
  }
}
