import { createHash, randomInt } from 'node:crypto'
import type { LarkIncomingMessage } from './lark/types'
import { findBotRouteByName, parseAllowedGroups } from './routes'
import type {
  BotRouteEntry,
  ConversationBinding,
  FeishuChatType,
  OwnerPairingState,
  PendingPairingCode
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

/** Allowlisted group chat_ids (the `= <webhook url>` part of a line is routing, see `parseAllowedGroups`). */
export function parseAllowedChatIds(raw: string): string[] {
  return parseAllowedGroups(raw).map((g) => g.chatId)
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
    }
  | {
      action: 'pair_success'
      nextOwnerState: OwnerPairingState
      replyText: string
      /** `code`: a valid `/pair` code; `prebound`: sender matched the one-click creator's open_id. */
      via: 'code' | 'prebound'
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
        | 'route_missing'
    }
  | {
      action: 'ignore'
      reason: 'non_user_sender' | 'group_not_allowed' | 'group_missing_mention_or_prefix'
    }

export interface GuardContext {
  ownerState: OwnerPairingState
  allowedChatIds: readonly string[]
  defaultRoute: BotRouteEntry
  routes: readonly BotRouteEntry[]
  botOpenId?: string
  /** Lets the paired Owner trigger `/<BotName>` in allowed groups without @bot (opt-in). */
  allowGroupPrefixWithoutMention?: boolean
  /** Currently configured Feishu App ID; a pre-bound expected Owner only counts for this app. */
  appId?: string
  /**
   * Set when the group message belongs to a thread the Bot opened (`lark_bridge_open_thread`):
   * the paired Owner's plain replies there go to that thread's Bot without @bot (thread stickiness).
   */
  stickyThread?: { targetBot: string }
  now: number
}

/**
 * True only for a verified self-mention. Without a known bot open_id (bot info lookup failed)
 * mention routing is disabled: Feishu permissions granted for other features (e.g.
 * `im:message.group_msg`) would otherwise let `@Alice` count as `@bot`.
 */
export function messageMentionsBot(msg: LarkIncomingMessage, botOpenId: string | undefined): boolean {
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
        ownerDmChatId: msg.chatId,
        pairedAt: now,
        pendingCode: undefined
      },
      replyText: `配对成功！已将当前飞书账号绑定为本机 Orca Bot 的唯一 Owner。现在可直接私聊发送需求，或在白名单群内 \`@机器人 /${defaultBotName} <需求>\` 触发。`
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
  const expected = ownerState.expectedOwnerOpenId
  const sameApp = Boolean(expected && ctx.appId && ownerState.expectedOwnerAppId === ctx.appId)
  if (sameApp && msg.senderOpenId === expected) {
    return {
      action: 'pair_success',
      via: 'prebound',
      nextOwnerState: {
        ownerOpenId: msg.senderOpenId,
        ownerDmChatId: msg.chatId,
        pairedAt: now
      },
      replyText: `已自动完成 Owner 认主：你就是一键创建这个飞书机器人的账号。请重新发送你的需求，或在白名单群内 \`@机器人 /${defaultRoute.name} <需求>\` 触发。`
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
 * Evaluates access control, 6-digit DM owner pairing, already-paired `/pair` interception,
 * DM direct passthrough + `/<BotName>` multi-bot routing, and opt-in group allowlist rules:
 * Owner `@bot <request>` (default Bot, or the thread's Bot) and `@bot /<BotName> ...`, Owner-only
 * `/<BotName> ...` when `allowGroupPrefixWithoutMention`, and Owner replies without @bot inside a
 * thread the Bot opened (`stickyThread`).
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

  if (msg.chatType === 'p2p') {
    // Unpaired state: only accept 6-digit pairing code in DM; never wake Bot.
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

    // Paired Owner DM: match `/<BotName>` route if present, otherwise route to default `targetBot`.
    const routeMatch = extractBotRouteCommand(msg.text, routes)
    const selectedRoute = routeMatch.matched ? routeMatch.route : defaultRoute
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
      replyInThreadPreferred: Boolean(msg.threadId || msg.rootId)
    }
  }

  // Group chat: opt-in allowlist, then (verified @bot | Owner `/<BotName>` prefix opt-in | Owner reply
  // inside a thread the Bot opened) and the owner check.
  if (!ctx.allowedChatIds.includes(msg.chatId)) {
    return { action: 'ignore', reason: 'group_not_allowed' }
  }

  const mentioned = messageMentionsBot(msg, ctx.botOpenId)
  const isOwner = Boolean(ownerState.ownerOpenId) && msg.senderOpenId === ownerState.ownerOpenId
  // Bare-prefix routing needs the original text itself to start with `/<BotName>`: stripping
  // other people's leading mentions would turn `@Alice /Rotta ...` into a bot command.
  const routeMatch = extractBotRouteCommand(msg.text, routes, { stripMentions: mentioned })
  const sticky = ctx.stickyThread

  if (!mentioned) {
    // Without @bot only the paired Owner may trigger; everyone else is ignored silently so the bot
    // never replies to ordinary group chatter (delivered only with `im:message.group_msg`).
    if (!isOwner) return { action: 'ignore', reason: 'group_missing_mention_or_prefix' }
    if (routeMatch.matched) {
      // `/<BotName> ...`: opt-in prefix mode, or an explicit route inside a thread the Bot opened.
      if (!ctx.allowGroupPrefixWithoutMention && !sticky) {
        return { action: 'ignore', reason: 'group_missing_mention_or_prefix' }
      }
      return dispatchToRoute(routeMatch.route, routeMatch.prompt, msg, ctx, false)
    }
    if (sticky) {
      // Thread stickiness: a plain Owner reply in a thread the Bot opened is a comment for that Bot.
      const route = findBotRouteByName(routes, sticky.targetBot)
      if (!route) return stickyRouteMissing(sticky.targetBot)
      const prompt = cleanGroupPrompt(msg.text, msg, ctx.botOpenId)
      if (!prompt) return { action: 'ignore', reason: 'group_missing_mention_or_prefix' }
      return dispatchToRoute(route, prompt, msg, ctx, false)
    }
    return { action: 'ignore', reason: 'group_missing_mention_or_prefix' }
  }

  if (!isOwner) {
    // Explicit `@bot /<BotName>` from someone else gets a clear refusal; plain `@bot` chatter from
    // anyone but the Owner stays silent.
    if (!routeMatch.matched) return { action: 'ignore', reason: 'group_missing_mention_or_prefix' }
    return {
      action: 'reply_only',
      reason: 'unauthorized_sender',
      replyText: `仅已配对的本机 Owner 可在白名单群内通过 \`@机器人 /${routeMatch.route.name}\` 唤醒 Orca Bot。`
    }
  }

  if (routeMatch.matched) {
    return dispatchToRoute(routeMatch.route, routeMatch.prompt, msg, ctx, true)
  }
  // `@bot /Unknown ...`: a `/<BotName>` that matches no route is never sent to another Bot.
  const unknownCommand = /^\/([^\s/:：]+)(?:$|[\s:：])/.exec(routeMatch.prompt)
  if (unknownCommand) {
    return {
      action: 'reply_only',
      reason: 'route_missing',
      replyText: `没有名为 \`/${unknownCommand[1]}\` 的 Orca Bot。可用：${routes.map((r) => `\`/${r.name}\``).join('、')}；直接 \`@机器人 <需求>\` 会交给 ${defaultRoute.name}。`
    }
  }
  // Plain `@bot <request>`: the thread's Bot inside a thread it opened, otherwise the default Bot
  // (in a group with its own webhook, that group's automation).
  let route = defaultRoute
  if (sticky) {
    const stickyRoute = findBotRouteByName(routes, sticky.targetBot)
    if (!stickyRoute) return stickyRouteMissing(sticky.targetBot)
    route = stickyRoute
  }
  return dispatchToRoute(route, routeMatch.prompt, msg, ctx, true, true)
}

