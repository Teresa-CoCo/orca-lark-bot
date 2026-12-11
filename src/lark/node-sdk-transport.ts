import type { TransportMode } from '../types'
import { FeishuDirectTransport, type FeishuDirectTransportOptions } from './feishu-transport'
import { describeMessageContent, parseRawMessageItems } from './message-content'
import { FeishuOpenApiClient, FeishuOpenApiError, parseRetryAfterMs, RATE_LIMIT_FEISHU_CODES } from './openapi-client'
import type {
  DownloadedMessageResource,
  DownloadMessageResourceRequest,
  LarkIncomingMessage,
  LarkMessageHandler,
  LarkMessageItem,
  LarkReceiveTarget,
  LarkReplyResult,
  LarkStatusHandler,
  LarkTransport,
  LarkTransportStatus
} from './types'
import { BOT_INFO_TIMEOUT_MS, FEISHU_HTTP_TIMEOUT_MS, fallbackReplyUuid } from './types'

interface SdkResponse<T> {
  code?: number
  msg?: string
  data?: T
}

/**
 * Accepts only a Feishu JSON envelope with numeric `code === 0`. The SDK may resolve (not throw)
 * on business errors, and a proxy / gateway can answer HTTP 200 with an HTML or empty body: none
 * of those may count as a confirmed send / patch.
 */
function assertSdkOk<T>(res: unknown, label: string): SdkResponse<T> & Record<string, unknown> {
  if (typeof res !== 'object' || res === null || Array.isArray(res)) {
    throw new Error(`Feishu node-sdk ${label} returned a non-JSON response`)
  }
  const envelope = res as SdkResponse<T> & Record<string, unknown>
  if (typeof envelope.code !== 'number') {
    throw new Error(`Feishu node-sdk ${label} returned no response code`)
  }
  if (envelope.code !== 0) {
    throw new FeishuOpenApiError({
      message: `Feishu node-sdk ${label} failed (code=${envelope.code}): ${envelope.msg ?? 'unknown'}`,
      httpStatus: RATE_LIMIT_FEISHU_CODES.has(envelope.code) ? 429 : 200,
      feishuCode: envelope.code,
      feishuMsg: envelope.msg
    })
  }
  return envelope
}

type SdkLogFn = (...args: unknown[]) => void
interface SdkLogger {
  error: SdkLogFn
  warn: SdkLogFn
  info: SdkLogFn
  debug: SdkLogFn
  trace: SdkLogFn
}

/**
 * Logger handed to the SDK instead of its default console logger, which dumps Axios errors
 * (request config incl. serialized App Secret, card bodies, recipient ids). Only plain strings
 * and Error messages pass, with URLs, bearer tokens and the App Secret redacted; objects never do.
 */
