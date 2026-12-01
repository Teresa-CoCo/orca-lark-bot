import type { TransportMode } from '../types'
import { FeishuDirectTransport, type FeishuDirectTransportOptions } from './feishu-transport'
import { describeMessageContent, parseRawMessageItems } from './message-content'
import type {
  LarkIncomingMessage,
  LarkMessageHandler,
  LarkMessageItem,
  LarkReceiveTarget,
  LarkReplyResult,
  LarkStatusHandler,
  LarkTransport,
  LarkTransportStatus
} from './types'
import { fallbackReplyUuid } from './types'

interface SdkResponse<T> {
  code?: number
  msg?: string
  data?: T
}

/** The SDK may resolve (not throw) on business errors; surface them like the direct transport. */
function unwrapSdk<T>(res: SdkResponse<T> | undefined, label: string): T {
  if (typeof res?.code === 'number' && res.code !== 0) {
    throw new Error(`Feishu node-sdk ${label} failed (code=${res.code}): ${res.msg ?? 'unknown'}`)
  }
  return (res?.data ?? {}) as T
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

interface LarkNodeSdkModule {
  Domain?: { Feishu?: string; Lark?: string }
  Client: new (opts: SdkClientOptions) => {
    /** Generic OpenAPI request (used for `GET /open-apis/bot/v3/info`). */
    request?(req: { method: string; url: string }): Promise<unknown>
    im: {
      message: {
        reply(req: {
          path: { message_id: string }
          data: { msg_type: string; content: string; reply_in_thread?: boolean; uuid?: string }
        }): Promise<SdkResponse<{ message_id?: string; thread_id?: string }>>
        patch(req: {
          path: { message_id: string }
          data: { content: string }
        }): Promise<SdkResponse<unknown> | undefined>
        get(req: { path: { message_id: string } }): Promise<SdkResponse<{ items?: unknown }>>
        create(req: {
          params: { receive_id_type: string }
          data: { receive_id: string; msg_type: string; content: string; uuid?: string }
        }): Promise<SdkResponse<{ message_id?: string }>>
      }
      messageReaction: {
        create(req: {
          path: { message_id: string }
          data: { reaction_type: { emoji_type: string } }
        }): Promise<{ data?: { reaction_id?: string } }>
        delete(req: {
          path: { message_id: string; reaction_id: string }
        }): Promise<unknown>
      }
    }
  }
  WSClient?: new (opts: SdkClientOptions) => {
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

  /** `GET /open-apis/bot/v3/info` so group routing can require a verified @bot mention. */
  private async fetchBotInfo(): Promise<void> {
    if (typeof this.client.request !== 'function') {
      this.log('node-sdk bot info unavailable (client.request missing): @bot routing disabled')
      return
    }
    try {
      const res = (await this.client.request({ method: 'GET', url: '/open-apis/bot/v3/info' })) as {
        code?: number
        msg?: string
        bot?: { open_id?: string; app_name?: string }
        data?: { bot?: { open_id?: string; app_name?: string } }
      }
      if (typeof res?.code === 'number' && res.code !== 0) {
        throw new Error(`code=${res.code}: ${res.msg ?? 'unknown'}`)
      }
      const bot = res?.bot ?? res?.data?.bot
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
    await this.fetchBotInfo()

    const dispatcher = new this.sdk.EventDispatcher({ logger: this.logger }).register({
      'im.message.receive_v1': async (data: unknown) => {
        const raw = data as {
          event_id?: string
          sender?: { sender_id?: { open_id?: string }; sender_type?: string }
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
        // The SDK ACKs the websocket event only after this handler returns, and Feishu redelivers
        // after 3s: hand off to the bridge without awaiting card sends / lookups / dispatch.
        void Promise.resolve()
          .then(() => onMessage(incoming))
          .catch((err) => {
            this.log(`node-sdk message handler error: ${err instanceof Error ? err.message : String(err)}`)
          })
      }
    })

    this.wsClient = new this.sdk.WSClient({
      appId: this.appId,
      appSecret: this.appSecret,
      domain: this.domain,
      logger: this.logger
    })
    await this.wsClient.start({ eventDispatcher: dispatcher })
    this.setStatus({ state: 'connected', since: Date.now(), error: undefined })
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
      const res = await this.client.im.messageReaction.create({
        path: { message_id: messageId },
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
      await this.client.im.messageReaction.delete({
        path: { message_id: messageId, reaction_id: reactionId }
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
      const res = await this.client.im.message.reply({
        path: { message_id: params.messageId },
        data: {
          msg_type: params.msgType,
          content: params.content,
          reply_in_thread: inThread,
          ...(uuid ? { uuid } : {})
        }
      })
      const data = unwrapSdk(res, 'im.message.reply')
      if (!data.message_id) throw new Error('Feishu node-sdk im.message.reply returned no message_id')
      return {
        messageId: data.message_id,
        threadId: data.thread_id,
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
    const res = await this.client.im.message.patch({
      path: { message_id: messageId },
      data: { content: JSON.stringify(card) }
    })
    unwrapSdk(res, 'im.message.patch')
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
    // The SDK call is not cancellable; at least never start a lookup after the deadline.
    signal?.throwIfAborted()
    const res = await this.client.im.message.get({ path: { message_id: messageId } })
    return parseRawMessageItems(unwrapSdk(res, 'im.message.get').items)
  }

  async sendCard(params: {
    target: LarkReceiveTarget
    card: Record<string, unknown>
    uuid?: string
  }): Promise<{ messageId: string }> {
    const res = await this.client.im.message.create({
      params: { receive_id_type: params.target.receiveIdType },
      data: {
        receive_id: params.target.receiveId,
        msg_type: 'interactive',
        content: JSON.stringify(params.card),
        ...(params.uuid ? { uuid: params.uuid } : {})
      }
    })
    const messageId = unwrapSdk(res, 'im.message.create').message_id
    if (!messageId) throw new Error('Feishu node-sdk im.message.create returned no message_id')
    return { messageId }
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
