import { randomUUID } from 'node:crypto'
import type { CallbackOutcome } from './bot/callback-server'
import type { BotDispatcher } from './bot/webhook-dispatcher'
import {
  buildConversationKey,
  evaluateIncomingMessage,
  generatePairingCode,
  parseAllowedChatIds
} from './guard'
import { buildNoticeCard, buildStageCard, type BuildProgressCardParams } from './lark/cards'
import { buildMessageContext, composePromptWithContext } from './lark/message-context'
import type { LarkIncomingMessage, LarkTransport } from './lark/types'
import { maskWebhookUrl, resolveBotRoutes, summarizeBotRoutes } from './routes'
import type { BridgeStore } from './store'
import type {
  BridgeRequestRecord,
  BridgeSettings,
  BridgeSnapshot,
  ConnectionSnapshot,
  OwnerPairingState,
  RequestSummary
} from './types'

export interface BridgeEngineOptions {
  store: BridgeStore
  getSettings: () => BridgeSettings
  hasAppSecret: () => boolean
  getTransport: () => LarkTransport | null
  getDispatcher: () => BotDispatcher
  getConnectionSnapshot: () => ConnectionSnapshot
  onSnapshotChanged?: (snapshot: BridgeSnapshot) => void
  onNotify?: (title: string, body: string) => void
  now?: () => number
  log?: (msg: string) => void
}

function summarize(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean.length <= maxLen) return clean
  return `${clean.slice(0, maxLen - 1)}…`
}

/**
 * Deterministic Feishu <-> Orca Bot bridge state machine.
 *
 * State transitions:
 *   received -> dispatched -> completed -> posted
 *                          -> failed    -> posted
 *                          -> timeout   -> posted
 */
export class BridgeEngine {
  private readonly store: BridgeStore
  private readonly getSettings: () => BridgeSettings
  private readonly hasAppSecret: () => boolean
  private readonly getTransport: () => LarkTransport | null
  private readonly getDispatcher: () => BotDispatcher
  private readonly getConnectionSnapshot: () => ConnectionSnapshot
  private readonly onSnapshotChanged?: (snapshot: BridgeSnapshot) => void
  private readonly onNotify?: (title: string, body: string) => void
  private readonly now: () => number
  private readonly log: (msg: string) => void

  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private guardChain: Promise<unknown> = Promise.resolve()

  constructor(options: BridgeEngineOptions) {
    this.store = options.store
    this.getSettings = options.getSettings
    this.hasAppSecret = options.hasAppSecret
    this.getTransport = options.getTransport
    this.getDispatcher = options.getDispatcher
    this.getConnectionSnapshot = options.getConnectionSnapshot
    this.onSnapshotChanged = options.onSnapshotChanged
    this.onNotify = options.onNotify
    this.now = options.now ?? (() => Date.now())
    this.log = options.log ?? (() => undefined)
  }

  /** Restores persisted dedupe/bindings/owner/requests and reconciles in-flight timers. */
  async initialize(): Promise<void> {
    await this.store.load()
    const currentNow = this.now()
    for (const req of this.store.listRequests()) {
      if (req.status === 'dispatched' || req.status === 'received') {
        if (req.deadlineAt <= currentNow) {
          await this.handleTimeout(req.requestId)
        } else {
          this.scheduleTimeout(req.requestId, req.deadlineAt - currentNow)
        }
      }
    }
    this.emitSnapshot()
  }

  dispose(): void {
    for (const timer of this.timers.values()) {
      clearTimeout(timer)
    }
    this.timers.clear()
  }

  private clearTimer(requestId: string): void {
    const timer = this.timers.get(requestId)
    if (timer) {
      clearTimeout(timer)
      this.timers.delete(requestId)
    }
  }

  private scheduleTimeout(requestId: string, delayMs: number): void {
    this.clearTimer(requestId)
    const bounded = Math.max(10, delayMs)
    const timer = setTimeout(() => {
      this.timers.delete(requestId)
      void this.handleTimeout(requestId)
    }, bounded)
    const maybeUnref = timer as unknown as { unref?: () => void }
    maybeUnref.unref?.()
    this.timers.set(requestId, timer)
  }

