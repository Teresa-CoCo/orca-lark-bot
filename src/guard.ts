import { createHash, randomInt } from 'node:crypto'
import type { LarkIncomingMessage } from './lark/types'
import { findBotRouteByName } from './routes'
import {
  DEFAULT_FEISHU_BOT_ID,
  type BotRouteEntry,
  type ConversationBinding,
  type ExemptGroupEntry,
  type FeishuChatType,
  type OwnerMode,
  type OwnerPairingState,
  type PendingPairingCode,
  type SharedOwnerState
} from './types'

export const PAIRING_TTL_MS = 10 * 60 * 1000
export const PAIRING_MAX_ATTEMPTS = 5

export function generatePairingCode(now: number): PendingPairingCode {
  const code = String(randomInt(100000, 1000000))
  return {
    code,
    createdAt: now,
    expiresAt: now + PAIRING_TTL_MS,
    attempts: 0,
    maxAttempts: PAIRING_MAX_ATTEMPTS
  }
}

export function parseAllowedChatIds(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(/[\s,;]+/)
        .map((s) => s.trim())
        .filter((s) => s.length > 0)
    )
  )
}

/** Strips leading Feishu @mention placeholders (`@_user_1` or `@Name`) from text. */
export function stripLeadingMentions(text: string): string {
  let out = text.trim()
  while (/^@[^\s]+\s*/.test(out)) {
    out = out.replace(/^@[^\s]+\s*/, '').trimStart()
  }
  return out.trim()
}

/** Matches `/pair` command regardless of whether a code argument is attached. */
export function isPairCommand(text: string): boolean {
  return /^\/pair(?=$|[\s:：])/i.test(text.trim())
}

/** Matches `/pair 123456` or raw `123456` in a DM. */
export function extractPairingAttempt(text: string): string | null {
  const clean = text.trim()
  const cmdMatch = /^\/pair\s+(\d{6})$/i.exec(clean)
  if (cmdMatch) return cmdMatch[1]
  if (/^\d{6}$/.test(clean)) return clean
  return null
}

/**
 * Matches `/<BotName>` path-style prefix (case-insensitive exact token match against
 * configured bot routes, followed by whitespace, newline, colon, or end of text).
 * Does NOT false-match longer names (e.g. `/MyBot2` will not match `MyBot`).
 */
export function extractBotRouteCommand(
  text: string,
  routes: readonly BotRouteEntry[],
  options: { stripMentions?: boolean } = {}
): { matched: true; route: BotRouteEntry; prompt: string } | { matched: false; prompt: string } {
  const clean = options.stripMentions === false ? text.trim() : stripLeadingMentions(text)
  const match = /^\/([^\s/:：]+)(?:$|[\s:：])[:：]?\s*([\s\S]*)$/.exec(clean)
  if (!match) {
    return { matched: false, prompt: clean }
  }
  const route = findBotRouteByName(routes, match[1])
  if (!route) {
    return { matched: false, prompt: clean }
  }
  return { matched: true, route, prompt: match[2].trim() }
}

/** `<domain>|<appId>` prefix shared by every conversation of the currently configured Feishu app. */
export function buildAppScope(domain: string, appId: string): string {
  return `${domain.replace(/\/+$/, '')}|${appId || 'local-app'}`
}

/**
 * Derives the per-conversation binding scope and the opaque `conversation_key` handed to the Bot.
 * The key is a stable SHA-256 digest of `<app scope>|<bot>|<chat_id>|<thread/root>` so it survives
 * restarts while never exposing `chat_id` or `app_id` to the Bot, its automations, or logs.
 */
export function buildConversationKey(params: {
  domain: string
  appId: string
  targetBot?: string
  chatId: string
  chatType: FeishuChatType
  threadId?: string
  rootId?: string
  messageId: string
}): { tenantAppScope: string; threadOrRootId: string; conversationKey: string } {
  const botScope = params.targetBot?.trim()
  const baseScope = buildAppScope(params.domain, params.appId)
  const tenantAppScope = botScope ? `${baseScope}|${botScope.toLowerCase()}` : baseScope
  const threadOrRootId = params.threadId
    ? `thread:${params.threadId}`
    : params.rootId
      ? `root:${params.rootId}`
      : params.chatType === 'p2p'
        ? `dm:${params.chatId}`
        : `msg:${params.messageId}`
  const digest = createHash('sha256')
    .update(`${tenantAppScope}|${params.chatId}|${threadOrRootId}`)
    .digest('hex')
    .slice(0, 32)
  return {
    tenantAppScope,
    threadOrRootId,
    conversationKey: `conv_${digest}`
  }
}

