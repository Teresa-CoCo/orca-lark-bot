import {
  BoundedCollection,
  STORAGE_VALUE_BYTES,
  serializedBytes,
  writeBoundedValue,
  type KeyValueStorage
} from './bounded-storage'
import { CARD_TEXT_LIMITS } from './lark/cards'
import { truncateRunes } from './lark/message-content'
import {
  DEFAULT_FEISHU_BOT_ID,
  MAX_BINDING_ANCHOR_KEYS,
  type BridgeBotsConfigV2,
  type BridgeRequestRecord,
  type ConversationBinding,
  type OwnerPairingState,
  type SharedOwnerState
} from './types'

export type { KeyValueStorage } from './bounded-storage'

export const STORAGE_KEYS = {
  dedupe: 'bridge:dedupe:v1',
  bindings: 'bridge:bindings:v1',
  requests: 'bridge:requests:v1',
  owner: 'bridge:owner:v1',
  /** Setup wizard facts that survive restarts (MCP bridge last seen). */
  setup: 'bridge:setup:v1',
  /** Multi-bot v2 profiles, shared owner metadata, and global flags (zero secrets). */
  botsV2: 'bridge:bots:v2'
} as const

const MAX_DEDUPE_ENTRIES = 1000
const MAX_BINDING_ENTRIES = 500
const MAX_REQUEST_RECORDS = 200
const MIN_HISTORY_SLOTS = 50

interface DedupeEntry {
  messageId: string
  seenAt: number
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Evicts eligible records in caller-supplied order, including JSON array punctuation in the budget. */
function prune<T>(items: T[], oldestFirst: T[], maxEntries: number): T[] {
  const kept = new Map(items.map((item) => [item, serializedBytes(item) + 1]))
  let bytes = 1
  for (const size of kept.values()) bytes += size
  for (const item of oldestFirst) {
    if (kept.size <= maxEntries && bytes <= STORAGE_VALUE_BYTES) break
    bytes -= kept.get(item)!
    kept.delete(item)
  }
  return Array.from(kept.keys())
}

/** Retain the text used for delivery while a request is pending and only previews once posted. */
function compactRequest(record: BridgeRequestRecord): BridgeRequestRecord {
  const posted = record.status === 'posted'
  const preview = (text: string | undefined, limit: number): string | undefined =>
    text === undefined ? undefined : truncateRunes(text.trim(), limit)
  const progressHistory = !record.outcome && !posted
    ? (record.progressHistory ?? []).slice(-CARD_TEXT_LIMITS.progressEntries).map((entry) => ({
        at: entry.at,
        stage: preview(entry.stage, CARD_TEXT_LIMITS.progressStage),
        text: preview(entry.text, CARD_TEXT_LIMITS.progressText) ?? ''
      }))
    : []
  return {
    ...record,
    rawText: posted ? '' : preview(record.rawText, CARD_TEXT_LIMITS.prompt) ?? '',
    promptText: preview(record.promptText || record.rawText, posted ? 80 : CARD_TEXT_LIMITS.prompt) ?? '',
    progressHistory,
    finalAnswer: preview(record.finalAnswer, posted ? 120 : CARD_TEXT_LIMITS.answer),
    errorMessage: preview(record.errorMessage, posted ? 200 : CARD_TEXT_LIMITS.error),
    deliveryError: preview(record.deliveryError, 240)
  }
}

/** Caps and deduplicates topic anchors, keeping the most recently added entries. */
export function normalizeAnchorKeys(keys: readonly string[] | undefined): string[] | undefined {
  if (!keys || keys.length === 0) return undefined
  const deduped: string[] = []
  for (const raw of keys) {
    const key = raw.trim()
    if (!key) continue
    const idx = deduped.indexOf(key)
    if (idx !== -1) deduped.splice(idx, 1)
    deduped.push(key)
  }
  if (deduped.length === 0) return undefined
  return deduped.slice(-MAX_BINDING_ANCHOR_KEYS)
}

function normalizeBinding(binding: ConversationBinding): ConversationBinding {
  const anchors = normalizeAnchorKeys(binding.anchorKeys)
  const botMessageIds = normalizeAnchorKeys(binding.botMessageIds)
  const copy = { ...binding }
  if (anchors) {
    copy.anchorKeys = anchors
  } else {
    delete copy.anchorKeys
  }
  if (botMessageIds) {
    copy.botMessageIds = botMessageIds
  } else {
    delete copy.botMessageIds
  }
  if (copy.lastSenderRole !== 'owner' && copy.lastSenderRole !== 'member') {
    delete copy.lastSenderRole
  }
  return copy
}

function dedupeStorageKey(messageId: string, feishuBotId?: string): string {
  const botId = feishuBotId && feishuBotId.trim() ? feishuBotId.trim() : DEFAULT_FEISHU_BOT_ID
  return botId === DEFAULT_FEISHU_BOT_ID ? messageId : `${botId}:${messageId}`
}

/**
 * Persistent state store backed by Orca plugin storage (`storage:own`).
 * Serializes mutations via an internal promise queue so concurrent Feishu events
 * or out-of-order Bot callbacks never clobber each other's writes.
 */
export class BridgeStore {
  private readonly bindings: BoundedCollection
  private readonly requests: BoundedCollection
  private loading?: Promise<void>
  private dedupeMap = new Map<string, number>()
  private bindingsMap = new Map<string, ConversationBinding>()
  private requestsMap = new Map<string, BridgeRequestRecord>()
  private ownerState: OwnerPairingState = {}
  private botsConfig: BridgeBotsConfigV2 | null = null
  private sharedOwnerState: SharedOwnerState = {}
  private writeChain: Promise<unknown> = Promise.resolve()