  getSnapshot(): BridgeSnapshot {
    const settings = this.getSettings()
    const { defaultRoute, routes } = resolveBotRoutes({
      targetBot: settings.targetBot,
      webhookUrl: settings.webhookUrl,
      botRoutes: settings.botRoutes
    })
    const requests = this.store.listRequests(50)
    const recentRequests: RequestSummary[] = requests.map((r) => ({
      requestId: r.requestId,
      messageId: r.messageId,
      chatId: r.chatId,
      chatType: r.chatType,
      threadId: r.threadId,
      conversationKey: r.conversationKey,
      targetBot: r.targetBot,
      senderName: r.senderName,
      status: r.status,
      outcome: r.outcome,
      repliedToOwnerDm: r.ownerDm ? true : undefined,
      promptSummary: summarize(r.promptText || r.rawText, 80),
      answerPreview: r.finalAnswer ? summarize(r.finalAnswer, 120) : undefined,
      errorMessage: r.errorMessage,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt
    }))

    let inFlight = 0
    let completed = 0
    let failedOrTimeout = 0
    for (const r of requests) {
      if (r.status === 'received' || r.status === 'dispatched') inFlight++
      else if (r.outcome === 'completed') completed++
      else if (r.outcome === 'failed' || r.outcome === 'timeout' || r.status === 'failed' || r.status === 'timeout') {
        failedOrTimeout++
      }
    }

    const snapshot: BridgeSnapshot = {
      connection: this.getConnectionSnapshot(),
      targetBot: defaultRoute.name,
      appId: settings.appId,
      domain: settings.domain,
      hasAppSecret: this.hasAppSecret(),
      webhookConfigured: routes.some((r) => r.webhookUrl.trim().length > 0),
      webhookUrlPreview: maskWebhookUrl(defaultRoute.webhookUrl),
      routes: summarizeBotRoutes(routes),
      allowedChatIds: parseAllowedChatIds(settings.allowedChatIds),
      requestTimeoutSec: settings.requestTimeoutSec,
      allowGroupPrefixWithoutMention: settings.allowGroupPrefixWithoutMention,
      groupReplyMode: settings.groupReplyMode,
      ownerPairing: this.store.getOwnerState(),
      recentRequests,
      stats: {
        totalRequests: requests.length,
        inFlight,
        completed,
        failedOrTimeout,
        dedupedMessages: this.store.dedupeCount(),
        bindingsCount: this.store.listBindings().length
      }
    }
    return JSON.parse(JSON.stringify(snapshot)) as BridgeSnapshot
  }

  emitSnapshot(): void {
    this.onSnapshotChanged?.(this.getSnapshot())
  }

  async createPairingCode(): Promise<{ code: string; expiresAt: number }> {
    await this.store.load()
    const pendingCode = generatePairingCode(this.now())
    const current = this.store.getOwnerState()
    await this.store.saveOwnerState({
      ...current,
      pendingCode
    })
    this.emitSnapshot()
    return { code: pendingCode.code, expiresAt: pendingCode.expiresAt }
  }

  async revokeOwnerPairing(): Promise<void> {
    await this.store.load()
    await this.store.saveOwnerState({})
    this.emitSnapshot()
  }

