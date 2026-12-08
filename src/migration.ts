import { createHash, randomBytes } from 'node:crypto'
import type { JsonValue } from 'orca/host'
import { writeBoundedValue, type KeyValueStorage } from './bounded-storage'
import { parseAllowedChatIds } from './guard'
import { maskWebhookUrl, parseExtraRoutePairs } from './routes'
import { STORAGE_KEYS } from './store'
import {
  DEFAULT_FEISHU_BOT_ID,
  isGroupReplyMode,
  isOwnerMode,
  type BridgeBotsConfigV2,
  type ExemptGroupEntry,
  type FeishuBotProfile,
  type FeishuBotRouteMeta,
  type OwnerPairingState,
  type SharedOwnerState
} from './types'

export const LEGACY_SECRET_APP_SECRET = 'feishu.appSecret'
export const DEFAULT_BOT_DISPLAY_NAME = '主飞书助手'

export function botAppSecretKey(botId: string): string {
  return `feishu.bot.${botId}.appSecret`
}

export function botDefaultWebhookKey(botId: string): string {
  return `feishu.bot.${botId}.webhook.default`
}

export function botRouteWebhookKey(botId: string, routeId: string): string {
  return `feishu.bot.${botId}.webhook.route.${routeId}`
}

export function generateFeishuBotId(): string {
  return `fb_${randomBytes(4).toString('hex')}`
}

export function stableRouteId(routeName: string): string {
  const digest = createHash('sha256').update(routeName.trim().toLowerCase()).digest('hex').slice(0, 8)
  return `rt_${digest}`
}

export interface MigrationSecretsStore {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
  delete(key: string): Promise<void>
}

export interface MigrationSettingsStore {
  get(): Promise<Record<string, JsonValue>>
  set(key: string, value: JsonValue): Promise<void>
}

export interface MigrationDependencies {
  storage: KeyValueStorage
  secrets: MigrationSecretsStore
  settings: MigrationSettingsStore
  checkSecretsProtection?: () => Promise<'os-keyring' | 'unavailable' | 'unknown'>
  now?: () => number
  log?: (msg: string) => void
}

export interface PlaintextWebhookFallback {
  defaultUrl?: string
  routeUrls: Record<string, string>
}

