// Orca trusted-worker entry for Lark Bot Bridge.
// Runs one or more persistent Feishu WebSocket transports + a shared authenticated loopback
// callback & MCP server (21 tools), persists dedupe/bindings/owner/v2 bot profiles in orca.storage,
// stores all App Secrets & Webhook URLs in orca.secrets, updates Orca's status bar, and answers
// the right-sidebar TSX panel via orca.panels.handle.

import type { Disposable, JsonValue } from 'orca/host'
import type { OrcaWorkerApi } from 'orca/worker'
import { writeBoundedValue } from './bounded-storage'
import { LocalCallbackServer, type CallbackHandlers } from './bot/callback-server'
import {
  EXTENDED_API_TENANT_SCOPES,
  type BotExemptGroupsSummary,
  type ConversationFileTarget,
  type FeishuApiBotContext,
  type FeishuMcpToolsProvider
} from './bot/mcp-tools'
import { CliOrcaSessionClient, type OrcaSessionClient } from './bot/orca-session-client'
import { OrcaWebhookDispatcher, type BotDispatcher } from './bot/webhook-dispatcher'
import { BridgeEngine, type BotEngineConfig } from './bridge-engine'
import { parseAllowedChatIds } from './guard'
import {
  AppRegistrationClient,
  AppRegistrationError,
  buildGroupMsgScopeUrl,
  buildMinimalAddons,
  buildPrefillUrl,
  GROUP_MSG_TENANT_SCOPE,
  openBaseForBrand,
  type AppRegistrationClientOptions,
  type AppRegistrationResult,
  type PendingAppRegistration
} from './lark/app-registration'
import { MediaCacheManager, resolveMediaCacheDir } from './lark/media-store'
import { createLarkTransport } from './lark/node-sdk-transport'
import { FeishuOpenApiClient, parseFeishuApiError } from './lark/openapi-client'
import type { LarkTransport, LarkTransportStatus } from './lark/types'
import {
  botAppSecretKey,
  botDefaultWebhookKey,
  botRouteWebhookKey,
  DEFAULT_BOT_DISPLAY_NAME,
  generateFeishuBotId,
  LEGACY_SECRET_APP_SECRET,
  migrateV1ToV2,
  readBotAppSecret,
  stableRouteId,
  writeSecretVerified,
  type PlaintextWebhookFallback
} from './migration'
import { currentModuleUrl, resolvePluginDir, UNRESOLVED_PLUGIN_DIR, type PluginDirInfo } from './plugin-dir'
import type { BotProfilePatch, SettingsPatch } from './protocol'
import { maskWebhookUrl, parseExtraRoutePairs } from './routes'
import { BridgeStore, STORAGE_KEYS } from './store'
import {
  DEFAULT_FEISHU_BOT_ID,
  DEFAULT_REQUEST_TIMEOUT_SEC,
  isGroupReplyMode,
  isOwnerMode,
  MAX_REQUEST_TIMEOUT_SEC,
  MIN_REQUEST_TIMEOUT_SEC,
  validateRequestTimeoutSec,
  type AppRegistrationSnapshot,
  type BotRouteEntry,
  type BridgeBotsConfigV2,
  type BridgeSettings,
  type BridgeSnapshot,
  type ConnectionSnapshot,
  type ExemptGroupEntry,
  type FeishuBotProfile,
  type FeishuBotRouteMeta,
  type FetchFeishuChatsResult,
  type SetupSnapshot,
  type TransportMode
} from './types'

export const SECRET_APP_SECRET = LEGACY_SECRET_APP_SECRET
const STATUS_BAR_ID = 'lark-bridge-status'
/** `lastEventAt`-only status changes (every delivered group message) are coalesced into one push. */
const EVENT_SNAPSHOT_COALESCE_MS = 2_000

export interface WorkerTestOverrides {
  createTransport?: (settings: BridgeSettings, appSecret: string) => Promise<LarkTransport>
  createTransportForBot?: (profile: FeishuBotProfile, appSecret: string) => Promise<LarkTransport>
  createDispatcher?: (getSettings: () => BridgeSettings) => BotDispatcher
  runtimeFilePath?: string | null
  startCallbackServer?: boolean
  now?: () => number
  /** Mock fetch/sleep/clock for the one-click app creation client. */
  registrationClient?: AppRegistrationClientOptions
  /** Skips on-disk plugin folder detection. */
  pluginDir?: PluginDirInfo
  /** Mock Orca CLI session client for deterministic tests. */
  sessionClient?: OrcaSessionClient | null
  /** Mock fetch for FeishuOpenApiClient (panel chat listing & OpenAPI MCP tools). */
  fetchImpl?: typeof fetch
  /** Local media cache directory (`null` disables automatic downloads; defaults to `null` under test overrides). */
  mediaDir?: string | null
  /** Sliding debounce window for standalone image/file burst coalescing in ms. */
  mediaBurstDebounceMs?: number
  /** Hard max wait for standalone image/file burst coalescing in ms. */
  mediaBurstMaxWaitMs?: number
}

/** Pre-filled on the Feishu confirmation page; `{user}` becomes the confirming user's name. */
const REGISTRATION_APP_NAME = '{user} 的 Orca Bot'
const REGISTRATION_APP_DESC = '把飞书私聊/白名单群消息桥接到本机 Orca Bot（Lark Bot Bridge 插件一键创建）'
/** Persist MCP liveness at most this often; the wizard only needs "seen recently". */
const MCP_SEEN_PERSIST_INTERVAL_MS = 60_000

function describeRegistrationError(err: unknown): { code: string; message: string } {
  if (err instanceof AppRegistrationError) {
    switch (err.code) {
      case 'access_denied':
        return { code: err.code, message: '你在飞书确认页拒绝了创建应用，插件配置没有任何改动。' }
      case 'expired':
        return { code: err.code, message: '确认链接已过期（10 分钟内有效），请重新点「一键创建飞书机器人」。' }
      case 'cancelled':
        return { code: err.code, message: '已取消一键创建，插件配置没有任何改动。' }
      case 'network':
        return { code: err.code, message: `无法连接飞书账号服务：${err.message}` }
      case 'invalid_response':
        return { code: err.code, message: `飞书返回了无法识别的响应：${err.message}` }
      case 'server_error':
        return { code: err.code, message: `飞书拒绝了创建请求：${err.message}` }
    }
  }
  return { code: 'failed', message: `一键创建失败：${err instanceof Error ? err.message : String(err)}` }
}

let testOverrides: WorkerTestOverrides | null = null
let activeController: BridgeWorkerController | null = null

/** Test-only injection hook used by `mountWorker` unit tests. */
export function setWorkerTestOverrides(overrides: WorkerTestOverrides | null): void {
  testOverrides = overrides
}

/** Exposes the active worker controller for deterministic testing with `mountWorker`. */
export function getActiveBridgeController(): BridgeWorkerController | null {
  return activeController
}

function readString(map: Record<string, JsonValue>, key: string, fallback: string): string {
  const val = map[key]
  return typeof val === 'string' ? val : fallback
}

function readNumber(map: Record<string, JsonValue>, key: string, fallback: number): number {
  const val = map[key]
  return typeof val === 'number' && Number.isFinite(val) ? val : fallback
}

function readBoolean(map: Record<string, JsonValue>, key: string, fallback: boolean): boolean {
  const val = map[key]
  return typeof val === 'boolean' ? val : fallback
}

function parseSettings(raw: Record<string, JsonValue>): BridgeSettings {
  const modeRaw = readString(raw, 'transportMode', 'auto')
  const transportMode: TransportMode =
    modeRaw === 'direct' || modeRaw === 'node-sdk' ? modeRaw : 'auto'
  return {
    appId: readString(raw, 'appId', '').trim(),
    domain: readString(raw, 'domain', 'https://open.feishu.cn').trim() || 'https://open.feishu.cn',
    targetBot: readString(raw, 'targetBot', 'MyBot').trim() || 'MyBot',
    webhookUrl: readString(raw, 'webhookUrl', '').trim(),
    botRoutes: readString(raw, 'botRoutes', ''),
    allowedChatIds: readString(raw, 'allowedChatIds', ''),
    transportMode,
    callbackPort: readNumber(raw, 'callbackPort', 0),
    requestTimeoutSec: Math.min(
      MAX_REQUEST_TIMEOUT_SEC,
      Math.max(
        MIN_REQUEST_TIMEOUT_SEC,
        Math.round(readNumber(raw, 'requestTimeoutSec', DEFAULT_REQUEST_TIMEOUT_SEC))
      )
    ),
    autoConnect: readBoolean(raw, 'autoConnect', true),
    allowGroupPrefixWithoutMention: readBoolean(raw, 'allowGroupPrefixWithoutMention', false),
    groupReplyMode: isGroupReplyMode(raw.groupReplyMode) ? raw.groupReplyMode : 'in-place'
  }
}

interface FeishuBotRuntime {
  id: string
  appSecret: string | null
  defaultWebhookUrl: string
  routeWebhookUrls: Map<string, string>
  openApiClient: FeishuOpenApiClient | null
  transport: LarkTransport | null
  transportStatus: LarkTransportStatus
  reconnectInFlight: Promise<{ ok: boolean; state: ConnectionSnapshot['state']; error?: string }> | null
  reconnectQueued: boolean
  registration: AppRegistrationSnapshot
  registrationAbort: AbortController | null
  registrationRun: Promise<void> | null
}

function createEmptyRuntime(botId: string, now: number): FeishuBotRuntime {
  return {
    id: botId,
    appSecret: null,
    defaultWebhookUrl: '',
    routeWebhookUrls: new Map(),
    openApiClient: null,
    transport: null,
    transportStatus: {
      state: 'unconfigured',
      since: now,
      transportKind: 'none'
    },
    reconnectInFlight: null,
    reconnectQueued: false,
    registration: { state: 'idle' },
    registrationAbort: null,
    registrationRun: null
  }
}

function makeDefaultFallbackProfile(settings: BridgeSettings, now: number): FeishuBotProfile {
  return {
    id: DEFAULT_FEISHU_BOT_ID,
    name: DEFAULT_BOT_DISPLAY_NAME,
    enabled: true,
    appId: settings.appId,
    domain: settings.domain,
    defaultTargetBot: settings.targetBot,
    extraRoutes: [],
    exemptGroups: parseAllowedChatIds(settings.allowedChatIds).map((chatId) => ({
      chatId,
      allowNonOwner: false,
      addedAt: now
    })),
    allowGroupPrefixWithoutMention: settings.allowGroupPrefixWithoutMention,
    allowGroupThreadWithoutMention: true,
    groupReplyMode: settings.groupReplyMode,
    ownerMode: 'isolated',
    ownerPairing: {},
    createdAt: now,
    updatedAt: now
  }
}

export class BridgeWorkerController {
  readonly store: BridgeStore
  readonly engine: BridgeEngine
  private readonly orca: OrcaWorkerApi
  private readonly overrides: WorkerTestOverrides | null
  private readonly disposables: Disposable[] = []