  /**
   * Entry point for every incoming Feishu `im.message.receive_v1` event.
   * Deduplicates by `message_id`, enforces DM pairing / owner allowlist / group opt-in rules,
   * persists conversation binding, sends initial reaction & progress card, and dispatches to Bot.
   */
  async handleIncomingMessage(msg: LarkIncomingMessage): Promise<{
    handled: boolean
    reason?: string
    requestId?: string
  }> {
    await this.store.load()
    const currentNow = this.now()

    const settings = this.getSettings()
    const { defaultRoute, routes } = resolveBotRoutes({
      targetBot: settings.targetBot,
      webhookUrl: settings.webhookUrl,
      botRoutes: settings.botRoutes
    })
    const transport = this.getTransport()
    const conn = this.getConnectionSnapshot()

    // 1-2. Guard evaluation, persistent message_id dedupe and owner-state writes run as ONE
    //      serialized step, so concurrent `/pair` attempts never share a stale attempt counter.
    const gate = await this.serializeGuard(async () => {
      const ownerState = this.store.getOwnerState()
      const decision = evaluateIncomingMessage(msg, {
        ownerState,
        allowedChatIds: parseAllowedChatIds(settings.allowedChatIds),
        defaultRoute,
        routes,
        botOpenId: conn.botOpenId,
        allowGroupPrefixWithoutMention: settings.allowGroupPrefixWithoutMention,
        now: currentNow
      })
      // Ignored messages (e.g. ordinary group chatter delivered via `im:message.group_msg`)
      // are dropped before touching storage.
      if (decision.action === 'ignore') return { decision, ownerState, claimed: false }
      const claimed = await this.store.claimMessageId(msg.messageId, currentNow)
      if (claimed && (decision.action === 'pair_success' || decision.action === 'reply_only') && decision.nextOwnerState) {
        await this.store.saveOwnerState(decision.nextOwnerState)
      }
      return { decision, ownerState, claimed }
    })
    const { decision, ownerState } = gate

    if (decision.action === 'ignore') {
      return { handled: false, reason: decision.reason }
    }
    if (!gate.claimed) {
      this.log(`deduped duplicate Feishu message_id=${msg.messageId}`)
      return { handled: false, reason: 'duplicate_message' }
    }

    if (decision.action === 'pair_success') {
      if (transport) {
        await transport.replyText({
          messageId: msg.messageId,
          text: decision.replyText,
          replyInThread: false,
          uuid: `pair-${msg.messageId}`.slice(0, 50)
        })
      }
      this.onNotify?.('Lark Bot 已完成 Owner 配对', `已绑定 Owner: ${msg.senderOpenId}`)
      this.emitSnapshot()
      return { handled: true, reason: 'pair_success' }
    }

    if (decision.action === 'reply_only') {
      const replyUuid = `guard-${msg.messageId}`.slice(0, 50)
      const privateTarget = this.ownerDmTargetFor(msg, settings, ownerState)
      if (transport && privateTarget) {
        // Owner hints (e.g. empty prompt) stay private in owner-dm mode as well.
        const card = buildNoticeCard(decision.replyText, { chatId: msg.chatId, domain: settings.domain })
        await this.sendOwnerDmCard(transport, privateTarget, card, replyUuid).catch((err) => {
          this.log(`owner DM notice failed: ${err instanceof Error ? err.message : String(err)}`)
        })
      } else if (transport) {
        await transport.replyText({
          messageId: msg.messageId,
          text: decision.replyText,
          replyInThread: false,
          uuid: replyUuid
        })
      }
      this.emitSnapshot()
      return { handled: true, reason: decision.reason }
    }

    // 3. Authorized request -> create opaque request_id and persist binding + initial record.
    const requestId = `req_${randomUUID()}`
    const targetBot = decision.targetBot
    const timeoutMs = Math.max(5, settings.requestTimeoutSec) * 1000
    const conv = buildConversationKey({
      domain: settings.domain,
      appId: settings.appId,
      targetBot,
      chatId: msg.chatId,
      chatType: msg.chatType,
      threadId: msg.threadId,
      rootId: msg.rootId,
      messageId: msg.messageId
    })

    const existingBinding = this.store.getBinding(conv.conversationKey)
    await this.store.upsertBinding({
      conversationKey: conv.conversationKey,
      tenantAppScope: conv.tenantAppScope,
      chatId: msg.chatId,
      chatType: msg.chatType,
      threadOrRootId: conv.threadOrRootId,
      targetBot,
      lastRequestId: requestId,
      lastMessageId: msg.messageId,
      createdAt: existingBinding?.createdAt ?? currentNow,
      updatedAt: currentNow
    })

    // Group requests in `owner-dm` mode are answered privately in the Owner DM.
    const ownerDm = this.ownerDmTargetFor(msg, settings, ownerState)

    const record: BridgeRequestRecord = {
      requestId,
      messageId: msg.messageId,
      chatId: msg.chatId,
      chatType: msg.chatType,
      rootId: msg.rootId,
      parentId: msg.parentId,
      threadId: msg.threadId,
      conversationKey: conv.conversationKey,
      senderOpenId: msg.senderOpenId,
      senderName: msg.senderName || msg.senderOpenId,
      rawText: msg.text,
      promptText: decision.promptText,
      targetBot,
      status: 'received',
      ownerDm,
      progressHistory: [],
      createdAt: currentNow,
      updatedAt: currentNow,
      deadlineAt: currentNow + timeoutMs
    }
    await this.store.saveRequest(record)
    this.emitSnapshot()

    // 4. Feishu acknowledgement. In-place: OnIt reaction + progress card replied to the message
    //    (`reply_in_thread` w/ fallback). Owner-DM: progress card in the Owner's private chat only,
    //    with no reaction, so the group sees nothing.
    let promptForBot = decision.promptText
    if (transport) {
      const card = this.buildCard(record, { stage: 'received' })
      try {
        if (ownerDm) {
          const sent = await this.sendOwnerDmCard(transport, ownerDm, card, requestId)
          await this.store.updateRequest(requestId, (cur) => ({
            ...cur,
            progressMessageId: sent.messageId || cur.progressMessageId,
            updatedAt: this.now()
          }))
        } else {
          const reactionId = await transport.addReaction(msg.messageId, 'OnIt')
          const reply = await transport.replyCard({
            messageId: msg.messageId,
            card,
            replyInThread: decision.replyInThreadPreferred,
            uuid: requestId
          })
          await this.store.updateRequest(requestId, (cur) => ({
            ...cur,
            reactionId: reactionId ?? cur.reactionId,
            progressMessageId: reply.messageId || cur.progressMessageId,
            threadId: reply.threadId ?? cur.threadId,
            repliedInThread: reply.repliedInThread,
            updatedAt: this.now()
          }))
        }
      } catch (err) {
        this.log(`failed sending initial Feishu card for ${requestId}: ${err instanceof Error ? err.message : String(err)}`)
      }

      // Best-effort quoted-parent / merge_forward context (bounded; never blocks dispatch).
      const context = await buildMessageContext({
        transport,
        msg,
        ownerOpenId: ownerState.ownerOpenId,
        log: this.log
      })
      promptForBot = composePromptWithContext(decision.promptText, context, msg.messageType === 'merge_forward')
    }

    // 5. Dispatch to Orca Bot webhook with opaque request_id and resolved route URL.
    const dispatchRes = await this.getDispatcher().dispatch(
      {
        request_id: requestId,
        conversation_key: conv.conversationKey,
        chat_type: msg.chatType,
        message_id: msg.messageId,
        thread_id: msg.threadId,
        sender_name: msg.senderName || msg.senderOpenId,
        target_bot: targetBot,
        text: promptForBot,
        received_at: new Date(currentNow).toISOString()
      },
      { webhookUrl: decision.webhookUrl }
    )

    if (!dispatchRes.accepted) {
      await this.transitionTerminal(requestId, 'failed', {
        errorMessage: dispatchRes.error ?? 'Dispatch to Orca Bot failed'
      })
      return { handled: true, reason: 'dispatch_failed', requestId }
    }

    const dispatchedAt = this.now()
    const updated = await this.store.updateRequest(requestId, (cur) => ({
      ...cur,
      status: 'dispatched',
      dispatchedAt,
      updatedAt: dispatchedAt
    }))

    if (updated?.progressMessageId && transport) {
      const workingCard = this.buildCard(updated, {
        stage: 'processing',
        progressHistory: [{ at: dispatchedAt, stage: '已派发', text: `已唤醒 ${targetBot}，等待执行进展…` }]
      })
      await transport.patchCard(updated.progressMessageId, workingCard).catch((err) => {
        this.log(`patch processing card failed for ${requestId}: ${err instanceof Error ? err.message : String(err)}`)
      })
    }

    this.scheduleTimeout(requestId, Math.max(10, (updated?.deadlineAt ?? currentNow + timeoutMs) - this.now()))
    this.emitSnapshot()
    return { handled: true, reason: 'dispatched', requestId }
  }

