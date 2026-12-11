import { chmod, mkdir, writeFile } from 'node:fs/promises'
import {
  assertPathWithinDir,
  detectMagicBytes,
  extensionFromContentType,
  MAX_MEDIA_FILE_BYTES,
  sanitizeMediaFileName
} from './lark/media-store'
import { MediaResourceTooLargeError } from './lark/openapi-client'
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
  LarkTransportStatus,
  MediaResourceType
} from './lark/types'

export interface RecordedCardReply {
  replyMessageId: string
  targetMessageId: string
  card: Record<string, unknown>
  replyInThread: boolean
  threadId?: string
  uuid?: string
}

export interface RecordedCardSend {
  sentMessageId: string
  chatId: string
  card: Record<string, unknown>
  uuid?: string
}

export interface RecordedCardPatch {
  messageId: string
  card: Record<string, unknown>
}

export interface RecordedTextReply {
  replyMessageId: string
  targetMessageId: string
  text: string
  replyInThread: boolean
  uuid?: string
}

export interface RecordedSentCard {
  messageId: string
  target: LarkReceiveTarget
  card: Record<string, unknown>
  uuid?: string
}

export interface RecordedReaction {
  action: 'add' | 'delete'
  messageId: string
  emojiType?: string
  reactionId?: string
}

export interface RecordedDownloadResourceCall {
  messageId: string
  fileKey: string
  type: MediaResourceType
  targetDir: string
  fileNamePrefix: string
  hintFileName?: string
  maxBytes?: number
  timeoutMs?: number
}

export interface MockResourceEntry {
  bytes: Uint8Array | string
  contentType?: string
  fileName?: string
  delayMs?: number
  error?: Error
}

/**
 * Deterministic in-memory Feishu transport for offline unit and integration tests.
 */
export class MockLarkTransport implements LarkTransport {
  readonly kind = 'mock' as const
  readonly cardReplies: RecordedCardReply[] = []
  readonly cardSends: RecordedCardSend[] = []
  readonly cardPatches: RecordedCardPatch[] = []
  readonly textReplies: RecordedTextReply[] = []
  readonly reactions: RecordedReaction[] = []
  readonly failThreadReplyForMessageIds = new Set<string>()
  readonly failPatchForMessageIds = new Set<string>()
  readonly sentCards: RecordedSentCard[] = []
  readonly getMessageCalls: string[] = []
  /** Scripted `getMessage` results keyed by message_id; an `Error` value is thrown. Missing ids throw. */
  readonly messageLookup = new Map<string, LarkMessageItem[] | Error>()
  /** Receive ids (chat_id / open_id) whose `sendCard` should fail. */
  readonly failSendCardForReceiveIds = new Set<string>()
  readonly failReplyForMessageIds = new Set<string>()
  readonly downloadResourceCalls: RecordedDownloadResourceCall[] = []
  /** Scripted `downloadMessageResource` entries keyed by `${messageId}:${fileKey}` or `fileKey`. */
  readonly resourceLookup = new Map<string, MockResourceEntry | Error>()

  private onMessage?: LarkMessageHandler
  private onStatus?: LarkStatusHandler
  private seq = 0
  private status: LarkTransportStatus

  constructor(options?: { botOpenId?: string; botName?: string }) {
    this.status = {
      state: 'offline',
      since: Date.now(),
      transportKind: 'mock',
      botOpenId: options?.botOpenId ?? 'ou_bot_demo',
      botName: options?.botName ?? 'MyBot'
    }
  }

  getStatus(): LarkTransportStatus {
    return { ...this.status }
  }

  async start(onMessage: LarkMessageHandler, onStatus?: LarkStatusHandler): Promise<void> {
    this.onMessage = onMessage
    this.onStatus = onStatus
    this.status = {
      ...this.status,
      state: 'connected',
      since: Date.now(),
      error: undefined
    }
    this.onStatus?.(this.getStatus())
  }