  private settings: BridgeSettings = parseSettings({})
  private readonly runtimes = new Map<string, FeishuBotRuntime>()
  private plaintextFallbacks: Record<string, PlaintextWebhookFallback> = {}
  private callbackServer: LocalCallbackServer | null = null
  private sessionClient: OrcaSessionClient | null = null
  private readonly mediaCache: MediaCacheManager | null
  private stopped = false
  private updatingSettingsFromPanel = false
  private dispatcher: BotDispatcher
  private coalescedSnapshotTimer: ReturnType<typeof setTimeout> | null = null

  private pluginDirInfo: PluginDirInfo = UNRESOLVED_PLUGIN_DIR
  private mcpLastSeenAt: number | undefined
  private mcpLastPersistedAt = 0

  constructor(orca: OrcaWorkerApi, overrides: WorkerTestOverrides | null) {
    this.orca = orca
    this.overrides = overrides
    this.store = new BridgeStore(orca.storage)
    // In production (no test overrides), wire the real local Orca CLI session client.
    // In tests with overrides, use the injected sessionClient (or null when omitted).
    this.sessionClient =
      overrides === null
        ? new CliOrcaSessionClient({ log: (msg) => this.orca.log(msg) })
        : (overrides.sessionClient ?? null)

    const resolvedMediaDir = overrides === null ? resolveMediaCacheDir() : (overrides.mediaDir ?? null)
    this.mediaCache = resolvedMediaDir
      ? new MediaCacheManager({
          mediaDir: resolvedMediaDir,
          now: overrides?.now,
          log: (msg) => this.orca.log(msg)
        })
      : null

    this.dispatcher =
      overrides?.createDispatcher?.(() => this.settings) ??
      new OrcaWebhookDispatcher({
        getWebhookUrl: (targetBot) => {
          const def = this.getBotEngineConfig(DEFAULT_FEISHU_BOT_ID)
          if (def) {
            if (targetBot) {
              const matched = def.routes.find((r) => r.name.toLowerCase() === targetBot.toLowerCase())
              if (matched) return matched.webhookUrl
            }
            return def.defaultRoute.webhookUrl
          }
          return this.settings.webhookUrl
        },
        log: (msg) => this.orca.log(msg)
      })

    this.engine = new BridgeEngine({
      store: this.store,
      getSettings: () => this.settings,
      hasAppSecret: () => {
        const rt = this.runtimes.get(DEFAULT_FEISHU_BOT_ID)
        return Boolean(rt?.appSecret && rt.appSecret.trim().length > 0)
      },
      getTransport: () => this.getTransport(DEFAULT_FEISHU_BOT_ID),
      getDispatcher: () => this.dispatcher,
      getConnectionSnapshot: () => this.buildConnectionSnapshot(DEFAULT_FEISHU_BOT_ID),
      getRegistrationSnapshot: () => this.runtimes.get(DEFAULT_FEISHU_BOT_ID)?.registration ?? { state: 'idle' },
      getSetupSnapshot: () => this.buildSetupSnapshot(),
      getBotConfig: (botId) => this.getBotEngineConfig(botId),
      listBotConfigs: () => this.listBotEngineConfigs(),
      getRequestTimeoutSec: () => this.settings.requestTimeoutSec,
      isSessionReuseEnabled: () => this.getBotsConfig().global?.sessionReuseEnabled !== false,
      getSessionClient: () => this.sessionClient,
      mediaCache: this.mediaCache,
      mediaBurstDebounceMs: overrides?.mediaBurstDebounceMs,
      mediaBurstMaxWaitMs: overrides?.mediaBurstMaxWaitMs,
      onSnapshotChanged: (snapshot) => {
        this.pushSnapshot(snapshot)
        void this.syncStatusBar(snapshot)
      },
      onNotify: (title, body) => {
        void this.orca.host.call('notifications.show', { title, body }).catch(() => undefined)
      },
      now: overrides?.now,
      log: (msg) => this.orca.log(msg)
    })
  }

  getCallbackServer(): LocalCallbackServer | null {
    return this.callbackServer
  }

  getTransport(botId = DEFAULT_FEISHU_BOT_ID): LarkTransport | null {
    return this.runtimes.get(botId)?.transport ?? null
  }

  private nowMs(): number {
    return (this.overrides?.now ?? Date.now)()
  }

  private getBotsConfig(): BridgeBotsConfigV2 {
    const stored = this.store.getBotsConfig()
    if (stored && stored.bots.length > 0) return stored
    return {
      version: 2,
      bots: [makeDefaultFallbackProfile(this.settings, this.nowMs())],
      global: { sessionReuseEnabled: true }
    }
  }

  private findBotProfile(botId: string): FeishuBotProfile | undefined {
    return this.getBotsConfig().bots.find((b) => b.id === botId)
  }

  private resolveTargetBotId(botId?: string): string {
    const trimmed = botId?.trim()
    if (trimmed) return trimmed
    const bots = this.getBotsConfig().bots
    return bots.find((b) => b.id === DEFAULT_FEISHU_BOT_ID)?.id ?? bots[0]?.id ?? DEFAULT_FEISHU_BOT_ID
  }

  private ensureRuntime(botId: string): FeishuBotRuntime {
    let rt = this.runtimes.get(botId)
    if (!rt) {
      rt = createEmptyRuntime(botId, this.nowMs())
      this.runtimes.set(botId, rt)
    }
    return rt
  }

  private refreshOpenApiClient(profile: FeishuBotProfile, rt: FeishuBotRuntime): void {
    const appId = profile.appId.trim()
    const secret = rt.appSecret?.trim() ?? ''
    if (!appId || !secret) {
      rt.openApiClient = null
      return
    }
    if (
      rt.openApiClient &&
      rt.openApiClient.appId === appId &&
      rt.openApiClient.domain === profile.domain.replace(/\/+$/, '')
    ) {
      return
    }
    rt.openApiClient = new FeishuOpenApiClient({
      botId: profile.id,
      appId,
      appSecret: secret,
      domain: profile.domain,
      fetchImpl: this.overrides?.fetchImpl,
      now: this.overrides?.now,
      log: (msg) => this.orca.log(msg)
    })
  }

  private buildRoutesForBot(profile: FeishuBotProfile, rt: FeishuBotRuntime): {
    defaultRoute: BotRouteEntry
    routes: BotRouteEntry[]
  } {
    const defaultName = profile.defaultTargetBot.trim() || 'MyBot'
    const defaultRoute: BotRouteEntry = {
      name: defaultName,
      webhookUrl: rt.defaultWebhookUrl.trim(),
      isDefault: true
    }
    const routes: BotRouteEntry[] = [defaultRoute]
    const seen = new Set<string>([defaultName.toLowerCase()])
    for (const meta of profile.extraRoutes) {
      const lower = meta.name.trim().toLowerCase()
      if (!lower || seen.has(lower)) continue
      seen.add(lower)
      routes.push({
        name: meta.name.trim(),
        webhookUrl: (rt.routeWebhookUrls.get(meta.id) ?? '').trim(),
        isDefault: false
      })
    }
    return { defaultRoute, routes }
  }

  private getBotEngineConfig(botId: string): BotEngineConfig | null {
    const profile = this.findBotProfile(botId)
    if (!profile) return null
    const rt = this.ensureRuntime(profile.id)
    const { defaultRoute, routes } = this.buildRoutesForBot(profile, rt)
    return {
      id: profile.id,
      name: profile.name,
      enabled: profile.enabled,
      appId: profile.appId,
      domain: profile.domain,
      hasAppSecret: Boolean(rt.appSecret && rt.appSecret.trim().length > 0),
      defaultRoute,
      routes,
      extraRoutes: profile.extraRoutes,
      exemptGroups: profile.exemptGroups,
      allowGroupPrefixWithoutMention: profile.allowGroupPrefixWithoutMention,
      allowGroupThreadWithoutMention: profile.allowGroupThreadWithoutMention !== false,
      groupReplyMode: profile.groupReplyMode,
      ownerMode: profile.ownerMode,
      transport: rt.transport,
      connection: this.buildConnectionSnapshot(profile.id),
      registration: rt.registration,
      ...(profile.appId.trim()
        ? {
            extendedScopesUrl: buildPrefillUrl(profile.domain, profile.appId.trim(), {
              scopes: { tenant: [...EXTENDED_API_TENANT_SCOPES, GROUP_MSG_TENANT_SCOPE], user: [] }
            }),
            groupMsgScopeUrl: buildGroupMsgScopeUrl(profile.domain, profile.appId.trim())
          }
        : {})
    }
  }

  private listBotEngineConfigs(): BotEngineConfig[] {
    return this.getBotsConfig()
      .bots.map((p) => this.getBotEngineConfig(p.id))
      .filter((c): c is BotEngineConfig => c !== null)
  }

  private hasCredentialsReady(botId: string): boolean {
    const profile = this.findBotProfile(botId)
    const rt = this.runtimes.get(botId)
    return Boolean(profile?.appId.trim() && rt?.appSecret?.trim())
  }

  private hasAnyWebhookOrCredentials(): boolean {
    for (const profile of this.getBotsConfig().bots) {
      const rt = this.runtimes.get(profile.id)
      if (!rt) continue
      if (rt.defaultWebhookUrl.trim()) return true
      for (const url of rt.routeWebhookUrls.values()) {
        if (url.trim()) return true
      }
      if (profile.appId.trim() && rt.appSecret?.trim()) return true
    }
    return false
  }

  private buildConnectionSnapshot(botId: string): ConnectionSnapshot {
    const rt = this.runtimes.get(botId)
    const base: LarkTransportStatus = rt?.transportStatus ?? {
      state: 'unconfigured',
      since: this.nowMs(),
      transportKind: 'none'
    }
    return {
      ...base,
      callbackUrl: this.callbackServer?.getCallbackUrl() ?? undefined,
      runtimeFilePath: this.callbackServer?.getRuntimeFilePath() ?? undefined
    }
  }

  private buildSetupSnapshot(): SetupSnapshot {
    return { ...this.pluginDirInfo, mcpLastSeenAt: this.mcpLastSeenAt }
  }

  private listExemptGroupsSummary(botIds?: string[]): BotExemptGroupsSummary[] {
    const filterSet = botIds && botIds.length > 0 ? new Set(botIds) : null
    return this.getBotsConfig()
      .bots.filter((p) => !filterSet || filterSet.has(p.id))
      .map((p) => ({
        bot_id: p.id,
        name: p.name,
        app_id: p.appId,
        allow_group_thread_without_mention: p.allowGroupThreadWithoutMention !== false,
        exempt_groups: p.exemptGroups.map((g) => ({
          chat_id: g.chatId,
          ...(g.name ? { name: g.name } : {}),
          allow_non_owner: g.allowNonOwner === true,
          added_at: g.addedAt
        }))
      }))
  }