  /** Receives interim progress callback from Bot MCP scoped strictly by `requestId`. */
  async handleBotProgress(input: {
    requestId: string
    text: string
    stage?: string
  }): Promise<CallbackOutcome> {
    await this.store.load()
    const existing = this.store.getRequest(input.requestId)
    if (!existing) {
      return { ok: false, code: 'not_found', message: `Unknown request_id: ${input.requestId}` }
    }
    if (existing.status === 'posted' || existing.outcome) {
      return {
        ok: false,
        code: 'already_settled',
        message: `Request ${input.requestId} is already settled (${existing.outcome ?? existing.status})`
      }
    }

    const at = this.now()
    const updated = await this.store.updateRequest(input.requestId, (cur) => ({
      ...cur,
      status: 'dispatched',
      progressHistory: [...cur.progressHistory, { at, stage: input.stage, text: input.text }],
      updatedAt: at
    }))

    const transport = this.getTransport()
    if (updated?.progressMessageId && transport) {
      const card = this.buildCard(updated, { stage: 'processing', progressHistory: updated.progressHistory })
      await transport.patchCard(updated.progressMessageId, card).catch((err) => {
        this.log(`patch progress card failed for ${updated.requestId}: ${err instanceof Error ? err.message : String(err)}`)
      })
    }

    this.emitSnapshot()
    return { ok: true }
  }