export type NotifyTargetDecision =
  | { allowed: true }
  | { allowed: false; reason: 'owner_unpaired' | 'not_owner_dm' | 'group_not_allowed' | 'app_changed'; message: string }

/**
 * Re-checks, at send time, that a persisted conversation may still receive Bot-initiated messages
 * (`lark_bridge_notify` and late complete/fail): only the paired Owner's DM, or a group that is still
 * in `allowedChatIds`, under the currently configured Feishu app. Messages never echo `chat_id`.
 */
export function evaluateNotifyTarget(
  target: Pick<ConversationBinding, 'chatId' | 'chatType' | 'tenantAppScope'>,
  ctx: { ownerState: OwnerPairingState; allowedChatIds: readonly string[]; appScope: string }
): NotifyTargetDecision {
  if (!ctx.ownerState.ownerOpenId) {
    return {
      allowed: false,
      reason: 'owner_unpaired',
      message: 'No Owner is paired with this bridge; proactive messages are disabled until pairing is completed.'
    }
  }
  if (target.tenantAppScope !== ctx.appScope && !target.tenantAppScope.startsWith(`${ctx.appScope}|`)) {
    return {
      allowed: false,
      reason: 'app_changed',
      message: 'This conversation belongs to a previously configured Feishu app and can no longer be messaged.'
    }
  }
  if (target.chatType === 'p2p') {
    if (!ctx.ownerState.ownerDmChatId || target.chatId !== ctx.ownerState.ownerDmChatId) {
      return {
        allowed: false,
        reason: 'not_owner_dm',
        message: 'This direct-message conversation is not the paired Owner\'s DM (the Owner may have been re-paired or revoked).'
      }
    }
    return { allowed: true }
  }
  if (!ctx.allowedChatIds.includes(target.chatId)) {
    return {
      allowed: false,
      reason: 'group_not_allowed',
      message: 'This group conversation is no longer in the allowedChatIds allowlist.'
    }
  }
  return { allowed: true }
}

export type GuardDecision =
  | {
      action: 'dispatch'
      targetBot: string
      webhookUrl: string
      promptText: string
      replyInThreadPreferred: boolean
      senderRole: 'owner' | 'member'
      /** True when dispatched via exempt-group non-@ thread auto-reply (Branch C). */
      viaGroupThreadAutoReply?: boolean
      /** Set when a shared-mode bot auto-pairs the verified tenant Owner during a group trigger. */
      autoPairedOwnerState?: OwnerPairingState
    }
  | {
      action: 'pair_success'
      nextOwnerState: OwnerPairingState
      replyText: string
      /** `code`: a valid `/pair` code; `prebound`: one-click creator open_id; `shared`: cross-bot union_id. */
      via: 'code' | 'prebound' | 'shared'
    }
  | {
      action: 'reply_only'
      nextOwnerState?: OwnerPairingState
      replyText: string
      reason:
        | 'pairing_required'
        | 'pairing_invalid'
        | 'pairing_expired'
        | 'pairing_locked'
        | 'already_paired'
        | 'unauthorized_sender'
        | 'empty_prompt'
    }
  | {
      action: 'ignore'
      reason:
        | 'non_user_sender'
        | 'group_not_allowed'
        | 'group_missing_mention_or_prefix'
        | 'group_mentions_other'
        | 'group_thread_owned_by_other_bot'
        | 'group_thread_auto_reply_unauthorized'
        | 'group_thread_empty_message'
    }