  async stop(): Promise<void> {
    this.status = {
      ...this.status,
      state: 'offline',
      since: Date.now()
    }
    this.onStatus?.(this.getStatus())
  }

  /** Emits a transport-managed connection state change (e.g. an internal reconnect). */
  simulateStatus(state: LarkTransportStatus['state'], error?: string): void {
    this.status = { ...this.status, state, since: Date.now(), error }
    this.onStatus?.(this.getStatus())
  }

  async simulateIncoming(msg: LarkIncomingMessage): Promise<void> {
    this.status = { ...this.status, lastEventAt: Date.now() }
    this.onStatus?.(this.getStatus())
    if (!this.onMessage) {
      throw new Error('MockLarkTransport has not been started')
    }
    // Tests observe the whole pipeline: wait for Phase 2 as well.
    const accepted = await this.onMessage(msg)
    await accepted?.completion
  }

  async addReaction(messageId: string, emojiType: string): Promise<string | null> {
    const reactionId = `rx_${++this.seq}`
    this.reactions.push({ action: 'add', messageId, emojiType, reactionId })
    return reactionId
  }

  async deleteReaction(messageId: string, reactionId: string): Promise<void> {
    this.reactions.push({ action: 'delete', messageId, reactionId })
  }

  async replyCard(params: {
    messageId: string
    card: Record<string, unknown>
    replyInThread: boolean
    uuid?: string
  }): Promise<LarkReplyResult> {
    if (this.failReplyForMessageIds.has(params.messageId)) {
      throw new Error(`Simulated replyCard failure (message recalled) for ${params.messageId}`)
    }
    const replyMessageId = `om_card_${++this.seq}`
    const shouldFallback =
      params.replyInThread && this.failThreadReplyForMessageIds.has(params.messageId)
    const repliedInThread = params.replyInThread && !shouldFallback
    const threadId = repliedInThread ? `omt_reply_${params.messageId}` : undefined
    this.cardReplies.push({
      replyMessageId,
      targetMessageId: params.messageId,
      card: structuredClone(params.card),
      replyInThread: repliedInThread,
      threadId,
      uuid: params.uuid
    })
    return { messageId: replyMessageId, rootId: params.messageId, threadId, repliedInThread }
  }

  async patchCard(messageId: string, card: Record<string, unknown>): Promise<void> {
    if (this.failPatchForMessageIds.has(messageId)) {
      throw new Error(`Simulated patchCard failure for ${messageId}`)
    }
    this.cardPatches.push({ messageId, card: structuredClone(card) })
  }

  async replyText(params: {
    messageId: string
    text: string
    replyInThread: boolean
    uuid?: string
  }): Promise<LarkReplyResult> {
    const replyMessageId = `om_text_${++this.seq}`
    this.textReplies.push({
      replyMessageId,
      targetMessageId: params.messageId,
      text: params.text,
      replyInThread: params.replyInThread,
      uuid: params.uuid
    })
    return { messageId: replyMessageId, rootId: params.messageId, repliedInThread: params.replyInThread }
  }

  async getMessage(messageId: string): Promise<LarkMessageItem[]> {
    this.getMessageCalls.push(messageId)
    const scripted = this.messageLookup.get(messageId)
    if (scripted instanceof Error) throw scripted
    if (!scripted) throw new Error(`Simulated getMessage 404 for ${messageId}`)
    return structuredClone(scripted)
  }

  async sendCard(params: {
    target: LarkReceiveTarget
    card: Record<string, unknown>
    uuid?: string
  }): Promise<{ messageId: string }> {
    if (this.failSendCardForReceiveIds.has(params.target.receiveId)) {
      throw new Error(`Simulated sendCard failure for ${params.target.receiveIdType}`)
    }
    const messageId = `om_dm_${++this.seq}`
    this.sentCards.push({ messageId, target: { ...params.target }, card: structuredClone(params.card), uuid: params.uuid })
    if (params.target.receiveIdType === 'chat_id') {
      // chat_id view of the same sends (proactive notify / late-result fallbacks).
      this.cardSends.push({
        sentMessageId: messageId,
        chatId: params.target.receiveId,
        card: structuredClone(params.card),
        uuid: params.uuid
      })
    }
    return { messageId }
  }

