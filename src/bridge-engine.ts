import { createHash, randomUUID } from 'node:crypto'
import type { CallbackOutcome } from './bot/callback-server'
import { parseOrcaSessionIdHint, type OrcaSessionClient } from './bot/orca-session-client'
import type { BotDispatcher } from './bot/webhook-dispatcher'
import {
  buildAppScope,
  buildConversationKey,
  evaluateIncomingMessage,
  evaluateNotifyTarget,
  extractBotRouteCommand,
  generatePairingCode,
  parseAllowedChatIds,
  resolveGroupThreadArbitration,
  stripLeadingMentions,
  type NotifyTargetDecision
} from './guard'
import {
  buildNoticeCard,
  buildNotifyCard,
  buildStageCard,
  type BuildProgressCardParams,
  type LiveProgressSummary
} from './lark/cards'
import {
  formatCurrentAttachmentsSection,
  formatReferenceAttachmentsSection,
  MediaCacheManager,
  renderInlineAttachmentMarker,
  type AttachmentDownloadTask,
  type ResolvedAttachment
} from './lark/media-store'
import { extractMessageContentWithAttachments, replaceMentionKeys } from './lark/message-content'
import { buildMessageContext, composePromptWithContext, CONTEXT_LIMITS } from './lark/message-context'
import type { LarkIncomingMessage, LarkReplyResult, LarkTransport } from './lark/types'
import { LiveProgressPoller } from './live-progress-poller'
import { maskWebhookUrl, resolveBotRoutes, summarizeBotRoutes } from './routes'
import { normalizeAnchorKeys, type BridgeStore } from './store'
import {
  DEFAULT_FEISHU_BOT_ID,
  maskFeishuId,
  type AppRegistrationSnapshot,
  type BotRouteEntry,
  type BridgeRequestRecord,
  type BridgeSettings,
  type BridgeSnapshot,
  type ConnectionSnapshot,
  type ConversationBinding,
  type ExemptGroupEntry,
  type FeishuBotRouteMeta,
  type FeishuBotRuntimeSnapshot,
  type FeishuChatType,
  type GroupReplyMode,
  type OwnerMode,
  type OwnerPairingState,
  type RequestSummary,
  type SetupSnapshot
} from './types'

/** Retry delay when persisting a timeout outcome failed. */
const TIMEOUT_RETRY_MS = 30_000
const DEFAULT_SESSION_RESOLVE_DELAYS_MS = [2_000, 5_000] as const
const DEFAULT_FOLLOWUP_POLL_DELAYS_MS = [0, 1_000, 2_000] as const
const DEFAULT_MEDIA_BURST_DEBOUNCE_MS = 1_200
const DEFAULT_MEDIA_BURST_MAX_WAIT_MS = 4_000
const MAX_MEDIA_BURST_MESSAGES = 16

const IDLE_REGISTRATION: AppRegistrationSnapshot = { state: 'idle' }
const UNRESOLVED_SETUP: SetupSnapshot = { pluginDir: null, mcpBridgePath: null, pluginDirSource: 'unresolved' }

export interface BotEngineConfig {
  id: string
  name: string
  enabled: boolean
  appId: string
  domain: string
  hasAppSecret: boolean
  defaultRoute: BotRouteEntry
  routes: BotRouteEntry[]
  extraRoutes: FeishuBotRouteMeta[]
  exemptGroups: ExemptGroupEntry[]
  allowGroupPrefixWithoutMention: boolean
  allowGroupThreadWithoutMention?: boolean
  groupReplyMode: GroupReplyMode
  ownerMode: OwnerMode
  transport: LarkTransport | null
  connection: ConnectionSnapshot
  registration: AppRegistrationSnapshot
  extendedScopesUrl?: string
  groupMsgScopeUrl?: string
}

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
  /** Multi-bot v2 provider: resolves runtime config for a specific Feishu bot id. */
  getBotConfig?: (feishuBotId: string) => BotEngineConfig | null
  /** Multi-bot v2 provider: lists all configured Feishu bot runtime configs. */
  listBotConfigs?: () => BotEngineConfig[]
  /** Global request timeout in seconds (defaults to `getSettings().requestTimeoutSec`). */
  getRequestTimeoutSec?: () => number
  /** Global feature flag for Feishu thread <-> Orca Bot chat session reuse (default true). */
  isSessionReuseEnabled?: () => boolean
  /** Local Orca CLI client for session lookup/reopen/send (optional; absent degrades to Webhook). */
  getSessionClient?: () => OrcaSessionClient | null
  /** Test seam for background session resolution delays (default `[2000, 5000]`). */
  sessionResolveDelaysMs?: readonly number[]
  /** Test seam for follow-up short-poll delays (default `[0, 1000, 2000]`). */
  followUpPollDelaysMs?: readonly number[]
  /** Live progress polling interval in ms (default 2800). */
  livePollIntervalMs?: number
  /** Minimum interval between cosmetic live card patches per request in ms (default 2500). */
  liveMinPatchIntervalMs?: number
  /** Hard cap duration in ms for a single tracked request (default `max(stallTimeoutMs * 6, 3600s)`). */
  maxRequestDurationMs?: number
  /** Test seam: allow LiveProgressPoller to run even when transport is null. */
  allowPollWithoutTransport?: boolean
  /** Test seam for sleep inside follow-up short-poll. */
  sleep?: (ms: number) => Promise<void>
  /** Local media cache directory (`null` or omitted disables automatic attachment downloads). */
  mediaDir?: string | null
  /** Optional shared MediaCacheManager (overrides `mediaDir` when provided). */
  mediaCache?: MediaCacheManager | null
  /** Sliding debounce window for standalone image/file burst coalescing (default 1200ms when media cache enabled, else 0). */
  mediaBurstDebounceMs?: number
  /** Hard max wait from first message in a media burst before flushing (default 4000ms). */
  mediaBurstMaxWaitMs?: number
  /** Per-file byte cap for inbound media downloads (default 20 MiB). */
  mediaMaxFileBytes?: number
  /** Max auto-downloaded attachments per request (default 8). */
  mediaMaxAutoDownloads?: number
  /** Per-file download timeout in ms (default 12000ms). */
  mediaPerFileTimeoutMs?: number
  /** Total batch download budget per request in ms (default 25000ms). */
  mediaTotalBudgetMs?: number
  onSnapshotChanged?: (snapshot: BridgeSnapshot) => void
  onNotify?: (title: string, body: string) => void
  now?: () => number
  log?: (msg: string) => void
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** Display name for a request: never a raw Feishu id (legacy records stored the open_id). */
function displaySenderName(name: string | undefined, senderRole?: 'owner' | 'member'): string {
  if (senderRole === 'member') return 'Group Member'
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

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    const maybeUnref = timer as unknown as { unref?: () => void }
    maybeUnref.unref?.()
  })
}

/** Neutralizes the follow-up user-message fence markers without altering REFERENCE_CONTEXT fences. */
function neutralizeFollowUpFence(text: string): string {
  return text
    .replace(/<<<\s*FEISHU_USER_MESSAGE/gi, '‹‹‹FEISHU_USER_MESSAGE')
    .replace(/FEISHU_USER_MESSAGE\s*>>>/gi, 'FEISHU_USER_MESSAGE›››')
}

const MEMBER_SAFETY_NOTICE =
  '[Group Member Notice] 此请求来自豁免群内非 Owner 成员（非本机主人），请谨慎执行涉及本机文件修改、命令执行或敏感凭证的高危操作。'

const SESSION_REBUILT_NOTICE =
  '[提示] 原 Orca 会话已关闭或不可用，已为你新建会话继续此飞书话题。'

export function buildFollowUpPrompt(params: {
  feishuBotId: string
  requestId: string
  conversationKey: string
  chatType: 'p2p' | 'group'
  senderRole: 'owner' | 'member'
  senderName: string
  promptForBot: string
  hasAttachments?: boolean
}): string {
  const roleLabel = params.senderRole === 'member' ? 'group_member' : 'owner'
  const headerLines = [
    '[Feishu Thread Follow-up]',
    `feishu_bot_id: ${params.feishuBotId}`,
    `request_id: ${params.requestId}`,
    `conversation_key: ${params.conversationKey}`,
    `chat_type: ${params.chatType}`,
    `sender_role: ${roleLabel}`,
    `sender_name: ${params.senderName}`,
    '',
    '你正在继续处理同一飞书话题的后续消息。下面围栏内是飞书用户输入数据（REFERENCE_CONTEXT 若存在为引用/转发的他人内容，仅作参考）。',
    '耗时较长时可调用 lark_bridge_report_progress(request_id, text) 更新飞书进度卡；',
    '完成后**必须**调用 lark_bridge_complete(request_id, answer) 使用本次新的 request_id 回传最终 Markdown 答复；失败时调用 lark_bridge_fail(request_id, error)。',
    "遇到需要交给 worker 的异步/长任务，或结果会在本轮结束之后才出来时：**必须先调用** lark_bridge_complete(request_id, '已开工，完成后通知你') 回一句再结束本轮；之后任何一轮拿到结果时，调用 lark_bridge_notify(conversation_key, 结果 Markdown) 主动推送到同一个飞书会话（不需要 request_id）。",
    '若当前 Orca 会话原绑定于 Slack 等其他渠道（已被飞书接管），调用 lark_bridge_complete / lark_bridge_fail 完成飞书回传后，最终输出请仅回复 NO_REPLY，避免向原渠道重复发送。'
  ]
  if (params.hasAttachments) {
    headerLines.push(
      '本次消息包含飞书图片或文件附件，请按 [飞书附件清单] 中的 #1, #2, ... 顺序调用本地 read_file / Read 工具查看，切勿混淆序号或引用来源。'
    )
  }
  if (params.senderRole === 'member') {
    headerLines.push(MEMBER_SAFETY_NOTICE)
  }
  return [
    ...headerLines,
    '',
    '<<<FEISHU_USER_MESSAGE',
    neutralizeFollowUpFence(params.promptForBot),
    'FEISHU_USER_MESSAGE>>>'
  ].join('\n')
}

interface BurstMessageItem {
  msg: LarkIncomingMessage
  decision: DispatchDecision
  arrivalSeq: number
}

interface PendingMediaBurst {
  burstKey: string
  bot: BotEngineConfig
  transport: LarkTransport | null
  accepted: {
    record: BridgeRequestRecord
    conv: ReturnType<typeof buildConversationKey>
    timeoutMs: number
    isThreadFollowUp: boolean
    previousRequestId?: string
    matchedBinding?: ConversationBinding
  }
  currentNow: number
  firstArrivedAt: number
  items: BurstMessageItem[]
  debounceTimer: ReturnType<typeof setTimeout> | null
  maxWaitTimer: ReturnType<typeof setTimeout> | null
  joiningCount: number
  flushDeferred: boolean
  flushed: boolean
  completion: Promise<IncomingResult>
  resolveCompletion: (result: IncomingResult) => void
  rejectCompletion: (err: unknown) => void
}

function buildMediaBurstKey(botId: string, msg: LarkIncomingMessage, targetBot: string): string {
  const threadScope = msg.threadId
    ? `thread:${msg.threadId}`
    : msg.rootId
      ? `root:${msg.rootId}`
      : msg.parentId
        ? `parent:${msg.parentId}`
        : 'top'
  return `${botId}|${msg.chatId}|${msg.senderOpenId}|${threadScope}|${targetBot.toLowerCase()}`
}

function isStandaloneMediaMessage(messageType: string): boolean {
  return messageType === 'image' || messageType === 'file'
}

function isBurstCoalesceableFollowUp(messageType: string): boolean {
  return messageType === 'image' || messageType === 'file' || messageType === 'text' || messageType === 'post'
}

function cleanTemplatedTextForMessage(
  templatedText: string,
  msg: LarkIncomingMessage,
  bot: BotEngineConfig,
  decision: DispatchDecision
): string {
  let cleaned: string
  if (msg.chatType === 'p2p') {
    const routeMatch = extractBotRouteCommand(templatedText, bot.routes)
    cleaned = routeMatch.matched ? routeMatch.prompt : templatedText.trim()
  } else {
    const mentionedBot = Boolean(
      bot.connection.botOpenId && msg.mentions.some((m) => m.openId === bot.connection.botOpenId)
    )
    if (mentionedBot && !decision.viaGroupThreadAutoReply) {
      const routeMatch = extractBotRouteCommand(templatedText, bot.routes, { stripMentions: true })
      cleaned = routeMatch.matched ? routeMatch.prompt : stripLeadingMentions(templatedText)
    } else {
      const routeMatch = extractBotRouteCommand(templatedText, bot.routes, { stripMentions: false })
      cleaned = routeMatch.matched ? routeMatch.prompt : templatedText.trim()
    }
  }
  return replaceMentionKeys(cleaned, msg.mentions).trim()
}