export interface GuardContext {
  ownerState: OwnerPairingState
  allowedChatIds: readonly string[]
  /** Structured exempt group entries (supersedes `allowedChatIds` when provided). */
  exemptGroups?: readonly ExemptGroupEntry[]
  defaultRoute: BotRouteEntry
  routes: readonly BotRouteEntry[]
  botOpenId?: string
  /** Lets the paired Owner trigger `/<BotName>` in allowed groups without @bot (opt-in). */
  allowGroupPrefixWithoutMention?: boolean
  /** Default true (`!== false`): continue exempt-group threads without re-@mentioning the bot. */
  allowGroupThreadWithoutMention?: boolean
  /** Whether this bot won multi-bot thread arbitration for a non-@ group thread reply. */
  matchedThreadForAutoReply?: boolean
  /** Whether another eligible Feishu bot owns this group thread/reply target. */
  threadOwnedByOtherBot?: boolean
  /** Currently configured Feishu App ID; a pre-bound expected Owner only counts for this app. */
  appId?: string
  /** `'isolated'` (default) or `'shared'` (recognizes verified tenant Owner via `senderUnionId`). */
  ownerMode?: OwnerMode
  /** Cross-bot shared Owner record (verified via `/pair` or one-click prebind on another bot). */
  sharedOwner?: SharedOwnerState
  /** Target Orca Bot inherited from an existing thread/topic binding when no `/<BotName>` prefix is given. */
  inheritedTargetBot?: string
  now: number
}

export interface GroupThreadArbitrationResult {
  binding: ConversationBinding
  matchKind: 'parent_outbound' | 'parent_legacy' | 'topic_latest'
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function postHasAtAll(rawContent: string): boolean {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawContent)
  } catch {
    return false
  }
  if (!isPlainRecord(parsed)) return false
  const blocks: unknown[] = []
  if (Array.isArray(parsed.content)) {
    blocks.push(parsed.content)
  } else {
    for (const val of Object.values(parsed)) {
      if (isPlainRecord(val) && Array.isArray(val.content)) {
        blocks.push(val.content)
      }
    }
  }
  for (const content of blocks) {
    if (!Array.isArray(content)) continue
    for (const line of content) {
      if (!Array.isArray(line)) continue
      for (const node of line) {
        if (!isPlainRecord(node) || node.tag !== 'at') continue
        const uid = typeof node.user_id === 'string' ? node.user_id : typeof node.userId === 'string' ? node.userId : ''
        if (uid.trim().toLowerCase() === 'all') return true
      }
    }
  }
  return false
}

/**
 * In the `!mentioned` (did not @this bot) branch, detects whether the message explicitly @mentions
 * someone else or @all (`@_all` / `@all` / post `{ tag: 'at', user_id: 'all' }`).
 * Also conservatively returns `true` whenever `msg.mentions` is non-empty (including when
 * `botOpenId` is not yet known), so the bot yields instead of hijacking mentions to others.
 */
export function hasOtherMentionOrAll(msg: LarkIncomingMessage): boolean {
  if (msg.mentions && msg.mentions.length > 0) return true
  if (/(?:^|[\s\u3000])@(?:_all|all)(?=$|[\s\u3000，。!！?？:：;；,])/i.test(msg.text)) return true
  if (msg.messageType === 'post' && msg.rawContent && postHasAtAll(msg.rawContent)) return true
  return false
}

function compareBindingsDesc(a: ConversationBinding, b: ConversationBinding): number {
  if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt
  if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt
  const botA = a.feishuBotId ?? DEFAULT_FEISHU_BOT_ID
  const botB = b.feishuBotId ?? DEFAULT_FEISHU_BOT_ID
  if (botA !== botB) return botA < botB ? -1 : 1
  if (a.conversationKey !== b.conversationKey) return a.conversationKey < b.conversationKey ? -1 : 1
  return 0
}

function bindingMatchesAnyAnchor(binding: ConversationBinding, anchors: readonly string[]): boolean {
  for (const anchor of anchors) {
    if (!anchor) continue
    if (binding.threadOrRootId === anchor) return true
    if (binding.anchorKeys?.includes(anchor)) return true
    if (anchor.startsWith('thread:') && binding.threadId && `thread:${binding.threadId}` === anchor) {
      return true
    }
    if (anchor.startsWith('root:') && binding.rootMessageId && `root:${binding.rootMessageId}` === anchor) {
      return true
    }
    if (anchor.startsWith('msg:')) {
      const id = anchor.slice(4)
      if (binding.lastMessageId === id || binding.rootMessageId === id) {
        return true
      }
    }
  }
  return false
}

