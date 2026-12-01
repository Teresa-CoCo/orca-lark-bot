import { randomUUID } from 'node:crypto'
import type { CallbackOutcome } from './bot/callback-server'
import type { BotDispatcher } from './bot/webhook-dispatcher'
import {
  buildAppScope,
  buildConversationKey,
  evaluateIncomingMessage,
  evaluateNotifyTarget,
  generatePairingCode,
  parseAllowedChatIds,
  type NotifyTargetDecision
} from './guard'
import { buildNotifyCard, buildStageCard } from './lark/cards'
import type { LarkIncomingMessage, LarkReplyResult, LarkTransport } from './lark/types'
import { maskWebhookUrl, resolveBotRoutes, summarizeBotRoutes } from './routes'
import type { BridgeStore } from './store'
import type {
  AppRegistrationSnapshot,
  BridgeRequestRecord,
  BridgeSettings,
  BridgeSnapshot,
  ConnectionSnapshot,
  ConversationBinding,
  RequestSummary,
  SetupSnapshot
} from './types'

const IDLE_REGISTRATION: AppRegistrationSnapshot = { state: 'idle' }
const UNRESOLVED_SETUP: SetupSnapshot = { pluginDir: null, mcpBridgePath: null, pluginDirSource: 'unresolved' }

export interface BridgeEngineOptions {
  store: BridgeStore
  getSettings: () => BridgeSettings
  hasAppSecret: () => boolean
  getTransport: () => LarkTransport | null
  getDispatcher: () => BotDispatcher
  getConnectionSnapshot: () => ConnectionSnapshot
  /** One-click app creation progress (worker-owned, in memory). */
  getRegistrationSnapshot?: () => AppRegistrationSnapshot
  /** Setup wizard facts (plugin folder, MCP bridge liveness). */
  getSetupSnapshot?: () => SetupSnapshot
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

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** Where a Bot-initiated message lands: in-thread/quoted reply to an anchor message, or a plain chat message. */
interface NewMessageTarget {
  chatId: string
  anchorMessageId?: string
  replyInThread: boolean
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
  private readonly getRegistrationSnapshot: () => AppRegistrationSnapshot
  private readonly getSetupSnapshot: () => SetupSnapshot
  private readonly onSnapshotChanged?: (snapshot: BridgeSnapshot) => void
  private readonly onNotify?: (title: string, body: string) => void
  private readonly now: () => number
  private readonly log: (msg: string) => void

  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  /** request_ids whose late complete/fail is being posted, so concurrent retries cannot double-post. */
  private readonly lateDeliveries = new Set<string>()