  private async mutateExemptGroupsInternal(input: {
    action: 'add' | 'remove' | 'update'
    botIds: string[]
    chatId?: string
    name?: string
    allowNonOwner?: boolean
    autoReplyThreads?: boolean
    preserveExistingOnAdd?: boolean
  }): Promise<{ ok: true; updated_bot_ids: string[]; bots: BotExemptGroupsSummary[] }> {
    const cleanChatId = input.chatId?.trim()
    const cleanName = input.name !== undefined ? input.name.trim() : undefined
    const targetSet = new Set(input.botIds)
    const now = this.nowMs()
    const updatedBotIds: string[] = []
    let defaultBotGroupsChanged: ExemptGroupEntry[] | null = null

    await this.store.updateBotsConfig((current) => {
      const base = current ?? this.getBotsConfig()
      const next = structuredClone(base)
      for (let i = 0; i < next.bots.length; i++) {
        const bot = next.bots[i]
        if (!targetSet.has(bot.id)) continue
        let groups = [...bot.exemptGroups]
        let groupsModified = false

        if (cleanChatId) {
          const existingIdx = groups.findIndex((g) => g.chatId === cleanChatId)
          const prev = existingIdx >= 0 ? groups[existingIdx] : undefined
          if (input.action === 'add') {
            const resolvedName = input.preserveExistingOnAdd
              ? (prev?.name || cleanName)
              : (cleanName !== undefined ? cleanName : prev?.name)
            const resolvedAllowNonOwner = input.preserveExistingOnAdd
              ? (prev ? prev.allowNonOwner === true : Boolean(input.allowNonOwner))
              : (input.allowNonOwner !== undefined ? Boolean(input.allowNonOwner) : (prev?.allowNonOwner === true))
            const entry: ExemptGroupEntry = {
              chatId: cleanChatId,
              ...(resolvedName ? { name: resolvedName } : {}),
              allowNonOwner: resolvedAllowNonOwner,
              addedAt: prev?.addedAt ?? now
            }
            if (existingIdx >= 0) groups[existingIdx] = entry
            else groups.push(entry)
            groupsModified = true
          } else if (input.action === 'remove') {
            groups = groups.filter((g) => g.chatId !== cleanChatId)
            groupsModified = true
          } else if (input.action === 'update' && prev) {
            const resolvedName = cleanName !== undefined ? cleanName : prev.name
            const resolvedAllowNonOwner =
              input.allowNonOwner !== undefined ? Boolean(input.allowNonOwner) : (prev.allowNonOwner === true)
            groups[existingIdx] = {
              chatId: cleanChatId,
              ...(resolvedName ? { name: resolvedName } : {}),
              allowNonOwner: resolvedAllowNonOwner,
              addedAt: prev.addedAt
            }
            groupsModified = true
          }
        }

        const nextAllowThread =
          input.autoReplyThreads !== undefined
            ? input.autoReplyThreads
            : bot.allowGroupThreadWithoutMention !== false

        next.bots[i] = {
          ...bot,
          exemptGroups: groups,
          allowGroupThreadWithoutMention: nextAllowThread,
          updatedAt: now
        }
        updatedBotIds.push(bot.id)
        if (bot.id === DEFAULT_FEISHU_BOT_ID && groupsModified) {
          defaultBotGroupsChanged = groups
        }
      }
      return next
    })

    if (defaultBotGroupsChanged) {
      await this.mirrorDefaultProfileToLegacySettings({
        allowedChatIds: (defaultBotGroupsChanged as ExemptGroupEntry[]).map((g) => g.chatId).join(', ')
      })
    }

    this.engine.emitSnapshot()
    return {
      ok: true,
      updated_bot_ids: updatedBotIds,
      bots: this.listExemptGroupsSummary(updatedBotIds)
    }
  }

  private resolveConversationTargetForFileSend(conversationKey: string): ConversationFileTarget | null {
    const binding = this.store.getBinding(conversationKey)
    if (!binding) return null
    const botId = binding.feishuBotId ?? DEFAULT_FEISHU_BOT_ID
    const profile = this.findBotProfile(botId)
    if (
      profile &&
      profile.groupReplyMode === 'owner-dm' &&
      binding.chatType === 'group' &&
      binding.lastSenderRole !== 'member'
    ) {
      const owner = this.store.getOwnerState(botId)
      if (owner.ownerDmChatId) {
        return {
          botId,
          receiveId: owner.ownerDmChatId,
          receiveIdType: 'chat_id',
          replyInThread: false,
          isOwnerDm: true
        }
      }
      if (owner.ownerOpenId) {
        return {
          botId,
          receiveId: owner.ownerOpenId,
          receiveIdType: 'open_id',
          replyInThread: false,
          isOwnerDm: true
        }
      }
    }
    const anchorMsgId = binding.rootMessageId ?? binding.lastMessageId
    if (binding.chatType === 'group' && anchorMsgId) {
      return {
        botId,
        receiveId: binding.chatId,
        receiveIdType: 'chat_id',
        replyToMessageId: anchorMsgId,
        replyInThread: true,
        isOwnerDm: false
      }
    }
    return {
      botId,
      receiveId: binding.chatId,
      receiveIdType: 'chat_id',
      replyInThread: false,
      isOwnerDm: false
    }
  }

  private buildOpenApiProvider(): FeishuMcpToolsProvider {
    return {
      listBots: (): FeishuApiBotContext[] =>
        this.getBotsConfig().bots.map((profile) => {
          const rt = this.ensureRuntime(profile.id)
          this.refreshOpenApiClient(profile, rt)
          const configured = Boolean(profile.appId.trim() && rt.appSecret?.trim())
          const ownerState = this.store.getOwnerState(profile.id)
          return {
            descriptor: {
              bot_id: profile.id,
              name: profile.name,
              app_id: profile.appId,
              domain: profile.domain,
              enabled: profile.enabled,
              configured,
              connection_state: rt.transportStatus.state,
              default_target_bot: profile.defaultTargetBot,
              ...(rt.transportStatus.botOpenId ? { bot_open_id: rt.transportStatus.botOpenId } : {}),
              ...(rt.transportStatus.botName ? { bot_name: rt.transportStatus.botName } : {}),
              has_owner: Boolean(ownerState.ownerOpenId),
              allow_group_thread_without_mention: profile.allowGroupThreadWithoutMention !== false,
              exempt_groups_count: profile.exemptGroups.length
            },
            client: rt.openApiClient,
            ownerOpenId: ownerState.ownerOpenId,
            ownerUnionId: ownerState.ownerUnionId,
            exemptGroups: profile.exemptGroups
          }
        }),
      resolveBotIdByConversationKey: (conversationKey: string) => {
        const binding = this.store.getBinding(conversationKey)
        if (!binding) return undefined
        return binding.feishuBotId ?? DEFAULT_FEISHU_BOT_ID
      },
      getSharedOwnerUnionId: () => this.store.getSharedOwner().ownerUnionId,
      authorizeManagementAction: (args, meta) =>
        this.engine.authorizeManagementCaller({
          requestId: typeof args.request_id === 'string' ? args.request_id : undefined,
          conversationKey: typeof args.conversation_key === 'string' ? args.conversation_key : undefined,
          orcaSessionIdHint: meta?.orcaSessionIdHint
        }),
      listExemptGroups: (botIds) => this.listExemptGroupsSummary(botIds),
      mutateExemptGroups: (input) => this.mutateExemptGroupsInternal(input),
      resolveConversationTarget: (conversationKey) => this.resolveConversationTargetForFileSend(conversationKey),
      recordOutboundAnchors: (conversationKey, reply) => this.engine.recordOutboundAnchors(conversationKey, reply),
      registerOutboundTakeoverBinding: async (input) => {
        const { binding, isExemptGroup } = await this.engine.registerOutboundTakeoverBinding(input)
        return {
          conversationKey: binding.conversationKey,
          targetBot: binding.targetBot,
          chatId: binding.chatId,
          rootMessageId: binding.rootMessageId ?? input.messageId,
          ...(binding.threadId ? { threadId: binding.threadId } : {}),
          isExemptGroup
        }
      },
      downloadMessageResourceToCache: this.mediaCache
        ? (input) => this.mediaCache!.downloadSingleForMcp(input)
        : undefined
    }
  }

  private shouldAutoReconnect(botId: string, credentialsOrDomainChanged: boolean): boolean {
    const profile = this.findBotProfile(botId)
    if (this.stopped || !profile?.enabled || !this.hasCredentialsReady(botId)) return false
    const rt = this.ensureRuntime(botId)
    const state = rt.transportStatus.state
    if (state === 'unconfigured' || state === 'offline' || state === 'error') {
      return true
    }
    return credentialsOrDomainChanged
  }

  private triggerAutoReconnect(botId: string): void {
    const profile = this.findBotProfile(botId)
    if (this.stopped || !profile?.enabled || !this.hasCredentialsReady(botId)) return
    const rt = this.ensureRuntime(botId)
    if (rt.reconnectInFlight) {
      rt.reconnectQueued = true
      return
    }
    const run = async (): Promise<{ ok: boolean; state: ConnectionSnapshot['state']; error?: string }> => {
      try {
        return await this.connectTransport(botId)
      } finally {
        rt.reconnectInFlight = null
        const latest = this.findBotProfile(botId)
        if (rt.reconnectQueued && !this.stopped && latest?.enabled && this.hasCredentialsReady(botId)) {
          rt.reconnectQueued = false
          this.triggerAutoReconnect(botId)
        } else {
          rt.reconnectQueued = false
        }
      }
    }
    rt.reconnectInFlight = run()
    void rt.reconnectInFlight.catch(() => undefined)
  }

  /** Test helper to await all pending background auto-reconnects. */
  async waitForReconnect(): Promise<void> {
    let pending = true
    while (pending) {
      pending = false
      for (const rt of this.runtimes.values()) {
        if (rt.reconnectInFlight) {
          pending = true
          await rt.reconnectInFlight.catch(() => undefined)
        }
      }
    }
  }

  /** Test helper to await all in-flight one-click app registrations. */
  async waitForRegistration(): Promise<void> {
    let pending = true
    while (pending) {
      pending = false
      for (const rt of this.runtimes.values()) {
        if (rt.registrationRun) {
          pending = true
          await rt.registrationRun.catch(() => undefined)
        }
      }
    }
  }

  /** Any authenticated request from the Bot's MCP bridge proves the tool is wired up. */
  private markMcpActivity(): void {
    const now = this.nowMs()
    const first = this.mcpLastSeenAt === undefined
    this.mcpLastSeenAt = now
    if (first || now - this.mcpLastPersistedAt >= MCP_SEEN_PERSIST_INTERVAL_MS) {
      this.mcpLastPersistedAt = now
      void writeBoundedValue(this.orca.storage, STORAGE_KEYS.setup, { mcpLastSeenAt: now }).catch(() => undefined)
      this.engine.emitSnapshot()
    }
  }

  private async loadSetupState(): Promise<void> {
    try {
      this.pluginDirInfo =
        this.overrides?.pluginDir ??
        (await resolvePluginDir({ moduleUrl: currentModuleUrl(), cwd: process.cwd() }))
    } catch {
      this.pluginDirInfo = UNRESOLVED_PLUGIN_DIR
    }
    try {
      const raw = await this.orca.storage.get(STORAGE_KEYS.setup)
      if (raw && typeof raw === 'object' && !Array.isArray(raw) && typeof raw.mcpLastSeenAt === 'number') {
        this.mcpLastSeenAt = raw.mcpLastSeenAt
        this.mcpLastPersistedAt = raw.mcpLastSeenAt
      }
    } catch {
      // Missing setup facts only affect the wizard checklist.
    }
  }