/**
 * Deterministic 3-tier total-order arbitration across all eligible Feishu bots in the same group:
 * - Tier 1 (`parent_outbound`): `msg.parentId` matches a bot's own recorded outbound `botMessageIds`.
 * - Tier 2 (`parent_legacy`): `msg.parentId && msg.parentId !== msg.rootId` matches `lastMessageId`
 *   or a pre-upgrade `anchorKeys` entry belonging exclusively to a single Feishu bot.
 * - Tier 3 (`topic_latest`): any binding matching `[thread:..., root:..., msg:rootId, msg:parentId]`
 *   ordered by `updatedAt` desc (with total-order tie-breakers).
 */
export function resolveGroupThreadArbitration(
  msg: LarkIncomingMessage,
  chatBindings: readonly ConversationBinding[],
  eligibleBotIds: ReadonlySet<string>
): GroupThreadArbitrationResult | null {
  if (!msg.threadId && !msg.rootId && !msg.parentId) return null

  const candidates = chatBindings
    .filter((b) => b.chatId === msg.chatId && eligibleBotIds.has(b.feishuBotId ?? DEFAULT_FEISHU_BOT_ID))
    .sort(compareBindingsDesc)

  if (candidates.length === 0) return null

  // Tier 1: exact reply to an outbound message sent by a specific bot (safe even when parentId === rootId).
  if (msg.parentId) {
    const tier1 = candidates.filter((b) => b.botMessageIds?.includes(msg.parentId!))
    if (tier1.length > 0) {
      return { binding: tier1[0], matchKind: 'parent_outbound' }
    }
  }

  // Tier 2: explicit reply to a non-root child message (excludes normal Feishu topic replies where parentId === rootId).
  if (msg.parentId && msg.parentId !== msg.rootId) {
    const tier2a = candidates.filter((b) => b.lastMessageId === msg.parentId)
    if (tier2a.length > 0) {
      return { binding: tier2a[0], matchKind: 'parent_legacy' }
    }
    const parentAnchor = `msg:${msg.parentId}`
    const tier2b = candidates.filter((b) => b.anchorKeys?.includes(parentAnchor))
    if (tier2b.length > 0) {
      const owners = new Set(tier2b.map((b) => b.feishuBotId ?? DEFAULT_FEISHU_BOT_ID))
      if (owners.size === 1) {
        return { binding: tier2b[0], matchKind: 'parent_legacy' }
      }
    }
  }

  // Tier 3: latest active bot in this group thread/topic.
  const anchors: string[] = []
  if (msg.threadId) anchors.push(`thread:${msg.threadId}`)
  if (msg.rootId) {
    anchors.push(`root:${msg.rootId}`)
    anchors.push(`msg:${msg.rootId}`)
  }
  if (msg.parentId) anchors.push(`msg:${msg.parentId}`)

  const tier3 = candidates.find((b) => bindingMatchesAnyAnchor(b, anchors))
  if (tier3) {
    return { binding: tier3, matchKind: 'topic_latest' }
  }
  return null
}

function isSharedOwnerMatch(msg: LarkIncomingMessage, ctx: GuardContext): boolean {
  return Boolean(
    ctx.ownerMode === 'shared' &&
      ctx.sharedOwner?.ownerUnionId &&
      msg.senderUnionId &&
      msg.senderUnionId === ctx.sharedOwner.ownerUnionId
  )
}

function resolveExemptGroup(chatId: string, ctx: GuardContext): ExemptGroupEntry | undefined {
  if (ctx.exemptGroups) {
    const found = ctx.exemptGroups.find((g) => g.chatId === chatId)
    if (found) return found
  }
  if (ctx.allowedChatIds.includes(chatId)) {
    return { chatId, allowNonOwner: false, addedAt: 0 }
  }
  return undefined
}

/**
 * True only for a verified self-mention. Without a known bot open_id (bot info lookup failed)
 * mention routing is disabled: Feishu permissions granted for other features (e.g.
 * `im:message.group_msg`) would otherwise let `@Alice` count as `@bot`.
 */
function messageMentionsBot(msg: LarkIncomingMessage, botOpenId: string | undefined): boolean {
  if (!botOpenId || !msg.mentions || msg.mentions.length === 0) return false
  return msg.mentions.some((m) => m.openId === botOpenId)
}