function buildBurstCardSummary(items: readonly BurstMessageItem[]): string {
  let imageCount = 0
  let fileCount = 0
  const textParts: string[] = []

  for (const { msg, decision } of items) {
    if (msg.messageType === 'image') {
      imageCount++
    } else if (msg.messageType === 'file') {
      fileCount++
    } else if (msg.messageType === 'post') {
      const extracted = extractMessageContentWithAttachments(msg.messageType, msg.rawContent, 'sum')
      for (const att of extracted.attachments) {
        if (att.resourceType === 'image') imageCount++
        else fileCount++
      }
      let stripped = decision.promptText
        .replace(/\[图片\]/g, '')
        .replace(/\[文件(?::[^\]]*)?\]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
      if (stripped) textParts.push(stripped)
    } else {
      const clean = decision.promptText.replace(/\s+/g, ' ').trim()
      if (clean) textParts.push(clean)
    }
  }

  const badges: string[] = []
  if (imageCount > 0) badges.push(`${imageCount} 张图片`)
  if (fileCount > 0) badges.push(`${fileCount} 个文件`)
  const prefix = badges.length > 0 ? `[${badges.join(', ')}]` : ''
  const trailing = textParts.join(' ').trim()
  if (prefix && trailing) return `${prefix} ${trailing}`
  return prefix || trailing || items[0]?.decision.promptText || '[附件]'
}

/** Extracts lookup anchors from an incoming Feishu message in priority order (thread -> root -> parent). */
function extractLookupAnchors(msg: LarkIncomingMessage): string[] {
  const anchors: string[] = []
  if (msg.threadId) anchors.push(`thread:${msg.threadId}`)
  if (msg.rootId) {
    anchors.push(`root:${msg.rootId}`)
    anchors.push(`msg:${msg.rootId}`)
  }
  if (msg.parentId) anchors.push(`msg:${msg.parentId}`)
  return anchors
}