  private pushSnapshot(snapshot: BridgeSnapshot): void {
    this.orca.panels.post('bridge.snapshot', snapshot)
  }

  private async syncStatusBar(snapshot: BridgeSnapshot): Promise<void> {
    const bots = snapshot.bots ?? []
    const inFlight = snapshot.stats.inFlight
    let text = 'Lark: Offline'
    let tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' = 'neutral'
    let tooltip = ''

    if (bots.length <= 1) {
      const state = snapshot.connection.state
      if (state === 'unconfigured') {
        text = 'Lark: Setup'
        tone = 'neutral'
      } else if (state === 'connecting') {
        text = 'Lark: Connecting…'
        tone = 'warning'
      } else if (state === 'connected') {
        text = inFlight > 0 ? `Lark: ${inFlight} running` : `Lark: ${snapshot.targetBot}`
        tone = inFlight > 0 ? 'accent' : 'success'
      } else if (state === 'error') {
        text = 'Lark: Error'
        tone = 'danger'
      }
      tooltip = snapshot.connection.error
        ? `Lark Bot Bridge (${state}): ${snapshot.connection.error}`
        : `Lark Bot Bridge → ${snapshot.targetBot} (${state})`
    } else {
      const enabledBots = bots.filter((b) => b.enabled)
      const online = enabledBots.filter((b) => b.connection.state === 'connected').length
      const connecting = enabledBots.filter((b) => b.connection.state === 'connecting').length
      const errored = enabledBots.filter((b) => b.connection.state === 'error').length
      const configured = enabledBots.filter((b) => b.appId && b.hasAppSecret).length

      if (inFlight > 0) {
        text = `Lark: ${inFlight} running (${online}/${enabledBots.length})`
        tone = 'accent'
      } else if (configured === 0) {
        text = 'Lark: Setup'
        tone = 'neutral'
      } else if (online > 0 && errored === 0 && connecting === 0) {
        text = `Lark: ${online}/${enabledBots.length} Online`
        tone = 'success'
      } else if (online > 0) {
        text = `Lark: ${online}/${enabledBots.length} Online`
        tone = 'warning'
      } else if (connecting > 0) {
        text = `Lark: Connecting (${connecting})`
        tone = 'warning'
      } else if (errored > 0) {
        text = `Lark: Error (${errored})`
        tone = 'danger'
      } else {
        text = `Lark: Offline (0/${enabledBots.length})`
        tone = 'neutral'
      }
      tooltip = bots
        .map((b) => `${b.name} → ${b.defaultTargetBot}: ${b.enabled ? b.connection.state : 'disabled'}`)
        .join('\n')
    }

    await this.orca.host
      .call('statusBar.update', {
        id: STATUS_BAR_ID,
        text,
        tone,
        tooltip
      })
      .catch(() => undefined)
  }

  private async checkSecretsProtection(): Promise<'os-keyring' | 'unavailable' | 'unknown'> {
    try {
      const res = await this.orca.host.call('secrets.protection', {})
      if (res && (res.status === 'os-keyring' || res.status === 'unavailable')) {
        return res.status
      }
    } catch {
      // Older hosts or mockHost without explicit secrets.protection support.
    }
    return 'unknown'
  }

  private async hydrateAllRuntimeSecrets(): Promise<void> {
    const config = this.getBotsConfig()
    const activeIds = new Set(config.bots.map((b) => b.id))

    // Remove stale runtimes no longer in config.
    for (const [id, rt] of this.runtimes.entries()) {
      if (!activeIds.has(id)) {
        await rt.transport?.stop().catch(() => undefined)
        this.runtimes.delete(id)
      }
    }

    for (const profile of config.bots) {
      const rt = this.ensureRuntime(profile.id)
      rt.appSecret = await readBotAppSecret(this.orca.secrets, profile.id)
      const fallback = this.plaintextFallbacks[profile.id]
      const storedDefaultHook = await this.orca.secrets.get(botDefaultWebhookKey(profile.id))
      rt.defaultWebhookUrl = (storedDefaultHook ?? fallback?.defaultUrl ?? '').trim()

      rt.routeWebhookUrls.clear()
      for (const route of profile.extraRoutes) {
        const storedRouteHook = await this.orca.secrets.get(botRouteWebhookKey(profile.id, route.id))
        const resolved = (storedRouteHook ?? fallback?.routeUrls?.[route.id] ?? '').trim()
        if (resolved) rt.routeWebhookUrls.set(route.id, resolved)
      }
      this.refreshOpenApiClient(profile, rt)
    }
  }

  private async syncLegacySettingsIntoDefaultBot(): Promise<boolean> {
    const rawSettings = await this.orca.settings.get()
    const nextSettings = parseSettings(rawSettings)
    const prevSettings = this.settings
    this.settings = nextSettings

    const config = this.getBotsConfig()
    const idx = config.bots.findIndex((b) => b.id === DEFAULT_FEISHU_BOT_ID)
    if (idx === -1) return false

    const current = config.bots[idx]
    const endpointChanged =
      (nextSettings.appId !== prevSettings.appId && nextSettings.appId !== current.appId) ||
      (nextSettings.domain !== prevSettings.domain && nextSettings.domain !== current.domain)

    let changed = false
    const updated: FeishuBotProfile = { ...current }
    if (nextSettings.appId !== prevSettings.appId) {
      updated.appId = nextSettings.appId
      changed = true
    }
    if (nextSettings.domain !== prevSettings.domain) {
      updated.domain = nextSettings.domain
      changed = true
    }
    if (nextSettings.targetBot !== prevSettings.targetBot) {
      updated.defaultTargetBot = nextSettings.targetBot
      changed = true
    }
    if (nextSettings.allowGroupPrefixWithoutMention !== prevSettings.allowGroupPrefixWithoutMention) {
      updated.allowGroupPrefixWithoutMention = nextSettings.allowGroupPrefixWithoutMention
      changed = true
    }
    if (nextSettings.groupReplyMode !== prevSettings.groupReplyMode) {
      updated.groupReplyMode = nextSettings.groupReplyMode
      changed = true
    }
    if (nextSettings.allowedChatIds !== prevSettings.allowedChatIds) {
      const ids = parseAllowedChatIds(nextSettings.allowedChatIds)
      const byId = new Map(current.exemptGroups.map((g) => [g.chatId, g]))
      updated.exemptGroups = ids.map(
        (chatId) => byId.get(chatId) ?? { chatId, allowNonOwner: false, addedAt: this.nowMs() }
      )
      changed = true
    }

    // If the user pasted plaintext webhookUrl or botRoutes in Orca's native Settings UI,
    // immediately migrate them into secrets:own and clear the plaintext setting!
    const rt = this.ensureRuntime(DEFAULT_FEISHU_BOT_ID)
    if (nextSettings.webhookUrl) {
      const verified = await writeSecretVerified(
        this.orca.secrets,
        botDefaultWebhookKey(DEFAULT_FEISHU_BOT_ID),
        nextSettings.webhookUrl
      )
      rt.defaultWebhookUrl = nextSettings.webhookUrl
      updated.defaultWebhookPreview = maskWebhookUrl(nextSettings.webhookUrl)
      changed = true
      if (verified) {
        this.updatingSettingsFromPanel = true
        try {
          await this.orca.settings.set('webhookUrl', '')
          this.settings.webhookUrl = ''
        } finally {
          this.updatingSettingsFromPanel = false
        }
      }
    }
    if (nextSettings.botRoutes.trim()) {
      const pairs = parseExtraRoutePairs(nextSettings.botRoutes)
      let allOk = true
      const nextExtra = [...updated.extraRoutes]
      for (const pair of pairs) {
        if (pair.name.toLowerCase() === updated.defaultTargetBot.toLowerCase()) {
          const ok = await writeSecretVerified(
            this.orca.secrets,
            botDefaultWebhookKey(DEFAULT_FEISHU_BOT_ID),
            pair.webhookUrl
          )
          if (!ok) allOk = false
          rt.defaultWebhookUrl = pair.webhookUrl
          updated.defaultWebhookPreview = maskWebhookUrl(pair.webhookUrl)
          continue
        }
        const routeId = stableRouteId(pair.name)
        const ok = await writeSecretVerified(
          this.orca.secrets,
          botRouteWebhookKey(DEFAULT_FEISHU_BOT_ID, routeId),
          pair.webhookUrl
        )
        if (!ok) allOk = false
        rt.routeWebhookUrls.set(routeId, pair.webhookUrl)
        const existingIdx = nextExtra.findIndex((r) => r.id === routeId || r.name.toLowerCase() === pair.name.toLowerCase())
        const meta: FeishuBotRouteMeta = {
          id: routeId,
          name: pair.name,
          webhookPreview: maskWebhookUrl(pair.webhookUrl)
        }
        if (existingIdx >= 0) nextExtra[existingIdx] = meta
        else nextExtra.push(meta)
      }
      updated.extraRoutes = nextExtra
      changed = true
      if (allOk) {
        this.updatingSettingsFromPanel = true
        try {
          await this.orca.settings.set('botRoutes', '')
          this.settings.botRoutes = ''
        } finally {
          this.updatingSettingsFromPanel = false
        }
      }
    }

    if (changed) {
      updated.updatedAt = this.nowMs()
      const nextConfig = structuredClone(config)
      nextConfig.bots[idx] = updated
      await this.store.saveBotsConfig(nextConfig)
      this.refreshOpenApiClient(updated, rt)
    }
    return endpointChanged
  }

