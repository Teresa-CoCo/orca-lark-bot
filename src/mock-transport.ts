import type {
  LarkCardAction,
  LarkCardActionHandler,
  LarkCardActionResponse,
  LarkIncomingMessage,
  LarkMessageHandler,
  LarkMessageItem,
  LarkReceiveTarget,
  LarkReplyResult,
  LarkStatusHandler,
  LarkTransport,
  LarkTransportStatus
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
  /** Group names returned by `getChatName`; an `Error` value is thrown, missing ids resolve undefined. */
  readonly chatNames = new Map<string, string | Error>()
  readonly getChatNameCalls: string[] = []
  /** When false, `replyCard` with `replyInThread` returns no `threadId` (thread id not reported). */
  reportThreadIds = true

  private onMessage?: LarkMessageHandler
  private onStatus?: LarkStatusHandler
  private onCardAction?: LarkCardActionHandler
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

  async start(
    onMessage: LarkMessageHandler,
    onStatus?: LarkStatusHandler,
    onCardAction?: LarkCardActionHandler
  ): Promise<void> {
    this.onMessage = onMessage
    this.onStatus = onStatus
    this.onCardAction = onCardAction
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

  /**
   * Delivers a card button callback like the long connection does and returns the synchronous
   * answer (toast / card) Feishu would show; waits for the asynchronous follow-up as well.
   */
  async simulateCardAction(action: LarkCardAction): Promise<LarkCardActionResponse> {
    if (!this.onCardAction) {
      throw new Error('MockLarkTransport was started without a card action handler')
    }
    const handled = await this.onCardAction(action)
    await handled.completion
    return handled.response
  }

  async getChatName(chatId: string): Promise<string | undefined> {
    this.getChatNameCalls.push(chatId)
    const scripted = this.chatNames.get(chatId)
    if (scripted instanceof Error) throw scripted
    return scripted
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
    strictThread?: boolean
  }): Promise<LarkReplyResult> {
    if (this.failReplyForMessageIds.has(params.messageId)) {
      throw new Error(`Simulated replyCard failure (message recalled) for ${params.messageId}`)
    }
    const shouldFallback =
      params.replyInThread && this.failThreadReplyForMessageIds.has(params.messageId)
    if (shouldFallback && params.strictThread) {
      throw new Error(`Simulated reply_in_thread rejection for ${params.messageId}`)
    }
    const replyMessageId = `om_card_${++this.seq}`
    const repliedInThread = params.replyInThread && !shouldFallback
    const threadId = repliedInThread && this.reportThreadIds ? `omt_reply_${params.messageId}` : undefined
    this.cardReplies.push({
      replyMessageId,
      targetMessageId: params.messageId,
      card: structuredClone(params.card),
      replyInThread: repliedInThread,
      threadId,
      uuid: params.uuid
    })
    return { messageId: replyMessageId, threadId, repliedInThread }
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
    return { messageId: replyMessageId, repliedInThread: params.replyInThread }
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
}
