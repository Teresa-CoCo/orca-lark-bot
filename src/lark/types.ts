import type { ConnectionState, FeishuChatType } from '../types'

export interface LarkMention {
  key: string
  openId?: string
  name?: string
}

export interface LarkIncomingMessage {
  eventId?: string
  messageId: string
  chatId: string
  chatType: FeishuChatType
  rootId?: string
  parentId?: string
  threadId?: string
  senderOpenId: string
  senderType: string
  senderName?: string
  messageType: string
  rawContent: string
  text: string
  mentions: LarkMention[]
  createTimeMs: number
}

export interface LarkReplyResult {
  messageId: string
  threadId?: string
  repliedInThread: boolean
}

/**
 * One item returned by `GET /open-apis/im/v1/messages/:message_id`. For a `merge_forward`
 * message Feishu returns the message itself followed by its children (`upper_message_id`).
 */
export interface LarkMessageItem {
  messageId: string
  msgType: string
  content: string
  createTimeMs: number
  senderId?: string
  senderType?: string
  upperMessageId?: string
  deleted?: boolean
  mentions?: LarkMention[]
}

/** Destination for a fresh (non-reply) message: a chat_id or a user's open_id. */
export interface LarkReceiveTarget {
  receiveIdType: 'chat_id' | 'open_id'
  receiveId: string
}

export interface LarkBotInfo {
  openId?: string
  appName?: string
}

export interface LarkTransportStatus {
  state: ConnectionState
  since: number
  lastEventAt?: number
  error?: string
  transportKind: 'none' | 'direct' | 'node-sdk' | 'mock'
  botOpenId?: string
  botName?: string
}

/** Reply idempotency uuid for the non-thread fallback attempt, kept within Feishu's 50-char cap. */
export function fallbackReplyUuid(uuid: string | undefined): string | undefined {
  return uuid ? `${uuid.slice(0, 47)}-fb` : undefined
}

/** Default deadline for one Feishu HTTP operation (auth, send, patch, lookup, bot info). */
export const FEISHU_HTTP_TIMEOUT_MS = 10_000
/** Tighter budget for the startup identity lookup (`bot/v3/info`) on both adapters. */
export const BOT_INFO_TIMEOUT_MS = 5_000

/**
 * Resolves once the event is durably accepted (Phase 1: guard, dedupe claim, request record; no
 * network I/O). Transports ACK the event only after that, and a rejection means "not accepted,
 * let Feishu redeliver". `completion` is the asynchronous Phase 2 (Feishu sends, context lookup,
 * Bot dispatch), which must not delay the ACK.
 */
export type LarkMessageHandler = (
  msg: LarkIncomingMessage
) => void | Promise<void | { completion?: Promise<unknown> }>
export type LarkStatusHandler = (status: LarkTransportStatus) => void

/**
 * One `card.action.trigger` callback (a button or form submit on a card the bot sent), normalized
 * from both the schema 2.0 envelope and the SDK's flattened shape. `token` (delayed-update token)
 * is never logged.
 */
export interface LarkCardAction {
  eventId?: string
  operatorOpenId: string
  /** `context.open_message_id`: the card message that was clicked. */
  messageId?: string
  /** `context.open_chat_id`. */
  chatId?: string
  tag?: string
  /** `action.name`: component name (form submit button). */
  name?: string
  /** `action.value` of a callback button (object form). */
  value: Record<string, unknown>
  /** `action.form_value` for a form submit, keyed by component name. */
  formValue?: Record<string, unknown>
}

/** Synchronous callback answer, returned within Feishu's 3 s window (base64 JSON in the WS ACK). */
export interface LarkCardActionResponse {
  toast?: { type: 'info' | 'success' | 'error' | 'warning'; content: string }
  card?: { type: 'raw'; data: Record<string, unknown> }
}

/**
 * Resolves with the response once the click is durably handled (no network I/O); `completion` is
 * the asynchronous follow-up (webhook dispatch) that must not delay the ACK.
 */
export type LarkCardActionHandler = (
  action: LarkCardAction
) => Promise<{ response: LarkCardActionResponse; completion?: Promise<unknown> }>

export interface LarkTransport {
  readonly kind: 'direct' | 'node-sdk' | 'mock'
  start(
    onMessage: LarkMessageHandler,
    onStatus?: LarkStatusHandler,
    onCardAction?: LarkCardActionHandler
  ): Promise<void>
  stop(): Promise<void>
  getStatus(): LarkTransportStatus
  addReaction(messageId: string, emojiType: string): Promise<string | null>
  deleteReaction(messageId: string, reactionId: string): Promise<void>
  /**
   * `strictThread`: with `replyInThread`, fail instead of falling back to a quoted reply when
   * Feishu refuses the thread (opening a thread must really open one).
   */
  replyCard(params: {
    messageId: string
    card: Record<string, unknown>
    replyInThread: boolean
    uuid?: string
    strictThread?: boolean
  }): Promise<LarkReplyResult>
  patchCard(messageId: string, card: Record<string, unknown>): Promise<void>
  replyText(params: {
    messageId: string
    text: string
    replyInThread: boolean
    uuid?: string
  }): Promise<LarkReplyResult>
  /**
   * `GET /open-apis/im/v1/messages/:message_id`; throws on API / permission errors.
   * `signal` cancels the lookup (or refuses to start it) once the context deadline passes.
   */
  getMessage(messageId: string, signal?: AbortSignal): Promise<LarkMessageItem[]>
  /**
   * Group display name via `GET /open-apis/im/v1/chats/:chat_id` (needs `im:chat:readonly` or
   * broader). Resolves `undefined` when the group has no name; throws on API / permission errors.
   */
  getChatName?(chatId: string, signal?: AbortSignal): Promise<string | undefined>
  /** `POST /open-apis/im/v1/messages?receive_id_type=...` with an interactive card. */
  sendCard(params: {
    target: LarkReceiveTarget
    card: Record<string, unknown>
    uuid?: string
  }): Promise<{ messageId: string }>
}