export interface MigrationResult {
  migrated: boolean
  config: BridgeBotsConfigV2
  clearedPlaintextSettings: boolean
  /** Populated only when OS keyring is unavailable or secret migration failed so runtime keeps working. */
  plaintextFallbackWebhooks?: Record<string, PlaintextWebhookFallback>
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readStr(map: Record<string, unknown>, key: string, fallback = ''): string {
  const val = map[key]
  return typeof val === 'string' ? val : fallback
}

function readBool(map: Record<string, unknown>, key: string, fallback = false): boolean {
  const val = map[key]
  return typeof val === 'boolean' ? val : fallback
}

export async function readBotAppSecret(secrets: MigrationSecretsStore, botId: string): Promise<string | null> {
  const scoped = await secrets.get(botAppSecretKey(botId))
  if (scoped && scoped.trim()) return scoped
  if (botId === DEFAULT_FEISHU_BOT_ID) {
    const legacy = await secrets.get(LEGACY_SECRET_APP_SECRET)
    if (legacy && legacy.trim()) return legacy
  }
  return null
}

/** Writes a secret and reads it back to confirm keyring durability before clearing any plaintext source. */
export async function writeSecretVerified(
  secrets: MigrationSecretsStore,
  key: string,
  value: string
): Promise<boolean> {
  try {
    await secrets.set(key, value)
    const verified = await secrets.get(key)
    return verified === value
  } catch {
    return false
  }
}

function normalizeExemptGroup(raw: unknown, now: number): ExemptGroupEntry | null {
  if (!isObject(raw)) return null
  const chatId = readStr(raw, 'chatId').trim()
  if (!chatId) return null
  const name = readStr(raw, 'name').trim()
  return {
    chatId,
    ...(name ? { name } : {}),
    allowNonOwner: raw.allowNonOwner === true,
    addedAt: typeof raw.addedAt === 'number' && Number.isFinite(raw.addedAt) ? raw.addedAt : now
  }
}

function normalizeRouteMeta(raw: unknown): FeishuBotRouteMeta | null {
  if (!isObject(raw)) return null
  const name = readStr(raw, 'name').trim()
  if (!name) return null
  const id = readStr(raw, 'id').trim() || stableRouteId(name)
  const webhookPreview = readStr(raw, 'webhookPreview').trim()
  return {
    id,
    name,
    ...(webhookPreview ? { webhookPreview } : {})
  }
}

function normalizeBotProfile(raw: unknown, now: number): FeishuBotProfile | null {
  if (!isObject(raw)) return null
  const id = readStr(raw, 'id').trim()
  if (!id) return null
  const defaultTargetBot = readStr(raw, 'defaultTargetBot', 'MyBot').trim() || 'MyBot'
  const name = readStr(raw, 'name').trim() || (id === DEFAULT_FEISHU_BOT_ID ? DEFAULT_BOT_DISPLAY_NAME : id)
  const domain = readStr(raw, 'domain', 'https://open.feishu.cn').trim() || 'https://open.feishu.cn'
  const extraRoutes = Array.isArray(raw.extraRoutes)
    ? raw.extraRoutes.map(normalizeRouteMeta).filter((r): r is FeishuBotRouteMeta => r !== null)
    : []
  const exemptGroups = Array.isArray(raw.exemptGroups)
    ? raw.exemptGroups.map((g) => normalizeExemptGroup(g, now)).filter((g): g is ExemptGroupEntry => g !== null)
    : []
  const ownerPairing: OwnerPairingState = isObject(raw.ownerPairing)
    ? (structuredClone(raw.ownerPairing) as unknown as OwnerPairingState)
    : {}
  const defaultWebhookPreview = readStr(raw, 'defaultWebhookPreview').trim() || undefined
  return {
    id,
    name,
    enabled: raw.enabled !== false,
    appId: readStr(raw, 'appId').trim(),
    domain,
    defaultTargetBot,
    defaultWebhookPreview,
    extraRoutes,
    exemptGroups,
    allowGroupPrefixWithoutMention: readBool(raw, 'allowGroupPrefixWithoutMention', false),
    allowGroupThreadWithoutMention: raw.allowGroupThreadWithoutMention !== false,
    groupReplyMode: isGroupReplyMode(raw.groupReplyMode) ? raw.groupReplyMode : 'in-place',
    ownerMode: isOwnerMode(raw.ownerMode) ? raw.ownerMode : 'isolated',
    ownerPairing,
    createdAt: typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : now,
    updatedAt: typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : now
  }
}

export function parseBotsConfigV2(raw: unknown, now: number): BridgeBotsConfigV2 | null {
  if (!isObject(raw) || raw.version !== 2 || !Array.isArray(raw.bots)) return null
  const bots = raw.bots
    .map((b) => normalizeBotProfile(b, now))
    .filter((b): b is FeishuBotProfile => b !== null)
  const sharedOwner: SharedOwnerState | undefined = isObject(raw.sharedOwner)
    ? {
        ownerUnionId: readStr(raw.sharedOwner, 'ownerUnionId').trim() || undefined,
        pairedAt: typeof raw.sharedOwner.pairedAt === 'number' ? raw.sharedOwner.pairedAt : undefined,
        sourceBotId: readStr(raw.sharedOwner, 'sourceBotId').trim() || undefined
      }
    : undefined
  const global = isObject(raw.global)
    ? { sessionReuseEnabled: raw.global.sessionReuseEnabled !== false }
    : { sessionReuseEnabled: true }
  return {
    version: 2,
    bots,
    ...(sharedOwner?.ownerUnionId ? { sharedOwner } : {}),
    global
  }
}

/**
 * Idempotent v1 -> v2 startup migration:
 * - Skips when `bridge:bots:v2` already exists.
 * - Keeps legacy `feishu.appSecret` and `bridge:owner:v1` intact for safe downgrade.
 * - Moves plaintext `webhookUrl` and `botRoutes` into `secrets:own`, verifies read-back,
 *   writes `bridge:bots:v2`, and only then clears the plaintext settings fields.
 * - When keyring is unavailable or any secret write/verify fails, preserves legacy settings
 *   and returns an in-memory fallback map so no configuration is ever lost.
 */
export async function migrateV1ToV2(deps: MigrationDependencies): Promise<MigrationResult> {
  const now = (deps.now ?? Date.now)()
  const log = deps.log ?? (() => undefined)

  const existingRaw = await deps.storage.get(STORAGE_KEYS.botsV2)
  const existing = parseBotsConfigV2(existingRaw, now)
  if (existing) {
    return { migrated: false, config: existing, clearedPlaintextSettings: false }
  }

  const [rawSettings, legacySecret, rawOwner] = await Promise.all([
    deps.settings.get(),
    deps.secrets.get(LEGACY_SECRET_APP_SECRET),
    deps.storage.get(STORAGE_KEYS.owner)
  ])

  const appId = readStr(rawSettings, 'appId').trim()
  const domain = readStr(rawSettings, 'domain', 'https://open.feishu.cn').trim() || 'https://open.feishu.cn'
  const defaultTargetBot = readStr(rawSettings, 'targetBot', 'MyBot').trim() || 'MyBot'
  const rawWebhookUrl = readStr(rawSettings, 'webhookUrl').trim()
  const rawBotRoutes = readStr(rawSettings, 'botRoutes')
  const allowedChatIds = parseAllowedChatIds(readStr(rawSettings, 'allowedChatIds'))
  const allowGroupPrefixWithoutMention = readBool(rawSettings, 'allowGroupPrefixWithoutMention', false)
  const groupReplyMode = isGroupReplyMode(rawSettings.groupReplyMode) ? rawSettings.groupReplyMode : 'in-place'
  const ownerPairing: OwnerPairingState = isObject(rawOwner)
    ? (structuredClone(rawOwner) as unknown as OwnerPairingState)
    : {}

  let defaultWebhookUrl = rawWebhookUrl
  const extraRouteEntries: Array<{ meta: FeishuBotRouteMeta; webhookUrl: string }> = []
  const seenLower = new Set<string>([defaultTargetBot.toLowerCase()])

  for (const pair of parseExtraRoutePairs(rawBotRoutes)) {
    const key = pair.name.toLowerCase()
    if (key === defaultTargetBot.toLowerCase()) {
      defaultWebhookUrl = pair.webhookUrl
      continue
    }
    if (seenLower.has(key)) {
      const existingEntry = extraRouteEntries.find((e) => e.meta.name.toLowerCase() === key)
      if (existingEntry) {
        existingEntry.webhookUrl = pair.webhookUrl
        existingEntry.meta.webhookPreview = maskWebhookUrl(pair.webhookUrl)
      }
      continue
    }
    seenLower.add(key)
    extraRouteEntries.push({
      meta: {
        id: stableRouteId(pair.name),
        name: pair.name,
        webhookPreview: maskWebhookUrl(pair.webhookUrl)
      },
      webhookUrl: pair.webhookUrl
    })
  }

  const exemptGroups: ExemptGroupEntry[] = allowedChatIds.map((chatId) => ({
    chatId,
    allowNonOwner: false,
    addedAt: now
  }))

  const defaultProfile: FeishuBotProfile = {
    id: DEFAULT_FEISHU_BOT_ID,
    name: DEFAULT_BOT_DISPLAY_NAME,
    enabled: true,
    appId,
    domain,
    defaultTargetBot,
    ...(defaultWebhookUrl ? { defaultWebhookPreview: maskWebhookUrl(defaultWebhookUrl) } : {}),
    extraRoutes: extraRouteEntries.map((e) => e.meta),
    exemptGroups,
    allowGroupPrefixWithoutMention,
    allowGroupThreadWithoutMention: true,
    groupReplyMode,
    ownerMode: 'isolated',
    ownerPairing,
    createdAt: now,
    updatedAt: now
  }

  const sharedOwner: SharedOwnerState | undefined = ownerPairing.ownerUnionId
    ? {
        ownerUnionId: ownerPairing.ownerUnionId,
        pairedAt: ownerPairing.pairedAt,
        sourceBotId: DEFAULT_FEISHU_BOT_ID
      }
    : undefined

  const config: BridgeBotsConfigV2 = {
    version: 2,
    bots: [defaultProfile],
    ...(sharedOwner ? { sharedOwner } : {}),
    global: { sessionReuseEnabled: true }
  }

  const protection = deps.checkSecretsProtection ? await deps.checkSecretsProtection().catch(() => 'unknown' as const) : 'os-keyring'
  const keyringAvailable = protection !== 'unavailable'

  let allSecretsVerified = keyringAvailable
  if (keyringAvailable) {
    // Copy legacy appSecret into v2 scoped key while keeping legacy key intact for downgrade safety.
    if (legacySecret && legacySecret.trim()) {
      const ok = await writeSecretVerified(deps.secrets, botAppSecretKey(DEFAULT_FEISHU_BOT_ID), legacySecret)
      if (!ok) {
        allSecretsVerified = false
        log('v1->v2 migration: failed to mirror appSecret to v2 key; keeping legacy fallback')
      }
    }
    if (defaultWebhookUrl) {
      const ok = await writeSecretVerified(deps.secrets, botDefaultWebhookKey(DEFAULT_FEISHU_BOT_ID), defaultWebhookUrl)
      if (!ok) {
        allSecretsVerified = false
        log('v1->v2 migration: failed to store default webhookUrl in secrets:own; preserving settings fallback')
      }
    }
    for (const entry of extraRouteEntries) {
      const ok = await writeSecretVerified(
        deps.secrets,
        botRouteWebhookKey(DEFAULT_FEISHU_BOT_ID, entry.meta.id),
        entry.webhookUrl
      )
      if (!ok) {
        allSecretsVerified = false
        log(`v1->v2 migration: failed to store route "${entry.meta.name}" webhookUrl in secrets:own; preserving settings fallback`)
      }
    }
  } else {
    log('v1->v2 migration: secrets protection unavailable; keeping plaintext settings fallback without clearing')
  }

  // Persist v2 profile metadata (contains zero secrets / zero plaintext webhook URLs).
  await writeBoundedValue(deps.storage, STORAGE_KEYS.botsV2, config)

  let clearedPlaintextSettings = false
  let plaintextFallbackWebhooks: Record<string, PlaintextWebhookFallback> | undefined

  if (allSecretsVerified) {
    try {
      if (rawWebhookUrl) {
        await deps.settings.set('webhookUrl', '')
        clearedPlaintextSettings = true
      }
      if (rawBotRoutes.trim()) {
        await deps.settings.set('botRoutes', '')
        clearedPlaintextSettings = true
      }
    } catch {
      log('v1->v2 migration: secrets verified and v2 saved, but clearing plaintext settings failed')
    }
  } else if (defaultWebhookUrl || extraRouteEntries.length > 0) {
    const routeUrls: Record<string, string> = {}
    for (const entry of extraRouteEntries) {
      routeUrls[entry.meta.id] = entry.webhookUrl
    }
    plaintextFallbackWebhooks = {
      [DEFAULT_FEISHU_BOT_ID]: {
        ...(defaultWebhookUrl ? { defaultUrl: defaultWebhookUrl } : {}),
        routeUrls
      }
    }
  }

  return {
    migrated: true,
    config,
    clearedPlaintextSettings,
    ...(plaintextFallbackWebhooks ? { plaintextFallbackWebhooks } : {})
  }
}
