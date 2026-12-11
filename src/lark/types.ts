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
  /** Cross-app identity within the same Feishu tenant (`sender.sender_id.union_id`). */
  senderUnionId?: string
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
  rootId?: string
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

export type MediaResourceType = 'image' | 'file'

export interface DownloadMessageResourceRequest {
  messageId: string
  fileKey: string
  type: MediaResourceType
  /** Target directory (pre-created 0o700 by MediaCacheManager). */
  targetDir: string
  /** File name prefix, e.g. `01_` / `q01_` / `f01_` / `m_<hash>_`. */
  fileNamePrefix: string
  /** Optional known original file name hint (e.g. `file_name` from a `file` message). */
  hintFileName?: string
  /** Hard byte limit for streaming download (default 20 MiB). */
  maxBytes?: number
  /** Per-file download timeout in ms (default 12s). */
  timeoutMs?: number
  /** Optional shared cancellation signal (e.g. overall batch budget). */
  signal?: AbortSignal
}

export interface DownloadedMessageResource {
  /** Real `path.resolve()` absolute path on disk (never `~` or relative). */
  localPath: string
  /** Sanitized final file name including prefix. */
  fileName: string
  /** Detected MIME type (magic bytes preferred, fallback to response header). */
  contentType: string
  sizeBytes: number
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

export interface LarkTransport {
  readonly kind: 'direct' | 'node-sdk' | 'mock'
  start(onMessage: LarkMessageHandler, onStatus?: LarkStatusHandler): Promise<void>
  stop(): Promise<void>
  getStatus(): LarkTransportStatus
  addReaction(messageId: string, emojiType: string): Promise<string | null>
  deleteReaction(messageId: string, reactionId: string): Promise<void>
  replyCard(params: {
    messageId: string
    card: Record<string, unknown>
    replyInThread: boolean
    uuid?: string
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
  /** `POST /open-apis/im/v1/messages?receive_id_type=...` with an interactive card. */
  sendCard(params: {
    target: LarkReceiveTarget
    card: Record<string, unknown>
    uuid?: string
  }): Promise<{ messageId: string }>
  /** `GET /open-apis/im/v1/messages/:message_id/resources/:file_key?type=image|file` streamed to disk. */
  downloadMessageResource?(params: DownloadMessageResourceRequest): Promise<DownloadedMessageResource>
}