  /** Receives final answer callback from Bot MCP scoped strictly by `requestId`. */
  async handleBotComplete(input: { requestId: string; answer: string }): Promise<CallbackOutcome> {
    await this.store.load()
    const existing = this.store.getRequest(input.requestId)
    if (!existing) {
      return { ok: false, code: 'not_found', message: `Unknown request_id: ${input.requestId}` }
    }
    if (existing.status === 'posted' || existing.outcome) {
      return {
        ok: false,
        code: 'already_settled',
        message: `Request ${input.requestId} is already settled (${existing.outcome ?? existing.status})`
      }
    }

    await this.transitionTerminal(input.requestId, 'completed', { finalAnswer: input.answer })
    return { ok: true }
  }

  /** Receives explicit failure callback from Bot MCP scoped strictly by `requestId`. */
  async handleBotFail(input: { requestId: string; error: string }): Promise<CallbackOutcome> {
    await this.store.load()
    const existing = this.store.getRequest(input.requestId)
    if (!existing) {
      return { ok: false, code: 'not_found', message: `Unknown request_id: ${input.requestId}` }
    }
    if (existing.status === 'posted' || existing.outcome) {
      return {
        ok: false,
        code: 'already_settled',
        message: `Request ${input.requestId} is already settled (${existing.outcome ?? existing.status})`
      }
    }

    await this.transitionTerminal(input.requestId, 'failed', { errorMessage: input.error })
    return { ok: true }
  }

  /** Marks an overdue in-flight request as timed out and updates its Feishu card. */
  async handleTimeout(requestId: string): Promise<boolean> {
    await this.store.load()
    const existing = this.store.getRequest(requestId)
    if (!existing || existing.status === 'posted' || existing.outcome) {
      return false
    }
    await this.transitionTerminal(requestId, 'timeout', {
      errorMessage: `等待 ${existing.targetBot} 回调超过 ${this.getSettings().requestTimeoutSec} 秒（request_id: ${requestId}）。请检查 Orca 中该轮运行状态后重试。`
    })
    return true
  }

  /** Deterministic sweep helper (used on timer checks, panel trigger, and unit tests). */
  async sweepTimeouts(nowOverride?: number): Promise<string[]> {
    await this.store.load()
    const checkNow = nowOverride ?? this.now()
    const timedOutIds: string[] = []
    for (const req of this.store.listRequests()) {
      if ((req.status === 'received' || req.status === 'dispatched') && req.deadlineAt <= checkNow) {
        const didTimeout = await this.handleTimeout(req.requestId)
        if (didTimeout) timedOutIds.push(req.requestId)
      }
    }
    return timedOutIds
  }