  constructor(private readonly storage: KeyValueStorage) {
    this.bindings = new BoundedCollection(storage, STORAGE_KEYS.bindings)
    this.requests = new BoundedCollection(storage, STORAGE_KEYS.requests)
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.writeChain.then(fn, fn)
    this.writeChain = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  load(): Promise<void> {
    this.loading ??= this.loadState().catch((err) => {
      this.loading = undefined
      throw err
    })
    return this.loading
  }

  private async loadState(): Promise<void> {
    const [rawDedupe, rawBindings, rawRequests, rawOwner, rawBotsV2] = await Promise.all([
      this.storage.get(STORAGE_KEYS.dedupe),
      this.bindings.load(),
      this.requests.load(),
      this.storage.get(STORAGE_KEYS.owner),
      this.storage.get(STORAGE_KEYS.botsV2)
    ])

    this.dedupeMap.clear()
    if (Array.isArray(rawDedupe)) {
      for (const item of rawDedupe) {
        if (isObject(item) && typeof item.messageId === 'string' && typeof item.seenAt === 'number') {
          this.dedupeMap.set(item.messageId, item.seenAt)
        }
      }
    }

    this.bindingsMap.clear()
    for (const item of rawBindings) {
      if (isObject(item) && typeof item.conversationKey === 'string') {
        this.bindingsMap.set(item.conversationKey, normalizeBinding(item as unknown as ConversationBinding))
      }
    }

    this.requestsMap.clear()
    for (const item of rawRequests) {
      if (isObject(item) && typeof item.requestId === 'string') {
        this.requestsMap.set(item.requestId, compactRequest(item as unknown as BridgeRequestRecord))
      }
    }

    if (isObject(rawOwner)) {
      this.ownerState = rawOwner as unknown as OwnerPairingState
    } else {
      this.ownerState = {}
    }

    if (isObject(rawBotsV2) && rawBotsV2.version === 2 && Array.isArray(rawBotsV2.bots)) {
      this.botsConfig = structuredClone(rawBotsV2) as unknown as BridgeBotsConfigV2
      this.sharedOwnerState = isObject(rawBotsV2.sharedOwner)
        ? (structuredClone(rawBotsV2.sharedOwner) as unknown as SharedOwnerState)
        : {}
    } else {
      this.botsConfig = null
      this.sharedOwnerState = {}
    }
  }

  /**
   * Atomically checks & records `messageId`. Returns `true` if newly claimed, `false` if duplicate.
   * The claim is written durably before it is published in memory, so a failed write leaves the
   * id unclaimed and a Feishu redelivery is still processed.
   */
  async claimMessageId(messageId: string, now: number, feishuBotId?: string): Promise<boolean> {
    return this.enqueue(async () => {
      await this.load()
      if (this.hasMessageId(messageId, feishuBotId)) {
        return false
      }
      const key = dedupeStorageKey(messageId, feishuBotId)
      const next = new Map(this.dedupeMap)
      next.set(key, now)
      await this.commitDedupe(next, key)
      return true
    })
  }

  /**
   * Rolls back a claim whose follow-up acceptance write failed, so the redelivered event is
   * processed instead of being dropped as a duplicate.
   */
  async releaseMessageId(messageId: string, feishuBotId?: string): Promise<void> {
    return this.enqueue(async () => {
      await this.load()
      const botId = feishuBotId && feishuBotId.trim() ? feishuBotId.trim() : DEFAULT_FEISHU_BOT_ID
      const key = dedupeStorageKey(messageId, botId)
      const altKey = botId === DEFAULT_FEISHU_BOT_ID ? `${DEFAULT_FEISHU_BOT_ID}:${messageId}` : null
      if (!this.dedupeMap.has(key) && !(altKey && this.dedupeMap.has(altKey))) return
      const next = new Map(this.dedupeMap)
      next.delete(key)
      if (altKey) next.delete(altKey)
      await this.commitDedupe(next)
    })
  }

  private async commitDedupe(next: Map<string, number>, claimedId?: string): Promise<void> {
    const entries: DedupeEntry[] = Array.from(next, ([messageId, seenAt]) => ({ messageId, seenAt }))
    const oldest = entries.filter(({ messageId }) => messageId !== claimedId).sort((a, b) => a.seenAt - b.seenAt)
    const kept = prune(entries, oldest, MAX_DEDUPE_ENTRIES)
    await writeBoundedValue(this.storage, STORAGE_KEYS.dedupe, kept)
    this.dedupeMap = new Map(kept.map(({ messageId, seenAt }) => [messageId, seenAt]))
  }

  hasMessageId(messageId: string, feishuBotId?: string): boolean {
    const botId = feishuBotId && feishuBotId.trim() ? feishuBotId.trim() : DEFAULT_FEISHU_BOT_ID
    if (botId === DEFAULT_FEISHU_BOT_ID) {
      return this.dedupeMap.has(messageId) || this.dedupeMap.has(`${DEFAULT_FEISHU_BOT_ID}:${messageId}`)
    }
    return this.dedupeMap.has(`${botId}:${messageId}`)
  }

  dedupeCount(): number {
    return this.dedupeMap.size
  }

  getBotsConfig(): BridgeBotsConfigV2 | null {
    return this.botsConfig ? structuredClone(this.botsConfig) : null
  }

  async saveBotsConfig(config: BridgeBotsConfigV2): Promise<BridgeBotsConfigV2> {
    return this.enqueue(async () => {
      await this.load()
      return this.commitBotsConfig(config)
    })
  }

  /**
   * Atomically reads, transforms, and persists `bridge:bots:v2` inside the store's write queue.
   * Return `null` from `updater` to skip writing.
   */
  async updateBotsConfig(
    updater: (current: BridgeBotsConfigV2 | null) => BridgeBotsConfigV2 | null
  ): Promise<BridgeBotsConfigV2 | null> {
    return this.enqueue(async () => {
      await this.load()
      const current = this.botsConfig ? structuredClone(this.botsConfig) : null
      const next = updater(current)
      if (!next) return null
      return this.commitBotsConfig(next)
    })
  }

  private async commitBotsConfig(config: BridgeBotsConfigV2): Promise<BridgeBotsConfigV2> {
    const next = structuredClone(config)
    await writeBoundedValue(this.storage, STORAGE_KEYS.botsV2, next)
    this.botsConfig = next
    if (next.sharedOwner) {
      this.sharedOwnerState = structuredClone(next.sharedOwner)
    }
    const defaultBot = next.bots.find((b) => b.id === DEFAULT_FEISHU_BOT_ID)
    if (defaultBot) {
      this.ownerState = structuredClone(defaultBot.ownerPairing)
      await writeBoundedValue(this.storage, STORAGE_KEYS.owner, this.ownerState).catch(() => undefined)
    }
    return structuredClone(next)
  }

  getSharedOwner(): SharedOwnerState {
    if (this.botsConfig?.sharedOwner) {
      return structuredClone(this.botsConfig.sharedOwner)
    }
    return structuredClone(this.sharedOwnerState)
  }

  async saveSharedOwner(nextShared: SharedOwnerState): Promise<SharedOwnerState> {
    return this.enqueue(async () => {
      await this.load()
      const cloned = structuredClone(nextShared)
      if (this.botsConfig) {
        const nextConfig: BridgeBotsConfigV2 = {
          ...structuredClone(this.botsConfig),
          sharedOwner: cloned.ownerUnionId ? cloned : undefined
        }
        await writeBoundedValue(this.storage, STORAGE_KEYS.botsV2, nextConfig)
        this.botsConfig = nextConfig
      }
      this.sharedOwnerState = cloned
      return structuredClone(cloned)
    })
  }

  getOwnerState(feishuBotId?: string): OwnerPairingState {
    const botId = feishuBotId && feishuBotId.trim() ? feishuBotId.trim() : DEFAULT_FEISHU_BOT_ID
    if (this.botsConfig) {
      const bot = this.botsConfig.bots.find((b) => b.id === botId)
      if (bot) return structuredClone(bot.ownerPairing)
    }
    if (botId === DEFAULT_FEISHU_BOT_ID) {
      return structuredClone(this.ownerState)
    }
    return {}
  }

  async saveOwnerState(nextState: OwnerPairingState, feishuBotId?: string): Promise<OwnerPairingState> {
    return this.enqueue(async () => {
      await this.load()
      const botId = feishuBotId && feishuBotId.trim() ? feishuBotId.trim() : DEFAULT_FEISHU_BOT_ID
      const next = structuredClone(nextState)
      if (this.botsConfig) {
        const idx = this.botsConfig.bots.findIndex((b) => b.id === botId)
        if (idx !== -1) {
          const nextConfig = structuredClone(this.botsConfig)
          nextConfig.bots[idx] = {
            ...nextConfig.bots[idx],
            ownerPairing: next,
            updatedAt: Math.max(nextConfig.bots[idx].updatedAt, next.pairedAt ?? 0)
          }
          // If this bot just paired with a union_id and sharedOwner has none yet, record it.
          if (next.ownerUnionId && !nextConfig.sharedOwner?.ownerUnionId) {
            nextConfig.sharedOwner = {
              ownerUnionId: next.ownerUnionId,
              pairedAt: next.pairedAt,
              sourceBotId: botId
            }
          }
          await writeBoundedValue(this.storage, STORAGE_KEYS.botsV2, nextConfig)
          this.botsConfig = nextConfig
          if (nextConfig.sharedOwner) {
            this.sharedOwnerState = structuredClone(nextConfig.sharedOwner)
          }
          if (botId === DEFAULT_FEISHU_BOT_ID) {
            // Mirror default bot's owner state to legacy bridge:owner:v1 for downgrade safety.
            await writeBoundedValue(this.storage, STORAGE_KEYS.owner, next)
            this.ownerState = next
          }
          return structuredClone(next)
        }
      }
      // Legacy v1 path (or standalone BridgeStore tests without botsV2).
      await writeBoundedValue(this.storage, STORAGE_KEYS.owner, next)
      this.ownerState = next
      return structuredClone(next)
    })
  }

  getBinding(conversationKey: string): ConversationBinding | undefined {
    const existing = this.bindingsMap.get(conversationKey)
    return existing ? structuredClone(existing) : undefined
  }

  /**
   * Finds an existing ConversationBinding in the same Feishu bot and chat matching any anchor
   * in priority order (`thread:...` -> `root:...` -> `msg:...`).
   */
  findBindingByAnchors(params: {
    feishuBotId?: string
    chatId: string
    anchors: readonly string[]
    targetBot?: string
  }): ConversationBinding | undefined {
    const botId = params.feishuBotId && params.feishuBotId.trim() ? params.feishuBotId.trim() : DEFAULT_FEISHU_BOT_ID
    const targetLower = params.targetBot?.trim().toLowerCase()
    const candidates = Array.from(this.bindingsMap.values())
      .filter((b) => {
        if ((b.feishuBotId ?? DEFAULT_FEISHU_BOT_ID) !== botId) return false
        if (b.chatId !== params.chatId) return false
        if (targetLower && b.targetBot.toLowerCase() !== targetLower) return false
        return true
      })
      .sort((a, b) => b.updatedAt - a.updatedAt)

    for (const anchor of params.anchors) {
      const clean = anchor.trim()
      if (!clean) continue
      for (const b of candidates) {
        if (b.threadOrRootId === clean) return structuredClone(b)
        if (b.anchorKeys?.includes(clean)) return structuredClone(b)
        if (clean.startsWith('thread:') && b.threadId && `thread:${b.threadId}` === clean) {
          return structuredClone(b)
        }
        if (clean.startsWith('root:') && b.rootMessageId && `root:${b.rootMessageId}` === clean) {
          return structuredClone(b)
        }
        if (clean.startsWith('msg:')) {
          const id = clean.slice(4)
          if (b.lastMessageId === id || b.rootMessageId === id) {
            return structuredClone(b)
          }
        }
      }
    }
    return undefined
  }

  listBindings(): ConversationBinding[] {
    return Array.from(this.bindingsMap.values())
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((item) => structuredClone(item))
  }

  /** Lists all bindings across all Feishu bots belonging to `chatId` (used for multi-bot thread arbitration). */
  listBindingsForChat(chatId: string): ConversationBinding[] {
    const result: ConversationBinding[] = []
    for (const b of this.bindingsMap.values()) {
      if (b.chatId === chatId) {
        result.push(structuredClone(b))
      }
    }
    return result
  }

  /**
   * Returns the `feishuBotId` of another bot that has already accepted/handled `messageId`,
   * or `undefined` if no other bot has claimed it. Used as a concurrency/config-change safety net
   * for non-@ group thread auto-replies.
   */
  findBotHandlingMessage(messageId: string, excludeBotId?: string): string | undefined {
    const exclude = excludeBotId && excludeBotId.trim() ? excludeBotId.trim() : undefined
    for (const rec of this.requestsMap.values()) {
      if (rec.kind === 'notify') continue
      if (rec.messageId !== messageId) continue
      const botId = rec.feishuBotId ?? DEFAULT_FEISHU_BOT_ID
      if (botId !== exclude) return botId
    }
    if (exclude !== DEFAULT_FEISHU_BOT_ID) {
      if (this.dedupeMap.has(messageId) || this.dedupeMap.has(`${DEFAULT_FEISHU_BOT_ID}:${messageId}`)) {
        return DEFAULT_FEISHU_BOT_ID
      }
    }
    const suffix = `:${messageId}`
    for (const key of this.dedupeMap.keys()) {
      if (!key.endsWith(suffix)) continue
      const botId = key.slice(0, key.length - suffix.length)
      if (botId && botId !== exclude) return botId
    }
    return undefined
  }

  async upsertBinding(binding: ConversationBinding): Promise<ConversationBinding> {
    return this.enqueue(async () => {
      await this.load()
      const normalized = normalizeBinding(structuredClone(binding))
      await this.commitBinding(normalized)
      return structuredClone(normalized)
    })
  }

  async updateBinding(
    conversationKey: string,
    updater: (current: ConversationBinding) => ConversationBinding
  ): Promise<ConversationBinding | null> {
    return this.enqueue(async () => {
      await this.load()
      const current = this.bindingsMap.get(conversationKey)
      if (!current) return null
      const updated = normalizeBinding(updater(structuredClone(current)))
      await this.commitBinding(updated)
      return structuredClone(updated)
    })
  }

  async touchBinding(conversationKey: string, updatedAt: number): Promise<void> {
    return this.enqueue(async () => {
      await this.load()
      const binding = this.bindingsMap.get(conversationKey)
      if (binding && updatedAt > binding.updatedAt) {
        await this.commitBinding({ ...binding, updatedAt })
      }
    })
  }

  private async commitBinding(binding: ConversationBinding): Promise<void> {
    const next = new Map(this.bindingsMap)
    next.set(binding.conversationKey, binding)
    if (next.size > MAX_BINDING_ENTRIES) {
      const active = new Set([binding.conversationKey])
      for (const request of this.requestsMap.values()) {
        if (request.status !== 'posted') active.add(request.conversationKey)
      }
      const oldest = Array.from(next.values())
        .filter((item) => !active.has(item.conversationKey))
        .sort((a, b) => a.updatedAt - b.updatedAt)
        .slice(0, next.size - MAX_BINDING_ENTRIES)
      for (const item of oldest) next.delete(item.conversationKey)
    }
    await this.bindings.save(Array.from(next.values()))
    this.bindingsMap = next
  }

  getRequest(requestId: string): BridgeRequestRecord | undefined {
    const rec = this.requestsMap.get(requestId)
    return rec ? structuredClone(rec) : undefined
  }

  /** Whether an accepted request record exists for this Feishu `message_id` (durable acceptance). */
  hasRequestForMessage(messageId: string, feishuBotId?: string): boolean {
    const botId = feishuBotId && feishuBotId.trim() ? feishuBotId.trim() : DEFAULT_FEISHU_BOT_ID
    for (const rec of this.requestsMap.values()) {
      if (rec.messageId === messageId && (rec.feishuBotId ?? DEFAULT_FEISHU_BOT_ID) === botId) {
        return true
      }
    }
    return false
  }

  /**
   * Every persisted request, oldest first, with no display cap: used for recovery (startup
   * reconciliation, delivery flush, timeout sweeps), which must never skip older records.
   */
  listAllRequests(): BridgeRequestRecord[] {
    return Array.from(this.requestsMap.values())
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((item) => structuredClone(item))
  }

  /** Newest-first history, capped for display. */
  listRequests(limit = MAX_REQUEST_RECORDS): BridgeRequestRecord[] {
    return Array.from(this.requestsMap.values())
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit)
      .map((item) => structuredClone(item))
  }