function evaluatePairingVerification(
  msg: LarkIncomingMessage,
  ownerState: OwnerPairingState,
  now: number,
  defaultBotName: string
): GuardDecision {
  const attempt = extractPairingAttempt(msg.text)
  const pending = ownerState.pendingCode
  if (!attempt) {
    return {
      action: 'reply_only',
      reason: 'pairing_required',
      replyText:
        '当前 Orca Bot 尚未完成 Owner 认主。请在 Orca 右侧「Lark Bot」面板点击「生成配对码」，然后在本私聊发送 `/pair <6位配对码>` 完成绑定。'
    }
  }
  if (!pending) {
    return {
      action: 'reply_only',
      reason: 'pairing_required',
      replyText:
        '当前没有有效的配对码。请先在 Orca 右侧「Lark Bot」面板生成新的 6 位配对码后再发送。'
    }
  }
  if (now > pending.expiresAt) {
    return {
      action: 'reply_only',
      reason: 'pairing_expired',
      nextOwnerState: { ...ownerState, pendingCode: undefined },
      replyText: '该配对码已过期（有效期 10 分钟）。请在 Orca「Lark Bot」面板重新生成配对码。'
    }
  }
  if (attempt === pending.code) {
    return {
      action: 'pair_success',
      via: 'code',
      nextOwnerState: {
        ownerOpenId: msg.senderOpenId,
        ...(msg.senderUnionId ? { ownerUnionId: msg.senderUnionId } : {}),
        ownerDmChatId: msg.chatId,
        pairedAt: now,
        pendingCode: undefined
      },
      replyText: `配对成功！已将当前飞书账号绑定为本机 Orca Bot 的唯一 Owner。现在可直接私聊发送需求，或在豁免群内直接 \`@机器人 <需求>\`（或 \`@机器人 /${defaultBotName} <需求>\`）触发。`
    }
  }
  const nextAttempts = pending.attempts + 1
  if (nextAttempts >= pending.maxAttempts) {
    return {
      action: 'reply_only',
      reason: 'pairing_locked',
      nextOwnerState: { ...ownerState, pendingCode: undefined },
      replyText: `配对码错误次数已达上限（${pending.maxAttempts} 次），当前配对码已作废。请在 Orca 面板重新生成。`
    }
  }
  return {
    action: 'reply_only',
    reason: 'pairing_invalid',
    nextOwnerState: {
      ...ownerState,
      pendingCode: { ...pending, attempts: nextAttempts }
    },
    replyText: `配对码不正确（剩余 ${pending.maxAttempts - nextAttempts} 次机会）。`
  }
}

/**
 * DM while no Owner is paired. A one-click creator's open_id (`expectedOwnerOpenId`) is only a
 * hint: it becomes the Owner solely when this DM's authenticated sender is exactly that open_id
 * under the same configured app. Anyone else gets the normal `/pair` flow (and the mismatch is
 * recorded so the panel can tell the user to pair with a code); nobody is paired implicitly.
 */
function evaluateUnpairedDm(msg: LarkIncomingMessage, ctx: GuardContext): GuardDecision {
  const { ownerState, now, defaultRoute } = ctx
  if (isSharedOwnerMatch(msg, ctx)) {
    return {
      action: 'pair_success',
      via: 'shared',
      nextOwnerState: {
        ownerOpenId: msg.senderOpenId,
        ownerUnionId: msg.senderUnionId,
        ownerDmChatId: msg.chatId,
        pairedAt: now
      },
      replyText: `已通过同租户共享 Owner 身份自动完成认主。现在可直接私聊发送需求，或在豁免群内 \`@机器人 <需求>\` 触发 ${defaultRoute.name}。`
    }
  }
  const expected = ownerState.expectedOwnerOpenId
  const sameApp = Boolean(expected && ctx.appId && ownerState.expectedOwnerAppId === ctx.appId)
  if (sameApp && msg.senderOpenId === expected) {
    return {
      action: 'pair_success',
      via: 'prebound',
      nextOwnerState: {
        ownerOpenId: msg.senderOpenId,
        ...(msg.senderUnionId ? { ownerUnionId: msg.senderUnionId } : {}),
        ownerDmChatId: msg.chatId,
        pairedAt: now
      },
      replyText: `已自动完成 Owner 认主：你就是一键创建这个飞书机器人的账号。请重新发送你的需求，或在豁免群内 \`@机器人 <需求>\` 触发 ${defaultRoute.name}。`
    }
  }
  const decision = evaluatePairingVerification(msg, ownerState, now, defaultRoute.name)
  if (sameApp && decision.action === 'reply_only') {
    return {
      ...decision,
      nextOwnerState: { ...(decision.nextOwnerState ?? ownerState), expectedOwnerMismatchAt: now }
    }
  }
  return decision
}

