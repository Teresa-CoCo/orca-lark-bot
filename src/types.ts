/** Default seconds before an unanswered Bot request times out (10 minutes). */
export const DEFAULT_REQUEST_TIMEOUT_SEC = 600
export const MIN_REQUEST_TIMEOUT_SEC = 5
export const MAX_REQUEST_TIMEOUT_SEC = 3600

/**
 * Validates a request timeout coming from the panel / bridge.updateSettings.
 * Returns the integer seconds, or an error message when it is not an integer within range.
 */
export function validateRequestTimeoutSec(
  value: unknown
): { ok: true; value: number } | { ok: false; error: string } {
  const num = typeof value === 'string' && value.trim() !== '' ? Number(value.trim()) : value
  if (typeof num !== 'number' || !Number.isInteger(num)) {
    return { ok: false, error: `requestTimeoutSec must be an integer between ${MIN_REQUEST_TIMEOUT_SEC} and ${MAX_REQUEST_TIMEOUT_SEC}` }
  }
  if (num < MIN_REQUEST_TIMEOUT_SEC || num > MAX_REQUEST_TIMEOUT_SEC) {
    return { ok: false, error: `requestTimeoutSec must be between ${MIN_REQUEST_TIMEOUT_SEC} and ${MAX_REQUEST_TIMEOUT_SEC} seconds (got ${num})` }
  }
  return { ok: true, value: num }
}

export type BridgeRequestStatus =
  | 'received'
  | 'dispatched'
  | 'completed'
  | 'failed'
  | 'timeout'
  | 'posted'

export type BridgeRequestOutcome = 'completed' | 'failed' | 'timeout'

/**
 * `request`: a Feishu message that woke an Orca Bot (bound to `request_id`).
 * `notify`: a proactive Bot -> Feishu push via `lark_bridge_notify` (bound to `conversation_key` only).
 */
export type BridgeRecordKind = 'request' | 'notify'

export type FeishuChatType = 'p2p' | 'group'

export type TransportMode = 'auto' | 'direct' | 'node-sdk'

/** Where group-originated request cards go: the group thread (default) or the Owner's private DM. */
export type GroupReplyMode = 'in-place' | 'owner-dm'

export function isGroupReplyMode(value: unknown): value is GroupReplyMode {
  return value === 'in-place' || value === 'owner-dm'
}

export const DEFAULT_FEISHU_BOT_ID = 'default'
export const MAX_BINDING_ANCHOR_KEYS = 16

export type OwnerMode = 'isolated' | 'shared'

export function isOwnerMode(value: unknown): value is OwnerMode {
  return value === 'isolated' || value === 'shared'
}

export interface ExemptGroupEntry {
  chatId: string
  /** Auto-fetched group name or user-provided note. */
  name?: string
  /** Default false (only paired Owner may @bot); opt-in to allow other group members to @bot. */
  allowNonOwner?: boolean
  addedAt: number
}

export interface FeishuBotRouteMeta {
  /** Stable key matching secrets:own `feishu.bot.<botId>.webhook.route.<id>`. */
  id: string
  /** Target Orca Bot name, e.g. Coder. */
  name: string
  /** Masked preview only (e.g. `https://hooks.orca.sh/…`); never stores plaintext URL. */
  webhookPreview?: string
}

export interface SharedOwnerState {
  ownerUnionId?: string
  pairedAt?: number
  sourceBotId?: string
}

export interface BridgeGlobalConfig {
  /** Default true: reuse Orca Bot chat sessions across Feishu thread replies. */
  sessionReuseEnabled: boolean
}

export interface FeishuBotProfile {
  id: string
  name: string
  enabled: boolean
  appId: string
  domain: string
  defaultTargetBot: string
  defaultWebhookPreview?: string
  extraRoutes: FeishuBotRouteMeta[]
  exemptGroups: ExemptGroupEntry[]
  allowGroupPrefixWithoutMention: boolean
  /** Default true (`!== false`): continue exempt-group threads without re-@mentioning the bot. */
  allowGroupThreadWithoutMention?: boolean
  groupReplyMode: GroupReplyMode
  ownerMode: OwnerMode
  ownerPairing: OwnerPairingState
  createdAt: number
  updatedAt: number
}

export interface BridgeBotsConfigV2 {
  version: 2
  bots: FeishuBotProfile[]
  sharedOwner?: SharedOwnerState
  global?: BridgeGlobalConfig
}

export interface FeishuChatSummary {
  chatId: string
  name: string
  description?: string
  avatar?: string
  ownerId?: string
}

export type FetchFeishuChatsResult =
  | { ok: true; chats: FeishuChatSummary[]; hasMore?: boolean }
  | {
      ok: false
      code: 'permission_denied' | 'unconfigured' | 'bot_not_found' | 'api_error'
      feishuCode?: number
      missingScopes?: string[]
      applyUrl?: string
      message: string
    }