  async downloadMessageResource(params: DownloadMessageResourceRequest): Promise<DownloadedMessageResource> {
    this.downloadResourceCalls.push({
      messageId: params.messageId,
      fileKey: params.fileKey,
      type: params.type,
      targetDir: params.targetDir,
      fileNamePrefix: params.fileNamePrefix,
      hintFileName: params.hintFileName,
      maxBytes: params.maxBytes,
      timeoutMs: params.timeoutMs
    })

    const scripted = this.resourceLookup.get(`${params.messageId}:${params.fileKey}`) ?? this.resourceLookup.get(params.fileKey)
    const delayMs = scripted && !(scripted instanceof Error) ? (scripted.delayMs ?? 0) : 0
    const timeoutMs = params.timeoutMs

    if (params.signal?.aborted) {
      throw Object.assign(new Error('download aborted'), { name: 'AbortError' })
    }

    if (delayMs > 0) {
      await new Promise<void>((resolveDelay, rejectDelay) => {
        let done = false
        let delayTimer: ReturnType<typeof setTimeout> | undefined
        let timeoutTimer: ReturnType<typeof setTimeout> | undefined
        const cleanup = (): void => {
          if (delayTimer) clearTimeout(delayTimer)
          if (timeoutTimer) clearTimeout(timeoutTimer)
          params.signal?.removeEventListener('abort', onAbort)
        }
        const onAbort = (): void => {
          if (done) return
          done = true
          cleanup()
          rejectDelay(Object.assign(new Error('download aborted'), { name: 'AbortError' }))
        }
        params.signal?.addEventListener('abort', onAbort, { once: true })
        if (timeoutMs !== undefined && timeoutMs > 0) {
          timeoutTimer = setTimeout(() => {
            if (done) return
            done = true
            cleanup()
            rejectDelay(Object.assign(new Error(`download timed out after ${timeoutMs}ms`), { name: 'TimeoutError' }))
          }, timeoutMs)
        }
        delayTimer = setTimeout(() => {
          if (done) return
          done = true
          cleanup()
          resolveDelay()
        }, delayMs)
      })
    }

    if (params.signal?.aborted) {
      throw Object.assign(new Error('download aborted'), { name: 'AbortError' })
    }
    if (scripted instanceof Error) throw scripted
    if (!scripted) {
      throw new Error(`Simulated downloadMessageResource 404 for ${params.messageId}/${params.fileKey}`)
    }
    if (scripted.error) throw scripted.error

    const bytes = typeof scripted.bytes === 'string' ? Buffer.from(scripted.bytes, 'utf8') : scripted.bytes
    const maxBytes = params.maxBytes ?? MAX_MEDIA_FILE_BYTES
    if (bytes.byteLength > maxBytes) {
      throw new MediaResourceTooLargeError(maxBytes, bytes.byteLength)
    }

    const magic = detectMagicBytes(bytes.subarray(0, 64))
    const rawName = scripted.fileName || params.hintFileName
    const headerMime = scripted.contentType ? scripted.contentType.split(';')[0]?.trim().toLowerCase() : ''
    const resolvedContentType = magic?.mime || headerMime || 'application/octet-stream'
    const mimeExt = extensionFromContentType(scripted.contentType)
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

    await mkdir(params.targetDir, { recursive: true, mode: 0o700 })
    const finalPath = assertPathWithinDir(params.targetDir, fileName)
    await writeFile(finalPath, bytes, { mode: 0o600 })
    await chmod(finalPath, 0o600).catch(() => undefined)

    return {
      localPath: finalPath,
      fileName,
      contentType: resolvedContentType,
      sizeBytes: bytes.byteLength
    }
  }
}