  /** Runs `fn` after every previously queued guard step (atomic read-modify-write of owner state). */
  private serializeGuard<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.guardChain.then(fn, fn)
    this.guardChain = run.catch(() => undefined)
    return run
  }

  /** Owner-DM destination for a group message sent by the Owner while `groupReplyMode` is `owner-dm`. */
  private ownerDmTargetFor(
    msg: LarkIncomingMessage,
    settings: BridgeSettings,
    ownerState: OwnerPairingState
  ): BridgeRequestRecord['ownerDm'] {
    if (msg.chatType !== 'group' || settings.groupReplyMode !== 'owner-dm') return undefined
    if (!ownerState.ownerOpenId || msg.senderOpenId !== ownerState.ownerOpenId) return undefined
    return { chatId: ownerState.ownerDmChatId, openId: ownerState.ownerOpenId }
  }

  /** Builds a stage card for `record`, adding the source jump-back block for owner-DM replies. */
  private buildCard(
    record: BridgeRequestRecord,
    params: Omit<BuildProgressCardParams, 'botName' | 'requestId' | 'promptPreview' | 'source'>
  ): Record<string, unknown> {
    return buildStageCard({
      ...params,
      botName: record.targetBot,
      requestId: record.requestId,
      promptPreview: record.promptText,
      source: record.ownerDm ? { chatId: record.chatId, domain: this.getSettings().domain } : undefined
    })
  }

  /**
   * Sends a card to the Owner's private chat: `chat_id` (ownerDmChatId) first, then `open_id`
   * (ownerOpenId) when the DM chat id is missing (older owner state) or rejected.
   */
  private async sendOwnerDmCard(
    transport: LarkTransport,
    ownerDm: NonNullable<BridgeRequestRecord['ownerDm']>,
    card: Record<string, unknown>,
    uuid: string
  ): Promise<{ messageId: string }> {
    if (ownerDm.chatId) {
      try {
        return await transport.sendCard({ target: { receiveIdType: 'chat_id', receiveId: ownerDm.chatId }, card, uuid })
      } catch (err) {
        this.log(`owner DM send via chat_id failed, retrying via open_id: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    // Same uuid on purpose: Feishu sends at most one message per uuid, so a chat_id attempt that
    // timed out client-side but was delivered can never produce a duplicate DM card.
    return transport.sendCard({ target: { receiveIdType: 'open_id', receiveId: ownerDm.openId }, card, uuid })
  }

  private async transitionTerminal(
    requestId: string,
    outcome: 'completed' | 'failed' | 'timeout',
    detail: { finalAnswer?: string; errorMessage?: string }
  ): Promise<void> {
    this.clearTimer(requestId)
    const completedAt = this.now()

    // Intermediate state persistence: `completed` | `failed` | `timeout` before posting to Feishu.
    const staged = await this.store.updateRequest(requestId, (cur) => ({
      ...cur,
      status: outcome,
      outcome,
      finalAnswer: detail.finalAnswer ?? cur.finalAnswer,
      errorMessage: detail.errorMessage ?? cur.errorMessage,
      completedAt,
      updatedAt: completedAt
    }))
    if (!staged) return

    const transport = this.getTransport()
    let replyMessageId = staged.progressMessageId
    let repliedInThread = staged.repliedInThread

    if (transport) {
      const card = this.buildCard(staged, {
        stage: outcome,
        progressHistory: staged.progressHistory,
        finalAnswer: staged.finalAnswer,
        errorMessage: staged.errorMessage
      })

      let patched = false
      if (staged.progressMessageId) {
        try {
          await transport.patchCard(staged.progressMessageId, card)
          patched = true
        } catch (err) {
          this.log(
            `patch terminal card failed for ${requestId}, sending new reply: ${
              err instanceof Error ? err.message : String(err)
            }`
          )
        }
      }

      const terminalUuid = `${requestId}-${outcome}`.slice(0, 50)
      if (!patched && staged.ownerDm) {
        // Never fall back to the group in owner-dm mode: post a fresh card in the Owner DM instead.
        try {
          const sent = await this.sendOwnerDmCard(transport, staged.ownerDm, card, terminalUuid)
          replyMessageId = sent.messageId
        } catch (err) {
          this.log(`owner DM terminal card failed for ${requestId}: ${err instanceof Error ? err.message : String(err)}`)
        }
      } else if (!patched) {
        const reply = await transport.replyCard({
          messageId: staged.messageId,
          card,
          replyInThread: Boolean(staged.threadId || staged.rootId || staged.chatType === 'group'),
          uuid: terminalUuid
        })
        replyMessageId = reply.messageId
        repliedInThread = reply.repliedInThread
      }

      // Swap OnIt -> DONE reaction on completion (in-place mode only; owner-dm stays silent in the group).
      if (staged.reactionId) {
        await transport.deleteReaction(staged.messageId, staged.reactionId)
      }
      if (outcome === 'completed' && !staged.ownerDm) {
        await transport.addReaction(staged.messageId, 'DONE')
      }
    }

    const postedAt = this.now()
    await this.store.updateRequest(requestId, (cur) => ({
      ...cur,
      status: 'posted',
      replyMessageId: replyMessageId ?? cur.replyMessageId,
      repliedInThread: repliedInThread ?? cur.repliedInThread,
      postedAt,
      updatedAt: postedAt
    }))

    if (outcome === 'timeout' || outcome === 'failed') {
      this.onNotify?.(
        `Lark Bot 请求${outcome === 'timeout' ? '超时' : '失败'}`,
        `${staged.requestId}: ${staged.errorMessage ?? ''}`.slice(0, 140)
      )
    }
    this.emitSnapshot()
  }
}