export type ConnectionState =
  | 'unconfigured'
  | 'offline'
  | 'connecting'
  | 'connected'
  | 'error'

export interface BridgeSettings {
  appId: string
  domain: string
  targetBot: string
  webhookUrl: string
  botRoutes: string
  allowedChatIds: string
  transportMode: TransportMode
  callbackPort: number
  requestTimeoutSec: number
  autoConnect: boolean
  /** Owner may trigger `/<BotName>` in allowed groups without @bot (needs scope `im:message.group_msg`). */
  allowGroupPrefixWithoutMention: boolean
  groupReplyMode: GroupReplyMode
}

export interface BotRouteEntry {
  name: string
  webhookUrl: string
  isDefault: boolean
}

export interface BotRouteSummary {
  name: string
  webhookConfigured: boolean
  webhookUrlPreview: string
  isDefault: boolean
}

export interface ProgressEntry {
  at: number
  stage?: string
  text: string
}

export interface BridgeRequestRecord {
  requestId: string
  /** Owning Feishu bot instance id; absent on legacy records (treated as `'default'`). */
  feishuBotId?: string
  /** Absent on records persisted before proactive notify existed; treated as `request`. */
  kind?: BridgeRecordKind
  messageId: string
  chatId: string
  chatType: FeishuChatType
  rootId?: string
  parentId?: string
  threadId?: string
  conversationKey: string
  senderOpenId: string
  senderName?: string
  /** `'owner'` (default) or `'member'` (exempt group with `allowNonOwner: true`). */
  senderRole?: 'owner' | 'member'
  rawText: string
  promptText: string
  targetBot: string
  status: BridgeRequestStatus
  outcome?: BridgeRequestOutcome
  progressMessageId?: string
  replyMessageId?: string
  repliedInThread?: boolean
  reactionId?: string
  /** Present when a group request is answered privately in the Owner DM (`groupReplyMode: owner-dm`). */
  ownerDm?: { chatId?: string; openId: string }
  /** Orca Bot chat session UUID bound to this request when session reuse is active. */
  orcaChatId?: string
  /** True when this request was delivered into an existing Orca Bot chat session via `orca agent send`. */
  sessionReused?: boolean
  progressHistory: ProgressEntry[]
  finalAnswer?: string
  errorMessage?: string
  /** Set while a terminal result could not be delivered to Feishu yet (retried on reconnect). */
  deliveryError?: string
  /** Set when complete/fail arrived after the request timed out and was posted as a new message. */
  deliveredLate?: boolean
  createdAt: number
  updatedAt: number
  dispatchedAt?: number
  completedAt?: number
  postedAt?: number
  deadlineAt: number
}

export interface ConversationBinding {
  conversationKey: string
  /** Owning Feishu bot instance id; absent on legacy records (treated as `'default'`). */
  feishuBotId?: string
  tenantAppScope: string
  chatId: string
  chatType: FeishuChatType
  threadOrRootId: string
  targetBot: string
  lastRequestId: string
  lastMessageId: string
  /** Bound Orca Bot chat session UUID for cross-turn thread reuse. */
  orcaChatId?: string
  orcaChatBoundAt?: number
  /** Root message id (`om_...`) of the Feishu thread/topic. */
  rootMessageId?: string
  /** Feishu thread id (`omt_...`) once created. */
  threadId?: string
  /** Bounded list (<= 16) of topic anchors (`thread:...`, `root:...`, `msg:...`). */
  anchorKeys?: string[]
  /** Bounded list (<= 16) of Feishu outbound message_ids sent by this bot in this binding. */
  botMessageIds?: string[]
  /** Role of the most recent inbound trigger (`'owner'` or `'member'`), used for management caller auth. */
  lastSenderRole?: 'owner' | 'member'
  createdAt: number
  updatedAt: number
}

export interface PendingPairingCode {
  code: string
  createdAt: number
  expiresAt: number
  attempts: number
  maxAttempts: number
}

export interface OwnerPairingState {
  ownerOpenId?: string
  /** Cross-app user identity in the same Feishu tenant (`sender.sender_id.union_id`), used for shared ownerMode. */
  ownerUnionId?: string
  ownerDmChatId?: string
  pairedAt?: number
  pendingCode?: PendingPairingCode
  /**
   * open_id of the person who confirmed one-click app creation. It is NOT an Owner: it only
   * becomes `ownerOpenId` when the first DM sender of the same app is exactly this open_id.
   */
  expectedOwnerOpenId?: string
  /** App the expectation belongs to; ignored for any other configured app. */
  expectedOwnerAppId?: string
  expectedOwnerSetAt?: number
  /** Last time a different account DMed the bot while the expectation was pending. */
  expectedOwnerMismatchAt?: number
}

export type AppRegistrationState = 'idle' | 'waiting' | 'succeeded' | 'failed' | 'cancelled'

