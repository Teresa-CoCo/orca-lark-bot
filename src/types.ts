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
 * How the Bot answers a group request: `inline` replies to the original message in the group
 * (no thread), `thread` answers inside a Feishu thread under it (opened on demand and bound to a
 * `thread:<id>` conversation_key).
 */
export type ReplyMode = 'inline' | 'thread'

export function isReplyMode(value: unknown): value is ReplyMode {
  return value === 'inline' || value === 'thread'
}

/** Item card / button actions the Owner can trigger from Feishu. */
export type ItemAction = 'done' | 'cancel' | 'snooze' | 'reopen'
export type CardActionKind = 'answer' | ItemAction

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
  progressHistory: ProgressEntry[]
  finalAnswer?: string
  errorMessage?: string
  /** Set while a terminal result could not be delivered to Feishu yet (retried on reconnect). */
  deliveryError?: string
  /** Set when complete/fail arrived after the request timed out and was posted as a new message. */
  deliveredLate?: boolean
  /**
   * Group request acknowledged with the OnIt reaction only (no initial progress card): the Bot
   * chooses `inline` or `thread` when it answers. Absent on records from older versions.
   */
  ackOnly?: boolean
  /** Reply mode chosen by the Bot (`lark_bridge_complete` / `lark_bridge_open_thread`). */
  replyMode?: ReplyMode
  /** conversation_key of the bound thread this request opened or came from. */
  threadKey?: string
  /** The message came from a thread the Bot opened (an item thread). */
  threadBound?: boolean
  /** Set for requests created by an Owner card button (decision card or item card). */
  cardAction?: { action: CardActionKind; questionId?: string; optionLabels?: string[] }
  /** Group display name (or the fixed DM label) sent to the Bot as `chat_name`. */
  chatName?: string
  createdAt: number
  updatedAt: number
  dispatchedAt?: number
  completedAt?: number
  postedAt?: number
  deadlineAt: number
}

export interface ConversationBinding {
  conversationKey: string
  tenantAppScope: string
  chatId: string
  chatType: FeishuChatType
  threadOrRootId: string
  targetBot: string
  lastRequestId: string
  lastMessageId: string
  createdAt: number
  updatedAt: number
}

export type ItemStatus = 'planned' | 'in_progress' | 'needs_you' | 'waiting' | 'done' | 'canceled'

export const ITEM_STATUSES: readonly ItemStatus[] = ['planned', 'in_progress', 'needs_you', 'waiting', 'done', 'canceled']

export interface ItemLink {
  label: string
  url: string
}

/** Content of the item card pinned at the top of a bound thread (validated, bounded). */
export interface ItemCardSpec {
  title: string
  status: ItemStatus
  doneMeans?: string
  description?: string
  links?: ItemLink[]
  /** The open question the item is waiting on, if any. */
  question?: string
}

export interface ItemCardState {
  messageId: string
  spec: ItemCardSpec
  updatedAt: number
  /** Last Owner button press not yet followed by a Bot card update (shown on the card). */
  pendingAction?: { action: ItemAction; at: number; requestId?: string }
}

/**
 * A Feishu thread the Bot opened under a group message (`lark_bridge_open_thread`). Every later
 * message in it maps to `conversationKey` (`thread:<threadId>` rule) and, for the paired Owner,
 * is dispatched to `targetBot` without @bot (thread stickiness).
 */
export interface ThreadBinding {
  conversationKey: string
  tenantAppScope: string
  chatId: string
  threadId: string
  /** Message the thread hangs under; replies to it with `reply_in_thread` land in the thread. */
  anchorMessageId: string
  targetBot: string
  openedByRequestId?: string
  itemCard?: ItemCardState
  createdAt: number
  updatedAt: number
}

export interface QuestionOption {
  label: string
  detail?: string
}

/** A decision card posted with `lark_bridge_ask`; answered at most once by the paired Owner. */
export interface QuestionRecord {
  questionId: string
  conversationKey: string
  tenantAppScope: string
  chatId: string
  chatType: FeishuChatType
  /** The card message; a button press is only accepted from this message. */
  messageId: string
  targetBot: string
  question: string
  options: QuestionOption[]
  recommendedIndex?: number
  multi: boolean
  answered?: { at: number; indexes: number[]; labels: string[]; requestId?: string }
  createdAt: number
  updatedAt: number
}

/** A group that @-mentioned the bot while not on the allowlist (panel only; never logged). */
export interface DiscoveredGroup {
  chatId: string
  name?: string
  firstSeenAt: number
  lastSeenAt: number
  mentions: number
  /** The latest mention came from the paired Owner. */
  ownerMentioned?: boolean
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
  kind: BridgeRecordKind
  replyMode?: ReplyMode
  threadBound?: boolean
  cardAction?: CardActionKind
  messageId: string
  chatId: string
  chatType: FeishuChatType
  threadId?: string
  conversationKey: string
  targetBot: string
  senderName?: string
  status: BridgeRequestStatus
  outcome?: BridgeRequestOutcome
  repliedToOwnerDm?: boolean
  promptSummary: string
  answerPreview?: string
  errorMessage?: string
  deliveryError?: string
  deliveredLate?: boolean
  createdAt: number
  updatedAt: number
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
  /** Threads opened by the Bot (item threads). */
  threadsCount?: number
}

export interface AllowedGroupSummary {
  chatId: string
  name?: string
  /** This group's default-Bot messages go to its own webhook (`oc_xxx = https://...`). */
  ownWebhook: boolean
  webhookUrlPreview?: string
}

export interface ThreadSummary {
  conversationKey: string
  chatName?: string
  targetBot: string
  title?: string
  status?: ItemStatus
  pendingAction?: ItemAction
  createdAt: number
  updatedAt: number
}

/** Capability evidence seen by this worker run (the plugin cannot read the app's granted scopes). */
export interface FeishuSignals {
  /** A group message without @bot arrived: `im:message.group_msg` is granted. */
  groupMsgSeenAt?: number
  /** A card button callback arrived: the card callback subscription works. */
  cardActionSeenAt?: number
  /** A group name was read: `im:chat:readonly` (or broader) is granted. */
  chatNameReadAt?: number
  /** Reading a group name failed (likely missing `im:chat:readonly`). */
  chatNameErrorAt?: number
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
  groupReplyMode: GroupReplyMode
  ownerPairing: OwnerPairingState
  recentRequests: RequestSummary[]
  stats: BridgeStats
  registration: AppRegistrationSnapshot
  setup: SetupSnapshot
  /** Allowlisted groups with display names (when known) and their routing. */
  allowedGroups?: AllowedGroupSummary[]
  /** Groups that @-mentioned the bot but are not allowlisted (newest first). */
  discoveredGroups?: DiscoveredGroup[]
  /** Recently active bot-opened threads (item threads). */
  threads?: ThreadSummary[]
  signals?: FeishuSignals
}