  async start(): Promise<void> {
    this.stopped = false
    this.settings = parseSettings(await this.orca.settings.get())

    // Run idempotent v1 -> v2 migration before loading store state.
    this.updatingSettingsFromPanel = true
    try {
      const migration = await migrateV1ToV2({
        storage: this.orca.storage,
        secrets: this.orca.secrets,
        settings: this.orca.settings,
        checkSecretsProtection: () => this.checkSecretsProtection(),
        now: () => this.nowMs(),
        log: (msg) => this.orca.log(msg)
      })
      if (migration.plaintextFallbackWebhooks) {
        this.plaintextFallbacks = migration.plaintextFallbackWebhooks
      }
      if (migration.clearedPlaintextSettings) {
        this.settings = parseSettings(await this.orca.settings.get())
      }
    } finally {
      this.updatingSettingsFromPanel = false
    }

    await this.store.load()
    await this.hydrateAllRuntimeSecrets()
    await this.loadSetupState()
    await this.engine.initialize()

    if (this.mediaCache) {
      // Non-blocking startup sweep of expired / over-quota cached media (zero idle setInterval).
      void this.mediaCache.cleanupCache().catch((err) => {
        this.orca.log(`startup media cache cleanup warning: ${err instanceof Error ? err.message : String(err)}`)
      })
    }

    this.registerHandlers()
    this.registerCommands()

    this.disposables.push(
      this.orca.settings.onDidChange(() => {
        if (this.updatingSettingsFromPanel) return
        void (async () => {
          const endpointChanged = await this.syncLegacySettingsIntoDefaultBot()
          await this.hydrateAllRuntimeSecrets()
          if (this.hasAnyWebhookOrCredentials() && !this.callbackServer) {
            await this.ensureCallbackServer()
          }
          if (this.settings.autoConnect && this.shouldAutoReconnect(DEFAULT_FEISHU_BOT_ID, endpointChanged)) {
            this.triggerAutoReconnect(DEFAULT_FEISHU_BOT_ID)
          } else {
            this.engine.emitSnapshot()
          }
        })()
      })
    )

    if (
      this.overrides?.startCallbackServer === true ||
      (this.settings.autoConnect && this.hasAnyWebhookOrCredentials())
    ) {
      await this.ensureCallbackServer()
    }

    const bots = this.getBotsConfig().bots
    let anyConnectedOrDialing = false
    for (const profile of bots) {
      const rt = this.ensureRuntime(profile.id)
      if (this.settings.autoConnect && profile.enabled && this.hasCredentialsReady(profile.id)) {
        anyConnectedOrDialing = true
        await this.connectTransport(profile.id)
      } else {
        rt.transportStatus = {
          state: !profile.enabled ? 'offline' : this.hasCredentialsReady(profile.id) ? 'offline' : 'unconfigured',
          since: this.nowMs(),
          transportKind: 'none'
        }
      }
    }
    if (!anyConnectedOrDialing) {
      this.engine.emitSnapshot()
    }
  }

  async stop(): Promise<void> {
    this.stopped = true
    for (const rt of this.runtimes.values()) {
      rt.reconnectQueued = false
      if (rt.registrationAbort) {
        rt.registrationAbort.abort()
        rt.registrationAbort = null
      }
    }
    for (const d of this.disposables) {
      d.dispose()
    }
    this.disposables.length = 0
    if (this.coalescedSnapshotTimer) {
      clearTimeout(this.coalescedSnapshotTimer)
      this.coalescedSnapshotTimer = null
    }
    this.engine.dispose()
    for (const rt of this.runtimes.values()) {
      if (rt.transport) {
        await rt.transport.stop().catch(() => undefined)
        rt.transport = null
      }
    }
    this.runtimes.clear()
    if (this.callbackServer) {
      await this.callbackServer.stop().catch(() => undefined)
      this.callbackServer = null
    }
  }

  async ensureCallbackServer(): Promise<{ callbackUrl: string; token: string } | null> {
    if (this.overrides?.startCallbackServer === false || this.stopped) {
      return null
    }
    if (this.callbackServer && this.callbackServer.getCallbackUrl()) {
      return {
        callbackUrl: this.callbackServer.getCallbackUrl()!,
        token: this.callbackServer.getToken()
      }
    }
    const handlers: CallbackHandlers = {
      onProgress: (input) => this.engine.handleBotProgress(input),
      onComplete: (input) => this.engine.handleBotComplete(input),
      onFail: (input) => this.engine.handleBotFail(input),
      onNotify: (input) => this.engine.handleBotNotify(input),
      openApiProvider: this.buildOpenApiProvider()
    }
    const server = new LocalCallbackServer({
      port: this.settings.callbackPort,
      runtimeFilePath: this.overrides?.runtimeFilePath,
      handlers,
      log: (msg) => this.orca.log(msg),
      onActivity: () => this.markMcpActivity()
    })
    const info = await server.start()
    if (this.stopped) {
      await server.stop().catch(() => undefined)
      return null
    }
    this.callbackServer = server
    this.engine.emitSnapshot()
    return { callbackUrl: info.callbackUrl, token: info.token }
  }