/** One-click Feishu app creation progress, shown in the panel. Never carries secrets. */
export interface AppRegistrationSnapshot {
  state: AppRegistrationState
  /** Link to open and confirm (only while waiting). */
  verificationUrl?: string
  startedAt?: number
  expiresAt?: number
  brand?: 'feishu' | 'lark'
  /** Created App ID (succeeded). */
  appId?: string
  /** Whether the creator's open_id was returned and stored as the expected Owner. */
  ownerPrebound?: boolean
  /** Pre-filled link to add missing scopes/events to the created app. */
  followUpUrl?: string
  /** Developer console page of the created app. */
  consoleUrl?: string
  errorCode?: string
  error?: string
  finishedAt?: number
}

/** Facts the setup wizard needs from the worker runtime. */
export interface SetupSnapshot {
  /** Plugin folder as seen by the running worker, or null when it could not be verified. */
  pluginDir: string | null
  /** Absolute path of scripts/mcp-bridge.mjs, or null when unresolved. */
  mcpBridgePath: string | null
  pluginDirSource: 'module' | 'cwd' | 'unresolved'
  /** Last time the Bot's MCP bridge reached the authenticated callback server. */
  mcpLastSeenAt?: number
}

/**
 * Masks a Feishu id (open_id / chat_id) for display surfaces such as the panel snapshot:
 * keeps the type prefix and last 4 characters (`ou_…f3a9`).
 */
export function maskFeishuId(id: string | undefined): string | undefined {
  if (!id) return id
  const prefix = /^[a-z]{2}_/i.test(id) ? id.slice(0, 3) : ''
  return `${prefix}…${id.slice(-4)}`
}

export interface ConnectionSnapshot {
  state: ConnectionState
  since: number
  lastEventAt?: number
  error?: string
  transportKind: 'none' | 'direct' | 'node-sdk' | 'mock'
  callbackUrl?: string
  runtimeFilePath?: string
  botOpenId?: string
  botName?: string
}

export interface RequestSummary {
  requestId: string
  feishuBotId?: string
  feishuBotName?: string
  kind: BridgeRecordKind
  messageId: string
  chatId: string
  chatType: FeishuChatType
  threadId?: string
  conversationKey: string
  targetBot: string
  senderName?: string
  senderRole?: 'owner' | 'member'
  status: BridgeRequestStatus
  outcome?: BridgeRequestOutcome
  repliedToOwnerDm?: boolean
  sessionReused?: boolean
  promptSummary: string
  answerPreview?: string
  errorMessage?: string
  deliveryError?: string
  deliveredLate?: boolean
  createdAt: number
  updatedAt: number
}

export interface FeishuBotRuntimeSnapshot {
  id: string
  name: string
  enabled: boolean
  appId: string
  domain: string
  hasAppSecret: boolean
  defaultTargetBot: string
  webhookConfigured: boolean
  webhookUrlPreview: string
  routes: BotRouteSummary[]
  extraRoutes: FeishuBotRouteMeta[]
  exemptGroups: ExemptGroupEntry[]
  allowGroupPrefixWithoutMention: boolean
  allowGroupThreadWithoutMention?: boolean
  groupReplyMode: GroupReplyMode
  ownerMode: OwnerMode
  ownerPairing: OwnerPairingState
  connection: ConnectionSnapshot
  registration: AppRegistrationSnapshot
  /** Pre-filled Feishu launcher URL to add extended OpenAPI + group_msg scopes for this app. */
  extendedScopesUrl?: string
  /** Pre-filled Feishu launcher URL to add only `im:message.group_msg` for this app. */
  groupMsgScopeUrl?: string
}

export interface BridgeStats {
  totalRequests: number
  inFlight: number
  completed: number
  failedOrTimeout: number
  /** Proactive `lark_bridge_notify` pushes among the recent records. */
  notifications: number
  dedupedMessages: number
  bindingsCount: number
}

export interface BridgeSnapshot {
  connection: ConnectionSnapshot
  targetBot: string
  appId: string
  domain: string
  hasAppSecret: boolean
  webhookConfigured: boolean
  webhookUrlPreview: string
  routes: BotRouteSummary[]
  allowedChatIds: string[]
  requestTimeoutSec: number
  allowGroupPrefixWithoutMention: boolean
  allowGroupThreadWithoutMention?: boolean
  groupReplyMode: GroupReplyMode
  ownerPairing: OwnerPairingState
  recentRequests: RequestSummary[]
  stats: BridgeStats
  registration: AppRegistrationSnapshot
  setup: SetupSnapshot
  /** Multi-bot v2 runtime snapshots (all secrets omitted, Feishu IDs masked). */
  bots?: FeishuBotRuntimeSnapshot[]
  /** Masked shared owner state (when any bot has paired with a union_id). */
  sharedOwner?: SharedOwnerState
  /** Global toggle for Feishu thread <-> Orca Bot chat session reuse. */
  sessionReuseEnabled?: boolean
}