export function createSafeSdkLogger(log: (msg: string) => void, appSecret: string): SdkLogger {
  const redact = (text: string): string => {
    let out = text
      .replace(/https?:\/\/[^\s"'<>]+/gi, '[redacted-url]')
      .replace(/Bearer\s+[^\s"']+/gi, 'Bearer [redacted]')
      .replace(/\b[tu]-[A-Za-z0-9_-]{16,}/g, '[redacted-token]')
    if (appSecret) out = out.split(appSecret).join('[redacted-secret]')
    return out.slice(0, 300)
  }
  const format = (args: unknown[]): string =>
    args
      .map((arg) => {
        if (typeof arg === 'string') return redact(arg)
        if (typeof arg === 'number' || typeof arg === 'boolean') return String(arg)
        if (arg instanceof Error) return redact(`${arg.name}: ${arg.message}`)
        return '[object]'
      })
      .join(' ')
  const emit = (level: string): SdkLogFn => (...args) => log(`node-sdk ${level}: ${format(args)}`)
  const noop: SdkLogFn = () => undefined
  return { error: emit('error'), warn: emit('warn'), info: noop, debug: noop, trace: noop }
}

interface SdkClientOptions {
  appId: string
  appSecret: string
  domain?: string
  logger?: SdkLogger
}

/** Axios request config accepted by the SDK's generic `Client.request` (adds the tenant token). */
interface SdkRequest {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE'
  url: string
  params?: Record<string, string>
  data?: Record<string, unknown>
  timeout: number
  signal?: AbortSignal
}

interface SdkWsClientOptions extends SdkClientOptions {
  onReady?: () => void
  onReconnecting?: () => void
  onReconnected?: () => void
  onError?: (err: Error) => void
}

interface LarkNodeSdkModule {
  Domain?: { Feishu?: string; Lark?: string }
  Client: new (opts: SdkClientOptions) => {
    /**
     * Generic OpenAPI request. Every call goes through it because, unlike the typed `im.*`
     * helpers, it forwards Axios `timeout` / `signal` (the SDK's Axios default timeout is 0).
     */
    request(req: SdkRequest): Promise<unknown>
  }
  WSClient?: new (opts: SdkWsClientOptions) => {
    start(opts: { eventDispatcher: unknown }): Promise<void>
    close?(): Promise<void> | void
  }
  EventDispatcher?: new (opts: Record<string, unknown>) => {
    register(handlers: Record<string, (data: unknown) => Promise<void> | void>): unknown
  }
}

async function tryLoadNodeSdk(): Promise<LarkNodeSdkModule | null> {
  try {
    // Dynamic specifier prevents bundlers / Orca's static loader from failing when
    // `@larksuiteoapi/node-sdk` is not installed in a zero-node_modules plugin install.
    const moduleName = '@larksuiteoapi/node-sdk'
    const loaded = (await import(moduleName)) as unknown as LarkNodeSdkModule
    if (loaded && typeof loaded.Client === 'function' && typeof loaded.WSClient === 'function') {
      return loaded
    }
    return null
  } catch {
    return null
  }
}

/**
 * Optional adapter wrapping the official `@larksuiteoapi/node-sdk` (`WSClient` + `Client`)
 * when installed in `node_modules`.
 */
export class FeishuNodeSdkTransport implements LarkTransport {
  readonly kind = 'node-sdk' as const
  private readonly sdk: LarkNodeSdkModule
  private readonly appId: string
  private readonly appSecret: string
  private readonly domain: string
  private readonly log: (msg: string) => void
  private readonly client: InstanceType<LarkNodeSdkModule['Client']>
  private readonly openApi: FeishuOpenApiClient
  private readonly logger: SdkLogger
  private wsClient: { start(opts: { eventDispatcher: unknown }): Promise<void>; close?(): Promise<void> | void } | null = null
  private status: LarkTransportStatus
  private onStatus?: LarkStatusHandler

  constructor(sdk: LarkNodeSdkModule, options: FeishuDirectTransportOptions) {
    this.sdk = sdk
    this.appId = options.appId
    this.appSecret = options.appSecret
    this.domain = options.domain
    this.log = options.log ?? (() => undefined)
    this.logger = createSafeSdkLogger(this.log, this.appSecret)
    this.client = new sdk.Client({
      appId: this.appId,
      appSecret: this.appSecret,
      domain: this.domain,
      logger: this.logger
    })
    this.openApi =
      options.openApiClient ??
      new FeishuOpenApiClient({
        appId: this.appId,
        appSecret: this.appSecret,
        domain: this.domain,
        fetchImpl: options.fetchImpl,
        log: this.log
      })
    this.status = {
      state: 'offline',
      since: Date.now(),
      transportKind: 'node-sdk'
    }
  }

  getStatus(): LarkTransportStatus {
    return { ...this.status }
  }

  private setStatus(next: Partial<LarkTransportStatus>): void {
    this.status = { ...this.status, ...next, transportKind: 'node-sdk' }
    this.onStatus?.(this.getStatus())
  }

  /** One bounded OpenAPI call: deadline on the socket itself, strict envelope check. */
  private async call<T>(
    label: string,
    req: Omit<SdkRequest, 'timeout'> & { timeout?: number }
  ): Promise<SdkResponse<T> & Record<string, unknown>> {
    try {
      const res = await this.client.request({ ...req, timeout: req.timeout ?? FEISHU_HTTP_TIMEOUT_MS })
      return assertSdkOk<T>(res, label)
    } catch (err) {
      if (err instanceof FeishuOpenApiError) throw err
      const axiosResp =
        err && typeof err === 'object' && 'response' in err
          ? (err as { response?: { status?: unknown; headers?: Record<string, unknown>; data?: unknown } }).response
          : undefined
      if (axiosResp && typeof axiosResp === 'object') {
        const httpStatus = typeof axiosResp.status === 'number' ? axiosResp.status : 0
        const data =
          axiosResp.data && typeof axiosResp.data === 'object' && !Array.isArray(axiosResp.data)
            ? (axiosResp.data as { code?: unknown; msg?: unknown })
            : undefined
        const feishuCode = typeof data?.code === 'number' ? data.code : undefined
        const feishuMsg =
          typeof data?.msg === 'string'
            ? data.msg
            : typeof axiosResp.data === 'string' && axiosResp.data.trim()
              ? axiosResp.data.trim().slice(0, 200)
              : undefined
        const retryAfterMs = parseRetryAfterMs(axiosResp.headers)
        if (httpStatus === 429 || (feishuCode !== undefined && RATE_LIMIT_FEISHU_CODES.has(feishuCode)) || feishuCode !== undefined) {
          throw new FeishuOpenApiError({
            message: `Feishu node-sdk ${label} failed (HTTP ${httpStatus}, code=${feishuCode}): ${feishuMsg ?? (err instanceof Error ? err.message : 'unknown')}`,
            httpStatus: httpStatus || 500,
            feishuCode,
            feishuMsg,
            retryAfterMs
          })
        }
      }
      throw err
    }
  }

  private messagePath(messageId: string, suffix = ''): string {
    return `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}${suffix}`
  }

  /** `GET /open-apis/bot/v3/info` so group routing can require a verified @bot mention. */
  private async fetchBotInfo(): Promise<void> {
    try {
      const res = await this.call<{ bot?: { open_id?: string; app_name?: string } }>('bot/v3/info', {
        method: 'GET',
        url: '/open-apis/bot/v3/info',
        timeout: BOT_INFO_TIMEOUT_MS
      })
      const bot = (res.bot as { open_id?: string; app_name?: string } | undefined) ?? res.data?.bot
      this.status = { ...this.status, botOpenId: bot?.open_id, botName: bot?.app_name }
    } catch (err) {
      this.log(`node-sdk bot info warning: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  async start(onMessage: LarkMessageHandler, onStatus?: LarkStatusHandler): Promise<void> {
    this.onStatus = onStatus
    if (!this.sdk.WSClient || !this.sdk.EventDispatcher) {
      throw new Error('@larksuiteoapi/node-sdk WSClient / EventDispatcher unavailable')
    }
    this.setStatus({ state: 'connecting', since: Date.now(), error: undefined })
    // Bounded (BOT_INFO_TIMEOUT_MS): a stalled identity lookup delays the socket by at most 5 s.
    await this.fetchBotInfo()

    const dispatcher = new this.sdk.EventDispatcher({ logger: this.logger }).register({
      'im.message.receive_v1': async (data: unknown) => {
        const raw = data as {
          event_id?: string
          sender?: { sender_id?: { open_id?: string; union_id?: string }; sender_type?: string }
          message?: {
            message_id?: string
            root_id?: string
            parent_id?: string
            thread_id?: string
            chat_id?: string
            chat_type?: string
            message_type?: string
            content?: string
            create_time?: string
            mentions?: Array<{ key?: string; id?: { open_id?: string }; name?: string }>
          }
        }
        const msg = raw.message
        if (!msg?.message_id || !msg.chat_id) return
        const incoming: LarkIncomingMessage = {
          eventId: raw.event_id,
          messageId: msg.message_id,
          chatId: msg.chat_id,
          chatType: msg.chat_type === 'p2p' ? 'p2p' : 'group',
          rootId: msg.root_id || undefined,
          parentId: msg.parent_id || undefined,
          threadId: msg.thread_id || undefined,
          senderOpenId: raw.sender?.sender_id?.open_id ?? '',
          senderUnionId: raw.sender?.sender_id?.union_id || undefined,
          senderType: raw.sender?.sender_type ?? 'user',
          messageType: msg.message_type ?? 'text',
          rawContent: msg.content ?? '',
          text: describeMessageContent(msg.message_type ?? 'text', msg.content ?? ''),
          mentions: (msg.mentions ?? []).map((m) => ({
            key: m.key ?? '',
            openId: m.id?.open_id,
            name: m.name
          })),
          createTimeMs: Number(msg.create_time ?? Date.now()) || Date.now()
        }
        this.setStatus({ lastEventAt: Date.now() })
        // The SDK ACKs when this handler settles (a rejection ACKs 500, so Feishu redelivers).
        // Await only the bridge's fast, local, durable acceptance (Phase 1); Feishu sends,
        // lookups and webhook dispatch (Phase 2) continue after the ACK.
        const accepted = await onMessage(incoming)
        void accepted?.completion?.catch((err: unknown) => {
          this.log(`node-sdk message processing error: ${err instanceof Error ? err.message : String(err)}`)
        })
      }
    })

    this.wsClient = new this.sdk.WSClient({
      appId: this.appId,
      appSecret: this.appSecret,
      domain: this.domain,
      logger: this.logger,
      // SDK 1.77.0: `start()` only launches the first connect attempt (`reConnect(true)`, not
      // awaited) and returns with no socket yet. The first established handshake, including one
      // reached after startup retries, fires `onReady`; losing an established connection fires
      // `onReconnecting`, then `onReconnected` on recovery. `connected` is published only from
      // those two readiness callbacks, so the worker flushes on the real handshake.
      onReady: () => this.setStatus({ state: 'connected', since: Date.now(), error: undefined }),
      onReconnecting: () => this.setStatus({ state: 'connecting', since: Date.now() }),
      onReconnected: () => this.setStatus({ state: 'connected', since: Date.now(), error: undefined }),
      onError: (err: Error) => this.setStatus({ state: 'error', since: Date.now(), error: err.message })
    })
    await this.wsClient.start({ eventDispatcher: dispatcher })
  }

  async stop(): Promise<void> {
    if (this.wsClient?.close) {
      await this.wsClient.close()
    }
    this.wsClient = null
    this.setStatus({ state: 'offline', since: Date.now(), error: undefined })
  }

  async addReaction(messageId: string, emojiType: string): Promise<string | null> {
    try {
      const res = await this.call<{ reaction_id?: string }>('im.messageReaction.create', {
        method: 'POST',
        url: this.messagePath(messageId, '/reactions'),
        data: { reaction_type: { emoji_type: emojiType } }
      })
      return res.data?.reaction_id ?? null
    } catch (err) {
      this.log(`node-sdk addReaction warning: ${err instanceof Error ? err.message : String(err)}`)
      return null
    }
  }

  async deleteReaction(messageId: string, reactionId: string): Promise<void> {
    try {
      await this.call('im.messageReaction.delete', {
        method: 'DELETE',
        url: this.messagePath(messageId, `/reactions/${encodeURIComponent(reactionId)}`)
      })
    } catch (err) {
      this.log(`node-sdk deleteReaction warning: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  private async sendReply(params: {
    messageId: string
    msgType: 'interactive' | 'text'
    content: string
    replyInThread: boolean
    uuid?: string
  }): Promise<LarkReplyResult> {
    const attempt = async (inThread: boolean, uuid?: string): Promise<LarkReplyResult> => {
      const res = await this.call<{ message_id?: string; root_id?: string; thread_id?: string }>('im.message.reply', {
        method: 'POST',
        url: this.messagePath(params.messageId, '/reply'),
        data: {
          msg_type: params.msgType,
          content: params.content,
          reply_in_thread: inThread,
          ...(uuid ? { uuid } : {})
        }
      })
      const data = res.data ?? {}
      if (!data.message_id) throw new Error('Feishu node-sdk im.message.reply returned no message_id')
      return {
        messageId: data.message_id,
        rootId: data.root_id || undefined,
        threadId: data.thread_id || undefined,
        repliedInThread: inThread
      }
    }

    if (!params.replyInThread) return attempt(false, params.uuid)
    try {
      return await attempt(true, params.uuid)
    } catch {
      return attempt(false, fallbackReplyUuid(params.uuid))
    }
  }

  async replyCard(params: {
    messageId: string
    card: Record<string, unknown>
    replyInThread: boolean
    uuid?: string
  }): Promise<LarkReplyResult> {
    return this.sendReply({
      messageId: params.messageId,
      msgType: 'interactive',
      content: JSON.stringify(params.card),
      replyInThread: params.replyInThread,
      uuid: params.uuid
    })
  }

  async patchCard(messageId: string, card: Record<string, unknown>): Promise<void> {
    await this.call('im.message.patch', {
      method: 'PATCH',
      url: this.messagePath(messageId),
      data: { content: JSON.stringify(card) }
    })
  }

  async replyText(params: {
    messageId: string
    text: string
    replyInThread: boolean
    uuid?: string
  }): Promise<LarkReplyResult> {
    return this.sendReply({
      messageId: params.messageId,
      msgType: 'text',
      content: JSON.stringify({ text: params.text }),
      replyInThread: params.replyInThread,
      uuid: params.uuid
    })
  }

  async getMessage(messageId: string, signal?: AbortSignal): Promise<LarkMessageItem[]> {
    signal?.throwIfAborted()
    // `signal` aborts the actual socket at the context deadline; `timeout` bounds it regardless.
    const res = await this.call<{ items?: unknown }>('im.message.get', {
      method: 'GET',
      url: this.messagePath(messageId),
      signal
    })
    return parseRawMessageItems(res.data?.items)
  }

  async sendCard(params: {
    target: LarkReceiveTarget
    card: Record<string, unknown>
    uuid?: string
  }): Promise<{ messageId: string }> {
    const res = await this.call<{ message_id?: string }>('im.message.create', {
      method: 'POST',
      url: '/open-apis/im/v1/messages',
      params: { receive_id_type: params.target.receiveIdType },
      data: {
        receive_id: params.target.receiveId,
        msg_type: 'interactive',
        content: JSON.stringify(params.card),
        ...(params.uuid ? { uuid: params.uuid } : {})
      }
    })
    const messageId = res.data?.message_id
    if (!messageId) throw new Error('Feishu node-sdk im.message.create returned no message_id')
    return { messageId }
  }

  async downloadMessageResource(params: DownloadMessageResourceRequest): Promise<DownloadedMessageResource> {
    return this.openApi.downloadMessageResource(params)
  }
}

export async function createLarkTransport(
  mode: TransportMode,
  options: FeishuDirectTransportOptions
): Promise<LarkTransport> {
  if (mode === 'node-sdk' || mode === 'auto') {
    const sdk = await tryLoadNodeSdk()
    if (sdk) {
      return new FeishuNodeSdkTransport(sdk, options)
    }
    if (mode === 'node-sdk') {
      throw new Error(
        '@larksuiteoapi/node-sdk is not installed. Switch transportMode to "auto" or "direct", or install @larksuiteoapi/node-sdk.'
      )
    }
  }
  return new FeishuDirectTransport(options)
}