/**
 * Evaluates access control, 6-digit DM owner pairing, shared union_id owner auto-pairing,
 * already-paired `/pair` interception, DM direct passthrough + `/<BotName>` multi-bot routing,
 * and exempt-group direct `@bot` / `/<BotName>` / thread-inherited routing + per-group `allowNonOwner`.
 */
export function evaluateIncomingMessage(
  msg: LarkIncomingMessage,
  ctx: GuardContext
): GuardDecision {
  // Never process bot/app self-messages to avoid echo loops.
  if (msg.senderType && msg.senderType !== 'user') {
    return { action: 'ignore', reason: 'non_user_sender' }
  }

  const { ownerState, now, defaultRoute, routes } = ctx
  const inheritedBotName = ctx.inheritedTargetBot?.trim()
  const inheritedRoute = inheritedBotName
    ? (findBotRouteByName(routes, inheritedBotName) ?? {
        name: inheritedBotName,
        webhookUrl: defaultRoute.webhookUrl,
        isDefault: false
      })
    : undefined

  if (msg.chatType === 'p2p') {
    // Unpaired state: shared union_id auto-pair, one-click creator prebind, or 6-digit `/pair`.
    if (!ownerState.ownerOpenId) {
      return evaluateUnpairedDm(msg, ctx)
    }

    // Already paired: non-owner DM either validates an active pairing code (if generated) or is rejected.
    if (msg.senderOpenId !== ownerState.ownerOpenId) {
      if (isPairCommand(msg.text) && ownerState.pendingCode) {
        return evaluatePairingVerification(msg, ownerState, now, defaultRoute.name)
      }
      return {
        action: 'reply_only',
        reason: 'unauthorized_sender',
        replyText: '抱歉，本机 Orca Bot 已绑定其他 Owner，未授权的私聊消息不会唤醒 Bot。'
      }
    }

    // Paired Owner sending `/pair` (with or without code): intercept directly without waking Bot.
    if (isPairCommand(msg.text)) {
      return {
        action: 'reply_only',
        reason: 'already_paired',
        replyText:
          '你的飞书账号已完成 Owner 配对，直接发消息即可与机器人对话；如需换绑请在 Orca 右侧「Lark Bot」面板撤销配对。'
      }
    }

    // Paired Owner DM: explicit `/<BotName>` > inherited topic bot > default `targetBot`.
    const routeMatch = extractBotRouteCommand(msg.text, routes)
    const selectedRoute = routeMatch.matched ? routeMatch.route : (inheritedRoute ?? defaultRoute)
    const promptText = routeMatch.matched ? routeMatch.prompt : msg.text.trim()
    if (!promptText) {
      return {
        action: 'reply_only',
        reason: 'empty_prompt',
        replyText: routeMatch.matched
          ? `请在 \`/${selectedRoute.name}\` 后附带具体任务内容。`
          : '请输入具体需求内容后再发送给 Orca Bot。'
      }
    }
    return {
      action: 'dispatch',
      targetBot: selectedRoute.name,
      webhookUrl: selectedRoute.webhookUrl,
      promptText,
      replyInThreadPreferred: Boolean(msg.threadId || msg.rootId || msg.parentId),
      senderRole: 'owner'
    }
  }

  // Group chat: only exempt (allowlisted) groups are ever processed; all other groups stay silent.
  const exemptEntry = resolveExemptGroup(msg.chatId, ctx)
  if (!exemptEntry) {
    return { action: 'ignore', reason: 'group_not_allowed' }
  }

  const mentioned = messageMentionsBot(msg, ctx.botOpenId)
  const sharedMatch = isSharedOwnerMatch(msg, ctx)
  const isOwner = (Boolean(ownerState.ownerOpenId) && msg.senderOpenId === ownerState.ownerOpenId) || sharedMatch

  let selectedRoute: BotRouteEntry
  let promptText: string
  let explicitPrefix = false
  let viaGroupThreadAutoReply = false

  if (mentioned) {
    // Branch A: verified `@bot` in an exempt group.
    // Explicit `/<BotName>` overrides; otherwise inherit thread's targetBot or use defaultTargetBot directly.
    const routeMatch = extractBotRouteCommand(msg.text, routes, { stripMentions: true })
    if (routeMatch.matched) {
      selectedRoute = routeMatch.route
      promptText = routeMatch.prompt
      explicitPrefix = true
    } else {
      selectedRoute = inheritedRoute ?? defaultRoute
      promptText = stripLeadingMentions(msg.text)
    }
  } else {
    // Branch B: no `@bot`, paired/shared Owner with `allowGroupPrefixWithoutMention` and raw `/<BotName>`.
    const prefixMatch =
      ctx.allowGroupPrefixWithoutMention && isOwner
        ? extractBotRouteCommand(msg.text, routes, { stripMentions: false })
        : null
    if (prefixMatch?.matched) {
      selectedRoute = prefixMatch.route
      promptText = prefixMatch.prompt
      explicitPrefix = true
    } else {
      // Branch C: exempt-group thread auto-reply without `@bot`.
      if (!(msg.threadId || msg.rootId || msg.parentId)) {
        return { action: 'ignore', reason: 'group_missing_mention_or_prefix' }
      }
      if (ctx.allowGroupThreadWithoutMention === false) {
        return { action: 'ignore', reason: 'group_missing_mention_or_prefix' }
      }
      if (hasOtherMentionOrAll(msg)) {
        return { action: 'ignore', reason: 'group_mentions_other' }
      }
      if (ctx.threadOwnedByOtherBot) {
        return { action: 'ignore', reason: 'group_thread_owned_by_other_bot' }
      }
      if (!ctx.matchedThreadForAutoReply) {
        return { action: 'ignore', reason: 'group_missing_mention_or_prefix' }
      }
      if (!isOwner && exemptEntry.allowNonOwner !== true) {
        // Non-owner in a non-allowNonOwner exempt group without @bot: strictly silent ignore.
        return { action: 'ignore', reason: 'group_thread_auto_reply_unauthorized' }
      }
      const threadRouteMatch = extractBotRouteCommand(msg.text, routes, { stripMentions: false })
      if (threadRouteMatch.matched) {
        selectedRoute = threadRouteMatch.route
        promptText = threadRouteMatch.prompt
        explicitPrefix = true
      } else {
        selectedRoute = inheritedRoute ?? defaultRoute
        promptText = msg.text.trim()
      }
      if (!promptText) {
        return { action: 'ignore', reason: 'group_thread_empty_message' }
      }
      viaGroupThreadAutoReply = true
    }
  }

  // Sender authorization: Owner always allowed; non-Owner only when explicitly enabled per group
  // (either via `@bot` in Branch A, or continuing a matched thread in Branch C).
  let senderRole: 'owner' | 'member'
  if (isOwner) {
    senderRole = 'owner'
  } else if ((mentioned || viaGroupThreadAutoReply) && exemptEntry.allowNonOwner === true) {
    senderRole = 'member'
  } else {
    return {
      action: 'reply_only',
      reason: 'unauthorized_sender',
      replyText: `仅已配对的本机 Owner 可在豁免群内唤醒 ${selectedRoute.name}（如需允许群成员 @触发，请在 Orca 面板为本群开启权限）。`
    }
  }

  if (!promptText) {
    return {
      action: 'reply_only',
      reason: 'empty_prompt',
      replyText: explicitPrefix
        ? `请在 \`/${selectedRoute.name}\` 后附带具体任务内容，例如：\`${mentioned ? '@机器人 ' : ''}/${selectedRoute.name} 帮我看下当前分支改动\`。`
        : '请在 `@机器人` 后附带具体任务内容，例如：`@机器人 帮我看下当前分支改动`。'
    }
  }

  const autoPairedOwnerState: OwnerPairingState | undefined =
    !ownerState.ownerOpenId && sharedMatch
      ? {
          ownerOpenId: msg.senderOpenId,
          ownerUnionId: msg.senderUnionId,
          pairedAt: now
        }
      : undefined

  return {
    action: 'dispatch',
    targetBot: selectedRoute.name,
    webhookUrl: selectedRoute.webhookUrl,
    promptText,
    replyInThreadPreferred: true,
    senderRole,
    ...(viaGroupThreadAutoReply ? { viaGroupThreadAutoReply: true } : {}),
    ...(autoPairedOwnerState ? { autoPairedOwnerState } : {})
  }
}