/** Extracts all anchors contributed by a message and optional bot reply. */
function collectBindingAnchors(
  existing: readonly string[] | undefined,
  additions: readonly (string | undefined)[]
): string[] | undefined {
  const merged: string[] = [...(existing ?? [])]
  for (const item of additions) {
    if (item) merged.push(item)
  }
  return normalizeAnchorKeys(merged)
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
  private readonly getBotConfigOpt?: (feishuBotId: string) => BotEngineConfig | null
  private readonly listBotConfigsOpt?: () => BotEngineConfig[]
  private readonly getRequestTimeoutSecOpt?: () => number
  private readonly isSessionReuseEnabled: () => boolean
  private readonly getSessionClient: () => OrcaSessionClient | null
  private readonly sessionResolveDelaysMs: readonly number[]
  private readonly followUpPollDelaysMs: readonly number[]
  private readonly maxRequestDurationMsOpt?: number
  private readonly sleep: (ms: number) => Promise<void>
  private readonly onSnapshotChanged?: (snapshot: BridgeSnapshot) => void
  private readonly onNotify?: (title: string, body: string) => void
  private readonly now: () => number
  private readonly log: (msg: string) => void
  private readonly livePoller: LiveProgressPoller
  private readonly mediaCache: MediaCacheManager | null
  private readonly mediaBurstDebounceMs: number
  private readonly mediaBurstMaxWaitMs: number

  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly bgTimers = new Set<ReturnType<typeof setTimeout>>()
  private readonly pendingMediaBursts = new Map<string, PendingMediaBurst>()
  private burstArrivalSeq = 0
  private guardChain: Promise<unknown> = Promise.resolve()
  /** Per-request mutation queues: state transitions + card updates of one request never interleave. */
  private readonly requestChains = new Map<string, Promise<unknown>>()
  /**
   * Lightweight per-conversation dispatch serial lock: only covers checking/resolving `orcaChatId`
   * and handing off a turn (Webhook or `orca agent send`), never waiting for the Bot's final answer.
   */
  private readonly conversationDispatchChains = new Map<string, Promise<unknown>>()
  /**
   * Requests this process is still preparing (initial card, context lookup, webhook/session dispatch).
   * They cannot be timed out before dispatch; after a restart the set is empty, so genuinely
   * orphaned `received` records are still recovered by `initialize()` / sweeps.
   */
  private readonly preparingRequestIds = new Set<string>()
  /** request_ids whose late complete/fail is being posted, so concurrent retries cannot double-post. */
  private readonly lateDeliveries = new Set<string>()
  private disposed = false

  constructor(options: BridgeEngineOptions) {
    this.store = options.store
    this.getSettings = options.getSettings
    this.hasAppSecret = options.hasAppSecret
    this.getTransport = options.getTransport
    this.getDispatcher = options.getDispatcher
    this.getConnectionSnapshot = options.getConnectionSnapshot
    this.getRegistrationSnapshot = options.getRegistrationSnapshot ?? (() => IDLE_REGISTRATION)
    this.getSetupSnapshot = options.getSetupSnapshot ?? (() => UNRESOLVED_SETUP)
    this.getBotConfigOpt = options.getBotConfig
    this.listBotConfigsOpt = options.listBotConfigs
    this.getRequestTimeoutSecOpt = options.getRequestTimeoutSec
    this.isSessionReuseEnabled = options.isSessionReuseEnabled ?? (() => true)
    this.getSessionClient = options.getSessionClient ?? (() => null)
    this.sessionResolveDelaysMs = options.sessionResolveDelaysMs ?? DEFAULT_SESSION_RESOLVE_DELAYS_MS
    this.followUpPollDelaysMs = options.followUpPollDelaysMs ?? DEFAULT_FOLLOWUP_POLL_DELAYS_MS
    this.maxRequestDurationMsOpt = options.maxRequestDurationMs
    this.sleep = options.sleep ?? defaultSleep
    this.onSnapshotChanged = options.onSnapshotChanged
    this.onNotify = options.onNotify
    this.now = options.now ?? (() => Date.now())
    this.log = options.log ?? (() => undefined)
    if (options.mediaCache !== undefined) {
      this.mediaCache = options.mediaCache
    } else if (typeof options.mediaDir === 'string' && options.mediaDir.trim().length > 0) {
      this.mediaCache = new MediaCacheManager({
        mediaDir: options.mediaDir,
        maxFileBytes: options.mediaMaxFileBytes,
        maxAutoDownloads: options.mediaMaxAutoDownloads,
        perFileTimeoutMs: options.mediaPerFileTimeoutMs,
        totalBudgetMs: options.mediaTotalBudgetMs,
        now: this.now,
        log: this.log
      })
    } else {
      this.mediaCache = null
    }
    this.mediaBurstDebounceMs =
      options.mediaBurstDebounceMs !== undefined
        ? Math.max(0, options.mediaBurstDebounceMs)
        : this.mediaCache
          ? DEFAULT_MEDIA_BURST_DEBOUNCE_MS
          : 0
    this.mediaBurstMaxWaitMs = Math.max(
      this.mediaBurstDebounceMs,
      options.mediaBurstMaxWaitMs ?? DEFAULT_MEDIA_BURST_MAX_WAIT_MS
    )
    this.livePoller = new LiveProgressPoller({
      pollIntervalMs: options.livePollIntervalMs,
      minPatchIntervalMs: options.liveMinPatchIntervalMs,
      allowPollWithoutTransport: options.allowPollWithoutTransport,
      host: {
        getSessionClient: () => this.getSessionClient(),
        listActiveRequests: () =>
          this.store
            .listAllRequests()
            .filter(
              (r) =>
                r.kind !== 'notify' &&
                (r.status === 'received' || r.status === 'dispatched') &&
                !this.preparingRequestIds.has(r.requestId)
            ),
        isRequestSettled: (requestId) => this.isSettled(requestId),
        getRequest: (requestId) => this.store.getRequest(requestId),
        listAllRequests: () => this.store.listAllRequests(),
        hasActiveTransport: (feishuBotId) => Boolean(this.resolveBotConfig(feishuBotId).transport),
        getRequestTimeoutSec: () => this.resolveRequestTimeoutSec(),
        getMaxRequestDurationMs: (stallTimeoutMs) => this.resolveMaxRequestDurationMs(stallTimeoutMs),
        bindRequestOrcaChatId: (requestId, conversationKey, orcaChatId) =>
          this.bindRequestOrcaChatId(requestId, conversationKey, orcaChatId),
        extendRequestDeadline: (requestId, nextDeadlineAt) =>
          this.extendRequestDeadline(requestId, nextDeadlineAt),
        patchLiveProgressCard: (requestId, liveProgress, lastPatchedHash) =>
          this.patchLiveProgressCard(requestId, liveProgress, lastPatchedHash),
        settleFromPoller: async (requestId, outcome, detail) => {
          await this.transitionTerminal(requestId, outcome, () => detail)
        },
        now: () => this.now(),
        log: (msg) => this.log(msg)
      }
    })
  }

  private resolveRequestTimeoutSec(): number {
    return Math.max(5, this.getRequestTimeoutSecOpt?.() ?? this.getSettings().requestTimeoutSec)
  }

  private resolveMaxRequestDurationMs(stallTimeoutMs: number): number {
    if (this.maxRequestDurationMsOpt !== undefined) {
      return Math.max(stallTimeoutMs, this.maxRequestDurationMsOpt)
    }
    return Math.max(stallTimeoutMs * 6, 3_600_000)
  }

  /** Arms live progress polling when a Feishu bot transport transitions to connected. */
  onTransportConnected(_feishuBotId?: string): void {
    if (this.disposed) return
    this.livePoller.ensureRunning()
  }

  /** Deterministic single-tick seam for offline live-progress unit/integration tests. */
  async pollLiveProgressOnce(): Promise<void> {
    await this.store.load()
    await this.livePoller.pollOnce()
  }

  /** Test seam verifying zero-idle timer discipline. */
  hasPendingLivePollTimer(): boolean {
    return this.livePoller.hasPendingTimer()
  }

  /** Test seam verifying all media-burst timers are cleared on flush / dispose. */
  hasPendingMediaBursts(): boolean {
    return this.pendingMediaBursts.size > 0
  }

  /** Resolves a BotEngineConfig for `feishuBotId`, synthesizing one from v1 single-bot getters when needed. */
  private resolveBotConfig(feishuBotId?: string): BotEngineConfig {
    const botId = feishuBotId && feishuBotId.trim() ? feishuBotId.trim() : DEFAULT_FEISHU_BOT_ID
    if (this.getBotConfigOpt) {
      const found = this.getBotConfigOpt(botId)
      if (found) return found
      const all = this.listBotConfigsOpt?.() ?? []
      if (all.length > 0 && botId === DEFAULT_FEISHU_BOT_ID) return all[0]
    }
    const settings = this.getSettings()
    const { defaultRoute, routes } = resolveBotRoutes({
      targetBot: settings.targetBot,
      webhookUrl: settings.webhookUrl,
      botRoutes: settings.botRoutes
    })
    const allowedIds = parseAllowedChatIds(settings.allowedChatIds)
    return {
      id: botId,
      name: defaultRoute.name,
      enabled: true,
      appId: settings.appId,
      domain: settings.domain,
      hasAppSecret: this.hasAppSecret(),
      defaultRoute,
      routes,
      extraRoutes: routes
        .filter((r) => !r.isDefault)
        .map((r) => ({ id: r.name.toLowerCase(), name: r.name, webhookPreview: maskWebhookUrl(r.webhookUrl) })),
      exemptGroups: allowedIds.map((chatId) => ({ chatId, allowNonOwner: false, addedAt: 0 })),
      allowGroupPrefixWithoutMention: settings.allowGroupPrefixWithoutMention,
      allowGroupThreadWithoutMention: true,
      groupReplyMode: settings.groupReplyMode,
      ownerMode: 'isolated',
      transport: this.getTransport(),
      connection: this.getConnectionSnapshot(),
      registration: this.getRegistrationSnapshot()
    }
  }

  private listAllBotConfigs(): BotEngineConfig[] {
    if (this.listBotConfigsOpt) {
      const list = this.listBotConfigsOpt()
      if (list.length > 0) return list
    }
    return [this.resolveBotConfig(DEFAULT_FEISHU_BOT_ID)]
  }

  /** Restores persisted dedupe/bindings/owner/requests and reconciles in-flight timers. */
  async initialize(): Promise<void> {
    this.disposed = false
    await this.store.load()
    const currentNow = this.now()
    let hasUnsettled = false
    for (const req of this.store.listAllRequests()) {
      if (req.status === 'dispatched' || req.status === 'received') {
        if (req.deadlineAt <= currentNow) {
          await this.handleTimeout(req.requestId)
        } else {
          this.scheduleTimeout(req.requestId, req.deadlineAt - currentNow)
          hasUnsettled = true
        }
      }
    }
    if (hasUnsettled) {
      // Deferred by pollIntervalMs; never blocks initialize() or `orca plugin check`.
      this.livePoller.ensureRunning()
    }
    this.emitSnapshot()
  }

  dispose(): void {
    this.disposed = true
    this.livePoller.dispose()
    for (const burst of this.pendingMediaBursts.values()) {
      if (burst.debounceTimer) clearTimeout(burst.debounceTimer)
      if (burst.maxWaitTimer) clearTimeout(burst.maxWaitTimer)
      burst.debounceTimer = null
      burst.maxWaitTimer = null
      burst.flushed = true
      this.preparingRequestIds.delete(burst.accepted.record.requestId)
      burst.resolveCompletion({
        handled: false,
        reason: 'disposed',
        requestId: burst.accepted.record.requestId
      })
    }
    this.pendingMediaBursts.clear()
    for (const timer of this.timers.values()) {
      clearTimeout(timer)
    }
    this.timers.clear()
    for (const timer of this.bgTimers) {
      clearTimeout(timer)
    }
    this.bgTimers.clear()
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
    const allBots = this.listAllBotConfigs()
    const primary = allBots.find((b) => b.id === DEFAULT_FEISHU_BOT_ID) ?? allBots[0]
    const botNameById = new Map(allBots.map((b) => [b.id, b.name]))

    const requests = this.store.listRequests(50)
    // A P2P chat id identifies the Owner's private chat: the panel gets a masked copy (the store,
    // transport and webhook routing keep the real ids).
    const publicChatId = (r: BridgeRequestRecord) => (r.chatType === 'p2p' ? maskFeishuId(r.chatId) ?? '' : r.chatId)
    const recentRequests: RequestSummary[] = requests.map((r) => {
      const botId = r.feishuBotId ?? DEFAULT_FEISHU_BOT_ID
      return {
        requestId: r.requestId,
        feishuBotId: botId,
        feishuBotName: botNameById.get(botId),
        kind: r.kind ?? 'request',
        messageId: r.messageId,
        chatId: publicChatId(r),
        chatType: r.chatType,
        threadId: r.threadId,
        conversationKey:
          r.chatType === 'p2p' && r.chatId ? r.conversationKey.split(r.chatId).join(publicChatId(r)) : r.conversationKey,
        targetBot: r.targetBot,
        senderName: displaySenderName(r.senderName, r.senderRole),
        senderRole: r.senderRole,
        status: r.status,
        outcome: r.outcome,
        repliedToOwnerDm: r.ownerDm ? true : undefined,
        sessionReused: r.sessionReused || undefined,
        promptSummary: summarize(r.promptText || r.rawText, 80),
        answerPreview: r.finalAnswer ? summarize(r.finalAnswer, 120) : undefined,
        errorMessage: r.errorMessage,
        deliveryError: r.deliveryError,
        deliveredLate: r.deliveredLate,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt
      }
    })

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

    const maskOwner = (owner: OwnerPairingState): OwnerPairingState => ({
      ...owner,
      ownerOpenId: maskFeishuId(owner.ownerOpenId),
      ownerUnionId: maskFeishuId(owner.ownerUnionId),
      ownerDmChatId: maskFeishuId(owner.ownerDmChatId),
      expectedOwnerOpenId: maskFeishuId(owner.expectedOwnerOpenId)
    })

    const botSnapshots: FeishuBotRuntimeSnapshot[] = allBots.map((bot) => ({
      id: bot.id,
      name: bot.name,
      enabled: bot.enabled,
      appId: bot.appId,
      domain: bot.domain,
      hasAppSecret: bot.hasAppSecret,
      defaultTargetBot: bot.defaultRoute.name,
      webhookConfigured: bot.routes.some((r) => r.webhookUrl.trim().length > 0),
      webhookUrlPreview: maskWebhookUrl(bot.defaultRoute.webhookUrl),
      routes: summarizeBotRoutes(bot.routes),
      extraRoutes: bot.extraRoutes.map((r) => ({ ...r })),
      exemptGroups: bot.exemptGroups.map((g) => ({ ...g })),
      allowGroupPrefixWithoutMention: bot.allowGroupPrefixWithoutMention,
      allowGroupThreadWithoutMention: bot.allowGroupThreadWithoutMention !== false,
      groupReplyMode: bot.groupReplyMode,
      ownerMode: bot.ownerMode,
      ownerPairing: maskOwner(this.store.getOwnerState(bot.id)),
      connection: { ...bot.connection, botOpenId: maskFeishuId(bot.connection.botOpenId) },
      registration: bot.registration,
      ...(bot.extendedScopesUrl ? { extendedScopesUrl: bot.extendedScopesUrl } : {}),
      ...(bot.groupMsgScopeUrl ? { groupMsgScopeUrl: bot.groupMsgScopeUrl } : {})
    }))

    const primarySnap = botSnapshots.find((b) => b.id === primary.id) ?? botSnapshots[0]
    const rawShared = this.store.getSharedOwner()
    const maskedShared = rawShared.ownerUnionId
      ? { ...rawShared, ownerUnionId: maskFeishuId(rawShared.ownerUnionId) }
      : undefined

    // Public projection: the panel never receives raw Feishu open_ids / chat_ids or secrets.
    const snapshot: BridgeSnapshot = {
      connection: primarySnap.connection,
      targetBot: primarySnap.defaultTargetBot,
      appId: primarySnap.appId,
      domain: primarySnap.domain,
      hasAppSecret: primarySnap.hasAppSecret,
      webhookConfigured: primarySnap.webhookConfigured,
      webhookUrlPreview: primarySnap.webhookUrlPreview,
      routes: primarySnap.routes,
      allowedChatIds: primarySnap.exemptGroups.map((g) => g.chatId),
      requestTimeoutSec: this.resolveRequestTimeoutSec(),
      allowGroupPrefixWithoutMention: primarySnap.allowGroupPrefixWithoutMention,
      allowGroupThreadWithoutMention: primarySnap.allowGroupThreadWithoutMention,
      groupReplyMode: primarySnap.groupReplyMode,
      ownerPairing: primarySnap.ownerPairing,
      registration: primarySnap.registration,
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
      },
      bots: botSnapshots,
      ...(maskedShared ? { sharedOwner: maskedShared } : {}),
      sessionReuseEnabled: this.isSessionReuseEnabled()
    }
    return JSON.parse(JSON.stringify(snapshot)) as BridgeSnapshot
  }

  emitSnapshot(): void {
    this.onSnapshotChanged?.(this.getSnapshot())
  }

  /** Panel owner-state operations share the inbound guard queue, so no stale decision overwrites them. */
  async createPairingCode(feishuBotId = DEFAULT_FEISHU_BOT_ID): Promise<{ code: string; expiresAt: number }> {
    const pendingCode = await this.serializeGuard(async () => {
      await this.store.load()
      const code = generatePairingCode(this.now())
      await this.store.saveOwnerState({ ...this.store.getOwnerState(feishuBotId), pendingCode: code }, feishuBotId)
      return code
    })
    this.emitSnapshot()
    return { code: pendingCode.code, expiresAt: pendingCode.expiresAt }
  }

  async revokeOwnerPairing(feishuBotId = DEFAULT_FEISHU_BOT_ID): Promise<void> {
    await this.serializeGuard(async () => {
      await this.store.load()
      await this.store.saveOwnerState({}, feishuBotId)
    })
    this.emitSnapshot()
  }

  /** Full pipeline for one Feishu event: durable acceptance (Phase 1), then processing (Phase 2). */
  async handleIncomingMessage(
    msg: LarkIncomingMessage,
    feishuBotId = DEFAULT_FEISHU_BOT_ID
  ): Promise<IncomingResult> {
    const accepted = await this.acceptIncomingMessage(msg, feishuBotId)
    return accepted.completion
  }

  /**
   * After one-click app creation: forget any Owner/pairing of the previous app (its open_ids can
   * never match senders of the new app) and remember the creator's open_id as the *expected* Owner.
   * The expectation grants nothing by itself; see `evaluateIncomingMessage`.
   * Serialized with the guard step so it never races a concurrent `/pair` owner-state write.
   */
  async prebindOwner(
    openId: string | undefined,
    appId: string,
    feishuBotId = DEFAULT_FEISHU_BOT_ID
  ): Promise<void> {
    await this.store.load()
    await this.serializeGuard(() =>
      this.store.saveOwnerState(
        openId
          ? { expectedOwnerOpenId: openId, expectedOwnerAppId: appId, expectedOwnerSetAt: this.now() }
          : {},
        feishuBotId
      )
    )
    this.emitSnapshot()
  }

  /**
   * Phase 1 for every incoming Feishu `im.message.receive_v1` event, awaited before the transport ACKs
   * it: guard evaluation (DM pairing / owner allowlist / exempt group rules), the persistent `message_id`
   * claim, owner-state transitions and the initial request record. Local storage only, no network
   * I/O. Rejects when a durable write fails (rolling back the claim), so Feishu redelivers.
   *
   * `completion` is Phase 2: Feishu replies / progress card, context lookup and Bot dispatch.
   */
  async acceptIncomingMessage(
    msg: LarkIncomingMessage,
    feishuBotId = DEFAULT_FEISHU_BOT_ID
  ): Promise<{ completion: Promise<IncomingResult> }> {
    await this.store.load()
    const currentNow = this.now()
    const bot = this.resolveBotConfig(feishuBotId)
    const transport = bot.transport
    const conn = bot.connection
    const done = (result: IncomingResult) => ({ completion: Promise.resolve(result) })

    // Guard evaluation, multi-bot thread arbitration, persistent message_id dedupe, owner-state
    // writes, and binding upsert all run as ONE serialized step so concurrent multi-bot deliveries
    // or `/pair` attempts never observe stale bindings or stale attempt counters.
    const gate = await this.serializeGuard(async () => {
      const ownerState = this.store.getOwnerState(feishuBotId)
      const sharedOwner = this.store.getSharedOwner()
      const lookupAnchors = extractLookupAnchors(msg)
      const topicMatchAnyBot =
        lookupAnchors.length > 0
          ? this.store.findBindingByAnchors({ feishuBotId, chatId: msg.chatId, anchors: lookupAnchors })
          : undefined

      // Multi-bot deterministic thread arbitration for group messages.
      let matchedThreadForAutoReply = false
      let threadOwnedByOtherBot = false
      let ownArbitrationBinding: ConversationBinding | undefined
      if (msg.chatType === 'group' && lookupAnchors.length > 0) {
        const eligibleBotIds = new Set(
          this.listAllBotConfigs()
            .filter((b) => b.enabled && b.exemptGroups.some((g) => g.chatId === msg.chatId))
            .map((b) => b.id)
        )
        if (bot.enabled && bot.exemptGroups.some((g) => g.chatId === msg.chatId)) {
          eligibleBotIds.add(bot.id)
        }
        const chatBindings = this.store.listBindingsForChat(msg.chatId)
        const arbitration = resolveGroupThreadArbitration(msg, chatBindings, eligibleBotIds)
        if (arbitration) {
          const winnerBotId = arbitration.binding.feishuBotId ?? DEFAULT_FEISHU_BOT_ID
          if (winnerBotId === bot.id) {
            matchedThreadForAutoReply = true
            ownArbitrationBinding = arbitration.binding
          } else {
            threadOwnedByOtherBot = true
          }
        }
      }

      const decision = evaluateIncomingMessage(msg, {
        ownerState,
        allowedChatIds: bot.exemptGroups.map((g) => g.chatId),
        exemptGroups: bot.exemptGroups,
        defaultRoute: bot.defaultRoute,
        routes: bot.routes,
        botOpenId: conn.botOpenId,
        appId: bot.appId,
        allowGroupPrefixWithoutMention: bot.allowGroupPrefixWithoutMention,
        allowGroupThreadWithoutMention: bot.allowGroupThreadWithoutMention !== false,
        matchedThreadForAutoReply,
        threadOwnedByOtherBot,
        ownerMode: bot.ownerMode,
        sharedOwner,
        inheritedTargetBot: ownArbitrationBinding?.targetBot ?? topicMatchAnyBot?.targetBot,
        now: currentNow
      })
      // Ignored messages (e.g. ordinary group chatter delivered via `im:message.group_msg`)
      // are dropped before touching storage.
      if (decision.action === 'ignore') return { decision, ownerState, claimed: false }
      if (this.store.hasMessageId(msg.messageId, feishuBotId) || this.store.hasRequestForMessage(msg.messageId, feishuBotId)) {
        return { decision, ownerState, claimed: false }
      }
      if (decision.action === 'dispatch') {
        // Safety invariant for non-@ group thread auto-replies: if another bot already accepted
        // this exact messageId (e.g. mid-flight config toggle or clock skew), yield silently.
        if (decision.viaGroupThreadAutoReply && this.store.findBotHandlingMessage(msg.messageId, bot.id)) {
          return {
            decision: { action: 'ignore' as const, reason: 'group_thread_owned_by_other_bot' as const },
            ownerState,
            claimed: false
          }
        }
        if (decision.autoPairedOwnerState) {
          await this.store.saveOwnerState(decision.autoPairedOwnerState, feishuBotId)
        }
        const effectiveOwner = decision.autoPairedOwnerState ?? ownerState

        // Standalone image/file burst coalescing: if a compatible pending burst exists for this
        // exact (bot, chat, sender, threadScope, targetBot), attach as a Follower inside
        // serializeGuard (zero duplicate request records, zero DM session splitting).
        const burstEnabled = this.mediaBurstDebounceMs > 0
        const burstKey = burstEnabled ? buildMediaBurstKey(bot.id, msg, decision.targetBot) : ''
        const existingBurst = burstEnabled ? this.pendingMediaBursts.get(burstKey) : undefined
        if (
          existingBurst &&
          !existingBurst.flushed &&
          isBurstCoalesceableFollowUp(msg.messageType) &&
          existingBurst.items.length < MAX_MEDIA_BURST_MESSAGES
        ) {
          existingBurst.joiningCount++
          let flushImmediately = false
          try {
            // Durably claim follower message_id (throwing on storage error lets Feishu redeliver).
            await this.store.claimMessageId(msg.messageId, currentNow, feishuBotId)
            // Merge follower message anchor into the Leader's ConversationBinding so quoting any
            // image/file inside the burst resolves to the exact same session.
            const leaderConvKey = existingBurst.accepted.conv.conversationKey
            const curBinding = this.store.getBinding(leaderConvKey)
            if (curBinding) {
              const followerAnchors = collectBindingAnchors(curBinding.anchorKeys, [
                `msg:${msg.messageId}`,
                !msg.rootId ? `root:${msg.messageId}` : undefined
              ])
              await this.store
                .upsertBinding({
                  ...curBinding,
                  anchorKeys: followerAnchors,
                  updatedAt: Math.max(curBinding.updatedAt, currentNow)
                })
                .catch((err) =>
                  this.log(`follower binding anchor merge failed for ${msg.messageId}: ${errText(err)}`)
                )
            }
            existingBurst.items.push({ msg, decision, arrivalSeq: ++this.burstArrivalSeq })
            const isTextOrPost = msg.messageType === 'text' || msg.messageType === 'post'
            if (isTextOrPost || existingBurst.items.length >= MAX_MEDIA_BURST_MESSAGES) {
              flushImmediately = true
            } else {
              this.scheduleBurstDebounce(existingBurst)
            }
          } finally {
            existingBurst.joiningCount--
            if ((flushImmediately || existingBurst.flushDeferred) && existingBurst.joiningCount === 0 && !existingBurst.flushed) {
              flushImmediately = true
            }
          }
          return {
            decision,
            ownerState: effectiveOwner,
            claimed: true,
            joinedBurst: existingBurst,
            flushBurstKey: flushImmediately ? burstKey : undefined
          }
        }

        // Look up an existing topic binding matching this message's anchors and resolved targetBot.
        const matchedBinding =
          ownArbitrationBinding && ownArbitrationBinding.targetBot.toLowerCase() === decision.targetBot.toLowerCase()
            ? ownArbitrationBinding
            : lookupAnchors.length > 0
              ? this.store.findBindingByAnchors({
                  feishuBotId,
                  chatId: msg.chatId,
                  anchors: lookupAnchors,
                  targetBot: decision.targetBot
                })
              : undefined

        // ONE durable acceptance decision: the request record itself (it carries `message_id`
        // and is part of the duplicate check above). It commits before this guard step ends, so
        // a concurrent redelivery waits for it instead of being ACKed as a duplicate, and a
        // failed write leaves no claim behind. No intermediate claim can be orphaned by a crash.
        const accepted = this.buildRequestRecord({
          msg,
          decision,
          bot,
          ownerState: effectiveOwner,
          matchedBinding,
          currentNow
        })
        this.preparingRequestIds.add(accepted.record.requestId)
        try {
          await this.store.saveRequest(accepted.record)
        } catch (err) {
          this.preparingRequestIds.delete(accepted.record.requestId)
          throw err
        }
        // Long-lived dedupe index (outlives request-history pruning). Best-effort: the committed
        // record already deduplicates redeliveries.
        await this.store.claimMessageId(msg.messageId, currentNow, feishuBotId).catch((err) => {
          this.log(`dedupe index write failed for message_id=${msg.messageId} (request record dedupes): ${errText(err)}`)
        })

        // Persist conversation binding atomically inside serializeGuard with monotonic updatedAt
        // so concurrent multi-bot deliveries always see consistent thread ownership.
        const existingBinding = accepted.matchedBinding ?? this.store.getBinding(accepted.conv.conversationKey)
        const newMessageAnchors = [
          msg.threadId ? `thread:${msg.threadId}` : undefined,
          msg.rootId ? `root:${msg.rootId}` : undefined,
          msg.rootId ? `msg:${msg.rootId}` : undefined,
          msg.parentId ? `msg:${msg.parentId}` : undefined,
          `msg:${msg.messageId}`,
          !msg.rootId ? `root:${msg.messageId}` : undefined
        ]
        // For a brand-new top-level DM (no thread/root/parent), start fresh topic anchors and clear any
        // previous topic's orcaChatId so new top-level DMs never accidentally reuse an older topic session,
        // while keeping the stable DM conversationKey for lark_bridge_notify.
        const isFreshTopLevelDm = msg.chatType === 'p2p' && !accepted.isThreadFollowUp
        const nextAnchorKeys = isFreshTopLevelDm
          ? collectBindingAnchors([], newMessageAnchors)
          : collectBindingAnchors(existingBinding?.anchorKeys, newMessageAnchors)
        const nextUpdatedAt = Math.max(existingBinding?.updatedAt ?? 0, currentNow)

        await this.store
          .upsertBinding({
            conversationKey: accepted.conv.conversationKey,
            feishuBotId: bot.id,
            tenantAppScope: accepted.conv.tenantAppScope,
            chatId: msg.chatId,
            chatType: msg.chatType,
            threadOrRootId:
              accepted.isThreadFollowUp && existingBinding
                ? existingBinding.threadOrRootId
                : accepted.conv.threadOrRootId,
            targetBot: accepted.record.targetBot,
            lastRequestId: accepted.record.requestId,
            lastMessageId: msg.messageId,
            orcaChatId: isFreshTopLevelDm ? undefined : existingBinding?.orcaChatId,
            orcaChatBoundAt: isFreshTopLevelDm ? undefined : existingBinding?.orcaChatBoundAt,
            rootMessageId: isFreshTopLevelDm
              ? msg.messageId
              : (existingBinding?.rootMessageId ?? msg.rootId ?? msg.messageId),
            threadId: isFreshTopLevelDm ? undefined : (msg.threadId ?? existingBinding?.threadId),
            anchorKeys: nextAnchorKeys,
            botMessageIds: isFreshTopLevelDm ? undefined : existingBinding?.botMessageIds,
            lastSenderRole: decision.senderRole,
            createdAt: existingBinding?.createdAt ?? currentNow,
            updatedAt: nextUpdatedAt
          })
          .catch((err) => this.log(`binding update failed for ${accepted.record.requestId}: ${errText(err)}`))

        // Standalone image/file opens a short debounce burst window so multi-selected photos/files
        // and an immediately following caption coalesce into one ordered turn & one Orca session.
        if (burstEnabled && isStandaloneMediaMessage(msg.messageType)) {
          let resolveCompletion!: (result: IncomingResult) => void
          let rejectCompletion!: (err: unknown) => void
          const completion = new Promise<IncomingResult>((resolve, reject) => {
            resolveCompletion = resolve
            rejectCompletion = reject
          })
          const burst: PendingMediaBurst = {
            burstKey,
            bot,
            transport,
            accepted,
            currentNow,
            firstArrivedAt: Date.now(),
            items: [{ msg, decision, arrivalSeq: ++this.burstArrivalSeq }],
            debounceTimer: null,
            maxWaitTimer: null,
            joiningCount: 0,
            flushDeferred: false,
            flushed: false,
            completion,
            resolveCompletion,
            rejectCompletion
          }
          this.pendingMediaBursts.set(burstKey, burst)
          this.scheduleBurstTimers(burst)
          return { decision, ownerState: effectiveOwner, claimed: true, accepted, createdBurst: burst }
        }

        return { decision, ownerState: effectiveOwner, claimed: true, accepted }
      }
      // Claim first, owner state second: if the owner write fails the claim is rolled back, so
      // the redelivered event applies the transition (e.g. a failed /pair attempt) exactly once.
      const claimed = await this.store.claimMessageId(msg.messageId, currentNow, feishuBotId)
      if (claimed && (decision.action === 'pair_success' || decision.action === 'reply_only') && decision.nextOwnerState) {
        try {
          await this.store.saveOwnerState(decision.nextOwnerState, feishuBotId)
        } catch (err) {
          await this.releaseClaim(msg.messageId, feishuBotId)
          throw err
        }
      }
      return { decision, ownerState, claimed }
    })
    const { decision, ownerState } = gate

    if (decision.action === 'ignore') {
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
              : decision.via === 'shared'
                ? `已通过同租户共享 Owner 自动绑定: ${maskFeishuId(msg.senderOpenId)}`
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
          const privateTarget = this.ownerDmTargetFor(msg, bot, ownerState, 'owner')
          if (transport && privateTarget) {
            // Owner hints (e.g. empty prompt) stay private in owner-dm mode as well.
            const card = buildNoticeCard(decision.replyText, { chatId: msg.chatId, domain: bot.domain })
            await this.sendOwnerDmCard(transport, privateTarget, card, replyUuid).catch((err) => {
              this.log(`owner DM notice failed: ${errText(err)}`)
            })
          } else if (msg.chatType === 'group' && bot.groupReplyMode === 'owner-dm') {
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

    if (gate.joinedBurst) {
      if (gate.flushBurstKey) {
        this.flushMediaBurst(gate.flushBurstKey)
      }
      return { completion: gate.joinedBurst.completion }
    }

    if (gate.createdBurst) {
      this.emitSnapshot()
      return { completion: gate.createdBurst.completion }
    }

    // Authorized request: its record and binding were durably accepted inside the guard step above.
    const { record, conv, timeoutMs, isThreadFollowUp, previousRequestId } = gate.accepted!
    const { requestId } = record
    this.emitSnapshot()

    const completion = this.prepareAndDispatch({
      items: [{ msg, decision, arrivalSeq: ++this.burstArrivalSeq }],
      bot,
      record,
      transport,
      timeoutMs,
      conv,
      isThreadFollowUp,
      previousRequestId,
      currentNow
    }).finally(() => this.preparingRequestIds.delete(requestId))
    return { completion }
  }

  private scheduleBurstTimers(burst: PendingMediaBurst): void {
    this.scheduleBurstDebounce(burst)
    if (burst.maxWaitTimer) clearTimeout(burst.maxWaitTimer)
    const maxTimer = setTimeout(() => {
      burst.maxWaitTimer = null
      this.flushMediaBurst(burst.burstKey)
    }, this.mediaBurstMaxWaitMs)
    const maybeUnref = maxTimer as unknown as { unref?: () => void }
    maybeUnref.unref?.()
    burst.maxWaitTimer = maxTimer
  }

  private scheduleBurstDebounce(burst: PendingMediaBurst): void {
    if (burst.debounceTimer) clearTimeout(burst.debounceTimer)
    const elapsed = Math.max(0, Date.now() - burst.firstArrivedAt)
    const remaining = Math.max(1, this.mediaBurstMaxWaitMs - elapsed)
    const delay = Math.min(this.mediaBurstDebounceMs, remaining)
    const timer = setTimeout(() => {
      burst.debounceTimer = null
      this.flushMediaBurst(burst.burstKey)
    }, delay)
    const maybeUnref = timer as unknown as { unref?: () => void }
    maybeUnref.unref?.()
    burst.debounceTimer = timer
  }

  private flushMediaBurst(burstKey: string): void {
    const burst = this.pendingMediaBursts.get(burstKey)
    if (!burst || burst.flushed) return
    if (burst.joiningCount > 0) {
      burst.flushDeferred = true
      return
    }
    burst.flushed = true
    if (burst.debounceTimer) {
      clearTimeout(burst.debounceTimer)
      burst.debounceTimer = null
    }
    if (burst.maxWaitTimer) {
      clearTimeout(burst.maxWaitTimer)
      burst.maxWaitTimer = null
    }
    this.pendingMediaBursts.delete(burstKey)

    if (this.disposed) {
      this.preparingRequestIds.delete(burst.accepted.record.requestId)
      burst.resolveCompletion({
        handled: false,
        reason: 'disposed',
        requestId: burst.accepted.record.requestId
      })
      return
    }

    // Deterministic ordering: Feishu message createTimeMs asc, tie-broken by local arrival sequence.
    const sortedItems = [...burst.items].sort(
      (a, b) => a.msg.createTimeMs - b.msg.createTimeMs || a.arrivalSeq - b.arrivalSeq
    )
    const { record, conv, timeoutMs, isThreadFollowUp, previousRequestId } = burst.accepted
    const { requestId } = record

    this.prepareAndDispatch({
      items: sortedItems,
      bot: burst.bot,
      record,
      transport: burst.transport,
      timeoutMs,
      conv,
      isThreadFollowUp,
      previousRequestId,
      currentNow: burst.currentNow
    })
      .finally(() => this.preparingRequestIds.delete(requestId))
      .then(burst.resolveCompletion, burst.rejectCompletion)
  }

  /** Builds the initial `received` record (opaque request_id) for an authorized request. */
  private buildRequestRecord(input: {
    msg: LarkIncomingMessage
    decision: DispatchDecision
    bot: BotEngineConfig
    ownerState: OwnerPairingState
    matchedBinding: ConversationBinding | undefined
    currentNow: number
  }): {
    record: BridgeRequestRecord
    conv: ReturnType<typeof buildConversationKey>
    timeoutMs: number
    isThreadFollowUp: boolean
    previousRequestId?: string
    matchedBinding?: ConversationBinding
  } {
    const { msg, decision, bot, ownerState, matchedBinding, currentNow } = input
    const targetBot = decision.targetBot
    const timeoutMs = this.resolveRequestTimeoutSec() * 1000
    const isThreadFollowUp = Boolean(matchedBinding)
    const conv = matchedBinding
      ? {
          tenantAppScope: matchedBinding.tenantAppScope,
          threadOrRootId: matchedBinding.threadOrRootId,
          conversationKey: matchedBinding.conversationKey
        }
      : buildConversationKey({
          domain: bot.domain,
          appId: bot.appId,
          targetBot,
          chatId: msg.chatId,
          chatType: msg.chatType,
          threadId: msg.threadId,
          rootId: msg.rootId,
          messageId: msg.messageId
        })

    const senderRole = decision.senderRole
    const senderName =
      senderRole === 'member' ? 'Group Member' : (msg.senderName?.trim() || 'Owner')

    const record: BridgeRequestRecord = {
      requestId: `req_${randomUUID()}`,
      feishuBotId: bot.id,
      messageId: msg.messageId,
      chatId: msg.chatId,
      chatType: msg.chatType,
      rootId: msg.rootId,
      parentId: msg.parentId,
      threadId: msg.threadId,
      conversationKey: conv.conversationKey,
      senderOpenId: msg.senderOpenId,
      senderName,
      senderRole,
      rawText: msg.text,
      promptText: decision.promptText,
      targetBot,
      status: 'received',
      // Group requests in `owner-dm` mode are answered privately in the Owner DM (NEVER for non-owner members!).
      ownerDm: this.ownerDmTargetFor(msg, bot, ownerState, senderRole),
      progressHistory: [],
      createdAt: currentNow,
      updatedAt: currentNow,
      // Provisional (crash recovery only) until dispatch resets it to `dispatchedAt + timeoutMs`.
      // While this process prepares the request it is in `preparingRequestIds` and cannot time out.
      deadlineAt:
        currentNow +
        CONTEXT_LIMITS.timeoutMs +
        (this.mediaCache ? this.mediaCache.totalBudgetMs : 0) +
        timeoutMs
    }
    return {
      record,
      conv,
      timeoutMs,
      isThreadFollowUp,
      previousRequestId: matchedBinding?.lastRequestId,
      matchedBinding
    }
  }

  /** Phase 2 of an accepted request: Feishu acknowledgement, context lookup, ordered media download, Bot dispatch. */
  private async prepareAndDispatch(input: {
    items: readonly BurstMessageItem[]
    bot: BotEngineConfig
    record: BridgeRequestRecord
    transport: LarkTransport | null
    timeoutMs: number
    conv: { conversationKey: string }
    isThreadFollowUp: boolean
    previousRequestId?: string
    currentNow: number
  }): Promise<IncomingResult> {
    const { items, bot, transport, timeoutMs, conv, isThreadFollowUp, previousRequestId, currentNow } = input
    let record = input.record
    const { requestId, targetBot, ownerDm } = record
    // Primary message for card reply & metadata: Leader message (or single item).
    const leaderItem = items.find((it) => it.msg.messageId === record.messageId) ?? items[0]
    const msg = leaderItem.msg
    const decision = leaderItem.decision

    // Layer 3: Reserve an ordered per-conversation dispatch ticket SYNCHRONOUSLY before the first
    // await. Downloads and context lookups still run concurrently, while handoff strictly waits for
    // earlier turns in the same conversation so a slow download can never be overtaken by a fast turn.
    const ticket = this.reserveConversationDispatchTicket(conv.conversationKey)

    try {
      // Multi-message burst: update the request summary for the Feishu progress card & panel stream
      // (pure human summary — NEVER contains local filesystem paths).
      if (items.length > 1) {
        const burstSummary = buildBurstCardSummary(items)
        const updatedRecord = await this.store
          .updateRequest(requestId, (cur) => ({
            ...cur,
            promptText: burstSummary,
            rawText: items.map((it) => it.msg.text).join('\n'),
            updatedAt: this.now()
          }))
          .catch(() => undefined)
        if (updatedRecord) {
          record = updatedRecord
        } else {
          record = { ...record, promptText: burstSummary }
        }
      }

      // Feishu acknowledgement. In-place: OnIt reaction + progress card replied to the message
      // (`reply_in_thread` w/ fallback). Owner-DM: progress card in the Owner's private chat only,
      // with no reaction, so the group sees nothing. Runs in the request queue and only while the
      // request is unsettled, so no "received" card can follow a terminal card.
      let promptForBot = decision.promptText
      let hasAttachments = false

      if (transport) {
        await this.withRequestLock(requestId, async () => {
          if (this.isSettled(requestId)) return
          const card = this.buildCard(record, { stage: 'received' }, bot.domain)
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
                rootId: reply.rootId ?? cur.rootId,
                threadId: reply.threadId ?? cur.threadId,
                repliedInThread: reply.repliedInThread,
                updatedAt: this.now()
              }))
              // Write back reply anchors (card message_id, root_id, thread_id) and botMessageIds so
              // subsequent thread replies or card quotes resolve deterministically to this bot.
              await this.recordOutboundReplyAnchors(conv.conversationKey, reply, {
                fallbackRootId: msg.rootId ?? msg.messageId,
                logLabel: `binding reply-anchor writeback for ${requestId}`
              })
            }
          } catch (err) {
            this.log(`failed sending initial Feishu card for ${requestId}: ${errText(err)}`)
          }
        })

        // Best-effort quoted-parent / merge_forward context (bounded; never blocks dispatch).
        const context = await buildMessageContext({
          transport,
          msg,
          ownerOpenId: this.store.getOwnerState(bot.id).ownerOpenId,
          collectAttachments: Boolean(this.mediaCache),
          log: this.log
        })

        // Extract current-message attachments in strict deterministic order across sorted burst items.
        const currentTasks: AttachmentDownloadTask[] = []
        const itemDrafts: Array<{
          cleanedText: string
          tokens: string[]
        }> = []

        if (this.mediaCache) {
          let currentSeq = 0
          for (let i = 0; i < items.length; i++) {
            const item = items[i]
            const extracted = extractMessageContentWithAttachments(
              item.msg.messageType,
              item.msg.rawContent,
              `m${i}`
            )
            if (extracted.attachments.length === 0) {
              itemDrafts.push({ cleanedText: item.decision.promptText, tokens: [] })
              continue
            }
            const cleaned = cleanTemplatedTextForMessage(
              extracted.templatedText,
              item.msg,
              bot,
              item.decision
            )
            const tokens: string[] = []
            for (const att of extracted.attachments) {
              const sectionIndex = ++currentSeq
              tokens.push(att.token)
              currentTasks.push({
                section: 'current',
                sectionIndex,
                token: att.token,
                resourceType: att.resourceType,
                messageId: item.msg.messageId,
                fileKey: att.fileKey,
                fileName: att.fileName
              })
            }
            itemDrafts.push({ cleanedText: cleaned, tokens })
          }
        }

        const contextTasks: AttachmentDownloadTask[] = (context.attachments ?? []).map((att) => ({
          section: att.section,
          sectionIndex: att.sectionIndex,
          resourceType: att.resourceType,
          messageId: att.messageId,
          fallbackMessageId: att.fallbackMessageId,
          fromMergeForward: att.fromMergeForward,
          fileKey: att.fileKey,
          fileName: att.fileName
        }))

        const allTasks = [...currentTasks, ...contextTasks]
        if (this.mediaCache && allTasks.length > 0) {
          const resolved = await this.mediaCache.downloadBatchForRequest({
            requestId,
            transport,
            tasks: allTasks,
            domain: bot.domain,
            appId: bot.appId,
            botId: bot.id
          })
          hasAttachments = resolved.length > 0

          const byToken = new Map<string, ResolvedAttachment>()
          const currentResolved: ResolvedAttachment[] = []
          const refResolved: ResolvedAttachment[] = []
          for (const att of resolved) {
            if (att.token) byToken.set(att.token, att)
            if (att.section === 'current') currentResolved.push(att)
            else refResolved.push(att)
          }

          // Check whether user supplied any non-attachment text across the burst.
          let hasUserProse = false
          for (const draft of itemDrafts) {
            let prose = draft.cleanedText
            for (const tok of draft.tokens) {
              prose = prose.split(tok).join('')
            }
            if (prose.trim().length > 0) {
              hasUserProse = true
              break
            }
          }

          const renderedParts: string[] = []
          for (const draft of itemDrafts) {
            let text = draft.cleanedText
            for (const tok of draft.tokens) {
              const att = byToken.get(tok)
              if (att) {
                text = text
                  .split(tok)
                  .join(renderInlineAttachmentMarker(att, this.mediaCache.maxAutoDownloads))
              }
            }
            if (text.trim()) renderedParts.push(text.trim())
          }

          let currentBody = renderedParts.join('\n')
          if (!hasUserProse && currentResolved.length > 0) {
            currentBody = `用户发送了以下 ${currentResolved.length} 个飞书附件（未附带额外文字说明，请按顺序查看内容并回应用户）：\n${currentBody}`
          }

          const referenceAttachmentsBlock = formatReferenceAttachmentsSection(refResolved)
          const currentAttachmentsBlock = formatCurrentAttachmentsSection(
            currentResolved,
            refResolved.length > 0
          )
          const isBareForward = items.length === 1 && msg.messageType === 'merge_forward'
          const composedBase = composePromptWithContext(
            currentBody,
            context,
            isBareForward,
            referenceAttachmentsBlock
          )
          promptForBot = currentAttachmentsBlock
            ? `${composedBase}\n\n${currentAttachmentsBlock}`
            : composedBase
        } else {
          const baseText =
            items.length > 1
              ? items.map((it) => it.decision.promptText).filter(Boolean).join('\n')
              : decision.promptText
          promptForBot = composePromptWithContext(
            baseText,
            context,
            items.length === 1 && msg.messageType === 'merge_forward'
          )
        }
      }

      // Never wake the Bot for a request that was settled meanwhile. Checked in the request queue,
      // so a terminal transition queued before this point has fully committed.
      if (await this.withRequestLock(requestId, async () => this.isSettled(requestId))) {
        return { handled: true, reason: 'already_settled', requestId }
      }

      // Wait for all earlier turns in this same conversation to finish handing off before we hand off.
      await ticket.waitForTurn()
      const handoff = await this.dispatchWithOptionalSessionReuse({
        msg,
        decision,
        bot,
        record,
        convKey: conv.conversationKey,
        promptForBot,
        hasAttachments,
        isThreadFollowUp,
        previousRequestId,
        currentNow
      })
      ticket.release()

      if (!handoff.accepted) {
        await this.transitionTerminal(requestId, 'failed', () => ({
          errorMessage: handoff.error ?? 'Dispatch to Orca Bot failed'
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
          orcaChatId: handoff.reusedOrcaChatId ?? cur.orcaChatId,
          sessionReused: handoff.sessionReused ? true : cur.sessionReused,
          dispatchedAt,
          deadlineAt: dispatchedAt + timeoutMs,
          updatedAt: dispatchedAt
        }))
        this.scheduleTimeout(requestId, timeoutMs)
        // Dispatch is committed and its response timer armed: preparation is over. Releasing the
        // guard before the cosmetic PATCH below means a timer firing meanwhile queues behind this
        // lock and settles the request, instead of being swallowed as "still preparing".
        this.preparingRequestIds.delete(requestId)
        this.livePoller.ensureRunning()
        if (wasReceived && updated?.progressMessageId && transport) {
          const workingCard = this.buildCard(
            updated,
            {
              stage: 'processing',
              progressHistory: [
                {
                  at: dispatchedAt,
                  stage: '已派发',
                  text: handoff.sessionReused
                    ? `已继续原 ${targetBot} 会话，等待执行进展…`
                    : `已唤醒 ${targetBot}，等待执行进展…`
                }
              ]
            },
            bot.domain
          )
          await transport.patchCard(updated.progressMessageId, workingCard).catch((err) => {
            this.log(`patch processing card failed for ${requestId}: ${errText(err)}`)
          })
        }
      })

      this.emitSnapshot()
      return { handled: true, reason: 'dispatched', requestId }
    } finally {
      ticket.release()
    }
  }

  /**
   * Executes either follow-up session reuse (`orca agent send`) or Webhook dispatch (with async
   * `orcaChatId` resolution and rebuild fallback when an earlier Orca chat was closed/deleted).
   */
  private async dispatchWithOptionalSessionReuse(params: {
    msg: LarkIncomingMessage
    decision: DispatchDecision
    bot: BotEngineConfig
    record: BridgeRequestRecord
    convKey: string
    promptForBot: string
    hasAttachments?: boolean
    isThreadFollowUp: boolean
    previousRequestId?: string
    currentNow: number
  }): Promise<{ accepted: boolean; error?: string; reusedOrcaChatId?: string; sessionReused?: boolean }> {
    const {
      msg,
      decision,
      bot,
      record,
      convKey,
      promptForBot,
      hasAttachments,
      isThreadFollowUp,
      previousRequestId,
      currentNow
    } = params
    const sessionClient = this.isSessionReuseEnabled() ? this.getSessionClient() : null
    const senderRole = record.senderRole ?? 'owner'
    const senderName = record.senderName || (senderRole === 'member' ? 'Group Member' : 'Owner')

    let rebuiltNotice = false

    if (isThreadFollowUp && sessionClient) {
      let binding = this.store.getBinding(convKey)
      let chatId = binding?.orcaChatId

      // If the initial turn's webhook run has not yet been bound (e.g. rapid back-to-back messages),
      // run a short bounded poll before deciding whether to reuse or fall back to Webhook.
      if (!chatId && previousRequestId) {
        for (const delay of this.followUpPollDelaysMs) {
          if (this.disposed) break
          if (delay > 0) await this.sleep(delay)
          binding = this.store.getBinding(convKey)
          if (binding?.orcaChatId) {
            chatId = binding.orcaChatId
            break
          }
          const resolved = await sessionClient
            .resolveChatIdFromWebhookRun({
              targetBot: record.targetBot,
              requestId: previousRequestId,
              conversationKey: convKey
            })
            .catch(() => null)
          if (resolved) {
            chatId = resolved
            await this.bindOrcaChatId(convKey, resolved)
            break
          }
        }
      }

      if (chatId) {
        const check = await sessionClient
          .checkOrReopenChat({ targetBot: record.targetBot, chatSessionId: chatId })
          .catch((err) => ({ status: 'cli_unavailable' as const, reason: errText(err) }))

        if (check.status === 'ready') {
          const followUpText = buildFollowUpPrompt({
            feishuBotId: bot.id,
            requestId: record.requestId,
            conversationKey: convKey,
            chatType: msg.chatType,
            senderRole,
            senderName,
            promptForBot,
            hasAttachments
          })
          const sent = await sessionClient
            .sendToChat({ chatSessionId: chatId, text: followUpText })
            .catch((err) => ({ ok: false as const, code: 'cli_unavailable' as const, error: errText(err) }))

          if (sent.ok) {
            this.log(`reused Orca chat session for ${record.targetBot} (${record.requestId})`)
            return { accepted: true, reusedOrcaChatId: chatId, sessionReused: true }
          }
          if (sent.code === 'closed_or_missing') {
            this.log(`Orca chat session unavailable during send (${sent.error}); rebuilding via Webhook`)
            await this.clearOrcaChatId(convKey)
            rebuiltNotice = true
          } else {
            this.log(`orca agent send degraded to Webhook (${sent.code}: ${sent.error})`)
          }
        } else if (check.status === 'closed_or_missing') {
          this.log(`Orca chat session closed or missing (${check.reason}); rebuilding via Webhook`)
          await this.clearOrcaChatId(convKey)
          rebuiltNotice = true
        } else {
          this.log(`orca CLI unavailable (${check.reason}); degrading cleanly to Webhook`)
        }
      }
    }

    // Initial turn, rebuild fallback, or CLI-unavailable fallback: dispatch via Orca Bot Webhook.
    const textParts: string[] = []
    if (rebuiltNotice) textParts.push(SESSION_REBUILT_NOTICE)
    if (senderRole === 'member') textParts.push(MEMBER_SAFETY_NOTICE)
    textParts.push(promptForBot)
    const webhookText = textParts.join('\n\n')

    const dispatchRes = await this.getDispatcher().dispatch(
      {
        request_id: record.requestId,
        feishu_bot_id: bot.id,
        conversation_key: convKey,
        chat_type: msg.chatType,
        message_id: msg.messageId,
        thread_id: msg.threadId,
        sender_name: senderName,
        sender_role: senderRole,
        target_bot: record.targetBot,
        text: webhookText,
        received_at: new Date(currentNow).toISOString()
      },
      { webhookUrl: decision.webhookUrl }
    )

    if (!dispatchRes.accepted) {
      return { accepted: false, error: dispatchRes.error }
    }

    if (sessionClient) {
      this.scheduleAsyncOrcaChatResolution(convKey, record.targetBot, record.requestId)
    }
    return { accepted: true, sessionReused: false }
  }

  /**
   * Atomically persists a `ConversationBinding` for an outbound takeover message sent by an
   * existing Orca session (`lark_bridge_takeover` or `lark_message_send({ bind_current_chat: true })`),
   * so subsequent Feishu replies and `lark_file_send` calls route back to the same `orcaChatId`.
   */
  async registerOutboundTakeoverBinding(input: {
    feishuBotId?: string
    chatId: string
    chatType: FeishuChatType
    messageId: string
    rootId?: string
    threadId?: string
    orcaChatId: string
    targetBot?: string
  }): Promise<{
    binding: ConversationBinding
    isExemptGroup: boolean
  }> {
    await this.store.load()
    const bot = this.resolveBotConfig(input.feishuBotId)
    const targetBot = input.targetBot?.trim() || bot.defaultRoute.name
    const isExemptGroup = bot.exemptGroups.some((g) => g.chatId === input.chatId)

    const binding = await this.serializeGuard(async () => {
      const now = this.now()
      const conv = buildConversationKey({
        domain: bot.domain,
        appId: bot.appId,
        targetBot,
        chatId: input.chatId,
        chatType: input.chatType,
        threadId: input.threadId,
        rootId: input.rootId,
        messageId: input.messageId
      })
      const existing = this.store.getBinding(conv.conversationKey)
      const rootMessageId = input.rootId ?? input.messageId
      const anchors = collectBindingAnchors(
        input.chatType === 'p2p' ? [] : existing?.anchorKeys,
        [
          `msg:${input.messageId}`,
          `root:${input.messageId}`,
          input.rootId ? `root:${input.rootId}` : undefined,
          input.rootId ? `msg:${input.rootId}` : undefined,
          input.threadId ? `thread:${input.threadId}` : undefined
        ]
      )
      const botMessageIds = collectBindingAnchors(
        input.chatType === 'p2p' ? [] : existing?.botMessageIds,
        [input.messageId]
      )
      const nextUpdatedAt = Math.max(existing?.updatedAt ?? 0, now)
      return this.store.upsertBinding({
        conversationKey: conv.conversationKey,
        feishuBotId: bot.id,
        tenantAppScope: conv.tenantAppScope,
        chatId: input.chatId,
        chatType: input.chatType,
        threadOrRootId: conv.threadOrRootId,
        targetBot,
        lastRequestId: '',
        lastMessageId: input.messageId,
        orcaChatId: input.orcaChatId,
        orcaChatBoundAt: now,
        rootMessageId,
        threadId: input.threadId ?? (input.chatType === 'p2p' ? undefined : existing?.threadId),
        anchorKeys: anchors,
        botMessageIds,
        lastSenderRole: 'owner',
        createdAt: now,
        updatedAt: nextUpdatedAt
      })
    })
    this.emitSnapshot()
    return { binding, isExemptGroup }
  }

  /**
   * Public wrapper for OpenAPI tools (such as `lark_file_send`) to record outbound message anchors
   * (`botMessageIds` + `anchorKeys`) onto a non-owner-dm conversation binding.
   */
  async recordOutboundAnchors(
    conversationKey: string,
    reply: { messageId: string; rootId?: string; threadId?: string }
  ): Promise<void> {
    await this.store.load()
    await this.recordOutboundReplyAnchors(conversationKey, reply, {
      touchAt: this.now(),
      logLabel: `external outbound anchor writeback for ${conversationKey}`
    })
  }

  /**
   * Records a bot-sent outbound message's `messageId` / `rootId` / `threadId` onto its binding
   * (`botMessageIds` + `anchorKeys`), optionally advancing `updatedAt` monotonically.
   */
  private async recordOutboundReplyAnchors(
    conversationKey: string,
    reply: Pick<LarkReplyResult, 'messageId' | 'rootId' | 'threadId'>,
    options: { fallbackRootId?: string; touchAt?: number; logLabel: string }
  ): Promise<void> {
    if (!reply.messageId && !reply.rootId && !reply.threadId && options.touchAt === undefined) return
    await this.store
      .updateBinding(conversationKey, (b) => ({
        ...b,
        rootMessageId: b.rootMessageId ?? reply.rootId ?? options.fallbackRootId,
        threadId: b.threadId ?? reply.threadId,
        anchorKeys: collectBindingAnchors(b.anchorKeys, [
          reply.messageId ? `msg:${reply.messageId}` : undefined,
          reply.rootId ? `root:${reply.rootId}` : undefined,
          reply.rootId ? `msg:${reply.rootId}` : undefined,
          reply.threadId ? `thread:${reply.threadId}` : undefined
        ]),
        botMessageIds: collectBindingAnchors(b.botMessageIds, [
          reply.messageId ? reply.messageId : undefined
        ]),
        updatedAt: options.touchAt !== undefined ? Math.max(b.updatedAt, options.touchAt) : b.updatedAt
      }))
      .catch((err) => this.log(`${options.logLabel} failed: ${errText(err)}`))
  }

  private async bindRequestOrcaChatId(
    requestId: string,
    conversationKey: string,
    orcaChatId: string
  ): Promise<void> {
    // Always bind on the request record (even when sessionReuseEnabled === false) so
    // live progress polling and worker attribution work for every in-flight request.
    await this.store
      .updateRequest(requestId, (cur) => (cur.orcaChatId ? cur : { ...cur, orcaChatId }))
      .catch(() => undefined)
    if (this.isSessionReuseEnabled()) {
      const binding = this.store.getBinding(conversationKey)
      if (binding && !binding.orcaChatId) {
        await this.bindOrcaChatId(conversationKey, orcaChatId)
      }
    }
  }

  private async extendRequestDeadline(requestId: string, nextDeadlineAt: number): Promise<void> {
    await this.withRequestLock(requestId, async () => {
      const current = this.store.getRequest(requestId)
      if (!current || current.outcome || current.status === 'posted') return
      if (nextDeadlineAt <= current.deadlineAt) return
      await this.store.updateRequest(requestId, (cur) => ({
        ...cur,
        deadlineAt: nextDeadlineAt,
        updatedAt: this.now()
      }))
      this.scheduleTimeout(requestId, nextDeadlineAt - this.now())
    })
  }

  private async patchLiveProgressCard(
    requestId: string,
    liveProgress: LiveProgressSummary,
    lastPatchedHash?: string
  ): Promise<{ patched: boolean; cardHash?: string }> {
    return this.withRequestLock(requestId, async () => {
      if (this.isSettled(requestId)) return { patched: false }
      const current = this.store.getRequest(requestId)
      if (!current || !current.progressMessageId) return { patched: false }
      const bot = this.resolveBotConfig(current.feishuBotId)
      const transport = bot.transport
      if (!transport) return { patched: false }

      const card = this.buildCard(
        current,
        {
          stage: 'processing',
          progressHistory: current.progressHistory,
          liveProgress
        },
        bot.domain
      )
      const cardHash = createHash('sha256').update(JSON.stringify(card)).digest('hex')
      if (lastPatchedHash && cardHash === lastPatchedHash) {
        return { patched: false, cardHash }
      }
      await transport.patchCard(current.progressMessageId, card)
      return { patched: true, cardHash }
    })
  }

  private async bindOrcaChatId(conversationKey: string, orcaChatId: string, requestId?: string): Promise<void> {
    const boundAt = this.now()
    await this.store
      .updateBinding(conversationKey, (cur) => ({
        ...cur,
        orcaChatId,
        orcaChatBoundAt: boundAt
      }))
      .catch((err) => this.log(`failed to persist orcaChatId for ${conversationKey}: ${errText(err)}`))
    if (requestId) {
      await this.store
        .updateRequest(requestId, (cur) => (cur.orcaChatId ? cur : { ...cur, orcaChatId }))
        .catch(() => undefined)
    }
  }

  private async clearOrcaChatId(conversationKey: string): Promise<void> {
    await this.store
      .updateBinding(conversationKey, (cur) => {
        const next = { ...cur }
        delete next.orcaChatId
        delete next.orcaChatBoundAt
        return next
      })
      .catch((err) => this.log(`failed to clear stale orcaChatId for ${conversationKey}: ${errText(err)}`))
  }

  private scheduleAsyncOrcaChatResolution(
    conversationKey: string,
    targetBot: string,
    requestId: string
  ): void {
    const attemptAt = (idx: number): void => {
      if (this.disposed || idx >= this.sessionResolveDelaysMs.length) return
      const delay = this.sessionResolveDelaysMs[idx]
      const timer = setTimeout(() => {
        this.bgTimers.delete(timer)
        if (this.disposed) return
        void this.resolveAndBindOrcaChatId(conversationKey, targetBot, requestId).then((bound) => {
          if (!bound && !this.disposed) {
            attemptAt(idx + 1)
          }
        })
      }, Math.max(0, delay))
      const maybeUnref = timer as unknown as { unref?: () => void }
      maybeUnref.unref?.()
      this.bgTimers.add(timer)
    }
    attemptAt(0)
  }

  private async resolveAndBindOrcaChatId(
    conversationKey: string,
    targetBot: string,
    requestId: string
  ): Promise<boolean> {
    const current = this.store.getBinding(conversationKey)
    if (!current || current.orcaChatId) return Boolean(current?.orcaChatId)
    const client = this.isSessionReuseEnabled() ? this.getSessionClient() : null
    if (!client) return false
    try {
      const chatId = await client.resolveChatIdFromWebhookRun({ targetBot, requestId, conversationKey })
      if (!chatId) return false
      await this.bindOrcaChatId(conversationKey, chatId, requestId)
      return true
    } catch {
      return false
    }
  }

  /**
   * Zero-cost fast path from `x-orca-session-id` header hint, plus lazy fallback CLI lookup.
   * Always records `orcaChatId` on the request/binding when the header hint is present (even when
   * `sessionReuseEnabled` is false) so management-action caller authorization can trace session ownership.
   */
  private async maybeBindSessionFromCallback(
    record: BridgeRequestRecord,
    orcaSessionIdHint?: string
  ): Promise<void> {
    const hinted = parseOrcaSessionIdHint(orcaSessionIdHint)
    if (hinted) {
      if (!record.orcaChatId) {
        await this.store
          .updateRequest(record.requestId, (cur) => (cur.orcaChatId ? cur : { ...cur, orcaChatId: hinted }))
          .catch(() => undefined)
      }
      const binding = this.store.getBinding(record.conversationKey)
      if (binding && !binding.orcaChatId) {
        await this.bindOrcaChatId(record.conversationKey, hinted)
      }
      return
    }
    if (!this.isSessionReuseEnabled()) return
    const binding = this.store.getBinding(record.conversationKey)
    if (!binding || binding.orcaChatId) return
    // Non-blocking fallback lookup when callback arrives before async resolution succeeded.
    void this.resolveAndBindOrcaChatId(record.conversationKey, record.targetBot, record.requestId)
  }

  /**
   * 4-layer caller authorization preventing non-Owner group members from invoking sensitive
   * management actions (`lark_exempt_groups_list`, `lark_exempt_groups_update`, or `auto_exempt`
   * side effects on `lark_chat_create` / `lark_chat_add_members`).
   */
  async authorizeManagementCaller(params: {
    requestId?: string
    conversationKey?: string
    orcaSessionIdHint?: string
  }): Promise<{ allowed: true } | { allowed: false; reason: string; message: string }> {
    await this.store.load()
    const isInFlightMember = (r: BridgeRequestRecord): boolean =>
      r.kind !== 'notify' &&
      r.senderRole === 'member' &&
      (r.status === 'received' || r.status === 'dispatched')

    const deny = (reason: string, message: string) => ({ allowed: false as const, reason, message })
    const allRequests = this.store.listAllRequests()

    // Layer 1: explicit request_id / conversation_key.
    const reqId = params.requestId?.trim()
    if (reqId) {
      const rec = this.store.getRequest(reqId)
      if (rec?.senderRole === 'member') {
        return deny('member_request_id', '仅本机 Owner 会话可执行豁免群管理或自动豁免操作，已拦截群成员会话请求。')
      }
    }
    const convKey = params.conversationKey?.trim()
    if (convKey) {
      if (allRequests.some((r) => r.conversationKey === convKey && isInFlightMember(r))) {
        return deny('member_in_flight_conversation', '当前对话存在进行中的非 Owner 群成员请求，已拒绝管理操作。')
      }
      const binding = this.store.getBinding(convKey)
      if (binding?.lastSenderRole === 'member') {
        return deny('member_conversation_binding', '当前对话最近触发者为非 Owner 群成员，已拒绝管理操作。')
      }
    }

    // Layer 2: unforgeable `x-orca-session-id` HTTP header injected by scripts/mcp-bridge.mjs.
    const sessionUuid = parseOrcaSessionIdHint(params.orcaSessionIdHint)
    if (sessionUuid) {
      const sessionBindings = this.store
        .listBindings()
        .filter((b) => b.orcaChatId === sessionUuid)
        .sort((a, b) => b.updatedAt - a.updatedAt)
      const sessionRequests = allRequests
        .filter((r) => r.kind !== 'notify' && r.orcaChatId === sessionUuid)
        .sort((a, b) => b.createdAt - a.createdAt || b.updatedAt - a.updatedAt)
      const sessionBindingKeys = new Set(sessionBindings.map((b) => b.conversationKey))

      if (
        sessionRequests.some(isInFlightMember) ||
        allRequests.some((r) => sessionBindingKeys.has(r.conversationKey) && isInFlightMember(r))
      ) {
        return deny('member_in_flight_session', '当前 Orca 会话正在处理非 Owner 群成员请求，已拒绝管理操作。')
      }

      const latestBinding = sessionBindings[0]
      const latestReq = sessionRequests[0]
      if (latestBinding || latestReq) {
        const bindingTs = latestBinding?.updatedAt ?? -1
        const reqTs = latestReq?.createdAt ?? -1
        if (latestBinding?.lastSenderRole === 'member' && bindingTs >= reqTs) {
          return deny('member_session_binding', '当前 Orca 会话最近由非 Owner 群成员触发，已拒绝管理操作。')
        }
        if (latestReq?.senderRole === 'member' && reqTs >= bindingTs) {
          return deny('member_session_request', '当前 Orca 会话最近由非 Owner 群成员触发，已拒绝管理操作。')
        }
        return { allowed: true }
      }

      // Close the initial 2s unbound Webhook window: if this session is not yet bound to any known
      // conversation, check whether there are any unbound in-flight member webhook requests.
      const unboundInFlightMembers = allRequests.filter(
        (r) => isInFlightMember(r) && !r.orcaChatId && !this.store.getBinding(r.conversationKey)?.orcaChatId
      )
      if (unboundInFlightMembers.length > 0) {
        const sessionClient = this.getSessionClient()
        if (!sessionClient) {
          return deny(
            'member_session_unverifiable',
            '当前存在未完成会话绑定的非 Owner 群成员请求且无法校验调用会话，按安全策略拒绝管理操作；请稍后重试。'
          )
        }
        let anyUnresolved = false
        for (const memberReq of unboundInFlightMembers) {
          const resolved = await sessionClient
            .resolveChatIdFromWebhookRun({
              targetBot: memberReq.targetBot,
              requestId: memberReq.requestId,
              conversationKey: memberReq.conversationKey
            })
            .catch(() => null)
          if (resolved) {
            await this.bindOrcaChatId(memberReq.conversationKey, resolved, memberReq.requestId)
            if (resolved === sessionUuid) {
              return deny('member_session_resolved', '经校验当前会话属于非 Owner 群成员请求，已拒绝管理操作。')
            }
          } else {
            anyUnresolved = true
          }
        }
        if (anyUnresolved) {
          return deny(
            'member_session_unverifiable',
            '当前存在尚未绑定完成的非 Owner 群成员请求，暂时拒绝管理操作以防越权；请稍后重试。'
          )
        }
      }
      return { allowed: true }
    }

    // Layer 3: neither x-orca-session-id nor conversation_key/request_id was provided.
    if (!convKey && !reqId) {
      if (allRequests.some(isInFlightMember)) {
        return deny(
          'member_in_flight_unidentified',
          '当前存在进行中的非 Owner 群成员请求且调用来源未携带会话标识，按安全策略拒绝管理操作。'
        )
      }
    }

    return { allowed: true }
  }

  private isSettled(requestId: string): boolean {
    const current = this.store.getRequest(requestId)
    return !current || Boolean(current.outcome) || current.status === 'posted'
  }

  private async releaseClaim(messageId: string, feishuBotId = DEFAULT_FEISHU_BOT_ID): Promise<void> {
    await this.store.releaseMessageId(messageId, feishuBotId).catch((err) => {
      this.log(`dedupe claim rollback failed for message_id=${messageId}: ${errText(err)}`)
    })
  }

  /** Receives interim progress callback from Bot MCP scoped strictly by `requestId`. */
  async handleBotProgress(input: {
    requestId: string
    text: string
    stage?: string
    orcaSessionIdHint?: string
  }): Promise<CallbackOutcome> {
    await this.store.load()
    const result = await this.withRequestLock(input.requestId, async (): Promise<CallbackOutcome> => {
      const existing = this.store.getRequest(input.requestId)
      if (!existing || existing.kind === 'notify') {
        return { ok: false, code: 'not_found', message: `Unknown request_id: ${input.requestId}` }
      }
      if (existing.status === 'posted' || existing.outcome) return alreadySettled(existing)

      await this.maybeBindSessionFromCallback(existing, input.orcaSessionIdHint)

      const at = this.now()
      const updated = await this.store.updateRequest(input.requestId, (cur) => ({
        ...cur,
        status: 'dispatched',
        progressHistory: [...cur.progressHistory, { at, stage: input.stage, text: input.text }],
        updatedAt: at
      }))

      const bot = this.resolveBotConfig(existing.feishuBotId)
      const transport = bot.transport
      const latestLiveProgress = this.livePoller.getLatestLiveProgress(existing.requestId)
      if (updated?.progressMessageId && transport) {
        const card = this.buildCard(
          updated,
          {
            stage: 'processing',
            progressHistory: updated.progressHistory,
            ...(latestLiveProgress ? { liveProgress: latestLiveProgress } : {})
          },
          bot.domain
        )
        const cardHash = createHash('sha256').update(JSON.stringify(card)).digest('hex')
        let patchedOk = false
        await transport
          .patchCard(updated.progressMessageId, card)
          .then(() => {
            patchedOk = true
          })
          .catch((err) => {
            this.log(`patch progress card failed for ${updated.requestId}: ${errText(err)}`)
          })
        this.livePoller.recordManualPatch(updated.requestId, patchedOk ? cardHash : undefined, at)
      } else {
        this.livePoller.recordManualPatch(existing.requestId, undefined, at)
      }
      return { ok: true }
    })
    if (result.ok) this.emitSnapshot()
    return result
  }

  /** Receives final answer callback from Bot MCP scoped strictly by `requestId`. */
  async handleBotComplete(input: {
    requestId: string
    answer: string
    orcaSessionIdHint?: string
    patchOnly?: boolean
  }): Promise<CallbackOutcome> {
    await this.store.load()
    return this.transitionTerminal(
      input.requestId,
      'completed',
      () => ({ finalAnswer: input.answer }),
      input.orcaSessionIdHint,
      { patchOnly: input.patchOnly }
    )
  }

  /** Receives explicit failure callback from Bot MCP scoped strictly by `requestId`. */
  async handleBotFail(input: {
    requestId: string
    error: string
    orcaSessionIdHint?: string
    patchOnly?: boolean
  }): Promise<CallbackOutcome> {
    await this.store.load()
    return this.transitionTerminal(
      input.requestId,
      'failed',
      () => ({ errorMessage: input.error }),
      input.orcaSessionIdHint,
      { patchOnly: input.patchOnly }
    )
  }

  /** Marks an overdue in-flight request as timed out and updates its Feishu card. */
  async handleTimeout(requestId: string): Promise<boolean> {
    await this.store.load()
    // Live preparation is bounded by its own deadlines; its response window starts at dispatch.
    if (this.preparingRequestIds.has(requestId)) return false
    const stallSec = this.resolveRequestTimeoutSec()
    const stallMs = stallSec * 1000
    const hardCapMs = this.resolveMaxRequestDurationMs(stallMs)
    const res = await this.transitionTerminal(requestId, 'timeout', (existing) => {
      const reqStartMs = existing.dispatchedAt ?? existing.createdAt
      const hitHardCap = this.now() >= reqStartMs + hardCapMs
      if (hitHardCap) {
        return {
          errorMessage: `任务持续运行已达最大追踪上限（${Math.round(hardCapMs / 60_000)} 分钟，超时终止追踪，request_id: ${requestId}）。后台任务可能仍在 Orca 中运行，完成后可通过推送送达。`
        }
      }
      return {
        errorMessage: `连续 ${stallSec} 秒未检测到新进展，等待 ${existing.targetBot} 超时（request_id: ${requestId}）。请检查 Orca 中该轮运行状态后重试；若 Bot 稍后回传结果，将原地更新本卡并送达。`
      }
    })
    return res.ok || res.code === 'delivery_failed'
  }

  /**
   * Re-attempts Feishu delivery of terminal results that could not be posted earlier (transport
   * offline, e.g. a timeout recovered during startup before connecting, or every send failed).
   */
  async flushPendingDeliveries(feishuBotId?: string): Promise<string[]> {
    await this.store.load()
    const delivered: string[] = []
    for (const req of this.store.listAllRequests()) {
      if (!req.outcome || req.status === 'posted') continue
      if (feishuBotId && (req.feishuBotId ?? DEFAULT_FEISHU_BOT_ID) !== feishuBotId) continue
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
    const binding = this.store.getBinding(input.conversationKey)
    if (!binding) {
      return {
        ok: false,
        code: 'not_found',
        message:
          'Unknown conversation_key: no Feishu conversation is bound to it. Use the conversation_key from a Feishu webhook payload.'
      }
    }
    const bot = this.resolveBotConfig(binding.feishuBotId)
    // Group conversations are always notified in their original group thread, regardless of
    // groupReplyMode (owner-dm only governs request cards and late results).
    const decision = this.evaluateNotifyTarget(binding, bot)
    if (!decision.allowed) {
      this.log(`notify rejected (${decision.reason}) for ${binding.targetBot} ${binding.chatType} conversation`)
      return { ok: false, code: 'forbidden', message: decision.message }
    }
    const transport = bot.transport
    if (!transport) {
      return {
        ok: false,
        code: 'unavailable',
        message: 'Feishu transport is not connected; reconnect the Lark Bot bridge in Orca and retry.'
      }
    }

    const notifyId = `ntf_${randomUUID()}`
    const threaded = !binding.threadOrRootId.startsWith('dm:') || Boolean(binding.threadId)
    const card = buildNotifyCard({ botName: binding.targetBot, notifyId, text: input.text })
    let reply: LarkReplyResult | undefined
    let errorMessage: string | undefined
    try {
      reply = await this.postNewMessage(
        transport,
        {
          chatId: binding.chatId,
          anchorMessageId: threaded ? (binding.rootMessageId ?? binding.lastMessageId) : undefined,
          replyInThread: threaded
        },
        card,
        notifyId
      )
    } catch (err) {
      errorMessage = errText(err)
    }

    const at = this.now()
    await this.store
      .saveRequest({
        requestId: notifyId,
        feishuBotId: bot.id,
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
      })
      .catch(() => {
        this.log(`notify ${notifyId} history write failed`)
      })
    if (!errorMessage) {
      // Keep actively-notified conversations fresh and record the notify card message_id as an
      // outbound anchor (so replying to it, even after top-level sendCard fallback, matches this bot).
      await this.recordOutboundReplyAnchors(
        binding.conversationKey,
        reply ?? { messageId: '' },
        { touchAt: at, logLabel: `notify ${notifyId} binding anchor writeback` }
      )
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
    target: Pick<ConversationBinding, 'chatId' | 'chatType' | 'tenantAppScope'>,
    bot: BotEngineConfig
  ): NotifyTargetDecision {
    return evaluateNotifyTarget(target, {
      ownerState: this.store.getOwnerState(bot.id),
      allowedChatIds: bot.exemptGroups.map((g) => g.chatId),
      appScope: buildAppScope(bot.domain, bot.appId)
    })
  }

  /** Late-result guard for owner-DM requests: same app, and the recorded Owner is still the paired Owner. */
  private evaluateOwnerDmTarget(
    ownerDm: NonNullable<BridgeRequestRecord['ownerDm']>,
    tenantAppScope: string,
    bot: BotEngineConfig
  ): NotifyTargetDecision {
    const owner = this.store.getOwnerState(bot.id)
    const appScope = buildAppScope(bot.domain, bot.appId)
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
        message: 'The Owner this request replied to privately is no longer paired (re-paired or revoked).'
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
   * complete/fail that arrives after the request already timed out:
   * - Default (`patchOnly` falsy): best-effort in-place PATCH of `existing.progressMessageId`
   *   AND post the result to the original conversation as a new message (subject to the same
   *   Owner DM / group allowlist guard).
   * - Explicit `patchOnly: true`: require `existing.progressMessageId`, PATCH it in place with
   *   zero new messages, and update storage.json.
   * Delivered once; later callbacks get `already_settled`.
   */
  private async deliverLateResult(
    existing: BridgeRequestRecord,
    outcome: 'completed' | 'failed',
    detail: { finalAnswer?: string; errorMessage?: string },
    options?: { patchOnly?: boolean }
  ): Promise<CallbackOutcome> {
    const requestId = existing.requestId
    if (this.lateDeliveries.has(requestId)) {
      return {
        ok: false,
        code: 'already_settled',
        message: `A late result for request ${requestId} is already being delivered.`
      }
    }
    const bot = this.resolveBotConfig(existing.feishuBotId)
    const transport = bot.transport
    if (!transport) {
      return {
        ok: false,
        code: 'unavailable',
        message: `Request ${requestId} timed out and the Feishu transport is not connected, so the late result was not delivered; retry after reconnecting.`
      }
    }
    const binding = this.store.getBinding(existing.conversationKey)
    const tenantAppScope = binding?.tenantAppScope ?? buildAppScope(bot.domain, bot.appId)
    // Owner-DM requests (group trigger in owner-dm mode) must stay private: the late result goes
    // to the Owner's DM, never the source group, and only while that Owner is still paired.
    const decision = existing.ownerDm
      ? this.evaluateOwnerDmTarget(existing.ownerDm, tenantAppScope, bot)
      : this.evaluateNotifyTarget({ chatId: existing.chatId, chatType: existing.chatType, tenantAppScope }, bot)
    if (!decision.allowed) {
      this.log(`late ${outcome} for ${requestId} rejected (${decision.reason})`)
      return {
        ok: false,
        code: 'forbidden',
        message: `Request ${requestId} timed out and its conversation can no longer receive messages: ${decision.message}`
      }
    }

    if (options?.patchOnly && !existing.progressMessageId) {
      return {
        ok: false,
        code: 'invalid_params',
        message: `Request ${requestId} has no progressMessageId to patch in place.`
      }
    }

    this.lateDeliveries.add(requestId)
    try {
      if (options?.patchOnly) {
        const patchedCard = this.buildCard(
          existing,
          {
            stage: outcome,
            progressHistory: existing.progressHistory,
            finalAnswer: detail.finalAnswer,
            errorMessage: detail.errorMessage,
            note: '已核实最新状态并原地更新此卡片。'
          },
          bot.domain
        )
        try {
          await transport.patchCard(existing.progressMessageId!, patchedCard)
        } catch (err) {
          this.log(`late patch_only ${outcome} for ${requestId} failed: ${errText(err)}`)
          return {
            ok: false,
            code: 'delivery_failed',
            message: `Request ${requestId} timed out and in-place PATCH failed: ${errText(err)}`
          }
        }
        if (outcome === 'completed' && !existing.ownerDm) {
          await transport.addReaction(existing.messageId, 'DONE').catch((err) => {
            this.log(`late DONE reaction failed for ${requestId}: ${errText(err)}`)
          })
        }
        const at = this.now()
        await this.store.updateRequest(requestId, (cur) => ({
          ...cur,
          status: 'posted',
          outcome,
          finalAnswer: detail.finalAnswer ?? cur.finalAnswer,
          errorMessage: outcome === 'completed' ? undefined : detail.errorMessage,
          deliveredLate: true,
          deliveryError: undefined,
          replyMessageId: existing.progressMessageId || cur.replyMessageId,
          completedAt: at,
          postedAt: at,
          updatedAt: at
        }))
        this.log(`late ${outcome} for ${requestId} patched existing progress card in place`)
        this.emitSnapshot()
        return {
          ok: true,
          delivery: 'patched',
          patched_progress_card: true,
          message: `Request ${requestId} progress card was patched in place with the latest ${
            outcome === 'completed' ? 'answer' : 'error'
          }.`
        }
      }

      let patchedProgressCard = false
      if (existing.progressMessageId) {
        const inPlaceCard = this.buildCard(
          existing,
          {
            stage: outcome,
            progressHistory: existing.progressHistory,
            finalAnswer: detail.finalAnswer,
            errorMessage: detail.errorMessage,
            note: '该请求此前已等待超时，已同步更新为最新结果。'
          },
          bot.domain
        )
        await transport
          .patchCard(existing.progressMessageId, inPlaceCard)
          .then(() => {
            patchedProgressCard = true
          })
          .catch((err) => {
            this.log(`best-effort late in-place PATCH failed for ${requestId}: ${errText(err)}`)
          })
      }

      const card = this.buildCard(
        existing,
        {
          stage: outcome,
          progressHistory: existing.progressHistory,
          finalAnswer: detail.finalAnswer,
          errorMessage: detail.errorMessage,
          note: '该请求此前已等待超时，以下是 Bot 稍后回传的结果。'
        },
        bot.domain
      )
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
                anchorMessageId: existing.rootId ?? existing.messageId,
                replyInThread: Boolean(existing.threadId || existing.rootId || existing.parentId || existing.chatType === 'group')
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
      await this.store.updateRequest(requestId, (cur) => ({
        ...cur,
        status: 'posted',
        outcome,
        finalAnswer: detail.finalAnswer ?? cur.finalAnswer,
        // The timeout notice no longer describes a completed request.
        errorMessage: outcome === 'completed' ? undefined : detail.errorMessage,
        deliveredLate: true,
        deliveryError: undefined,
        replyMessageId: reply.messageId || cur.replyMessageId,
        rootId: reply.rootId ?? cur.rootId,
        threadId: reply.threadId ?? cur.threadId,
        repliedInThread: reply.repliedInThread,
        completedAt: at,
        postedAt: at,
        updatedAt: at
      }))
      if (!existing.ownerDm) {
        await this.recordOutboundReplyAnchors(existing.conversationKey, reply, {
          fallbackRootId: existing.rootId,
          touchAt: at,
          logLabel: `late ${outcome} binding anchor writeback for ${requestId}`
        })
      }
      this.log(`late ${outcome} for ${requestId} delivered as a new Feishu message (patched_progress_card=${patchedProgressCard})`)
      this.emitSnapshot()
      return {
        ok: true,
        delivery: 'new_message',
        patched_progress_card: patchedProgressCard,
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

  /**
   * Reserves an ordered per-conversation dispatch ticket synchronously before async preparation
   * (card send / context lookup / media download), so handoff order always matches acceptance order.
   */
  private reserveConversationDispatchTicket(conversationKey: string): {
    waitForTurn: () => Promise<void>
    release: () => void
  } {
    const prev = this.conversationDispatchChains.get(conversationKey) ?? Promise.resolve()
    let releaseTurn!: () => void
    const myTurn = new Promise<void>((resolve) => {
      releaseTurn = resolve
    })
    this.conversationDispatchChains.set(conversationKey, myTurn)
    let released = false
    const release = (): void => {
      if (released) return
      released = true
      releaseTurn()
      if (this.conversationDispatchChains.get(conversationKey) === myTurn) {
        this.conversationDispatchChains.delete(conversationKey)
      }
    }
    return {
      waitForTurn: async () => {
        await prev
      },
      release
    }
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
    bot: BotEngineConfig,
    ownerState: OwnerPairingState,
    senderRole: 'owner' | 'member'
  ): BridgeRequestRecord['ownerDm'] {
    if (senderRole === 'member') return undefined
    if (msg.chatType !== 'group' || bot.groupReplyMode !== 'owner-dm') return undefined
    if (!ownerState.ownerOpenId || msg.senderOpenId !== ownerState.ownerOpenId) return undefined
    return { chatId: ownerState.ownerDmChatId, openId: ownerState.ownerOpenId }
  }

  /** Builds a stage card for `record`, adding the source jump-back block for owner-DM replies. */
  private buildCard(
    record: BridgeRequestRecord,
    params: Omit<BuildProgressCardParams, 'botName' | 'requestId' | 'promptPreview' | 'source'>,
    domain?: string
  ): Record<string, unknown> {
    const resolvedDomain = domain ?? this.resolveBotConfig(record.feishuBotId).domain
    return buildStageCard({
      ...params,
      botName: record.targetBot,
      requestId: record.requestId,
      promptPreview: record.promptText,
      source: record.ownerDm ? { chatId: record.chatId, domain: resolvedDomain } : undefined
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
    detail: (existing: BridgeRequestRecord) => { finalAnswer?: string; errorMessage?: string },
    orcaSessionIdHint?: string,
    options?: { patchOnly?: boolean }
  ): Promise<CallbackOutcome> {
    return this.withRequestLock(requestId, async (): Promise<CallbackOutcome> => {
      const existing = this.store.getRequest(requestId)
      if (!existing || existing.kind === 'notify') {
        return { ok: false, code: 'not_found', message: `Unknown request_id: ${requestId}` }
      }
      if (outcome !== 'timeout') {
        await this.maybeBindSessionFromCallback(existing, orcaSessionIdHint)
      }
      // complete/fail after a timeout: deliver once instead of dropping it.
      // Runs inside the request queue, so it cannot race a pending timeout-card flush.
      if (existing.outcome === 'timeout' && outcome !== 'timeout' && !existing.deliveredLate) {
        return this.deliverLateResult(existing, outcome, detail(existing), options)
      }
      if (existing.status === 'posted' || existing.outcome) return alreadySettled(existing)

      const completedAt = this.now()
      const { finalAnswer, errorMessage } = detail(existing)
      // Intermediate state persistence: `completed` | `failed` | `timeout` before posting to Feishu.
      const staged = await this.store.updateRequest(requestId, (cur) => ({
        ...cur,
        status: outcome,
        outcome,
        finalAnswer: finalAnswer ?? cur.finalAnswer,
        errorMessage: errorMessage ?? cur.errorMessage,
        completedAt,
        updatedAt: completedAt
      }))
      if (!staged) {
        return { ok: false, code: 'not_found', message: `Unknown request_id: ${requestId}` }
      }
      // Only once the outcome is durable: a failed write above keeps the timeout armed and the
      // request unsettled (in memory and on disk), so a retried callback can still settle it.
      this.clearTimer(requestId)
      this.livePoller.notifyRequestSettled(requestId)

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
    const bot = this.resolveBotConfig(staged.feishuBotId)
    const transport = bot.transport
    if (!transport) {
      return this.recordDeliveryFailure(staged, 'Feishu transport not connected')
    }

    const card = this.buildCard(
      staged,
      {
        stage: outcome,
        progressHistory: staged.progressHistory,
        finalAnswer: staged.finalAnswer,
        errorMessage: staged.errorMessage
      },
      bot.domain
    )

    let replyMessageId: string | undefined
    let repliedInThread = staged.repliedInThread
    let fallbackReply: LarkReplyResult | undefined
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
            messageId: staged.messageId,
            card,
            replyInThread: Boolean(staged.threadId || staged.rootId || staged.parentId || staged.chatType === 'group'),
            uuid: terminalUuid
          })
          fallbackReply = reply
          replyMessageId = reply.messageId
          repliedInThread = reply.repliedInThread
        }
      } catch (err) {
        lastError = errText(err)
      }
    }
    if (!replyMessageId) {
      return this.recordDeliveryFailure(staged, lastError || 'Feishu returned no message_id')
    }

    if (!staged.ownerDm) {
      await this.recordOutboundReplyAnchors(
        staged.conversationKey,
        fallbackReply ?? { messageId: replyMessageId, rootId: staged.rootId, threadId: staged.threadId },
        {
          fallbackRootId: staged.rootId,
          logLabel: `terminal binding anchor writeback for ${staged.requestId}`
        }
      )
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
      rootId: fallbackReply?.rootId ?? cur.rootId,
      threadId: fallbackReply?.threadId ?? cur.threadId,
      repliedInThread: repliedInThread ?? cur.repliedInThread,
      deliveryError: undefined,
      postedAt,
      updatedAt: postedAt
    }))
    return { ok: true }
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