  constructor(options: BridgeEngineOptions) {
    this.store = options.store
    this.getSettings = options.getSettings
    this.hasAppSecret = options.hasAppSecret
    this.getTransport = options.getTransport
    this.getDispatcher = options.getDispatcher
    this.getConnectionSnapshot = options.getConnectionSnapshot
    this.getRegistrationSnapshot = options.getRegistrationSnapshot ?? (() => IDLE_REGISTRATION)
    this.getSetupSnapshot = options.getSetupSnapshot ?? (() => UNRESOLVED_SETUP)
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
      kind: r.kind ?? 'request',
      messageId: r.messageId,
      chatId: r.chatId,
      chatType: r.chatType,
      threadId: r.threadId,
      conversationKey: r.conversationKey,
      targetBot: r.targetBot,
      senderName: r.senderName,
      status: r.status,
      outcome: r.outcome,
      promptSummary: summarize(r.promptText || r.rawText, 80),
      answerPreview: r.finalAnswer ? summarize(r.finalAnswer, 120) : undefined,
      errorMessage: r.errorMessage,
      deliveredLate: r.deliveredLate,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt
    }))

    let totalRequests = 0
    let notifications = 0
    let inFlight = 0
    let completed = 0
    let failedOrTimeout = 0
    for (const r of requests) {
      if (r.kind === 'notify') {
        notifications++
        continue
      }
      totalRequests++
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
      ownerPairing: this.store.getOwnerState(),
      registration: this.getRegistrationSnapshot(),
      setup: this.getSetupSnapshot(),
      recentRequests,
      stats: {
        totalRequests,
        inFlight,
        completed,
        failedOrTimeout,
        notifications,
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
   * After one-click app creation: forget any Owner/pairing of the previous app (its open_ids can
   * never match senders of the new app) and remember the creator's open_id as the *expected* Owner.
   * The expectation grants nothing by itself; see `evaluateIncomingMessage`.
   */
  async prebindOwner(openId: string | undefined, appId: string): Promise<void> {
    await this.store.load()
    await this.store.saveOwnerState(
      openId
        ? { expectedOwnerOpenId: openId, expectedOwnerAppId: appId, expectedOwnerSetAt: this.now() }
        : {}
    )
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

    // 1. Persistent message_id deduplication.
    const claimed = await this.store.claimMessageId(msg.messageId, currentNow)
    if (!claimed) {
      this.log(`deduped duplicate Feishu message_id=${msg.messageId}`)
      return { handled: false, reason: 'duplicate_message' }
    }

    const settings = this.getSettings()
    const { defaultRoute, routes } = resolveBotRoutes({
      targetBot: settings.targetBot,
      webhookUrl: settings.webhookUrl,
      botRoutes: settings.botRoutes
    })
    const transport = this.getTransport()
    const conn = this.getConnectionSnapshot()
    const decision = evaluateIncomingMessage(msg, {
      ownerState: this.store.getOwnerState(),
      allowedChatIds: parseAllowedChatIds(settings.allowedChatIds),
      defaultRoute,
      routes,
      botOpenId: conn.botOpenId,
      appId: settings.appId,
      now: currentNow
    })

    if (decision.action === 'ignore') {
      return { handled: false, reason: decision.reason }
    }

    if (decision.action === 'pair_success') {
      await this.store.saveOwnerState(decision.nextOwnerState)
      if (transport) {
        await transport.replyText({
          messageId: msg.messageId,
          text: decision.replyText,
          replyInThread: false,
          uuid: `pair-${msg.messageId}`.slice(0, 50)
        })
      }
      this.onNotify?.(
        'Lark Bot 已完成 Owner 配对',
        decision.via === 'prebound'
          ? `首次私聊账号与一键创建者一致，已绑定 Owner: ${msg.senderOpenId}`
          : `已绑定 Owner: ${msg.senderOpenId}`
      )
      this.emitSnapshot()
      return { handled: true, reason: 'pair_success' }
    }

    if (decision.action === 'reply_only') {
      if (decision.nextOwnerState) {
        await this.store.saveOwnerState(decision.nextOwnerState)
      }
      if (transport) {
        await transport.replyText({
          messageId: msg.messageId,
          text: decision.replyText,
          replyInThread: false,
          uuid: `guard-${msg.messageId}`.slice(0, 50)
        })
      }
      this.emitSnapshot()
      return { handled: true, reason: decision.reason }
    }

    // 2. Authorized request -> create opaque request_id and persist binding + initial record.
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
      progressHistory: [],
      createdAt: currentNow,
      updatedAt: currentNow,
      deadlineAt: currentNow + timeoutMs
    }
    await this.store.saveRequest(record)
    this.emitSnapshot()

    // 3. Feishu acknowledgement: OnIt reaction + stage progress card (`reply_in_thread` w/ fallback).
    if (transport) {
      const reactionId = await transport.addReaction(msg.messageId, 'OnIt')
      const card = buildStageCard({
        stage: 'received',
        botName: targetBot,
        requestId,
        promptPreview: decision.promptText
      })
      try {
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
      } catch (err) {
        this.log(`failed sending initial Feishu card for ${requestId}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    // 4. Dispatch to Orca Bot webhook with opaque request_id and resolved route URL.
    const dispatchRes = await this.getDispatcher().dispatch(
      {
        request_id: requestId,
        conversation_key: conv.conversationKey,
        chat_type: msg.chatType,
        message_id: msg.messageId,
        thread_id: msg.threadId,
        sender_name: msg.senderName || msg.senderOpenId,
        target_bot: targetBot,
        text: decision.promptText,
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
      const workingCard = buildStageCard({
        stage: 'processing',
        botName: targetBot,
        requestId,
        promptPreview: decision.promptText,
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
    if (!existing || existing.kind === 'notify') {
      return { ok: false, code: 'not_found', message: `Unknown request_id: ${input.requestId}` }
    }
    if (existing.status === 'posted' || existing.outcome) {
      return {
        ok: false,
        code: 'already_settled',
        message: `Request ${input.requestId} is already settled (${existing.outcome ?? existing.status}); send follow-ups with lark_bridge_notify(conversation_key, text).`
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
      const card = buildStageCard({
        stage: 'processing',
        botName: updated.targetBot,
        requestId: updated.requestId,
        promptPreview: updated.promptText,
        progressHistory: updated.progressHistory
      })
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
    if (!existing || existing.kind === 'notify') {
      return { ok: false, code: 'not_found', message: `Unknown request_id: ${input.requestId}` }
    }
    if (existing.outcome === 'timeout') {
      return this.deliverLateResult(existing, 'completed', { finalAnswer: input.answer })
    }
    if (existing.status === 'posted' || existing.outcome) {
      return {
        ok: false,
        code: 'already_settled',
        message: `Request ${input.requestId} is already settled (${existing.outcome ?? existing.status}); send follow-ups with lark_bridge_notify(conversation_key, text).`
      }
    }

    await this.transitionTerminal(input.requestId, 'completed', { finalAnswer: input.answer })
    return { ok: true }
  }

  /** Receives explicit failure callback from Bot MCP scoped strictly by `requestId`. */
  async handleBotFail(input: { requestId: string; error: string }): Promise<CallbackOutcome> {
    await this.store.load()
    const existing = this.store.getRequest(input.requestId)
    if (!existing || existing.kind === 'notify') {
      return { ok: false, code: 'not_found', message: `Unknown request_id: ${input.requestId}` }
    }
    if (existing.outcome === 'timeout') {
      return this.deliverLateResult(existing, 'failed', { errorMessage: input.error })
    }
    if (existing.status === 'posted' || existing.outcome) {
      return {
        ok: false,
        code: 'already_settled',
        message: `Request ${input.requestId} is already settled (${existing.outcome ?? existing.status}); send follow-ups with lark_bridge_notify(conversation_key, text).`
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
      errorMessage: `等待 ${existing.targetBot} 回调超过 ${this.getSettings().requestTimeoutSec} 秒（request_id: ${requestId}）。请检查 Orca 中该轮运行状态后重试；若 Bot 稍后回传结果，将以新消息送达。`
    })
    return true
  }

  /**
   * Proactive Bot -> Feishu push bound only to the opaque `conversation_key` (no request_id), usable
   * after complete, timeout, or restart. The persisted binding (storage:own) resolves the chat; the
   * notify guard re-checks the Owner DM / group allowlist at send time. Logs never include chat_id.
   */
  async handleBotNotify(input: { conversationKey: string; text: string }): Promise<CallbackOutcome> {
    await this.store.load()
    const binding = this.store.getBinding(input.conversationKey)
    if (!binding) {
      return {
        ok: false,
        code: 'not_found',
        message:
          'Unknown conversation_key: no Feishu conversation is bound to it. Use the conversation_key from a Feishu webhook payload.'
      }
    }
    const decision = this.evaluateNotifyTarget(binding)
    if (!decision.allowed) {
      this.log(`notify rejected (${decision.reason}) for ${binding.targetBot} ${binding.chatType} conversation`)
      return { ok: false, code: 'forbidden', message: decision.message }
    }
    const transport = this.getTransport()
    if (!transport) {
      return {
        ok: false,
        code: 'unavailable',
        message: 'Feishu transport is not connected; reconnect the Lark Bot bridge in Orca and retry.'
      }
    }

    const notifyId = `ntf_${randomUUID()}`
    const threaded = !binding.threadOrRootId.startsWith('dm:')
    const card = buildNotifyCard({ botName: binding.targetBot, notifyId, text: input.text })
    let reply: LarkReplyResult | undefined
    let errorMessage: string | undefined
    try {
      reply = await this.postNewMessage(
        transport,
        {
          chatId: binding.chatId,
          anchorMessageId: threaded ? binding.lastMessageId : undefined,
          replyInThread: threaded
        },
        card,
        notifyId
      )
    } catch (err) {
      errorMessage = errorText(err)
    }

    const at = this.now()
    await this.store.saveRequest({
      requestId: notifyId,
      kind: 'notify',
      messageId: binding.lastMessageId,
      chatId: binding.chatId,
      chatType: binding.chatType,
      conversationKey: binding.conversationKey,
      senderOpenId: '',
      senderName: binding.targetBot,
      rawText: input.text,
      promptText: input.text,
      targetBot: binding.targetBot,
      status: 'posted',
      outcome: errorMessage ? 'failed' : 'completed',
      replyMessageId: reply?.messageId || undefined,
      repliedInThread: reply?.repliedInThread,
      progressHistory: [],
      errorMessage,
      createdAt: at,
      updatedAt: at,
      completedAt: at,
      postedAt: at,
      deadlineAt: at
    })
    if (!errorMessage) {
      // Keep actively-notified conversations from aging out of the binding LRU.
      await this.store.upsertBinding({ ...binding, updatedAt: at })
    }
    this.emitSnapshot()

    const where = binding.chatType === 'p2p' ? 'Owner DM' : 'allowlisted group'
    if (errorMessage) {
      this.log(`notify ${notifyId} from ${binding.targetBot} to ${where} failed: ${errorMessage}`)
      return {
        ok: false,
        code: 'delivery_failed',
        message: `Feishu rejected the message: ${errorMessage}`,
        notify_id: notifyId
      }
    }
    this.log(`notify ${notifyId} from ${binding.targetBot} delivered to ${where}`)
    return { ok: true, delivery: 'new_message', notify_id: notifyId }
  }

  private evaluateNotifyTarget(
    target: Pick<ConversationBinding, 'chatId' | 'chatType' | 'tenantAppScope'>
  ): NotifyTargetDecision {
    const settings = this.getSettings()
    return evaluateNotifyTarget(target, {
      ownerState: this.store.getOwnerState(),
      allowedChatIds: parseAllowedChatIds(settings.allowedChatIds),
      appScope: buildAppScope(settings.domain, settings.appId)
    })
  }

  /**
   * Posts a fresh card into a conversation: an in-thread (or quoted) reply to the anchor message when
   * there is one, otherwise a plain chat message. Falls back to a plain chat message if the anchor can
   * no longer be replied to (for example it was recalled).
   */
  private async postNewMessage(
    transport: LarkTransport,
    target: NewMessageTarget,
    card: Record<string, unknown>,
    uuid: string
  ): Promise<LarkReplyResult> {
    if (target.anchorMessageId) {
      try {
        return await transport.replyCard({
          messageId: target.anchorMessageId,
          card,
          replyInThread: target.replyInThread,
          uuid: uuid.slice(0, 50)
        })
      } catch (err) {
        this.log(`reply for ${uuid} failed, sending as a new chat message instead: ${errorText(err)}`)
      }
    }
    return transport.sendCard({ chatId: target.chatId, card, uuid: `${uuid}-msg`.slice(0, 50) })
  }

  /**
   * complete/fail that arrives after the request already timed out: instead of dropping it, post the
   * result to the original conversation as a new message (subject to the same notify guard) and tell
   * the Bot it was delivered that way. Delivered once; later callbacks get `already_settled`.
   */
  private async deliverLateResult(
    existing: BridgeRequestRecord,
    outcome: 'completed' | 'failed',
    detail: { finalAnswer?: string; errorMessage?: string }
  ): Promise<CallbackOutcome> {
    const requestId = existing.requestId
    if (this.lateDeliveries.has(requestId)) {
      return {
        ok: false,
        code: 'already_settled',
        message: `A late result for request ${requestId} is already being delivered.`
      }
    }
    const transport = this.getTransport()
    if (!transport) {
      return {
        ok: false,
        code: 'unavailable',
        message: `Request ${requestId} timed out and the Feishu transport is not connected, so the late result was not delivered; retry after reconnecting.`
      }
    }
    const settings = this.getSettings()
    const decision = this.evaluateNotifyTarget({
      chatId: existing.chatId,
      chatType: existing.chatType,
      tenantAppScope:
        this.store.getBinding(existing.conversationKey)?.tenantAppScope ??
        buildAppScope(settings.domain, settings.appId)
    })
    if (!decision.allowed) {
      this.log(`late ${outcome} for ${requestId} rejected (${decision.reason})`)
      return {
        ok: false,
        code: 'forbidden',
        message: `Request ${requestId} timed out and its conversation can no longer receive messages: ${decision.message}`
      }
    }

    this.lateDeliveries.add(requestId)
    try {
      const card = buildStageCard({
        stage: outcome,
        botName: existing.targetBot,
        requestId,
        promptPreview: existing.promptText,
        progressHistory: existing.progressHistory,
        finalAnswer: detail.finalAnswer,
        errorMessage: detail.errorMessage,
        note: '该请求此前已等待超时，以下是 Bot 稍后回传的结果。'
      })
      let reply: LarkReplyResult
      try {
        reply = await this.postNewMessage(
          transport,
          {
            chatId: existing.chatId,
            anchorMessageId: existing.messageId,
            replyInThread: Boolean(existing.threadId || existing.rootId || existing.chatType === 'group')
          },
          card,
          `${requestId}-late`
        )
      } catch (err) {
        this.log(`late ${outcome} for ${requestId} could not be posted: ${errorText(err)}`)
        return {
          ok: false,
          code: 'delivery_failed',
          message: `Request ${requestId} timed out and posting the late result to Feishu failed: ${errorText(err)}`
        }
      }
      if (outcome === 'completed') {
        await transport.addReaction(existing.messageId, 'DONE')
      }

      const at = this.now()
      await this.store.updateRequest(requestId, (cur) => ({
        ...cur,
        status: 'posted',
        outcome,
        finalAnswer: detail.finalAnswer ?? cur.finalAnswer,
        // The timeout notice no longer describes a completed request.
        errorMessage: outcome === 'completed' ? undefined : detail.errorMessage,
        deliveredLate: true,
        replyMessageId: reply.messageId || cur.replyMessageId,
        repliedInThread: reply.repliedInThread,
        completedAt: at,
        postedAt: at,
        updatedAt: at
      }))
      this.log(`late ${outcome} for ${requestId} delivered as a new Feishu message`)
      this.emitSnapshot()
      return {
        ok: true,
        delivery: 'new_message',
        message: `Request ${requestId} had already timed out; the ${
          outcome === 'completed' ? 'answer' : 'error'
        } was delivered to the original Feishu conversation as a new message.`
      }
    } finally {
      this.lateDeliveries.delete(requestId)
    }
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
      const card = buildStageCard({
        stage: outcome,
        botName: staged.targetBot,
        requestId: staged.requestId,
        promptPreview: staged.promptText,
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

      if (!patched) {
        const reply = await transport.replyCard({
          messageId: staged.messageId,
          card,
          replyInThread: Boolean(staged.threadId || staged.rootId || staged.chatType === 'group'),
          uuid: `${requestId}-${outcome}`.slice(0, 50)
        })
        replyMessageId = reply.messageId
        repliedInThread = reply.repliedInThread
      }

      // Swap OnIt -> DONE reaction on completion.
      if (staged.reactionId) {
        await transport.deleteReaction(staged.messageId, staged.reactionId)
      }
      if (outcome === 'completed') {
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