  /**
   * Writes `next` durably, then publishes it in memory. A failed write leaves memory on the
   * previous (still persisted) collection so callers can retry.
   */
  private async commitRequests(next: Map<string, BridgeRequestRecord>): Promise<void> {
    const records = Array.from(next.values())
    // Unposted records include active requests and results awaiting delivery on reconnect.
    const history = records.filter((record) => record.status === 'posted')
      .sort((a, b) => (a.postedAt ?? a.createdAt) - (b.postedAt ?? b.createdAt))
    // Leave room for recent outcomes (including late callbacks after a timeout) during a backlog.
    const maxEntries = Math.max(MAX_REQUEST_RECORDS, records.length - history.length + MIN_HISTORY_SLOTS)
    const kept = prune(records, history, maxEntries)
    await this.requests.save(kept)
    this.requestsMap = new Map(kept.map((record) => [record.requestId, record]))
  }

  async saveRequest(record: BridgeRequestRecord): Promise<BridgeRequestRecord> {
    return this.enqueue(async () => {
      await this.load()
      const next = new Map(this.requestsMap)
      const compacted = compactRequest(structuredClone(record))
      next.set(record.requestId, compacted)
      await this.commitRequests(next)
      return structuredClone(compacted)
    })
  }

  async updateRequest(
    requestId: string,
    updater: (current: BridgeRequestRecord) => BridgeRequestRecord
  ): Promise<BridgeRequestRecord | null> {
    return this.enqueue(async () => {
      await this.load()
      const current = this.requestsMap.get(requestId)
      if (!current) return null
      const updated = compactRequest(updater(structuredClone(current)))
      const next = new Map(this.requestsMap)
      next.set(requestId, structuredClone(updated))
      await this.commitRequests(next)
      return structuredClone(updated)
    })
  }
}