/** Group prompt: the bot's own @mention placeholders removed; other mentions are kept as-is. */
function cleanGroupPrompt(text: string, msg: LarkIncomingMessage, botOpenId: string | undefined): string {
  const botKeys = new Set(
    (msg.mentions ?? []).filter((m) => botOpenId && m.openId === botOpenId && m.key).map((m) => m.key)
  )
  if (botKeys.size === 0) return text.trim()
  return text
    .replace(/@_user_\d+/g, (key) => (botKeys.has(key) ? '' : key))
    .replace(/[ \t]{2,}/g, ' ')
    .trim()
}

function stickyRouteMissing(botName: string): GuardDecision {
  return {
    action: 'reply_only',
    reason: 'route_missing',
    replyText: `这个话题绑定的 Orca Bot「${botName}」已不在插件路由里（targetBot / botRoutes），请用 \`@机器人 /<BotName> <需求>\` 指定 Bot。`
  }
}

function dispatchToRoute(
  route: BotRouteEntry,
  rawPrompt: string,
  msg: LarkIncomingMessage,
  ctx: GuardContext,
  mentioned: boolean,
  plainMention = false
): GuardDecision {
  const promptText = cleanGroupPrompt(rawPrompt, msg, ctx.botOpenId)
  if (!promptText) {
    return {
      action: 'reply_only',
      reason: 'empty_prompt',
      replyText: plainMention
        ? '请在 `@机器人` 后附带具体需求，例如：`@机器人 帮我看下当前分支改动`。'
        : `请在 \`/${route.name}\` 后附带具体任务内容，例如：\`${mentioned ? '@机器人 ' : ''}/${route.name} 帮我看下当前分支改动\`。`
    }
  }
  return {
    action: 'dispatch',
    targetBot: route.name,
    webhookUrl: route.webhookUrl,
    promptText,
    replyInThreadPreferred: true
  }
}
