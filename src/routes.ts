import type { BotRouteEntry, BotRouteSummary } from './types'

const VALID_BOT_NAME_RE = /^[^\s/:：]+$/

/** Masks a webhook URL to protocol + host only so secrets/keys are never echoed. */
export function maskWebhookUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  try {
    const u = new URL(trimmed)
    return `${u.protocol}//${u.host}/…`
  } catch {
    return 'configured'
  }
}

function parseExtraRoutePairs(raw: string): Array<{ name: string; webhookUrl: string }> {
  const trimmed = raw.trim()
  if (!trimmed) return []

  // JSON object format: { "Coder": "https://...", "Reviewer": "https://..." }
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        const entries: Array<{ name: string; webhookUrl: string }> = []
        for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
          const name = key.trim()
          const url = typeof val === 'string' ? val.trim() : ''
          if (name && VALID_BOT_NAME_RE.test(name) && url) {
            entries.push({ name, webhookUrl: url })
          }
        }
        return entries
      }
    } catch {
      // Fall through to line-based parser if JSON is malformed.
    }
  }

  // Line-based format: `BotName=https://...` (supports `#` comments and blank lines).
  const entries: Array<{ name: string; webhookUrl: string }> = []
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const eqIndex = line.indexOf('=')
    if (eqIndex <= 0) continue
    const name = line.slice(0, eqIndex).trim()
    const webhookUrl = line.slice(eqIndex + 1).trim()
    if (name && VALID_BOT_NAME_RE.test(name) && webhookUrl) {
      entries.push({ name, webhookUrl })
    }
  }
  return entries
}

/**
 * Builds the normalized multi-bot routing table from default `targetBot`/`webhookUrl`
 * plus optional `botRoutes`. Matching is case-insensitive while preserving canonical names.
 */
export function resolveBotRoutes(params: {
  targetBot: string
  webhookUrl: string
  botRoutes: string
}): { defaultRoute: BotRouteEntry; routes: BotRouteEntry[] } {
  const defaultName = params.targetBot.trim() || 'MyBot'
  const defaultUrl = params.webhookUrl.trim()

  const byLower = new Map<string, BotRouteEntry>()
  const defaultRoute: BotRouteEntry = {
    name: defaultName,
    webhookUrl: defaultUrl,
    isDefault: true
  }
  byLower.set(defaultName.toLowerCase(), defaultRoute)

  for (const extra of parseExtraRoutePairs(params.botRoutes)) {
    const key = extra.name.toLowerCase()
    const existing = byLower.get(key)
    if (existing) {
      // Allow botRoutes to fill in or override URL for the same bot while keeping default flag.
      existing.webhookUrl = extra.webhookUrl
    } else {
      byLower.set(key, {
        name: extra.name,
        webhookUrl: extra.webhookUrl,
        isDefault: false
      })
    }
  }

  return {
    defaultRoute,
    routes: Array.from(byLower.values())
  }
}

export function findBotRouteByName(
  routes: readonly BotRouteEntry[],
  candidateName: string
): BotRouteEntry | undefined {
  const target = candidateName.trim().toLowerCase()
  if (!target) return undefined
  return routes.find((r) => r.name.toLowerCase() === target)
}

/** One allowlisted Feishu group; `webhookUrl` (optional) replaces the default Bot's webhook for it. */
export interface AllowedGroupEntry {
  chatId: string
  webhookUrl?: string
}

/**
 * Parses `allowedChatIds`. Every line is either a list of chat_ids (`oc_a, oc_b` / `oc_a oc_b`,
 * the original format) or one `oc_xxx = https://<webhook url>` pair that sends that group's
 * default-Bot messages to its own Orca automation. `#` starts a comment line. The first `=` splits
 * a pair, so query strings in the URL are kept. Later lines win for a repeated chat_id; a plain id
 * never drops a URL given for the same group on another line.
 */
export function parseAllowedGroups(raw: string): AllowedGroupEntry[] {
  const byId = new Map<string, AllowedGroupEntry>()
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq > 0) {
      const chatId = line.slice(0, eq).trim()
      const webhookUrl = line.slice(eq + 1).trim()
      // A pair needs exactly one chat_id on the left; anything else is not a valid entry.
      if (!chatId || /[\s,;]/.test(chatId)) continue
      byId.set(chatId, webhookUrl ? { chatId, webhookUrl } : { chatId, webhookUrl: byId.get(chatId)?.webhookUrl })
      continue
    }
    for (const token of line.split(/[\s,;]+/)) {
      const chatId = token.trim()
      if (!chatId) continue
      if (!byId.has(chatId)) byId.set(chatId, { chatId })
    }
  }
  return Array.from(byId.values()).map((entry) => (entry.webhookUrl ? entry : { chatId: entry.chatId }))
}

/**
 * Routing table for one conversation: in a group with its own webhook, the default Bot (and only
 * the default Bot) is reached through that URL; `/<OtherBot>` routes keep their `botRoutes` URLs.
 */
export function routesForChat(
  base: { defaultRoute: BotRouteEntry; routes: BotRouteEntry[] },
  groupWebhookUrl: string | undefined
): { defaultRoute: BotRouteEntry; routes: BotRouteEntry[] } {
  const override = groupWebhookUrl?.trim()
  if (!override) return base
  const defaultRoute: BotRouteEntry = { ...base.defaultRoute, webhookUrl: override }
  return {
    defaultRoute,
    routes: base.routes.map((route) => (route.isDefault ? defaultRoute : route))
  }
}

/** Appends `chatId` to an `allowedChatIds` value as its own line (no-op when already listed). */
export function appendAllowedChatId(raw: string, chatId: string): string {
  const id = chatId.trim()
  if (!id || parseAllowedGroups(raw).some((g) => g.chatId === id)) return raw
  const base = raw.replace(/\s+$/, '')
  return base ? `${base}\n${id}` : id
}

export function summarizeBotRoutes(routes: readonly BotRouteEntry[]): BotRouteSummary[] {
  return routes.map((r) => ({
    name: r.name,
    webhookConfigured: r.webhookUrl.trim().length > 0,
    webhookUrlPreview: maskWebhookUrl(r.webhookUrl),
    isDefault: r.isDefault
  }))
}
