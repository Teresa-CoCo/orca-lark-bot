import { randomUUID } from 'node:crypto'
import type { CallbackOutcome } from './bot/callback-server'
import type { BotDispatchPayload, BotDispatcher } from './bot/webhook-dispatcher'
import {
  buildAppScope,
  buildConversationKey,
  evaluateIncomingMessage,
  evaluateNotifyTarget,
  generatePairingCode,
  messageMentionsBot,
  parseAllowedChatIds,
  type NotifyTargetDecision
} from './guard'
import { buildNoticeCard, buildNotifyCard, buildStageCard, type BuildProgressCardParams } from './lark/cards'
import {
  ASK_SUBMIT_NAME,
  buildItemCard,
  buildQuestionCard,
  buildThreadAppLink,
  CARD_VALUE_MARK,
  isClosedStatus,
  isItemAction,
  ITEM_ACTION_LABELS,
  normalizeAskInput,
  normalizeItemCardSpec,
  selectedIndexesFromForm
} from './lark/item-cards'
import { buildMessageContext, composePromptWithContext, CONTEXT_LIMITS } from './lark/message-context'
import type {
  LarkCardAction,
  LarkCardActionResponse,
  LarkIncomingMessage,
  LarkReplyResult,
  LarkTransport
} from './lark/types'
import {
  findBotRouteByName,
  maskWebhookUrl,
  parseAllowedGroups,
  resolveBotRoutes,
  routesForChat,
  summarizeBotRoutes,
  type AllowedGroupEntry
} from './routes'
import type { BridgeStore } from './store'
import {
  maskFeishuId,
  type AppRegistrationSnapshot,
  type BotRouteEntry,
  type BridgeRequestRecord,
  type BridgeSettings,
  type BridgeSnapshot,
  type ConnectionSnapshot,
  type ConversationBinding,
  type FeishuSignals,
  type ItemAction,
  type ItemCardSpec,
  type OwnerPairingState,
  type QuestionRecord,
  type ReplyMode,
  type RequestSummary,
  type SetupSnapshot,
  type ThreadBinding
} from './types'

/** Retry delay when persisting a timeout outcome failed. */
const TIMEOUT_RETRY_MS = 30_000
/** `chat_name` sent for direct messages. */
export const DM_CHAT_NAME = '私聊'
/** Group names are re-read from Feishu at most this often. */
const CHAT_NAME_TTL_MS = 6 * 60 * 60 * 1000
/** After a failed group-name lookup (usually a missing scope) the next try waits this long. */
const CHAT_NAME_RETRY_MS = 10 * 60 * 1000
/** Budget for one group-name lookup before dispatch (never blocks the Bot for long). */
const CHAT_NAME_TIMEOUT_MS = 3_000
/** A discovered (non-allowlisted) group is re-recorded at most this often. */
const DISCOVERY_MIN_INTERVAL_MS = 60_000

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

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** Display name for a request: never a raw Feishu id (legacy records stored the open_id). */
function displaySenderName(name: string | undefined): string {
  const clean = name?.trim()
  if (!clean || /^o[nuc]_[A-Za-z0-9]/.test(clean)) return 'Owner'
  return clean
}

type DispatchDecision = Extract<ReturnType<typeof evaluateIncomingMessage>, { action: 'dispatch' }>

export interface IncomingResult {
  handled: boolean
  reason?: string
  requestId?: string
}

function summarize(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean.length <= maxLen) return clean
  return `${clean.slice(0, maxLen - 1)}…`
}

/** Where a Bot-initiated message lands: in-thread/quoted reply to an anchor message, or a plain chat message. */
interface NewMessageTarget {
  chatId: string
  anchorMessageId?: string
  replyInThread: boolean
  /** Bound thread: must land in the thread; never falls back to a quoted reply or the main chat. */
  strictThread?: boolean
}

/** Conversation resolved from a conversation_key: the binding, plus the thread when the Bot opened it. */
interface SendTarget {
  binding: ConversationBinding
  thread?: ThreadBinding
}

/** Fields of a dispatch decision `prepareAndDispatch` needs (also built for card button requests). */
interface DispatchPlan {
  webhookUrl: string
  promptText: string
}

/** What a terminal callback contributes to the record (answer / error / chosen reply mode). */
interface TerminalDetail {
  finalAnswer?: string
  errorMessage?: string
  replyMode?: ReplyMode
}

/** Redacts a Feishu id from an error text before it is logged. */
function redactId(text: string, id: string | undefined): string {
  return id ? text.split(id).join('[id]') : text
}

function cardResponse(card: Record<string, unknown>, toast?: LarkCardActionResponse['toast']): LarkCardActionResponse {
  return toast ? { toast, card: { type: 'raw', data: card } } : { card: { type: 'raw', data: card } }
}