  async connectTransport(
    botIdInput?: string
  ): Promise<{ ok: boolean; state: ConnectionSnapshot['state']; error?: string }> {
    const botId = this.resolveTargetBotId(botIdInput)
    await this.store.load()
    await this.hydrateAllRuntimeSecrets()
    if (this.stopped) {
      return { ok: false, state: 'offline', error: 'Worker stopped' }
    }
    const profile = this.findBotProfile(botId)
    if (!profile) {
      return { ok: false, state: 'unconfigured', error: `Unknown Feishu bot: ${botId}` }
    }
    const rt = this.ensureRuntime(botId)
    if (!profile.enabled) {
      await this.disconnectTransport(botId)
      return { ok: false, state: 'offline', error: '该飞书机器人已禁用' }
    }
    if (!this.hasCredentialsReady(botId)) {
      rt.transportStatus = {
        state: 'unconfigured',
        since: this.nowMs(),
        transportKind: 'none',
        error: '请先填写 Feishu App ID 并保存 App Secret'
      }
      this.engine.emitSnapshot()
      return { ok: false, state: 'unconfigured', error: rt.transportStatus.error }
    }

    if (rt.transport) {
      await rt.transport.stop().catch(() => undefined)
      rt.transport = null
    }

    if (this.hasAnyWebhookOrCredentials() || this.overrides?.startCallbackServer === true) {
      await this.ensureCallbackServer()
    }

    try {
      const secret = rt.appSecret!
      this.refreshOpenApiClient(profile, rt)
      const compatSettings: BridgeSettings = {
        ...this.settings,
        appId: profile.appId,
        domain: profile.domain,
        targetBot: profile.defaultTargetBot,
        webhookUrl: rt.defaultWebhookUrl,
        allowedChatIds: profile.exemptGroups.map((g) => g.chatId).join(','),
        allowGroupPrefixWithoutMention: profile.allowGroupPrefixWithoutMention,
        groupReplyMode: profile.groupReplyMode
      }
      const transport = this.overrides?.createTransportForBot
        ? await this.overrides.createTransportForBot(profile, secret)
        : this.overrides?.createTransport
          ? await this.overrides.createTransport(compatSettings, secret)
          : await createLarkTransport(this.settings.transportMode, {
              appId: profile.appId,
              appSecret: secret,
              domain: profile.domain,
              openApiClient: rt.openApiClient ?? undefined,
              log: (msg) => this.orca.log(`[${profile.id}] ${msg}`)
            })

      if (this.stopped) {
        await transport.stop().catch(() => undefined)
        return { ok: false, state: 'offline', error: 'Worker stopped' }
      }

      rt.transport = transport
      rt.transportStatus = {
        state: 'connecting',
        since: this.nowMs(),
        transportKind: transport.kind
      }
      this.engine.emitSnapshot()

      await transport.start(
        (msg) => this.engine.acceptIncomingMessage(msg, profile.id),
        (status) => {
          if (rt.transport === transport) this.applyTransportStatus(profile.id, status)
        }
      )

      rt.transportStatus = transport.getStatus()
      this.engine.emitSnapshot()
      return { ok: true, state: rt.transportStatus.state }
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err)
      rt.transportStatus = {
        state: 'error',
        since: this.nowMs(),
        transportKind: 'none',
        error
      }
      this.engine.emitSnapshot()
      return { ok: false, state: 'error', error }
    }
  }

  /** Connection-state changes push immediately; `lastEventAt`-only churn is coalesced. */
  private applyTransportStatus(botId: string, status: LarkTransportStatus): void {
    const rt = this.runtimes.get(botId)
    if (!rt) return
    const prev = rt.transportStatus
    rt.transportStatus = status
    if (prev.state !== 'connected' && status.state === 'connected' && !this.stopped) {
      this.engine.onTransportConnected(botId)
      void this.engine.flushPendingDeliveries(botId).catch((err) => {
        this.orca.log(`pending delivery flush failed for ${botId}: ${err instanceof Error ? err.message : String(err)}`)
      })
    }
    const significant =
      prev.state !== status.state ||
      prev.error !== status.error ||
      prev.since !== status.since ||
      prev.transportKind !== status.transportKind ||
      prev.botOpenId !== status.botOpenId ||
      prev.botName !== status.botName
    if (significant) {
      this.engine.emitSnapshot()
      return
    }
    if (this.coalescedSnapshotTimer || this.stopped) return
    this.coalescedSnapshotTimer = setTimeout(() => {
      this.coalescedSnapshotTimer = null
      if (!this.stopped) this.engine.emitSnapshot()
    }, EVENT_SNAPSHOT_COALESCE_MS)
    const maybeUnref = this.coalescedSnapshotTimer as unknown as { unref?: () => void }
    maybeUnref.unref?.()
  }

  async disconnectTransport(botIdInput?: string): Promise<void> {
    const botId = this.resolveTargetBotId(botIdInput)
    const rt = this.runtimes.get(botId)
    if (!rt) return
    if (rt.transport) {
      await rt.transport.stop().catch(() => undefined)
      rt.transport = null
    }
    rt.transportStatus = {
      state: this.hasCredentialsReady(botId) ? 'offline' : 'unconfigured',
      since: this.nowMs(),
      transportKind: 'none'
    }
    this.engine.emitSnapshot()
  }

  private async mirrorDefaultProfileToLegacySettings(
    fields: Partial<
      Pick<
        BridgeSettings,
        'appId' | 'domain' | 'targetBot' | 'allowedChatIds' | 'allowGroupPrefixWithoutMention' | 'groupReplyMode' | 'requestTimeoutSec'
      >
    >
  ): Promise<void> {
    this.updatingSettingsFromPanel = true
    try {
      for (const [k, v] of Object.entries(fields)) {
        if (v !== undefined) {
          await this.orca.settings.set(k, v as JsonValue)
        }
      }
      this.settings = parseSettings(await this.orca.settings.get())
    } finally {
      this.updatingSettingsFromPanel = false
    }
  }

  private async saveBotSecretInternal(botId: string, appSecret: string): Promise<boolean> {
    const profile = this.findBotProfile(botId)
    if (!profile) throw Object.assign(new Error(`Unknown Feishu bot: ${botId}`), { code: 'invalid_params' })
    const rt = this.ensureRuntime(botId)
    const changed = rt.appSecret !== appSecret
    await this.orca.secrets.set(botAppSecretKey(botId), appSecret)
    if (botId === DEFAULT_FEISHU_BOT_ID) {
      // Mirror to legacy key for downgrade safety and v1 test compatibility.
      await this.orca.secrets.set(LEGACY_SECRET_APP_SECRET, appSecret)
    }
    rt.appSecret = appSecret
    rt.openApiClient = null
    this.refreshOpenApiClient(profile, rt)
    if (rt.transportStatus.state === 'unconfigured' && profile.appId) {
      rt.transportStatus = { ...rt.transportStatus, state: 'offline', error: undefined }
    }
    return changed
  }

  private async clearBotSecretInternal(botId: string): Promise<void> {
    const rt = this.ensureRuntime(botId)
    await this.orca.secrets.delete(botAppSecretKey(botId))
    if (botId === DEFAULT_FEISHU_BOT_ID) {
      await this.orca.secrets.delete(LEGACY_SECRET_APP_SECRET)
    }
    rt.appSecret = null
    rt.openApiClient = null
    await this.disconnectTransport(botId)
  }

  private async saveBotWebhookInternal(botId: string, webhookUrl: string): Promise<BridgeSnapshot> {
    const trimmed = webhookUrl.trim()
    if (!trimmed) {
      throw Object.assign(new Error('Webhook URL cannot be empty'), { code: 'invalid_params' })
    }
    const config = this.getBotsConfig()
    const idx = config.bots.findIndex((b) => b.id === botId)
    if (idx === -1) throw Object.assign(new Error(`Unknown Feishu bot: ${botId}`), { code: 'invalid_params' })

    await this.orca.secrets.set(botDefaultWebhookKey(botId), trimmed)
    const rt = this.ensureRuntime(botId)
    rt.defaultWebhookUrl = trimmed

    const nextConfig = structuredClone(config)
    nextConfig.bots[idx] = {
      ...nextConfig.bots[idx],
      defaultWebhookPreview: maskWebhookUrl(trimmed),
      updatedAt: this.nowMs()
    }
    await this.store.saveBotsConfig(nextConfig)
    if (!this.callbackServer && this.overrides?.startCallbackServer !== false) {
      await this.ensureCallbackServer()
    }
    const snap = this.engine.getSnapshot()
    this.engine.emitSnapshot()
    return snap
  }

  private async clearBotWebhookInternal(botId: string): Promise<BridgeSnapshot> {
    const config = this.getBotsConfig()
    const idx = config.bots.findIndex((b) => b.id === botId)
    if (idx === -1) throw Object.assign(new Error(`Unknown Feishu bot: ${botId}`), { code: 'invalid_params' })

    await this.orca.secrets.delete(botDefaultWebhookKey(botId))
    const rt = this.ensureRuntime(botId)
    rt.defaultWebhookUrl = ''

    const nextConfig = structuredClone(config)
    const nextBot = { ...nextConfig.bots[idx], updatedAt: this.nowMs() }
    delete nextBot.defaultWebhookPreview
    nextConfig.bots[idx] = nextBot
    await this.store.saveBotsConfig(nextConfig)
    const snap = this.engine.getSnapshot()
    this.engine.emitSnapshot()
    return snap
  }

  private async upsertBotRouteInternal(botId: string, name: string, webhookUrl: string): Promise<BridgeSnapshot> {
    const cleanName = name.trim()
    const cleanUrl = webhookUrl.trim()
    if (!cleanName || /[\s/:：]/.test(cleanName)) {
      throw Object.assign(new Error('Bot 名称不能为空且不能包含空格、斜杠或冒号'), { code: 'invalid_params' })
    }
    if (!cleanUrl) {
      throw Object.assign(new Error('Webhook URL 不能为空'), { code: 'invalid_params' })
    }
    const config = this.getBotsConfig()
    const idx = config.bots.findIndex((b) => b.id === botId)
    if (idx === -1) throw Object.assign(new Error(`Unknown Feishu bot: ${botId}`), { code: 'invalid_params' })

    const bot = config.bots[idx]
    if (cleanName.toLowerCase() === bot.defaultTargetBot.toLowerCase()) {
      return this.saveBotWebhookInternal(botId, cleanUrl)
    }

    const existing = bot.extraRoutes.find((r) => r.name.toLowerCase() === cleanName.toLowerCase())
    const routeId = existing?.id ?? stableRouteId(cleanName)
    await this.orca.secrets.set(botRouteWebhookKey(botId, routeId), cleanUrl)

    const rt = this.ensureRuntime(botId)
    rt.routeWebhookUrls.set(routeId, cleanUrl)

    const nextConfig = structuredClone(config)
    const meta: FeishuBotRouteMeta = {
      id: routeId,
      name: cleanName,
      webhookPreview: maskWebhookUrl(cleanUrl)
    }
    const extraRoutes = [...nextConfig.bots[idx].extraRoutes]
    const existingIdx = extraRoutes.findIndex((r) => r.id === routeId)
    if (existingIdx >= 0) extraRoutes[existingIdx] = meta
    else extraRoutes.push(meta)

    nextConfig.bots[idx] = {
      ...nextConfig.bots[idx],
      extraRoutes,
      updatedAt: this.nowMs()
    }
    await this.store.saveBotsConfig(nextConfig)
    if (!this.callbackServer && this.overrides?.startCallbackServer !== false) {
      await this.ensureCallbackServer()
    }
    const snap = this.engine.getSnapshot()
    this.engine.emitSnapshot()
    return snap
  }

  private async deleteBotRouteInternal(botId: string, routeId: string): Promise<BridgeSnapshot> {
    const config = this.getBotsConfig()
    const idx = config.bots.findIndex((b) => b.id === botId)
    if (idx === -1) throw Object.assign(new Error(`Unknown Feishu bot: ${botId}`), { code: 'invalid_params' })

    await this.orca.secrets.delete(botRouteWebhookKey(botId, routeId))
    this.runtimes.get(botId)?.routeWebhookUrls.delete(routeId)

    const nextConfig = structuredClone(config)
    nextConfig.bots[idx] = {
      ...nextConfig.bots[idx],
      extraRoutes: nextConfig.bots[idx].extraRoutes.filter((r) => r.id !== routeId),
      updatedAt: this.nowMs()
    }
    await this.store.saveBotsConfig(nextConfig)
    const snap = this.engine.getSnapshot()
    this.engine.emitSnapshot()
    return snap
  }

  private async updateBotInternal(botId: string, patch: BotProfilePatch): Promise<BridgeSnapshot> {
    if (patch.groupReplyMode !== undefined && !isGroupReplyMode(patch.groupReplyMode)) {
      throw new Error('groupReplyMode must be "in-place" or "owner-dm"')
    }
    if (patch.allowGroupPrefixWithoutMention !== undefined && typeof patch.allowGroupPrefixWithoutMention !== 'boolean') {
      throw new Error('allowGroupPrefixWithoutMention must be a boolean')
    }
    if (patch.allowGroupThreadWithoutMention !== undefined && typeof patch.allowGroupThreadWithoutMention !== 'boolean') {
      throw new Error('allowGroupThreadWithoutMention must be a boolean')
    }
    if (patch.ownerMode !== undefined && !isOwnerMode(patch.ownerMode)) {
      throw new Error('ownerMode must be "isolated" or "shared"')
    }
    if (patch.enabled !== undefined && typeof patch.enabled !== 'boolean') {
      throw new Error('enabled must be a boolean')
    }

    let prev: FeishuBotProfile | undefined
    let updated: FeishuBotProfile | undefined
    await this.store.updateBotsConfig((current) => {
      const base = current ?? this.getBotsConfig()
      const idx = base.bots.findIndex((b) => b.id === botId)
      if (idx === -1) return null
      prev = base.bots[idx]
      updated = {
        ...prev,
        ...(typeof patch.name === 'string' && patch.name.trim() ? { name: patch.name.trim() } : {}),
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        ...(typeof patch.appId === 'string' ? { appId: patch.appId.trim() } : {}),
        ...(typeof patch.domain === 'string' && patch.domain.trim() ? { domain: patch.domain.trim() } : {}),
        ...(typeof patch.defaultTargetBot === 'string' && patch.defaultTargetBot.trim()
          ? { defaultTargetBot: patch.defaultTargetBot.trim() }
          : {}),
        ...(patch.allowGroupPrefixWithoutMention !== undefined
          ? { allowGroupPrefixWithoutMention: patch.allowGroupPrefixWithoutMention }
          : {}),
        ...(patch.allowGroupThreadWithoutMention !== undefined
          ? { allowGroupThreadWithoutMention: patch.allowGroupThreadWithoutMention }
          : {}),
        ...(patch.groupReplyMode !== undefined ? { groupReplyMode: patch.groupReplyMode } : {}),
        ...(patch.ownerMode !== undefined ? { ownerMode: patch.ownerMode } : {}),
        updatedAt: this.nowMs()
      }
      const next = structuredClone(base)
      next.bots[idx] = updated
      return next
    })
    if (!prev || !updated) {
      throw Object.assign(new Error(`Unknown Feishu bot: ${botId}`), { code: 'invalid_params' })
    }

    if (botId === DEFAULT_FEISHU_BOT_ID) {
      await this.mirrorDefaultProfileToLegacySettings({
        ...(patch.appId !== undefined ? { appId: updated.appId } : {}),
        ...(patch.domain !== undefined ? { domain: updated.domain } : {}),
        ...(patch.defaultTargetBot !== undefined ? { targetBot: updated.defaultTargetBot } : {}),
        ...(patch.allowGroupPrefixWithoutMention !== undefined
          ? { allowGroupPrefixWithoutMention: updated.allowGroupPrefixWithoutMention }
          : {}),
        ...(patch.groupReplyMode !== undefined ? { groupReplyMode: updated.groupReplyMode } : {})
      })
    }

    const rt = this.ensureRuntime(botId)
    const endpointChanged = updated.appId !== prev.appId || updated.domain !== prev.domain
    if (endpointChanged) {
      rt.openApiClient = null
    }
    this.refreshOpenApiClient(updated, rt)

    if (patch.enabled === false) {
      await this.disconnectTransport(botId)
    } else if (this.shouldAutoReconnect(botId, endpointChanged || patch.enabled === true)) {
      this.triggerAutoReconnect(botId)
    }

    const snap = this.engine.getSnapshot()
    this.engine.emitSnapshot()
    return snap
  }

  private async applyConfigChange(botId: string, credentialsChanged: boolean): Promise<BridgeSnapshot> {
    if (this.hasAnyWebhookOrCredentials() && !this.callbackServer) {
      await this.ensureCallbackServer()
    }
    const snap = this.engine.getSnapshot()
    this.engine.emitSnapshot()
    if (this.shouldAutoReconnect(botId, credentialsChanged)) {
      this.triggerAutoReconnect(botId)
    }
    return snap
  }

  /** Legacy `bridge.updateSettings` handler: applies validated updates to `default` bot + global timeout. */
  private async writeLegacySettingsPatch(patch: SettingsPatch): Promise<BridgeSnapshot> {
    let requestTimeoutSec: number | undefined
    if (patch.requestTimeoutSec !== undefined) {
      const checked = validateRequestTimeoutSec(patch.requestTimeoutSec)
      if (!checked.ok) throw new Error(checked.error)
      requestTimeoutSec = checked.value
    }
    if (patch.groupReplyMode !== undefined && !isGroupReplyMode(patch.groupReplyMode)) {
      throw new Error('groupReplyMode must be "in-place" or "owner-dm"')
    }
    if (patch.allowGroupPrefixWithoutMention !== undefined && typeof patch.allowGroupPrefixWithoutMention !== 'boolean') {
      throw new Error('allowGroupPrefixWithoutMention must be a boolean')
    }

    if (requestTimeoutSec !== undefined) {
      await this.mirrorDefaultProfileToLegacySettings({ requestTimeoutSec })
    }

    const botPatch: BotProfilePatch = {}
    if (typeof patch.appId === 'string') botPatch.appId = patch.appId
    if (typeof patch.domain === 'string') botPatch.domain = patch.domain
    if (typeof patch.targetBot === 'string') botPatch.defaultTargetBot = patch.targetBot
    if (patch.allowGroupPrefixWithoutMention !== undefined) {
      botPatch.allowGroupPrefixWithoutMention = patch.allowGroupPrefixWithoutMention
    }
    if (patch.groupReplyMode !== undefined) {
      botPatch.groupReplyMode = patch.groupReplyMode
    }

    if (Object.keys(botPatch).length > 0) {
      await this.updateBotInternal(DEFAULT_FEISHU_BOT_ID, botPatch)
    }

    if (typeof patch.allowedChatIds === 'string') {
      const ids = parseAllowedChatIds(patch.allowedChatIds)
      const config = this.getBotsConfig()
      const idx = config.bots.findIndex((b) => b.id === DEFAULT_FEISHU_BOT_ID)
      if (idx !== -1) {
        const byId = new Map(config.bots[idx].exemptGroups.map((g) => [g.chatId, g]))
        const nextConfig = structuredClone(config)
        nextConfig.bots[idx] = {
          ...nextConfig.bots[idx],
          exemptGroups: ids.map((chatId) => byId.get(chatId) ?? { chatId, allowNonOwner: false, addedAt: this.nowMs() }),
          updatedAt: this.nowMs()
        }
        await this.store.saveBotsConfig(nextConfig)
      }
      await this.mirrorDefaultProfileToLegacySettings({ allowedChatIds: patch.allowedChatIds })
    }

    if (typeof patch.webhookUrl === 'string' && patch.webhookUrl.trim()) {
      await this.saveBotWebhookInternal(DEFAULT_FEISHU_BOT_ID, patch.webhookUrl.trim())
    }
    if (typeof patch.botRoutes === 'string' && patch.botRoutes.trim()) {
      for (const pair of parseExtraRoutePairs(patch.botRoutes)) {
        await this.upsertBotRouteInternal(DEFAULT_FEISHU_BOT_ID, pair.name, pair.webhookUrl)
      }
    }

    const snap = this.engine.getSnapshot()
    this.engine.emitSnapshot()
    return snap
  }

  private setRegistration(botId: string, next: AppRegistrationSnapshot): void {
    const rt = this.ensureRuntime(botId)
    rt.registration = next
    this.engine.emitSnapshot()
  }

  async startAppRegistration(
    input: { botId?: string; replaceExisting?: boolean } | undefined
  ): Promise<AppRegistrationSnapshot> {
    const botId = this.resolveTargetBotId(input?.botId)
    const rt = this.ensureRuntime(botId)
    if (rt.registrationAbort && rt.registration.state === 'waiting') {
      return rt.registration
    }
    if (this.hasCredentialsReady(botId) && input?.replaceExisting !== true) {
      throw Object.assign(
        new Error('已配置飞书凭证；如要改用新创建的应用，请确认替换当前的 App ID / Secret。'),
        { code: 'conflict' }
      )
    }
    rt.registrationAbort?.abort()
    const abort = new AbortController()
    rt.registrationAbort = abort
    const client = new AppRegistrationClient({
      ...this.overrides?.registrationClient,
      now: this.overrides?.registrationClient?.now ?? this.overrides?.now,
      log: (msg) => this.orca.log(msg)
    })

    let pending: PendingAppRegistration
    try {
      pending = await client.begin({
        addons: buildMinimalAddons(),
        appName: REGISTRATION_APP_NAME,
        appDescription: REGISTRATION_APP_DESC,
        createOnly: true,
        signal: abort.signal
      })
    } catch (err) {
      if (rt.registrationAbort === abort) {
        rt.registrationAbort = null
        const { code, message } = describeRegistrationError(err)
        this.orca.log(`one-click Feishu app creation could not start (${botId}): ${code}`)
        this.setRegistration(botId, {
          state: code === 'cancelled' ? 'cancelled' : 'failed',
          errorCode: code,
          error: message,
          finishedAt: this.nowMs()
        })
      }
      return rt.registration
    }
    if (rt.registrationAbort !== abort) {
      return rt.registration
    }

    const startedAt = this.nowMs()
    this.orca.log(
      `one-click Feishu app creation (${botId}): waiting for confirmation (link valid ${Math.round(
        (pending.expiresAt - startedAt) / 1000
      )}s)`
    )
    this.setRegistration(botId, {
      state: 'waiting',
      verificationUrl: pending.verificationUrl,
      startedAt,
      expiresAt: pending.expiresAt
    })
    const run = this.runRegistration(botId, pending, abort).finally(() => {
      if (rt.registrationRun === run) rt.registrationRun = null
    })
    rt.registrationRun = run
    return rt.registration
  }

  private async runRegistration(
    botId: string,
    pending: PendingAppRegistration,
    abort: AbortController
  ): Promise<void> {
    const rt = this.ensureRuntime(botId)
    let result: AppRegistrationResult
    try {
      result = await pending.waitForResult()
    } catch (err) {
      if (rt.registrationAbort !== abort) return
      rt.registrationAbort = null
      const { code, message } = describeRegistrationError(err)
      this.orca.log(`one-click Feishu app creation ended (${botId}): ${code}`)
      this.setRegistration(botId, {
        state: code === 'cancelled' ? 'cancelled' : 'failed',
        errorCode: code,
        error: message,
        finishedAt: this.nowMs()
      })
      return
    }
    if (rt.registrationAbort !== abort || this.stopped) return
    rt.registrationAbort = null
    await this.applyRegistrationResult(botId, result)
  }

  private async applyRegistrationResult(botId: string, result: AppRegistrationResult): Promise<void> {
    const domain = openBaseForBrand(result.brand)
    const rt = this.ensureRuntime(botId)
    const prev = this.findBotProfile(botId)
    try {
      const prevAppId = prev?.appId ?? ''
      const prevDomain = prev?.domain ?? ''

      // Write appId + domain without triggering an intermediate reconnect before secret is saved.
      const config = this.getBotsConfig()
      const idx = config.bots.findIndex((b) => b.id === botId)
      if (idx === -1) throw new Error(`Unknown Feishu bot: ${botId}`)
      const nextConfig = structuredClone(config)
      nextConfig.bots[idx] = {
        ...nextConfig.bots[idx],
        appId: result.appId,
        domain,
        updatedAt: this.nowMs()
      }
      await this.store.saveBotsConfig(nextConfig)
      if (botId === DEFAULT_FEISHU_BOT_ID) {
        await this.mirrorDefaultProfileToLegacySettings({ appId: result.appId, domain })
      }
      const secretChanged = await this.saveBotSecretInternal(botId, result.appSecret)
      await this.engine.prebindOwner(result.openId, result.appId, botId)
      rt.registration = {
        state: 'succeeded',
        appId: result.appId,
        brand: result.brand,
        ownerPrebound: Boolean(result.openId),
        followUpUrl: buildPrefillUrl(domain, result.appId),
        consoleUrl: `${domain}/app/${encodeURIComponent(result.appId)}`,
        finishedAt: this.nowMs()
      }
      this.orca.log(
        `one-click Feishu app created (${botId}): app_id=${result.appId} brand=${result.brand} owner_prebound=${Boolean(
          result.openId
        )}`
      )
      await this.applyConfigChange(botId, secretChanged || result.appId !== prevAppId || domain !== prevDomain)
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      this.orca.log(`one-click Feishu app created (${botId}) but saving credentials failed: ${reason}`)
      this.setRegistration(botId, {
        state: 'failed',
        appId: result.appId,
        brand: result.brand,
        errorCode: 'save_failed',
        error: `应用已创建（App ID ${result.appId}），但保存凭证失败：${reason}。请在下方手动填写 App ID 与 App Secret（可在飞书开发者后台查看）。`,
        consoleUrl: `${domain}/app/${encodeURIComponent(result.appId)}`,
        finishedAt: this.nowMs()
      })
    }
  }

  cancelAppRegistration(botIdInput?: string): AppRegistrationSnapshot {
    const botId = this.resolveTargetBotId(botIdInput)
    const rt = this.ensureRuntime(botId)
    const abort = rt.registrationAbort
    if (!abort) return rt.registration
    rt.registrationAbort = null
    abort.abort()
    this.orca.log(`one-click Feishu app creation cancelled (${botId})`)
    this.setRegistration(botId, {
      state: 'cancelled',
      errorCode: 'cancelled',
      error: describeRegistrationError(new AppRegistrationError('cancelled', 'cancelled')).message,
      finishedAt: this.nowMs()
    })
    return rt.registration
  }

  private async fetchFeishuChats(botIdInput?: string): Promise<FetchFeishuChatsResult> {
    const botId = this.resolveTargetBotId(botIdInput)
    const profile = this.findBotProfile(botId)
    if (!profile) {
      return { ok: false, code: 'bot_not_found', message: `未找到飞书机器人实例 (${botId})` }
    }
    const rt = this.ensureRuntime(botId)
    this.refreshOpenApiClient(profile, rt)
    if (!rt.openApiClient) {
      return {
        ok: false,
        code: 'unconfigured',
        message: '请先为该飞书机器人配置 App ID 与 App Secret 后再拉取群列表。'
      }
    }
    try {
      const data = await rt.openApiClient.listChats({ pageSize: 100 })
      const chats = data.items
        .filter((item): item is { chat_id: string; name?: string; description?: string; avatar?: string; owner_id?: string } =>
          typeof item.chat_id === 'string' && item.chat_id.trim().length > 0
        )
        .map((item) => ({
          chatId: item.chat_id.trim(),
          name: (item.name ?? '').trim() || item.chat_id.trim(),
          ...(item.description?.trim() ? { description: item.description.trim() } : {}),
          ...(item.avatar?.trim() ? { avatar: item.avatar.trim() } : {}),
          ...(item.owner_id?.trim() ? { ownerId: item.owner_id.trim() } : {})
        }))
      return { ok: true, chats, hasMore: Boolean(data.has_more) }
    } catch (err) {
      const parsed = parseFeishuApiError(err, {
        botId,
        domain: profile.domain,
        appId: profile.appId,
        fallbackScopes: ['im:chat:readonly']
      })
      return {
        ok: false,
        code: parsed.code === 'permission_denied' ? 'permission_denied' : 'api_error',
        feishuCode: parsed.feishu_code,
        missingScopes: parsed.missing_scopes,
        applyUrl: parsed.apply_url,
        message: parsed.message
      }
    }
  }

  private registerHandlers(): void {
    this.disposables.push(
      this.orca.panels.handle('bridge.getSnapshot', async () => {
        await this.store.load()
        await this.hydrateAllRuntimeSecrets()
        return this.engine.getSnapshot()
      }),

      this.orca.panels.handle('bridge.saveSecret', async ({ botId, appSecret }) => {
        const trimmed = appSecret.trim()
        if (!trimmed) {
          throw Object.assign(new Error('App Secret cannot be empty'), { code: 'invalid_params' })
        }
        const targetId = this.resolveTargetBotId(botId)
        const changed = await this.saveBotSecretInternal(targetId, trimmed)
        await this.applyConfigChange(targetId, changed)
        return { ok: true as const, hasAppSecret: true }
      }),

      this.orca.panels.handle('bridge.clearSecret', async (input) => {
        const targetId = this.resolveTargetBotId(input?.botId)
        await this.clearBotSecretInternal(targetId)
        return { ok: true as const, hasAppSecret: false }
      }),

      this.orca.panels.handle('bridge.generatePairingCode', async (input) => {
        return this.engine.createPairingCode(this.resolveTargetBotId(input?.botId))
      }),

      this.orca.panels.handle('bridge.revokePairing', async (input) => {
        await this.engine.revokeOwnerPairing(this.resolveTargetBotId(input?.botId))
        return { ok: true as const }
      }),

      this.orca.panels.handle('bridge.reconnect', async (input) => {
        return this.connectTransport(input?.botId)
      }),

      this.orca.panels.handle('bridge.disconnect', async (input) => {
        await this.disconnectTransport(input?.botId)
        return { ok: true as const }
      }),

      this.orca.panels.handle('bridge.updateSettings', async (patch: SettingsPatch) => {
        return this.writeLegacySettingsPatch(patch)
      }),

      this.orca.panels.handle('bridge.sweepTimeouts', async () => {
        const timedOutIds = await this.engine.sweepTimeouts()
        return { timedOutIds }
      }),

      this.orca.panels.handle('bridge.startAppRegistration', async (input) => {
        return this.startAppRegistration(input)
      }),

      this.orca.panels.handle('bridge.cancelAppRegistration', async (input) => {
        return this.cancelAppRegistration(input?.botId)
      }),

      // --- Multi-bot v2, Exempt Groups & Encrypted Webhook RPCs ---

      this.orca.panels.handle('bridge.createBot', async (input) => {
        const name = input.name?.trim()
        if (!name) {
          throw Object.assign(new Error('飞书机器人展示名不能为空'), { code: 'invalid_params' })
        }
        const defaultTargetBot = input.defaultTargetBot?.trim() || 'MyBot'
        const domain = input.domain?.trim() || 'https://open.feishu.cn'
        const ownerMode = isOwnerMode(input.ownerMode) ? input.ownerMode : 'isolated'
        const now = this.nowMs()
        const botId = generateFeishuBotId()

        const profile: FeishuBotProfile = {
          id: botId,
          name,
          enabled: true,
          appId: '',
          domain,
          defaultTargetBot,
          extraRoutes: [],
          exemptGroups: [],
          allowGroupPrefixWithoutMention: false,
          allowGroupThreadWithoutMention: true,
          groupReplyMode: 'in-place',
          ownerMode,
          ownerPairing: {},
          createdAt: now,
          updatedAt: now
        }
        await this.store.updateBotsConfig((current) => {
          const next = structuredClone(current ?? this.getBotsConfig())
          next.bots.push(profile)
          return next
        })
        this.ensureRuntime(botId)
        const snapshot = this.engine.getSnapshot()
        this.engine.emitSnapshot()
        return { botId, snapshot }
      }),

      this.orca.panels.handle('bridge.deleteBot', async ({ botId }) => {
        const config = this.getBotsConfig()
        if (config.bots.length <= 1) {
          throw Object.assign(new Error('至少保留一个飞书机器人配置；如需更换请清除凭证或修改配置。'), {
            code: 'invalid_params'
          })
        }
        const target = config.bots.find((b) => b.id === botId)
        if (!target) {
          throw Object.assign(new Error(`Unknown Feishu bot: ${botId}`), { code: 'invalid_params' })
        }
        const rt = this.runtimes.get(botId)
        if (rt) {
          rt.reconnectQueued = false
          rt.registrationAbort?.abort()
          rt.registrationAbort = null
          await rt.transport?.stop().catch(() => undefined)
          this.runtimes.delete(botId)
        }
        await this.orca.secrets.delete(botAppSecretKey(botId)).catch(() => undefined)
        await this.orca.secrets.delete(botDefaultWebhookKey(botId)).catch(() => undefined)
        for (const route of target.extraRoutes) {
          await this.orca.secrets.delete(botRouteWebhookKey(botId, route.id)).catch(() => undefined)
        }
        if (botId === DEFAULT_FEISHU_BOT_ID) {
          await this.orca.secrets.delete(LEGACY_SECRET_APP_SECRET).catch(() => undefined)
        }
        const nextConfig = structuredClone(config)
        nextConfig.bots = nextConfig.bots.filter((b) => b.id !== botId)
        await this.store.saveBotsConfig(nextConfig)
        const snapshot = this.engine.getSnapshot()
        this.engine.emitSnapshot()
        return snapshot
      }),

      this.orca.panels.handle('bridge.updateBot', async ({ botId, patch }) => {
        return this.updateBotInternal(this.resolveTargetBotId(botId), patch)
      }),

      this.orca.panels.handle('bridge.saveBotSecret', async ({ botId, appSecret }) => {
        const trimmed = appSecret.trim()
        if (!trimmed) {
          throw Object.assign(new Error('App Secret cannot be empty'), { code: 'invalid_params' })
        }
        const targetId = this.resolveTargetBotId(botId)
        const changed = await this.saveBotSecretInternal(targetId, trimmed)
        const snapshot = await this.applyConfigChange(targetId, changed)
        return { ok: true as const, hasAppSecret: true, snapshot }
      }),

      this.orca.panels.handle('bridge.clearBotSecret', async ({ botId }) => {
        const targetId = this.resolveTargetBotId(botId)
        await this.clearBotSecretInternal(targetId)
        return { ok: true as const, hasAppSecret: false, snapshot: this.engine.getSnapshot() }
      }),

      this.orca.panels.handle('bridge.saveBotWebhook', async ({ botId, webhookUrl }) => {
        return this.saveBotWebhookInternal(this.resolveTargetBotId(botId), webhookUrl)
      }),

      this.orca.panels.handle('bridge.clearBotWebhook', async ({ botId }) => {
        return this.clearBotWebhookInternal(this.resolveTargetBotId(botId))
      }),

      this.orca.panels.handle('bridge.upsertBotRoute', async ({ botId, name, webhookUrl }) => {
        return this.upsertBotRouteInternal(this.resolveTargetBotId(botId), name, webhookUrl)
      }),

      this.orca.panels.handle('bridge.deleteBotRoute', async ({ botId, routeId }) => {
        return this.deleteBotRouteInternal(this.resolveTargetBotId(botId), routeId)
      }),

      this.orca.panels.handle('bridge.fetchFeishuChats', async (input) => {
        return this.fetchFeishuChats(input?.botId)
      }),

      this.orca.panels.handle('bridge.upsertExemptGroup', async ({ botId, chatId, name, allowNonOwner }) => {
        const targetId = this.resolveTargetBotId(botId)
        const cleanChatId = chatId.trim()
        if (!cleanChatId) {
          throw Object.assign(new Error('群 chat_id 不能为空'), { code: 'invalid_params' })
        }
        if (!this.findBotProfile(targetId)) {
          throw Object.assign(new Error(`Unknown Feishu bot: ${targetId}`), { code: 'invalid_params' })
        }
        await this.mutateExemptGroupsInternal({
          action: 'add',
          botIds: [targetId],
          chatId: cleanChatId,
          name,
          allowNonOwner
        })
        return this.engine.getSnapshot()
      }),

      this.orca.panels.handle('bridge.removeExemptGroup', async ({ botId, chatId }) => {
        const targetId = this.resolveTargetBotId(botId)
        const cleanChatId = chatId.trim()
        if (!this.findBotProfile(targetId)) {
          throw Object.assign(new Error(`Unknown Feishu bot: ${targetId}`), { code: 'invalid_params' })
        }
        await this.mutateExemptGroupsInternal({
          action: 'remove',
          botIds: [targetId],
          chatId: cleanChatId
        })
        return this.engine.getSnapshot()
      }),

      this.orca.panels.handle('bridge.listLocalOrcaBots', async () => {
        if (!this.sessionClient) return { bots: [] }
        const bots = await this.sessionClient.listLocalBots().catch(() => [])
        return { bots }
      }),

      this.orca.panels.handle('bridge.updateGlobalSettings', async (input) => {
        if (input.requestTimeoutSec !== undefined) {
          const checked = validateRequestTimeoutSec(input.requestTimeoutSec)
          if (!checked.ok) throw new Error(checked.error)
          await this.mirrorDefaultProfileToLegacySettings({ requestTimeoutSec: checked.value })
        }
        if (input.sessionReuseEnabled !== undefined) {
          if (typeof input.sessionReuseEnabled !== 'boolean') {
            throw new Error('sessionReuseEnabled must be a boolean')
          }
          const nextConfig = structuredClone(this.getBotsConfig())
          nextConfig.global = { ...(nextConfig.global ?? { sessionReuseEnabled: true }), sessionReuseEnabled: input.sessionReuseEnabled }
          await this.store.saveBotsConfig(nextConfig)
        }
        const snapshot = this.engine.getSnapshot()
        this.engine.emitSnapshot()
        return snapshot
      })
    )
  }

  private registerCommands(): void {
    this.disposables.push(
      this.orca.commands.register('lark-bot-bridge.reconnect', async () => {
        const bots = this.getBotsConfig().bots.filter((b) => b.enabled && this.hasCredentialsReady(b.id))
        if (bots.length === 0) {
          const res = await this.connectTransport(DEFAULT_FEISHU_BOT_ID)
          return res.ok ? `Lark Bot Bridge connected (${res.state})` : `Reconnect failed: ${res.error}`
        }
        const results = await Promise.all(
          bots.map(async (b) => {
            const res = await this.connectTransport(b.id)
            return `${b.name}: ${res.ok ? res.state : res.error}`
          })
        )
        return results.join(' | ')
      }),

      this.orca.commands.register('lark-bot-bridge.generate-pairing-code', async () => {
        const { code } = await this.engine.createPairingCode(DEFAULT_FEISHU_BOT_ID)
        return `Pairing code (valid 10m): ${code} — send "/pair ${code}" to the bot in Feishu DM.`
      }),

      this.orca.commands.register('lark-bot-bridge.status', async () => {
        const snap = this.engine.getSnapshot()
        const bots = snap.bots ?? []
        if (bots.length <= 1) {
          return `State=${snap.connection.state}, Bot=${snap.targetBot}, Routes=${snap.routes.length}, Owner=${
            snap.ownerPairing.ownerOpenId ?? 'unpaired'
          }, Requests=${snap.stats.totalRequests}, Notifications=${snap.stats.notifications}`
        }
        const summary = bots
          .map((b) => `${b.name}(${b.connection.state}->${b.defaultTargetBot})`)
          .join(', ')
        return `Bots=${bots.length} [${summary}], Requests=${snap.stats.totalRequests}, Notifications=${snap.stats.notifications}`
      })
    )
  }
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  if (activeController) {
    await activeController.stop()
  }
  const controller = new BridgeWorkerController(orca, testOverrides)
  activeController = controller
  await controller.start()
}

export async function deactivate(): Promise<void> {
  if (activeController) {
    const ctrl = activeController
    activeController = null
    await ctrl.stop()
  }
}