function toastOnly(type: NonNullable<LarkCardActionResponse['toast']>['type'], content: string): LarkCardActionResponse {
  return { toast: { type, content } }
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
  private guardChain: Promise<unknown> = Promise.resolve()
  /** Per-request mutation queues: state transitions + card updates of one request never interleave. */
  private readonly requestChains = new Map<string, Promise<unknown>>()
  /**
   * Requests this process is still preparing (initial card, context lookup, webhook dispatch).
   * They cannot be timed out before dispatch; after a restart the set is empty, so genuinely
   * orphaned `received` records are still recovered by `initialize()` / sweeps.
   */
  private readonly preparingRequestIds = new Set<string>()
  /** request_ids whose late complete/fail is being posted, so concurrent retries cannot double-post. */
  private readonly lateDeliveries = new Set<string>()
  /** Capability evidence seen during this run (memory only: ignored chatter never touches storage). */
  private readonly signals: FeishuSignals = {}
  /** chat_id -> last failed group-name lookup (backoff, memory only). */
  private readonly chatNameFailures = new Map<string, number>()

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
    for (const req of this.store.listAllRequests()) {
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
      void this.handleTimeout(requestId).catch((err) => {
        // The timeout outcome was not persisted (e.g. storage error): keep the request retryable.
        this.log(`timeout handling failed for ${requestId}, retrying: ${errText(err)}`)
        if (!this.timers.has(requestId)) this.scheduleTimeout(requestId, TIMEOUT_RETRY_MS)
      })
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
    // A P2P chat id identifies the Owner's private chat: the panel gets a masked copy (the store,
    // transport and webhook routing keep the real ids).
    const publicChatId = (r: BridgeRequestRecord) => (r.chatType === 'p2p' ? maskFeishuId(r.chatId) ?? '' : r.chatId)
    const recentRequests: RequestSummary[] = requests.map((r) => ({
      requestId: r.requestId,
      kind: r.kind ?? 'request',
      replyMode: r.replyMode,
      threadBound: r.threadBound,
      cardAction: r.cardAction?.action,
      messageId: r.messageId,
      chatId: publicChatId(r),
      chatType: r.chatType,
      threadId: r.threadId,
      conversationKey: r.chatType === 'p2p' && r.chatId ? r.conversationKey.split(r.chatId).join(publicChatId(r)) : r.conversationKey,
      targetBot: r.targetBot,
      senderName: displaySenderName(r.senderName),
      status: r.status,
      outcome: r.outcome,
      repliedToOwnerDm: r.ownerDm ? true : undefined,
      promptSummary: summarize(r.promptText || r.rawText, 80),
      answerPreview: r.finalAnswer ? summarize(r.finalAnswer, 120) : undefined,
      errorMessage: r.errorMessage,
      deliveryError: r.deliveryError,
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

    const groups = parseAllowedGroups(settings.allowedChatIds)
    const threads = this.store.listThreads()
    // Public projection: the panel never receives raw Feishu open_ids, nor DM chat_ids. Group
    // chat_ids stay visible: the Owner needs them to manage the allowlist.
    const connection = this.getConnectionSnapshot()
    const owner = this.store.getOwnerState()
    const snapshot: BridgeSnapshot = {
      connection: { ...connection, botOpenId: maskFeishuId(connection.botOpenId) },
      targetBot: defaultRoute.name,
      appId: settings.appId,
      domain: settings.domain,
      hasAppSecret: this.hasAppSecret(),
      webhookConfigured:
        routes.some((r) => r.webhookUrl.trim().length > 0) || groups.some((g) => Boolean(g.webhookUrl)),
      webhookUrlPreview: maskWebhookUrl(defaultRoute.webhookUrl),
      routes: summarizeBotRoutes(routes),
      allowedChatIds: parseAllowedChatIds(settings.allowedChatIds),
      requestTimeoutSec: settings.requestTimeoutSec,
      allowGroupPrefixWithoutMention: settings.allowGroupPrefixWithoutMention,
      groupReplyMode: settings.groupReplyMode,
      ownerPairing: {
        ...owner,
        ownerOpenId: maskFeishuId(owner.ownerOpenId),
        ownerDmChatId: maskFeishuId(owner.ownerDmChatId),
        expectedOwnerOpenId: maskFeishuId(owner.expectedOwnerOpenId)
      },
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
        bindingsCount: this.store.listBindings().length,
        threadsCount: threads.length
      },
      allowedGroups: groups.map((g) => ({
        chatId: g.chatId,
        name: this.store.getChatName(g.chatId)?.name,
        ownWebhook: Boolean(g.webhookUrl),
        webhookUrlPreview: g.webhookUrl ? maskWebhookUrl(g.webhookUrl) : undefined
      })),
      discoveredGroups: this.store.listDiscoveredGroups(),
      threads: threads.slice(0, 10).map((t) => ({
        conversationKey: t.conversationKey,
        chatName: this.store.getChatName(t.chatId)?.name,
        targetBot: t.targetBot,
        title: t.itemCard?.spec.title,
        status: t.itemCard?.spec.status,
        pendingAction: t.itemCard?.pendingAction?.action,
        createdAt: t.createdAt,
        updatedAt: t.updatedAt
      })),
      signals: { ...this.signals }
    }
    return JSON.parse(JSON.stringify(snapshot)) as BridgeSnapshot
  }

  emitSnapshot(): void {
    this.onSnapshotChanged?.(this.getSnapshot())
  }

  /** Panel owner-state operations share the inbound guard queue, so no stale decision overwrites them. */
  async createPairingCode(): Promise<{ code: string; expiresAt: number }> {
    const pendingCode = await this.serializeGuard(async () => {
      await this.store.load()
      const code = generatePairingCode(this.now())
      await this.store.saveOwnerState({ ...this.store.getOwnerState(), pendingCode: code })
      return code
    })
    this.emitSnapshot()
    return { code: pendingCode.code, expiresAt: pendingCode.expiresAt }
  }

  async revokeOwnerPairing(): Promise<void> {
    await this.serializeGuard(async () => {
      await this.store.load()
      await this.store.saveOwnerState({})
    })
    this.emitSnapshot()
  }

  /** Full pipeline for one Feishu event: durable acceptance (Phase 1), then processing (Phase 2). */
  async handleIncomingMessage(msg: LarkIncomingMessage): Promise<IncomingResult> {
    const accepted = await this.acceptIncomingMessage(msg)
    return accepted.completion
  }

  /**
   * After one-click app creation: forget any Owner/pairing of the previous app (its open_ids can
   * never match senders of the new app) and remember the creator's open_id as the *expected* Owner.
   * The expectation grants nothing by itself; see `evaluateIncomingMessage`.
   * Serialized with the guard step so it never races a concurrent `/pair` owner-state write.
   */
  async prebindOwner(openId: string | undefined, appId: string): Promise<void> {
    await this.store.load()
    await this.serializeGuard(() =>
      this.store.saveOwnerState(
        openId
          ? { expectedOwnerOpenId: openId, expectedOwnerAppId: appId, expectedOwnerSetAt: this.now() }
          : {}
      )
    )
    this.emitSnapshot()
  }

  /**
   * Phase 1 for every incoming Feishu `im.message.receive_v1` event, awaited before the transport ACKs
   * it: guard evaluation (DM pairing / owner allowlist / group rules), the persistent `message_id`
   * claim, owner-state transitions and the initial request record. Local storage only, no network
   * I/O. Rejects when a durable write fails (rolling back the claim), so Feishu redelivers.
   *
   * `completion` is Phase 2: Feishu replies / progress card, context lookup and Bot dispatch.
   */
  async acceptIncomingMessage(msg: LarkIncomingMessage): Promise<{ completion: Promise<IncomingResult> }> {
    await this.store.load()
    const currentNow = this.now()

    const settings = this.getSettings()
    const groups = parseAllowedGroups(settings.allowedChatIds)
    // Per-group routing: an allowlisted group with its own webhook sends default-Bot traffic there.
    const { defaultRoute, routes } = this.routesFor(settings, msg.chatType === 'group' ? msg.chatId : undefined, groups)
    const transport = this.getTransport()
    const conn = this.getConnectionSnapshot()
    const done = (result: IncomingResult) => ({ completion: Promise.resolve(result) })
    // A thread the Bot opened in this group (thread stickiness / thread conversation_key).
    const thread = msg.chatType === 'group' && msg.threadId ? this.liveThread(msg.chatId, msg.threadId, settings) : undefined

    // Guard evaluation, persistent message_id dedupe and owner-state writes run as ONE serialized
    // step, so concurrent `/pair` attempts never share a stale attempt counter.
    const gate = await this.serializeGuard(async () => {
      const ownerState = this.store.getOwnerState()
      const decision = evaluateIncomingMessage(msg, {
        ownerState,
        allowedChatIds: groups.map((g) => g.chatId),
        defaultRoute,
        routes,
        botOpenId: conn.botOpenId,
        appId: settings.appId,
        allowGroupPrefixWithoutMention: settings.allowGroupPrefixWithoutMention,
        stickyThread: thread ? { targetBot: thread.targetBot } : undefined,
        now: currentNow
      })
      // Ignored messages (e.g. ordinary group chatter delivered via `im:message.group_msg`)
      // are dropped before touching storage.
      if (decision.action === 'ignore') return { decision, ownerState, claimed: false }
      if (this.store.hasMessageId(msg.messageId) || this.store.hasRequestForMessage(msg.messageId)) {
        return { decision, ownerState, claimed: false }
      }
      if (decision.action === 'dispatch') {
        // ONE durable acceptance decision: the request record itself (it carries `message_id`
        // and is part of the duplicate check above). It commits before this guard step ends, so
        // a concurrent redelivery waits for it instead of being ACKed as a duplicate, and a
        // failed write leaves no claim behind. No intermediate claim can be orphaned by a crash.
        const accepted = this.buildRequestRecord(msg, decision, settings, ownerState, currentNow, thread)
        this.preparingRequestIds.add(accepted.record.requestId)
        try {
          await this.store.saveRequest(accepted.record)
        } catch (err) {
          this.preparingRequestIds.delete(accepted.record.requestId)
          throw err
        }
        // Long-lived dedupe index (outlives request-history pruning). Best-effort: the committed
        // record already deduplicates redeliveries.
        await this.store.claimMessageId(msg.messageId, currentNow).catch((err) => {
          this.log(`dedupe index write failed for message_id=${msg.messageId} (request record dedupes): ${errText(err)}`)
        })
        return { decision, ownerState, claimed: true, accepted }
      }
      // Claim first, owner state second: if the owner write fails the claim is rolled back, so
      // the redelivered event applies the transition (e.g. a failed /pair attempt) exactly once.
      const claimed = await this.store.claimMessageId(msg.messageId, currentNow)
      if (claimed && (decision.action === 'pair_success' || decision.action === 'reply_only') && decision.nextOwnerState) {
        try {
          await this.store.saveOwnerState(decision.nextOwnerState)
        } catch (err) {
          await this.releaseClaim(msg.messageId)
          throw err
        }
      }
      return { decision, ownerState, claimed }
    })
    const { decision, ownerState } = gate

    const mentionsBot = msg.chatType === 'group' && messageMentionsBot(msg, conn.botOpenId)
    if (msg.chatType === 'group' && !mentionsBot && conn.botOpenId && groups.some((g) => g.chatId === msg.chatId)) {
      // An allowlisted group message without @bot only arrives with `im:message.group_msg`
      // (memory only: ordinary chatter never touches storage).
      this.signals.groupMsgSeenAt = currentNow
    }

    if (decision.action === 'ignore') {
      if (decision.reason === 'group_not_allowed' && mentionsBot) {
        // Group discovery: remember (panel only, never logged) a group that @-mentioned the bot so
        // the Owner can allowlist it without hunting for its chat_id. Still silent in Feishu.
        return {
          completion: this.recordDiscoveredGroup(msg, ownerState).then(
            () => ({ handled: false, reason: decision.reason }),
            (err) => {
              this.log(`group discovery write failed: ${errText(err)}`)
              return { handled: false, reason: decision.reason }
            }
          )
        }
      }
      return done({ handled: false, reason: decision.reason })
    }
    if (!gate.claimed) {
      this.log(`deduped duplicate Feishu message_id=${msg.messageId}`)
      return done({ handled: false, reason: 'duplicate_message' })
    }

    if (decision.action === 'pair_success') {
      this.emitSnapshot()
      return {
        completion: (async (): Promise<IncomingResult> => {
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
              ? `首次私聊账号与一键创建者一致，已绑定 Owner: ${maskFeishuId(msg.senderOpenId)}`
              : `已绑定 Owner: ${maskFeishuId(msg.senderOpenId)}`
          )
          return { handled: true, reason: 'pair_success' }
        })()
      }
    }

    if (decision.action === 'reply_only') {
      this.emitSnapshot()
      return {
        completion: (async (): Promise<IncomingResult> => {
          const replyUuid = `guard-${msg.messageId}`.slice(0, 50)
          const privateTarget = this.ownerDmTargetFor(msg, settings, ownerState)
          if (transport && privateTarget) {
            // Owner hints (e.g. empty prompt) stay private in owner-dm mode as well.
            const card = buildNoticeCard(decision.replyText, { chatId: msg.chatId, domain: settings.domain })
            await this.sendOwnerDmCard(transport, privateTarget, card, replyUuid).catch((err) => {
              this.log(`owner DM notice failed: ${errText(err)}`)
            })
          } else if (msg.chatType === 'group' && settings.groupReplyMode === 'owner-dm') {
            // Private mode never replies in the group: rejections without a private Owner target
            // (non-owner @bot, unpaired bridge, ...) are dropped silently.
            this.log(`owner-dm mode: suppressed group reply (${decision.reason}) for message_id=${msg.messageId}`)
          } else if (transport) {
            await transport.replyText({
              messageId: msg.messageId,
              text: decision.replyText,
              replyInThread: false,
              uuid: replyUuid
            })
          }
          return { handled: true, reason: decision.reason }
        })()
      }
    }

    // Authorized request: its record was durably accepted inside the guard step above.
    const { record, conv, timeoutMs } = gate.accepted!
    const { requestId, targetBot } = record
    const existingBinding = this.store.getBinding(conv.conversationKey)
    await this.store
      .upsertBinding({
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
      .catch((err) => this.log(`binding update failed for ${requestId}: ${errText(err)}`))
    this.emitSnapshot()

    if (record.threadKey) {
      await this.store
        .updateThread(record.threadKey, (t) => ({ ...t, updatedAt: Math.max(t.updatedAt, currentNow) }))
        .catch((err) => this.log(`thread recency update failed for ${requestId}: ${errText(err)}`))
    }

    const completion = this.prepareAndDispatch({ msg, plan: decision, record, transport, timeoutMs, currentNow }).finally(
      () => this.preparingRequestIds.delete(requestId)
    )
    return { completion }
  }

  /** Default route + `/<BotName>` routes, with the group's own webhook applied to the default Bot. */
  private routesFor(
    settings: BridgeSettings,
    groupChatId: string | undefined,
    groups: AllowedGroupEntry[] = parseAllowedGroups(settings.allowedChatIds)
  ): { defaultRoute: BotRouteEntry; routes: BotRouteEntry[] } {
    const base = resolveBotRoutes({
      targetBot: settings.targetBot,
      webhookUrl: settings.webhookUrl,
      botRoutes: settings.botRoutes
    })
    const groupWebhook = groupChatId ? groups.find((g) => g.chatId === groupChatId)?.webhookUrl : undefined
    return routesForChat(base, groupWebhook)
  }

  /** Thread binding of a group thread opened by the Bot under the currently configured app. */
  private liveThread(chatId: string, threadId: string, settings: BridgeSettings): ThreadBinding | undefined {
    const thread = this.store.findThread(chatId, threadId)
    if (!thread) return undefined
    const appScope = buildAppScope(settings.domain, settings.appId)
    return thread.tenantAppScope === appScope || thread.tenantAppScope.startsWith(`${appScope}|`) ? thread : undefined
  }

  /** Records a non-allowlisted group that @-mentioned the bot (bounded, rate-limited). */
  private async recordDiscoveredGroup(msg: LarkIncomingMessage, ownerState: OwnerPairingState): Promise<void> {
    const now = this.now()
    const existing = this.store.listDiscoveredGroups().find((g) => g.chatId === msg.chatId)
    if (existing && existing.name && now - existing.lastSeenAt < DISCOVERY_MIN_INTERVAL_MS) return
    const name = existing?.name ?? (await this.lookupChatName(msg.chatId))
    const ownerMentioned = Boolean(ownerState.ownerOpenId) && msg.senderOpenId === ownerState.ownerOpenId
    await this.store.upsertDiscoveredGroup(msg.chatId, (cur) => ({
      chatId: msg.chatId,
      name: name || cur?.name,
      firstSeenAt: cur?.firstSeenAt ?? now,
      lastSeenAt: now,
      mentions: (cur?.mentions ?? 0) + 1,
      ownerMentioned
    }))
    this.log('bot was @-mentioned in a group that is not allowlisted; listed it in the panel')
    this.emitSnapshot()
  }

  /** Removes a group from the discovery list (after it was allowlisted, or dismissed in the panel). */
  async dismissDiscoveredGroup(chatId: string): Promise<boolean> {
    await this.store.load()
    const removed = await this.store.removeDiscoveredGroup(chatId)
    if (removed) this.emitSnapshot()
    return removed
  }

  /**
   * Group display name: cached for `CHAT_NAME_TTL_MS`, read from Feishu otherwise (needs
   * `im:chat:readonly`). Failures back off and fall back to the cached name or `''`.
   */
  private async lookupChatName(chatId: string): Promise<string> {
    const now = this.now()
    const cached = this.store.getChatName(chatId)
    if (cached && now - cached.fetchedAt < CHAT_NAME_TTL_MS) return cached.name
    const failedAt = this.chatNameFailures.get(chatId)
    if (failedAt !== undefined && now - failedAt < CHAT_NAME_RETRY_MS) return cached?.name ?? ''
    const transport = this.getTransport()
    if (!transport?.getChatName) return cached?.name ?? ''
    try {
      const name = (await transport.getChatName(chatId, AbortSignal.timeout(CHAT_NAME_TIMEOUT_MS))) ?? ''
      this.signals.chatNameReadAt = now
      this.chatNameFailures.delete(chatId)
      await this.store.saveChatName({ chatId, name, fetchedAt: now }).catch((err) => {
        this.log(`group name cache write failed: ${errText(err)}`)
      })
      return name
    } catch (err) {
      this.signals.chatNameErrorAt = now
      this.chatNameFailures.set(chatId, now)
      this.log(`group name lookup failed (needs im:chat:readonly): ${redactId(errText(err), chatId)}`)
      return cached?.name ?? ''
    }
  }

  /** Reads missing / stale names of allowlisted groups for the panel (sequential, best-effort). */
  async refreshAllowedGroupNames(): Promise<void> {
    await this.store.load()
    if (!this.getTransport()?.getChatName) return
    const names = () =>
      JSON.stringify(
        parseAllowedGroups(this.getSettings().allowedChatIds).map((g) => this.store.getChatName(g.chatId)?.name ?? '')
      )
    const before = names()
    for (const group of parseAllowedGroups(this.getSettings().allowedChatIds).slice(0, 50)) {
      await this.lookupChatName(group.chatId)
    }
    if (names() !== before) this.emitSnapshot()
  }

  /** Builds the initial `received` record (opaque request_id) for an authorized request. */
  private buildRequestRecord(
    msg: LarkIncomingMessage,
    decision: DispatchDecision,
    settings: BridgeSettings,
    ownerState: OwnerPairingState,
    currentNow: number,
    thread?: ThreadBinding
  ): { record: BridgeRequestRecord; conv: ReturnType<typeof buildConversationKey>; timeoutMs: number } {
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
    // Inside a thread the Bot opened, its own messages keep the thread's conversation_key (the same
    // `thread:<id>` digest; taken from the binding so it never drifts).
    const threadKey =
      thread && thread.targetBot.toLowerCase() === targetBot.toLowerCase() ? thread.conversationKey : undefined
    if (threadKey) conv.conversationKey = threadKey
    const ownerDm = this.ownerDmTargetFor(msg, settings, ownerState)
    const record: BridgeRequestRecord = {
      requestId: `req_${randomUUID()}`,
      messageId: msg.messageId,
      chatId: msg.chatId,
      chatType: msg.chatType,
      rootId: msg.rootId,
      parentId: msg.parentId,
      threadId: msg.threadId,
      conversationKey: conv.conversationKey,
      senderOpenId: msg.senderOpenId,
      // Only the paired Owner can reach dispatch; real Feishu events carry no display name, and
      // the raw open_id must never reach the Bot payload.
      senderName: msg.senderName?.trim() || 'Owner',
      rawText: msg.text,
      promptText: decision.promptText,
      targetBot,
      status: 'received',
      // Group requests in `owner-dm` mode are answered privately in the Owner DM.
      ownerDm,
      // In-place group requests are acknowledged with a reaction only: the Bot picks inline / thread.
      ackOnly: msg.chatType === 'group' && !ownerDm ? true : undefined,
      threadKey,
      threadBound: threadKey ? true : undefined,
      progressHistory: [],
      createdAt: currentNow,
      updatedAt: currentNow,
      // Provisional (crash recovery only) until dispatch resets it to `dispatchedAt + timeoutMs`.
      // While this process prepares the request it is in `preparingRequestIds` and cannot time out.
      deadlineAt: currentNow + CONTEXT_LIMITS.timeoutMs + timeoutMs
    }
    return { record, conv, timeoutMs }
  }

  /**
   * Phase 2 of an accepted request: Feishu acknowledgement, context lookup, Bot dispatch.
   * `msg` is the Feishu message that triggered it; card button requests have none (no reaction,
   * no quoted context).
   */
  private async prepareAndDispatch(input: {
    msg?: LarkIncomingMessage
    plan: DispatchPlan
    record: BridgeRequestRecord
    transport: LarkTransport | null
    timeoutMs: number
    currentNow: number
  }): Promise<IncomingResult> {
    const { msg, plan, record, transport, timeoutMs, currentNow } = input
    const { requestId, targetBot, ownerDm } = record

    // Feishu acknowledgement. DM: OnIt reaction + progress card replied to the message. In-place
    // group: OnIt reaction only; the Bot chooses inline or thread when it answers. Owner-DM: progress
    // card in the Owner's private chat only, with no reaction, so the group sees nothing. Runs in
    // the request queue and only while the request is unsettled, so no "received" card can follow
    // a terminal card.
    let promptForBot = plan.promptText
    if (transport && msg) {
      await this.withRequestLock(requestId, async () => {
        if (this.isSettled(requestId)) return
        try {
          if (ownerDm) {
            const card = this.buildCard(record, { stage: 'received' })
            const sent = await this.sendOwnerDmCard(transport, ownerDm, card, requestId)
            await this.store.updateRequest(requestId, (cur) => ({
              ...cur,
              progressMessageId: sent.messageId || cur.progressMessageId,
              updatedAt: this.now()
            }))
          } else if (record.ackOnly) {
            const reactionId = await transport.addReaction(msg.messageId, 'OnIt')
            if (reactionId) {
              await this.store.updateRequest(requestId, (cur) => ({ ...cur, reactionId, updatedAt: this.now() }))
            }
          } else {
            const card = this.buildCard(record, { stage: 'received' })
            const reactionId = await transport.addReaction(msg.messageId, 'OnIt')
            const reply = await transport.replyCard({
              messageId: msg.messageId,
              card,
              replyInThread: Boolean(msg.threadId || msg.rootId),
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
          this.log(`failed sending initial Feishu acknowledgement for ${requestId}: ${errText(err)}`)
        }
      })

      // Best-effort quoted-parent / merge_forward context (bounded; never blocks dispatch).
      const context = await buildMessageContext({
        transport,
        msg,
        ownerOpenId: this.store.getOwnerState().ownerOpenId,
        log: this.log
      })
      promptForBot = composePromptWithContext(plan.promptText, context, msg.messageType === 'merge_forward')
    }

    const chatName = record.chatType === 'p2p' ? DM_CHAT_NAME : await this.lookupChatName(record.chatId)

    // Never wake the Bot for a request that was settled meanwhile. Checked in the request queue,
    // so a terminal transition queued before this point has fully committed.
    if (await this.withRequestLock(requestId, async () => this.isSettled(requestId))) {
      return { handled: true, reason: 'already_settled', requestId }
    }

    const thread = record.threadKey ? this.store.getThread(record.threadKey) : undefined
    const payload: BotDispatchPayload = {
      request_id: requestId,
      conversation_key: record.conversationKey,
      chat_type: record.chatType,
      chat_name: chatName,
      message_id: record.messageId,
      thread_id: record.threadId ?? thread?.threadId,
      sender_name: record.senderName || 'Owner',
      target_bot: targetBot,
      text: promptForBot,
      received_at: new Date(currentNow).toISOString(),
      source: record.cardAction ? 'card_action' : 'message'
    }
    if (thread && record.threadBound) {
      payload.thread_bound = true
      payload.thread_link = buildThreadAppLink(this.getSettings().domain, thread.chatId, thread.threadId)
    }
    if (record.cardAction) {
      payload.action = record.cardAction.action
      if (record.cardAction.questionId) payload.question_id = record.cardAction.questionId
      if (record.cardAction.optionLabels) payload.option_labels = record.cardAction.optionLabels
    }

    // Dispatch to Orca Bot webhook with opaque request_id and resolved route URL.
    const dispatchRes = await this.getDispatcher().dispatch(payload, { webhookUrl: plan.webhookUrl })
    if (chatName && chatName !== record.chatName) {
      await this.store.updateRequest(requestId, (cur) => ({ ...cur, chatName })).catch(() => undefined)
    }

    if (!dispatchRes.accepted) {
      await this.transitionTerminal(requestId, 'failed', () => ({
        errorMessage: dispatchRes.error ?? 'Dispatch to Orca Bot failed'
      }))
      return { handled: true, reason: 'dispatch_failed', requestId }
    }

    // The Bot's response window starts when it has the request, not when the event arrived
    // (context lookups and webhook retries must not eat into it). A callback that already
    // settled the request during `dispatch()` is never regressed back to `dispatched`.
    const dispatchedAt = this.now()
    await this.withRequestLock(requestId, async () => {
      const current = this.store.getRequest(requestId)
      if (!current || current.outcome || current.status === 'posted') return
      // An early progress callback may already have moved it to `dispatched` and patched its
      // card: still start the response window, but keep that newer progress card.
      const wasReceived = current.status === 'received'
      const updated = await this.store.updateRequest(requestId, (cur) => ({
        ...cur,
        status: 'dispatched',
        dispatchedAt,
        deadlineAt: dispatchedAt + timeoutMs,
        updatedAt: dispatchedAt
      }))
      this.scheduleTimeout(requestId, timeoutMs)
      // Dispatch is committed and its response timer armed: preparation is over. Releasing the
      // guard before the cosmetic PATCH below means a timer firing meanwhile queues behind this
      // lock and settles the request, instead of being swallowed as "still preparing".
      this.preparingRequestIds.delete(requestId)
      if (wasReceived && updated?.progressMessageId && transport) {
        const workingCard = this.buildCard(updated, {
          stage: 'processing',
          progressHistory: [{ at: dispatchedAt, stage: '已派发', text: `已唤醒 ${targetBot}，等待执行进展…` }]
        })
        await transport.patchCard(updated.progressMessageId, workingCard).catch((err) => {
          this.log(`patch processing card failed for ${requestId}: ${errText(err)}`)
        })
      }
    })

    this.emitSnapshot()
    return { handled: true, reason: 'dispatched', requestId }
  }

  private isSettled(requestId: string): boolean {
    const current = this.store.getRequest(requestId)
    return !current || Boolean(current.outcome) || current.status === 'posted'
  }

  private async releaseClaim(messageId: string): Promise<void> {
    await this.store.releaseMessageId(messageId).catch((err) => {
      this.log(`dedupe claim rollback failed for message_id=${messageId}: ${errText(err)}`)
    })
  }

  /** Receives interim progress callback from Bot MCP scoped strictly by `requestId`. */
  async handleBotProgress(input: {
    requestId: string
    text: string
    stage?: string
  }): Promise<CallbackOutcome> {
    await this.store.load()
    const result = await this.withRequestLock(input.requestId, async (): Promise<CallbackOutcome> => {
      const existing = this.store.getRequest(input.requestId)
      if (!existing || existing.kind === 'notify') {
        return { ok: false, code: 'not_found', message: `Unknown request_id: ${input.requestId}` }
      }
      if (existing.status === 'posted' || existing.outcome) return alreadySettled(existing)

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
          this.log(`patch progress card failed for ${updated.requestId}: ${errText(err)}`)
        })
      } else if (updated && transport && updated.ackOnly && updated.chatType === 'group' && (updated.threadKey || updated.threadId)) {
        // Group request with a thread: progress goes to one card in that thread (patched later).
        // Before a thread exists nothing is posted in the group; the progress stays in the panel.
        const card = this.buildCard(updated, { stage: 'processing', progressHistory: updated.progressHistory })
        try {
          const reply = await transport.replyCard({
            messageId: this.threadAnchorFor(updated),
            card,
            replyInThread: true,
            strictThread: true,
            uuid: `${updated.requestId}-progress`.slice(0, 50)
          })
          await this.store.updateRequest(updated.requestId, (cur) => ({
            ...cur,
            progressMessageId: reply.messageId || cur.progressMessageId,
            repliedInThread: true,
            updatedAt: this.now()
          }))
        } catch (err) {
          this.log(`posting progress into the thread failed for ${updated.requestId}: ${errText(err)}`)
        }
      }
      return { ok: true }
    })
    if (result.ok) this.emitSnapshot()
    return result
  }

  /**
   * Receives final answer callback from Bot MCP scoped strictly by `requestId`. For in-place group
   * requests `replyMode` picks an inline reply in the group or an answer inside a thread.
   */
  async handleBotComplete(input: { requestId: string; answer: string; replyMode?: ReplyMode }): Promise<CallbackOutcome> {
    await this.store.load()
    return this.transitionTerminal(input.requestId, 'completed', (existing) => ({
      finalAnswer: input.answer,
      replyMode: existing.ackOnly && existing.chatType === 'group' ? input.replyMode : undefined
    }))
  }

  /** Receives explicit failure callback from Bot MCP scoped strictly by `requestId`. */
  async handleBotFail(input: { requestId: string; error: string }): Promise<CallbackOutcome> {
    await this.store.load()
    return this.transitionTerminal(input.requestId, 'failed', () => ({ errorMessage: input.error }))
  }

  /** Marks an overdue in-flight request as timed out and updates its Feishu card. */
  async handleTimeout(requestId: string): Promise<boolean> {
    await this.store.load()
    // Live preparation is bounded by its own deadlines; its response window starts at dispatch.
    if (this.preparingRequestIds.has(requestId)) return false
    const res = await this.transitionTerminal(requestId, 'timeout', (existing) => ({
      errorMessage: `等待 ${existing.targetBot} 回调超过 ${this.getSettings().requestTimeoutSec} 秒（request_id: ${requestId}）。请检查 Orca 中该轮运行状态后重试；若 Bot 稍后回传结果，将以新消息送达。`
    }))
    return res.ok || res.code === 'delivery_failed'
  }

  /**
   * Re-attempts Feishu delivery of terminal results that could not be posted earlier (transport
   * offline, e.g. a timeout recovered during startup before connecting, or every send failed).
   */
  async flushPendingDeliveries(): Promise<string[]> {
    await this.store.load()
    const delivered: string[] = []
    for (const req of this.store.listAllRequests()) {
      if (!req.outcome || req.status === 'posted') continue
      const res = await this.withRequestLock(req.requestId, async () => {
        const current = this.store.getRequest(req.requestId)
        if (!current?.outcome || current.status === 'posted') return null
        return this.deliverTerminal(current)
      })
      if (res?.ok) delivered.push(req.requestId)
    }
    if (delivered.length > 0) this.emitSnapshot()
    return delivered
  }

  /**
   * Proactive Bot -> Feishu push bound only to the opaque `conversation_key` (no request_id), usable
   * after complete, timeout, or restart. The persisted binding (storage:own) resolves the chat; the
   * notify guard re-checks the Owner DM / group allowlist at send time. Logs never include chat_id.
   */
  async handleBotNotify(input: { conversationKey: string; text: string }): Promise<CallbackOutcome> {
    await this.store.load()
    const target = this.resolveSendTarget(input.conversationKey)
    const binding = target?.binding
    if (!target || !binding) {
      return {
        ok: false,
        code: 'not_found',
        message:
          'Unknown conversation_key: no Feishu conversation is bound to it. Use the conversation_key from a Feishu webhook payload.'
      }
    }
    // Group conversations are always notified in their original group thread, regardless of
    // groupReplyMode (owner-dm only governs request cards and late results).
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
    const card = buildNotifyCard({ botName: binding.targetBot, notifyId, text: input.text })
    let reply: LarkReplyResult | undefined
    let errorMessage: string | undefined
    try {
      reply = await this.postNewMessage(transport, this.newMessageTarget(target), card, notifyId)
    } catch (err) {
      errorMessage = errText(err)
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
      rawText: '',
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
    }).catch(() => {
      this.log(`notify ${notifyId} history write failed`)
    })
    if (!errorMessage) {
      // Keep actively-notified conversations from aging out of the binding LRU.
      await this.store.touchBinding(binding.conversationKey, at).catch(() => {
        this.log(`notify ${notifyId} binding recency write failed`)
      })
      if (target.thread) {
        await this.store
          .updateThread(target.thread.conversationKey, (t) => ({ ...t, updatedAt: Math.max(t.updatedAt, at) }))
          .catch(() => this.log(`notify ${notifyId} thread recency write failed`))
      }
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

  /**
   * Resolves a conversation_key for sending: its conversation binding, plus the thread binding when
   * the Bot opened that thread (a thread survives conversation-binding eviction on its own).
   */
  private resolveSendTarget(conversationKey: string): SendTarget | undefined {
    const thread = this.store.getThread(conversationKey)
    const binding = this.store.getBinding(conversationKey)
    if (binding) return { binding, thread }
    if (!thread) return undefined
    return {
      thread,
      binding: {
        conversationKey,
        tenantAppScope: thread.tenantAppScope,
        chatId: thread.chatId,
        chatType: 'group',
        threadOrRootId: `thread:${thread.threadId}`,
        targetBot: thread.targetBot,
        lastRequestId: thread.openedByRequestId ?? '',
        lastMessageId: thread.anchorMessageId,
        createdAt: thread.createdAt,
        updatedAt: thread.updatedAt
      }
    }
  }

  /** DM: plain message; bound thread: strictly inside it; other group conversations: under the last message. */
  private newMessageTarget(target: SendTarget): NewMessageTarget {
    if (target.thread) {
      return {
        chatId: target.thread.chatId,
        anchorMessageId: target.thread.anchorMessageId,
        replyInThread: true,
        strictThread: true
      }
    }
    const threaded = !target.binding.threadOrRootId.startsWith('dm:')
    return {
      chatId: target.binding.chatId,
      anchorMessageId: threaded ? target.binding.lastMessageId : undefined,
      replyInThread: threaded
    }
  }

  /**
   * `lark_bridge_open_thread`: opens a Feishu thread under a group request's original message
   * (`reply_in_thread`, no quoted-reply fallback), posts the item card (when given, so it is the
   * first message) and the intro, and binds the thread to the request's Bot. Idempotent per request.
   */
  async handleBotOpenThread(input: {
    requestId: string
    introMarkdown: string
    itemCard?: unknown
  }): Promise<CallbackOutcome> {
    await this.store.load()
    let spec: ItemCardSpec | undefined
    if (input.itemCard !== undefined) {
      const parsed = normalizeItemCardSpec(input.itemCard)
      if (!parsed.ok) return { ok: false, code: 'invalid_params', message: `item_card: ${parsed.error}` }
      spec = parsed.value
    }
    return this.withRequestLock(input.requestId, async (): Promise<CallbackOutcome> => {
      const rec = this.store.getRequest(input.requestId)
      if (!rec || rec.kind === 'notify') {
        return { ok: false, code: 'not_found', message: `Unknown request_id: ${input.requestId}` }
      }
      if (rec.chatType !== 'group') {
        return {
          ok: false,
          code: 'invalid_params',
          message: 'lark_bridge_open_thread only works for group requests; answer DMs with lark_bridge_complete.'
        }
      }
      if (rec.ownerDm) {
        return {
          ok: false,
          code: 'forbidden',
          message:
            'This group request is answered privately in the Owner DM (groupReplyMode = owner-dm), so no thread is opened in the group.'
        }
      }
      const settings = this.getSettings()
      const tenantAppScope =
        this.store.getBinding(rec.conversationKey)?.tenantAppScope ?? buildAppScope(settings.domain, settings.appId)
      const decision = this.evaluateNotifyTarget({ chatId: rec.chatId, chatType: 'group', tenantAppScope })
      if (!decision.allowed) {
        this.log(`open thread rejected (${decision.reason}) for ${rec.requestId}`)
        return { ok: false, code: 'forbidden', message: decision.message }
      }
      const existing = rec.threadKey ? this.store.getThread(rec.threadKey) : undefined
      if (existing) {
        return { ok: true, already_open: true, reply_mode: 'thread', ...this.threadInfo(existing) }
      }
      const transport = this.getTransport()
      if (!transport) {
        return {
          ok: false,
          code: 'unavailable',
          message: 'Feishu transport is not connected; reconnect the Lark Bot bridge in Orca and retry.'
        }
      }

      let threadId = rec.threadId
      let firstMessageId: string | undefined
      let itemCardMessageId: string | undefined
      try {
        if (spec) {
          const reply = await transport.replyCard({
            messageId: rec.messageId,
            card: buildItemCard({ spec, botName: rec.targetBot }),
            replyInThread: true,
            strictThread: true,
            uuid: `${rec.requestId}-item`.slice(0, 50)
          })
          itemCardMessageId = reply.messageId
          firstMessageId = reply.messageId
          threadId = threadId ?? reply.threadId
        }
        const intro = await transport.replyCard({
          messageId: rec.messageId,
          card: buildNotifyCard({ botName: rec.targetBot, notifyId: rec.requestId, text: input.introMarkdown, compact: true }),
          replyInThread: true,
          strictThread: true,
          uuid: `${rec.requestId}-intro`.slice(0, 50)
        })
        firstMessageId = firstMessageId ?? intro.messageId
        threadId = threadId ?? intro.threadId
      } catch (err) {
        this.log(`opening a thread failed for ${rec.requestId}: ${errText(err)}`)
        return {
          ok: false,
          code: 'delivery_failed',
          message: `Feishu could not open a thread under the original message: ${errText(err)}. Answer inline with lark_bridge_complete(request_id, answer, "inline") instead.`
        }
      }
      if (!threadId) {
        return {
          ok: false,
          code: 'delivery_failed',
          message: 'Feishu posted the reply but reported no thread id, so the thread could not be bound.',
          message_id: firstMessageId
        }
      }
      const now = this.now()
      const thread = await this.bindThread(rec, threadId, {
        itemCard: spec && itemCardMessageId ? { messageId: itemCardMessageId, spec, updatedAt: now } : undefined
      })
      this.emitSnapshot()
      return {
        ok: true,
        reply_mode: 'thread',
        ...this.threadInfo(thread),
        message_id: firstMessageId,
        item_card_message_id: itemCardMessageId
      }
    })
  }

  /**
   * `lark_bridge_item_card`: posts the item card into a bound thread on the first call and patches
   * that same message afterwards (a recalled card is re-posted). Clears a pending button note.
   */
  async handleBotItemCard(input: { conversationKey: string; card: unknown }): Promise<CallbackOutcome> {
    await this.store.load()
    const parsed = normalizeItemCardSpec(input.card)
    if (!parsed.ok) return { ok: false, code: 'invalid_params', message: parsed.error }
    const spec = parsed.value
    const key = input.conversationKey
    if (!this.store.getThread(key)) {
      return {
        ok: false,
        code: 'not_found',
        message:
          'No thread opened with lark_bridge_open_thread is bound to this conversation_key; item cards live in such threads.'
      }
    }
    return this.withRequestLock(`thread:${key}`, async (): Promise<CallbackOutcome> => {
      const thread = this.store.getThread(key)
      if (!thread) return { ok: false, code: 'not_found', message: 'The thread binding no longer exists.' }
      const decision = this.evaluateNotifyTarget({ chatId: thread.chatId, chatType: 'group', tenantAppScope: thread.tenantAppScope })
      if (!decision.allowed) {
        this.log(`item card rejected (${decision.reason}) for ${thread.targetBot} thread`)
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
      const card = buildItemCard({ spec, botName: thread.targetBot })
      let messageId = thread.itemCard?.messageId
      let created = false
      if (messageId) {
        try {
          await transport.patchCard(messageId, card)
        } catch (err) {
          this.log(`item card patch failed, posting a new one: ${errText(err)}`)
          messageId = undefined
        }
      }
      if (!messageId) {
        try {
          const reply = await transport.replyCard({
            messageId: thread.anchorMessageId,
            card,
            replyInThread: true,
            strictThread: true,
            uuid: `item-${randomUUID()}`.slice(0, 50)
          })
          messageId = reply.messageId
          created = true
        } catch (err) {
          return { ok: false, code: 'delivery_failed', message: `Feishu rejected the item card: ${errText(err)}` }
        }
      }
      const now = this.now()
      await this.store.updateThread(key, (cur) => ({
        ...cur,
        itemCard: { messageId: messageId!, spec, updatedAt: now },
        updatedAt: now
      }))
      this.emitSnapshot()
      return { ok: true, conversation_key: key, message_id: messageId, created }
    })
  }

  /**
   * `lark_bridge_ask`: posts a decision card (one button per option, or checkers + submit when
   * `multi`) into the conversation, and remembers it so exactly one Owner answer is accepted.
   */
  async handleBotAsk(input: { conversationKey: string; args: Record<string, unknown> }): Promise<CallbackOutcome> {
    await this.store.load()
    const parsed = normalizeAskInput(input.args)
    if (!parsed.ok) return { ok: false, code: 'invalid_params', message: parsed.error }
    const target = this.resolveSendTarget(input.conversationKey)
    if (!target) {
      return {
        ok: false,
        code: 'not_found',
        message: 'Unknown conversation_key: no Feishu conversation is bound to it.'
      }
    }
    const decision = this.evaluateNotifyTarget(target.binding)
    if (!decision.allowed) {
      this.log(`ask rejected (${decision.reason}) for ${target.binding.targetBot} ${target.binding.chatType} conversation`)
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
    const now = this.now()
    const record: QuestionRecord = {
      questionId: `q_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
      conversationKey: target.binding.conversationKey,
      tenantAppScope: target.binding.tenantAppScope,
      chatId: target.binding.chatId,
      chatType: target.binding.chatType,
      messageId: '',
      targetBot: target.binding.targetBot,
      question: parsed.value.question,
      options: parsed.value.options,
      recommendedIndex: parsed.value.recommendedIndex,
      multi: parsed.value.multi,
      createdAt: now,
      updatedAt: now
    }
    let sent: LarkReplyResult
    try {
      sent = await this.postNewMessage(
        transport,
        this.newMessageTarget(target),
        buildQuestionCard({ record, botName: record.targetBot }),
        record.questionId
      )
    } catch (err) {
      return { ok: false, code: 'delivery_failed', message: `Feishu rejected the decision card: ${errText(err)}` }
    }
    record.messageId = sent.messageId
    await this.store.saveQuestion(record)
    this.emitSnapshot()
    return { ok: true, question_id: record.questionId, message_id: sent.messageId, conversation_key: record.conversationKey }
  }

  /**
   * One `card.action.trigger` callback. Only the paired Owner's clicks on this plugin's cards count:
   * anyone else gets a short toast and nothing changes. A valid click is persisted first (the
   * question is marked answered / the item card notes the pending action and a request record is
   * written), the response carries the updated card, and the webhook dispatch to the owning Bot
   * continues in `completion` (as if the Owner had replied in that conversation).
   */
  async acceptCardAction(action: LarkCardAction): Promise<{ response: LarkCardActionResponse; completion?: Promise<unknown> }> {
    await this.store.load()
    this.signals.cardActionSeenAt = this.now()
    const ours = action.value[CARD_VALUE_MARK] === 1 || action.name === ASK_SUBMIT_NAME
    if (!ours) return { response: {} }
    const owner = this.store.getOwnerState()
    if (!owner.ownerOpenId || action.operatorOpenId !== owner.ownerOpenId) {
      this.log('card button pressed by someone other than the paired Owner; ignored')
      return { response: toastOnly('warning', '只有本机 Owner 可以操作这张卡片') }
    }
    // Every press is tied to the card message it came from (`context.open_message_id`).
    if (!action.messageId) return { response: toastOnly('error', '这张卡片已失效') }
    if (action.value.kind === 'item') return this.acceptItemAction(action)
    return this.acceptAnswer(action)
  }

  private async acceptAnswer(
    action: LarkCardAction
  ): Promise<{ response: LarkCardActionResponse; completion?: Promise<unknown> }> {
    const byId = typeof action.value.q === 'string' ? this.store.getQuestion(action.value.q) : undefined
    const question = byId ?? (action.messageId ? this.store.findQuestionByMessage(action.messageId) : undefined)
    if (
      !question ||
      question.messageId !== action.messageId ||
      (action.chatId !== undefined && action.chatId !== question.chatId)
    ) {
      return { response: toastOnly('error', '这个问题已失效') }
    }
    return this.withRequestLock(`q:${question.questionId}`, async () => {
      const current = this.store.getQuestion(question.questionId)
      if (!current) return { response: toastOnly('error', '这个问题已失效') }
      const botName = current.targetBot
      if (current.answered) {
        return { response: cardResponse(buildQuestionCard({ record: current, botName }), { type: 'info', content: '这个问题已经回答过了' }) }
      }
      const target = this.resolveSendTarget(current.conversationKey)
      const decision = target ? this.evaluateNotifyTarget(target.binding) : undefined
      if (!target || !decision?.allowed) {
        return { response: toastOnly('error', '这个会话已不能再提交（群已移出白名单、Owner 变更或应用已切换）') }
      }
      let indexes: number[]
      if (current.multi) {
        indexes = selectedIndexesFromForm(action.formValue, current.options.length)
      } else {
        const i = action.value.i
        indexes = typeof i === 'number' && Number.isInteger(i) && i >= 0 && i < current.options.length ? [i] : []
      }
      if (indexes.length === 0) {
        return { response: toastOnly('warning', current.multi ? '请至少勾选一项再提交' : '无法识别这个选项') }
      }
      const labels = indexes.map((i) => current.options[i].label)
      const route = this.routeForBot(target.binding.chatType === 'group' ? target.binding.chatId : undefined, botName)
      if (!route) return { response: toastOnly('error', `${botName} 已不在插件的 Bot 路由里`) }

      const prepared = this.buildCardRequest({
        target,
        botName,
        messageId: current.messageId,
        text: `[按钮] 选择：${labels.join('、')}`,
        cardAction: { action: 'answer', questionId: current.questionId, optionLabels: labels }
      })
      const at = this.now()
      const answered = await this.store.updateQuestion(current.questionId, (cur) => ({
        ...cur,
        answered: { at, indexes, labels, requestId: prepared.record.requestId },
        updatedAt: at
      }))
      if (!answered) return { response: toastOnly('error', '这个问题已失效') }
      try {
        await this.saveCardRequest(prepared.record)
      } catch (err) {
        await this.store.updateQuestion(current.questionId, (cur) => ({ ...cur, answered: undefined })).catch(() => undefined)
        throw err
      }
      this.emitSnapshot()
      const completion = this.dispatchCardRequest(prepared, route).then(async (result) => {
        if (result.reason !== 'dispatch_failed') return result
        // The Bot never got the answer: reopen the question so the Owner can press again.
        const reopened = await this.store
          .updateQuestion(current.questionId, (cur) =>
            cur.answered?.requestId === prepared.record.requestId ? { ...cur, answered: undefined, updatedAt: this.now() } : cur
          )
          .catch(() => null)
        if (reopened && !reopened.answered) {
          await this.getTransport()
            ?.patchCard(reopened.messageId, buildQuestionCard({ record: reopened, botName }))
            .catch((err) => this.log(`re-opening decision card ${reopened.questionId} failed: ${errText(err)}`))
          this.emitSnapshot()
        }
        return result
      })
      return {
        response: cardResponse(buildQuestionCard({ record: answered, botName }), {
          type: 'success',
          content: `已提交给 ${botName}`
        }),
        completion
      }
    })
  }

  private async acceptItemAction(
    action: LarkCardAction
  ): Promise<{ response: LarkCardActionResponse; completion?: Promise<unknown> }> {
    const itemAction = action.value.action
    if (!isItemAction(itemAction)) return { response: toastOnly('error', '无法识别这个按钮') }
    const thread = action.messageId
      ? this.store.listThreads().find((t) => t.itemCard?.messageId === action.messageId)
      : undefined
    if (!thread || (action.chatId !== undefined && action.chatId !== thread.chatId)) {
      return { response: toastOnly('error', '这张事项卡已失效') }
    }
    const key = thread.conversationKey
    // A click only touches local state (answered within Feishu's 3 s window), so it queues behind
    // other clicks only, never behind a slow item-card PATCH (`thread:<key>`); the store's own write
    // queue keeps the pendingAction update atomic against a concurrent card update.
    return this.withRequestLock(`item-click:${key}`, async () => {
      const current = this.store.getThread(key)
      const itemCard = current?.itemCard
      if (!current || !itemCard || itemCard.messageId !== action.messageId) {
        return { response: toastOnly('error', '这张事项卡已失效') }
      }
      const botName = current.targetBot
      const currentCard = () =>
        buildItemCard({ spec: itemCard.spec, botName, pendingAction: itemCard.pendingAction })
      // An outdated card (e.g. pressed 完成 on a card that is already closed) only gets refreshed.
      if (isClosedStatus(itemCard.spec.status) !== (itemAction === 'reopen')) {
        return { response: cardResponse(currentCard(), { type: 'info', content: '事项状态已经变了，卡片已刷新' }) }
      }
      const pending = itemCard.pendingAction
      if (pending?.action === itemAction && pending.requestId) {
        const req = this.store.getRequest(pending.requestId)
        if (req && !req.outcome && req.status !== 'posted') {
          return {
            response: cardResponse(currentCard(), {
              type: 'info',
              content: `上一次「${ITEM_ACTION_LABELS[itemAction]}」还在处理中`
            })
          }
        }
      }
      const target = this.resolveSendTarget(key)
      const decision = target ? this.evaluateNotifyTarget(target.binding) : undefined
      if (!target || !decision?.allowed) {
        return { response: toastOnly('error', '这个话题已不能再提交（群已移出白名单、Owner 变更或应用已切换）') }
      }
      const route = this.routeForBot(current.chatId, botName)
      if (!route) return { response: toastOnly('error', `${botName} 已不在插件的 Bot 路由里`) }

      const prepared = this.buildCardRequest({
        target,
        botName,
        messageId: itemCard.messageId,
        text: `[按钮] ${ITEM_ACTION_LABELS[itemAction]}`,
        cardAction: { action: itemAction }
      })
      const at = this.now()
      const pendingAction = { action: itemAction as ItemAction, at, requestId: prepared.record.requestId }
      await this.store.updateThread(key, (cur) => ({
        ...cur,
        itemCard: cur.itemCard ? { ...cur.itemCard, pendingAction } : cur.itemCard,
        updatedAt: at
      }))
      try {
        await this.saveCardRequest(prepared.record)
      } catch (err) {
        await this.store
          .updateThread(key, (cur) => ({
            ...cur,
            itemCard: cur.itemCard ? { ...cur.itemCard, pendingAction: itemCard.pendingAction } : cur.itemCard
          }))
          .catch(() => undefined)
        throw err
      }
      this.emitSnapshot()
      const completion = this.dispatchCardRequest(prepared, route).then(async (result) => {
        if (result.reason !== 'dispatch_failed') return result
        // The Bot never got the press: drop the pending note so the card reads as before.
        const cleared = await this.store
          .updateThread(key, (cur) =>
            cur.itemCard?.pendingAction?.requestId === prepared.record.requestId
              ? { ...cur, itemCard: { ...cur.itemCard, pendingAction: undefined } }
              : cur
          )
          .catch(() => null)
        if (cleared?.itemCard && !cleared.itemCard.pendingAction) {
          await this.getTransport()
            ?.patchCard(cleared.itemCard.messageId, buildItemCard({ spec: cleared.itemCard.spec, botName }))
            .catch((err) => this.log(`restoring item card after a failed dispatch failed: ${errText(err)}`))
          this.emitSnapshot()
        }
        return result
      })
      return {
        response: cardResponse(buildItemCard({ spec: itemCard.spec, botName, pendingAction }), {
          type: 'success',
          content: `已通知 ${botName}：${ITEM_ACTION_LABELS[itemAction]}`
        }),
        completion
      }
    })
  }

  /** Route of `botName` in a conversation (the group's own webhook applies to the default Bot). */
  private routeForBot(groupChatId: string | undefined, botName: string): BotRouteEntry | undefined {
    const { routes } = this.routesFor(this.getSettings(), groupChatId)
    return findBotRouteByName(routes, botName)
  }

  /** A request record for an Owner button press, in the card's conversation (as if the Owner replied there). */
  private buildCardRequest(input: {
    target: SendTarget
    botName: string
    messageId: string
    text: string
    cardAction: NonNullable<BridgeRequestRecord['cardAction']>
  }): { record: BridgeRequestRecord; timeoutMs: number } {
    const settings = this.getSettings()
    const owner = this.store.getOwnerState()
    const now = this.now()
    const timeoutMs = Math.max(5, settings.requestTimeoutSec) * 1000
    const { binding, thread } = input.target
    const record: BridgeRequestRecord = {
      requestId: `req_${randomUUID()}`,
      messageId: input.messageId,
      chatId: binding.chatId,
      chatType: binding.chatType,
      threadId: thread?.threadId,
      conversationKey: binding.conversationKey,
      senderOpenId: owner.ownerOpenId ?? '',
      senderName: 'Owner',
      rawText: input.text,
      promptText: input.text,
      targetBot: input.botName,
      status: 'received',
      ackOnly: true,
      threadKey: thread?.conversationKey,
      threadBound: thread ? true : undefined,
      cardAction: input.cardAction,
      progressHistory: [],
      createdAt: now,
      updatedAt: now,
      deadlineAt: now + timeoutMs
    }
    return { record, timeoutMs }
  }

  private async saveCardRequest(record: BridgeRequestRecord): Promise<void> {
    this.preparingRequestIds.add(record.requestId)
    try {
      await this.store.saveRequest(record)
    } catch (err) {
      this.preparingRequestIds.delete(record.requestId)
      throw err
    }
  }

  private dispatchCardRequest(
    prepared: { record: BridgeRequestRecord; timeoutMs: number },
    route: BotRouteEntry
  ): Promise<IncomingResult> {
    const { record, timeoutMs } = prepared
    return this.prepareAndDispatch({
      plan: { webhookUrl: route.webhookUrl, promptText: record.promptText },
      record,
      transport: this.getTransport(),
      timeoutMs,
      currentNow: record.createdAt
    }).finally(() => this.preparingRequestIds.delete(record.requestId))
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

  /** Late-result guard for owner-DM requests: same app, and the recorded Owner is still the paired Owner. */
  private evaluateOwnerDmTarget(
    ownerDm: NonNullable<BridgeRequestRecord['ownerDm']>,
    tenantAppScope: string
  ): NotifyTargetDecision {
    const settings = this.getSettings()
    const owner = this.store.getOwnerState()
    const appScope = buildAppScope(settings.domain, settings.appId)
    if (tenantAppScope !== appScope && !tenantAppScope.startsWith(`${appScope}|`)) {
      return {
        allowed: false,
        reason: 'app_changed',
        message: 'This conversation belongs to a previously configured Feishu app and can no longer be messaged.'
      }
    }
    if (!owner.ownerOpenId || owner.ownerOpenId !== ownerDm.openId) {
      return {
        allowed: false,
        reason: 'not_owner_dm',
        message: "The Owner this request replied to privately is no longer paired (re-paired or revoked)."
      }
    }
    return { allowed: true }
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
    if (target.anchorMessageId && target.strictThread) {
      // A bound thread: posting anywhere else (quoted reply, main chat) would leak into the group.
      return transport.replyCard({
        messageId: target.anchorMessageId,
        card,
        replyInThread: true,
        strictThread: true,
        uuid: uuid.slice(0, 50)
      })
    }
    if (target.anchorMessageId) {
      try {
        return await transport.replyCard({
          messageId: target.anchorMessageId,
          card,
          replyInThread: target.replyInThread,
          uuid: uuid.slice(0, 50)
        })
      } catch (err) {
        this.log(`reply for ${uuid} failed, sending as a new chat message instead: ${errText(err)}`)
      }
    }
    const sent = await transport.sendCard({
      target: { receiveIdType: 'chat_id', receiveId: target.chatId },
      card,
      uuid: `${uuid}-msg`.slice(0, 50)
    })
    return { messageId: sent.messageId, repliedInThread: false }
  }

  /**
   * complete/fail that arrives after the request already timed out: instead of dropping it, post the
   * result to the original conversation as a new message (subject to the same notify guard) and tell
   * the Bot it was delivered that way. Delivered once; later callbacks get `already_settled`.
   */
  private async deliverLateResult(
    existing: BridgeRequestRecord,
    outcome: 'completed' | 'failed',
    detail: TerminalDetail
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
    const tenantAppScope =
      this.store.getBinding(existing.conversationKey)?.tenantAppScope ??
      buildAppScope(settings.domain, settings.appId)
    // Owner-DM requests (group trigger in owner-dm mode) must stay private: the late result goes
    // to the Owner's DM, never the source group, and only while that Owner is still paired.
    const decision = existing.ownerDm
      ? this.evaluateOwnerDmTarget(existing.ownerDm, tenantAppScope)
      : this.evaluateNotifyTarget({ chatId: existing.chatId, chatType: existing.chatType, tenantAppScope })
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
      const card = this.buildCard(existing, {
        stage: outcome,
        progressHistory: existing.progressHistory,
        finalAnswer: detail.finalAnswer,
        errorMessage: detail.errorMessage,
        note: '该请求此前已等待超时，以下是 Bot 稍后回传的结果。'
      })
      let reply: LarkReplyResult
      try {
        reply = existing.ownerDm
          ? {
              ...(await this.sendOwnerDmCard(transport, existing.ownerDm, card, `${requestId}-late`.slice(0, 50))),
              repliedInThread: false
            }
          : await this.postNewMessage(
              transport,
              {
                chatId: existing.chatId,
                anchorMessageId: this.replyAnchorFor(existing),
                replyInThread: this.replyInThreadFor({ ...existing, replyMode: detail.replyMode ?? existing.replyMode })
              },
              card,
              `${requestId}-late`
            )
      } catch (err) {
        this.log(`late ${outcome} for ${requestId} could not be posted: ${errText(err)}`)
        return {
          ok: false,
          code: 'delivery_failed',
          message: `Request ${requestId} timed out and posting the late result to Feishu failed: ${errText(err)}`
        }
      }
      // Reactions are cosmetic: a failure must not make the Bot retry an already-posted result.
      // Owner-DM mode stays silent in the source group.
      if (outcome === 'completed' && !existing.ownerDm) {
        await transport.addReaction(existing.messageId, 'DONE').catch((err) => {
          this.log(`late DONE reaction failed for ${requestId}: ${errText(err)}`)
        })
      }

      const at = this.now()
      const posted = await this.store.updateRequest(requestId, (cur) => ({
        ...cur,
        status: 'posted',
        outcome,
        finalAnswer: detail.finalAnswer ?? cur.finalAnswer,
        // The timeout notice no longer describes a completed request.
        errorMessage: outcome === 'completed' ? undefined : detail.errorMessage,
        replyMode: detail.replyMode ?? cur.replyMode,
        deliveredLate: true,
        deliveryError: undefined,
        replyMessageId: reply.messageId || cur.replyMessageId,
        repliedInThread: reply.repliedInThread,
        completedAt: at,
        postedAt: at,
        updatedAt: at
      }))
      const placement = posted ? await this.groupReplyOutcome(posted, reply) : {}
      this.log(`late ${outcome} for ${requestId} delivered as a new Feishu message`)
      this.emitSnapshot()
      return {
        ok: true,
        ...placement,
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
    for (const req of this.store.listAllRequests()) {
      if ((req.status === 'received' || req.status === 'dispatched') && req.deadlineAt <= checkNow) {
        const didTimeout = await this.handleTimeout(req.requestId)
        if (didTimeout) timedOutIds.push(req.requestId)
      }
    }
    return timedOutIds
  }

  /** Runs `fn` after every previously queued mutation of the same request. */
  private withRequestLock<T>(requestId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.requestChains.get(requestId) ?? Promise.resolve()
    const run = prev.then(fn, fn)
    const tail = run.then(
      () => undefined,
      () => undefined
    )
    this.requestChains.set(requestId, tail)
    void tail.then(() => {
      if (this.requestChains.get(requestId) === tail) this.requestChains.delete(requestId)
    })
    return run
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
      source: record.ownerDm ? { chatId: record.chatId, domain: this.getSettings().domain } : undefined,
      // Group answers the Bot placed itself (inline / in a thread) read like ordinary replies.
      compact: record.ackOnly ? true : undefined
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
        this.log(`owner DM send via chat_id failed, retrying via open_id: ${errText(err)}`)
      }
    }
    // Same uuid on purpose: Feishu sends at most one message per uuid, so a chat_id attempt that
    // timed out client-side but was delivered can never produce a duplicate DM card.
    return transport.sendCard({ target: { receiveIdType: 'open_id', receiveId: ownerDm.openId }, card, uuid })
  }

  /**
   * Settles a request exactly once (checked inside its per-request queue, so competing terminal
   * callbacks / timeouts cannot both win) and delivers the terminal card.
   */
  private transitionTerminal(
    requestId: string,
    outcome: 'completed' | 'failed' | 'timeout',
    detail: (existing: BridgeRequestRecord) => TerminalDetail
  ): Promise<CallbackOutcome> {
    return this.withRequestLock(requestId, async (): Promise<CallbackOutcome> => {
      const existing = this.store.getRequest(requestId)
      if (!existing || existing.kind === 'notify') {
        return { ok: false, code: 'not_found', message: `Unknown request_id: ${requestId}` }
      }
      // complete/fail after a timeout: deliver once as a new message instead of dropping it.
      // Runs inside the request queue, so it cannot race a pending timeout-card flush.
      if (existing.outcome === 'timeout' && outcome !== 'timeout' && !existing.deliveredLate) {
        return this.deliverLateResult(existing, outcome, detail(existing))
      }
      if (existing.status === 'posted' || existing.outcome) return alreadySettled(existing)

      const completedAt = this.now()
      const { finalAnswer, errorMessage, replyMode } = detail(existing)
      // Intermediate state persistence: `completed` | `failed` | `timeout` before posting to Feishu.
      const staged = await this.store.updateRequest(requestId, (cur) => ({
        ...cur,
        status: outcome,
        outcome,
        finalAnswer: finalAnswer ?? cur.finalAnswer,
        errorMessage: errorMessage ?? cur.errorMessage,
        replyMode: replyMode ?? cur.replyMode,
        completedAt,
        updatedAt: completedAt
      }))
      if (!staged) {
        return { ok: false, code: 'not_found', message: `Unknown request_id: ${requestId}` }
      }
      // Only once the outcome is durable: a failed write above keeps the timeout armed and the
      // request unsettled (in memory and on disk), so a retried callback can still settle it.
      this.clearTimer(requestId)

      if (outcome === 'timeout' || outcome === 'failed') {
        this.onNotify?.(
          `Lark Bot 请求${outcome === 'timeout' ? '超时' : '失败'}`,
          `${staged.requestId}: ${staged.errorMessage ?? ''}`.slice(0, 140)
        )
      }
      const result = await this.deliverTerminal(staged)
      this.emitSnapshot()
      return result
    })
  }

  /**
   * Posts the terminal card for a settled record (patch the progress card, else a fresh card in
   * the same destination). Only a confirmed patch / send marks the record `posted`; otherwise the
   * outcome stays durable with `deliveryError` and `flushPendingDeliveries` retries later.
   * Must run inside the request's queue.
   */
  private async deliverTerminal(staged: BridgeRequestRecord): Promise<CallbackOutcome> {
    const outcome = staged.outcome!
    const transport = this.getTransport()
    if (!transport) {
      return this.recordDeliveryFailure(staged, 'Feishu transport not connected')
    }

    const card = this.buildCard(staged, {
      stage: outcome,
      progressHistory: staged.progressHistory,
      finalAnswer: staged.finalAnswer,
      errorMessage: staged.errorMessage
    })

    let replyMessageId: string | undefined
    let repliedInThread = staged.repliedInThread
    let newThreadId: string | undefined
    let lastError = ''
    if (staged.progressMessageId) {
      try {
        await transport.patchCard(staged.progressMessageId, card)
        replyMessageId = staged.progressMessageId
      } catch (err) {
        lastError = errText(err)
        this.log(`patch terminal card failed for ${staged.requestId}, sending a new card: ${lastError}`)
      }
    }

    if (!replyMessageId) {
      const terminalUuid = `${staged.requestId}-${outcome}`.slice(0, 50)
      try {
        if (staged.ownerDm) {
          // Never fall back to the group in owner-dm mode: post a fresh card in the Owner DM instead.
          replyMessageId = (await this.sendOwnerDmCard(transport, staged.ownerDm, card, terminalUuid)).messageId
        } else {
          const reply = await transport.replyCard({
            messageId: this.replyAnchorFor(staged),
            card,
            replyInThread: this.replyInThreadFor(staged),
            uuid: terminalUuid
          })
          replyMessageId = reply.messageId
          repliedInThread = reply.repliedInThread
          newThreadId = reply.threadId
        }
      } catch (err) {
        lastError = errText(err)
      }
    }
    if (!replyMessageId) {
      return this.recordDeliveryFailure(staged, lastError || 'Feishu returned no message_id')
    }

    // Swap OnIt -> DONE reaction on completion (in-place mode only; owner-dm stays silent in the group).
    try {
      if (staged.reactionId) {
        await transport.deleteReaction(staged.messageId, staged.reactionId)
      }
      if (outcome === 'completed' && !staged.ownerDm) {
        await transport.addReaction(staged.messageId, 'DONE')
      }
    } catch (err) {
      this.log(`reaction update failed for ${staged.requestId}: ${errText(err)}`)
    }

    const postedAt = this.now()
    await this.store.updateRequest(staged.requestId, (cur) => ({
      ...cur,
      status: 'posted',
      replyMessageId,
      repliedInThread: repliedInThread ?? cur.repliedInThread,
      deliveryError: undefined,
      postedAt,
      updatedAt: postedAt
    }))
    const placement = await this.groupReplyOutcome(staged, { repliedInThread, threadId: newThreadId })
    return { ok: true, ...placement }
  }

  /**
   * Thread placement of an answer without a progress card. Legacy records keep the old rule; for
   * in-place group requests a thread is used when the message is in one, a thread is bound to the
   * request, or the Bot chose `thread` — otherwise the answer is an inline reply in the group.
   */
  private replyInThreadFor(record: BridgeRequestRecord): boolean {
    if (!record.ackOnly) return Boolean(record.threadId || record.rootId || record.chatType === 'group')
    if (record.chatType === 'p2p') return Boolean(record.threadId)
    return Boolean(record.threadId || record.threadKey || record.replyMode === 'thread')
  }

  /** Message a reply is anchored to: the request's message (a bound thread's anchor as fallback). */
  private replyAnchorFor(record: BridgeRequestRecord): string {
    return record.messageId || this.threadAnchorFor(record)
  }

  /** Any message in the request's thread; replying to it with `reply_in_thread` lands in the thread. */
  private threadAnchorFor(record: BridgeRequestRecord): string {
    if (record.threadId || !record.threadKey) return record.messageId
    return this.store.getThread(record.threadKey)?.anchorMessageId ?? record.messageId
  }

  /**
   * After an answer to an in-place group request was posted: report where it landed and, when the
   * Bot chose `thread` and Feishu opened a new thread, bind it (thread conversation_key + link).
   */
  private async groupReplyOutcome(
    record: BridgeRequestRecord,
    reply: { repliedInThread?: boolean; threadId?: string }
  ): Promise<Partial<CallbackOutcome>> {
    if (!record.ackOnly || record.chatType !== 'group' || record.ownerDm) return {}
    const inThread = Boolean(reply.repliedInThread || record.threadKey || record.threadId)
    if (!inThread) return { reply_mode: 'inline' }
    let thread = record.threadKey ? this.store.getThread(record.threadKey) : undefined
    if (!thread && record.replyMode === 'thread') {
      const threadId = record.threadId ?? reply.threadId
      if (threadId) {
        thread = await this.bindThread(record, threadId).catch((err) => {
          this.log(`binding the answer thread failed for ${record.requestId}: ${errText(err)}`)
          return undefined
        })
      }
    }
    return thread ? { reply_mode: 'thread', ...this.threadInfo(thread) } : { reply_mode: 'thread' }
  }

  private threadInfo(thread: ThreadBinding): Pick<CallbackOutcome, 'conversation_key' | 'thread_id' | 'thread_link'> {
    return {
      conversation_key: thread.conversationKey,
      thread_id: thread.threadId,
      thread_link: buildThreadAppLink(this.getSettings().domain, thread.chatId, thread.threadId)
    }
  }

  /**
   * Binds a Feishu thread to `record`'s Bot: thread binding (stickiness, item card) keyed by the
   * `thread:<id>` conversation_key, a conversation binding for notify, and the request's threadKey.
   */
  private async bindThread(
    record: BridgeRequestRecord,
    threadId: string,
    extra: { itemCard?: ThreadBinding['itemCard'] } = {}
  ): Promise<ThreadBinding> {
    const settings = this.getSettings()
    const conv = buildConversationKey({
      domain: settings.domain,
      appId: settings.appId,
      targetBot: record.targetBot,
      chatId: record.chatId,
      chatType: 'group',
      threadId,
      messageId: record.messageId
    })
    const now = this.now()
    const existing = this.store.getThread(conv.conversationKey)
    const thread: ThreadBinding = {
      conversationKey: conv.conversationKey,
      tenantAppScope: conv.tenantAppScope,
      chatId: record.chatId,
      threadId,
      anchorMessageId: existing?.anchorMessageId ?? record.messageId,
      targetBot: existing?.targetBot ?? record.targetBot,
      openedByRequestId: existing?.openedByRequestId ?? record.requestId,
      itemCard: extra.itemCard ?? existing?.itemCard,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now
    }
    await this.store.saveThread(thread)
    const binding = this.store.getBinding(conv.conversationKey)
    await this.store
      .upsertBinding({
        conversationKey: conv.conversationKey,
        tenantAppScope: conv.tenantAppScope,
        chatId: record.chatId,
        chatType: 'group',
        threadOrRootId: conv.threadOrRootId,
        targetBot: thread.targetBot,
        lastRequestId: record.requestId,
        lastMessageId: thread.anchorMessageId,
        createdAt: binding?.createdAt ?? now,
        updatedAt: now
      })
      .catch((err) => this.log(`thread conversation binding failed for ${record.requestId}: ${errText(err)}`))
    await this.store.updateRequest(record.requestId, (cur) => ({
      ...cur,
      threadKey: conv.conversationKey,
      replyMode: 'thread',
      updatedAt: now
    }))
    this.log(`bound a Feishu thread for ${record.requestId} (${thread.targetBot})`)
    return thread
  }

  private async recordDeliveryFailure(staged: BridgeRequestRecord, reason: string): Promise<CallbackOutcome> {
    const message = `结果已记录，但投递到飞书失败（重连后自动重试）：${summarize(reason, 200)}`
    this.log(`terminal delivery failed for ${staged.requestId}: ${reason}`)
    await this.store.updateRequest(staged.requestId, (cur) => ({
      ...cur,
      deliveryError: message,
      updatedAt: this.now()
    }))
    return { ok: false, code: 'delivery_failed', message }
  }
}

function alreadySettled(existing: BridgeRequestRecord): CallbackOutcome {
  return {
    ok: false,
    code: 'already_settled',
    message: `Request ${existing.requestId} is already settled (${existing.outcome ?? existing.status}); send follow-ups with lark_bridge_notify(conversation_key, text).`
  }
}
