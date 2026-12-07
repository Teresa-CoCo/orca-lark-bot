import {
  BoundedCollection,
  STORAGE_VALUE_BYTES,
  serializedBytes,
  writeBoundedValue,
  type KeyValueStorage
} from './bounded-storage'
import { CARD_TEXT_LIMITS } from './lark/cards'
import { truncateRunes } from './lark/message-content'
import type {
  BridgeRequestRecord,
  ConversationBinding,
  DiscoveredGroup,
  OwnerPairingState,
  QuestionRecord,
  ThreadBinding
} from './types'

export type { KeyValueStorage } from './bounded-storage'

export const STORAGE_KEYS = {
  dedupe: 'bridge:dedupe:v1',
  bindings: 'bridge:bindings:v1',
  requests: 'bridge:requests:v1',
  owner: 'bridge:owner:v1',
  /** Setup wizard facts that survive restarts (MCP bridge last seen). */
  setup: 'bridge:setup:v1',
  /** Threads opened by the Bot (thread bindings + item card state). */
  threads: 'bridge:threads:v1',
  /** Decision cards posted with lark_bridge_ask. */
  questions: 'bridge:questions:v1',
  /** Non-allowlisted groups that @-mentioned the bot (panel only). */
  discoveredGroups: 'bridge:groups:discovered:v1',
  /** Group display names read from Feishu (cache). */
  chatNames: 'bridge:groups:names:v1'
} as const

export const MAX_THREAD_ENTRIES = 300
export const MAX_QUESTION_ENTRIES = 200
export const MAX_DISCOVERED_GROUPS = 20
const MAX_CHAT_NAMES = 200

export interface ChatNameEntry {
  chatId: string
  name: string
  fetchedAt: number
}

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

/**
 * Persistent state store backed by Orca plugin storage (`storage:own`).
 * Serializes mutations via an internal promise queue so concurrent Feishu events
 * or out-of-order Bot callbacks never clobber each other's writes.
 */
export class BridgeStore {
  private readonly bindings: BoundedCollection
  private readonly requests: BoundedCollection
  private readonly threads: BoundedCollection
  private readonly questions: BoundedCollection
  private loading?: Promise<void>
  private dedupeMap = new Map<string, number>()
  private bindingsMap = new Map<string, ConversationBinding>()
  private requestsMap = new Map<string, BridgeRequestRecord>()
  private threadsMap = new Map<string, ThreadBinding>()
  private questionsMap = new Map<string, QuestionRecord>()
  private discovered: DiscoveredGroup[] = []
  private chatNames = new Map<string, ChatNameEntry>()
  private ownerState: OwnerPairingState = {}
  private writeChain: Promise<unknown> = Promise.resolve()

  constructor(private readonly storage: KeyValueStorage) {
    this.bindings = new BoundedCollection(storage, STORAGE_KEYS.bindings)
    this.requests = new BoundedCollection(storage, STORAGE_KEYS.requests)
    this.threads = new BoundedCollection(storage, STORAGE_KEYS.threads)
    this.questions = new BoundedCollection(storage, STORAGE_KEYS.questions)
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
    const [rawDedupe, rawBindings, rawRequests, rawOwner, rawThreads, rawQuestions, rawDiscovered, rawNames] =
      await Promise.all([
        this.storage.get(STORAGE_KEYS.dedupe),
        this.bindings.load(),
        this.requests.load(),
        this.storage.get(STORAGE_KEYS.owner),
        this.threads.load(),
        this.questions.load(),
        this.storage.get(STORAGE_KEYS.discoveredGroups),
        this.storage.get(STORAGE_KEYS.chatNames)
      ])

    this.threadsMap.clear()
    for (const item of rawThreads) {
      if (isObject(item) && typeof item.conversationKey === 'string' && typeof item.threadId === 'string') {
        this.threadsMap.set(item.conversationKey, item as unknown as ThreadBinding)
      }
    }
    this.questionsMap.clear()
    for (const item of rawQuestions) {
      if (isObject(item) && typeof item.questionId === 'string' && typeof item.messageId === 'string') {
        this.questionsMap.set(item.questionId, item as unknown as QuestionRecord)
      }
    }
    this.discovered = Array.isArray(rawDiscovered)
      ? (rawDiscovered.filter(
          (item) => isObject(item) && typeof item.chatId === 'string'
        ) as unknown as DiscoveredGroup[])
      : []
    this.chatNames.clear()
    if (Array.isArray(rawNames)) {
      for (const item of rawNames) {
        if (isObject(item) && typeof item.chatId === 'string' && typeof item.name === 'string') {
          this.chatNames.set(item.chatId, item as unknown as ChatNameEntry)
        }
      }
    }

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
        this.bindingsMap.set(item.conversationKey, item as unknown as ConversationBinding)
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
  }

  /**
   * Atomically checks & records `messageId`. Returns `true` if newly claimed, `false` if duplicate.
   * The claim is written durably before it is published in memory, so a failed write leaves the
   * id unclaimed and a Feishu redelivery is still processed.
   */
  async claimMessageId(messageId: string, now: number): Promise<boolean> {
    return this.enqueue(async () => {
      await this.load()
      if (this.dedupeMap.has(messageId)) {
        return false
      }
      const next = new Map(this.dedupeMap)
      next.set(messageId, now)
      await this.commitDedupe(next, messageId)
      return true
    })
  }

  /**
   * Rolls back a claim whose follow-up acceptance write failed, so the redelivered event is
   * processed instead of being dropped as a duplicate.
   */
  async releaseMessageId(messageId: string): Promise<void> {
    return this.enqueue(async () => {
      await this.load()
      if (!this.dedupeMap.has(messageId)) return
      const next = new Map(this.dedupeMap)
      next.delete(messageId)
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

  hasMessageId(messageId: string): boolean {
    return this.dedupeMap.has(messageId)
  }

  dedupeCount(): number {
    return this.dedupeMap.size
  }

  getOwnerState(): OwnerPairingState {
    return structuredClone(this.ownerState)
  }

  async saveOwnerState(nextState: OwnerPairingState): Promise<OwnerPairingState> {
    return this.enqueue(async () => {
      await this.load()
      // Durable first: a failed write keeps memory on the previous (still persisted) owner state.
      const next = structuredClone(nextState)
      await writeBoundedValue(this.storage, STORAGE_KEYS.owner, next)
      this.ownerState = next
      return structuredClone(next)
    })
  }

  getBinding(conversationKey: string): ConversationBinding | undefined {
    const existing = this.bindingsMap.get(conversationKey)
    return existing ? structuredClone(existing) : undefined
  }

  listBindings(): ConversationBinding[] {
    return Array.from(this.bindingsMap.values())
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((item) => structuredClone(item))
  }

  async upsertBinding(binding: ConversationBinding): Promise<ConversationBinding> {
    return this.enqueue(async () => {
      await this.load()
      await this.commitBinding(structuredClone(binding))
      return structuredClone(binding)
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
  hasRequestForMessage(messageId: string): boolean {
    for (const rec of this.requestsMap.values()) {
      if (rec.messageId === messageId) return true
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

  // ---- Bot-opened threads -------------------------------------------------------------------

  getThread(conversationKey: string): ThreadBinding | undefined {
    const found = this.threadsMap.get(conversationKey)
    return found ? structuredClone(found) : undefined
  }

  /** The binding of the thread a group message belongs to (same chat), if the Bot opened it. */
  findThread(chatId: string, threadId: string): ThreadBinding | undefined {
    for (const item of this.threadsMap.values()) {
      if (item.threadId === threadId && item.chatId === chatId) return structuredClone(item)
    }
    return undefined
  }

  /** Newest first. */
  listThreads(): ThreadBinding[] {
    return Array.from(this.threadsMap.values())
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((item) => structuredClone(item))
  }

  async saveThread(binding: ThreadBinding): Promise<ThreadBinding> {
    return this.enqueue(async () => {
      await this.load()
      await this.commitThread(structuredClone(binding))
      return structuredClone(binding)
    })
  }

  async updateThread(
    conversationKey: string,
    updater: (current: ThreadBinding) => ThreadBinding
  ): Promise<ThreadBinding | null> {
    return this.enqueue(async () => {
      await this.load()
      const current = this.threadsMap.get(conversationKey)
      if (!current) return null
      const updated = updater(structuredClone(current))
      await this.commitThread(structuredClone(updated))
      return structuredClone(updated)
    })
  }

  private async commitThread(binding: ThreadBinding): Promise<void> {
    const next = new Map(this.threadsMap)
    next.set(binding.conversationKey, binding)
    if (next.size > MAX_THREAD_ENTRIES) {
      // Closed items go first, then the least recently active threads.
      const closed = (t: ThreadBinding) =>
        t.itemCard?.spec.status === 'done' || t.itemCard?.spec.status === 'canceled' ? 0 : 1
      const victims = Array.from(next.values())
        .filter((t) => t.conversationKey !== binding.conversationKey)
        .sort((a, b) => closed(a) - closed(b) || a.updatedAt - b.updatedAt)
        .slice(0, next.size - MAX_THREAD_ENTRIES)
      for (const t of victims) next.delete(t.conversationKey)
    }
    await this.threads.save(Array.from(next.values()))
    this.threadsMap = next
  }

  // ---- Decision cards -----------------------------------------------------------------------

  getQuestion(questionId: string): QuestionRecord | undefined {
    const found = this.questionsMap.get(questionId)
    return found ? structuredClone(found) : undefined
  }

  findQuestionByMessage(messageId: string): QuestionRecord | undefined {
    for (const item of this.questionsMap.values()) {
      if (item.messageId === messageId) return structuredClone(item)
    }
    return undefined
  }

  async saveQuestion(record: QuestionRecord): Promise<QuestionRecord> {
    return this.enqueue(async () => {
      await this.load()
      await this.commitQuestion(structuredClone(record))
      return structuredClone(record)
    })
  }

  async updateQuestion(
    questionId: string,
    updater: (current: QuestionRecord) => QuestionRecord
  ): Promise<QuestionRecord | null> {
    return this.enqueue(async () => {
      await this.load()
      const current = this.questionsMap.get(questionId)
      if (!current) return null
      const updated = updater(structuredClone(current))
      await this.commitQuestion(structuredClone(updated))
      return structuredClone(updated)
    })
  }

  private async commitQuestion(record: QuestionRecord): Promise<void> {
    const next = new Map(this.questionsMap)
    next.set(record.questionId, record)
    if (next.size > MAX_QUESTION_ENTRIES) {
      const victims = Array.from(next.values())
        .filter((q) => q.questionId !== record.questionId)
        .sort((a, b) => (a.answered ? 0 : 1) - (b.answered ? 0 : 1) || a.updatedAt - b.updatedAt)
        .slice(0, next.size - MAX_QUESTION_ENTRIES)
      for (const q of victims) next.delete(q.questionId)
    }
    await this.questions.save(Array.from(next.values()))
    this.questionsMap = next
  }

  // ---- Group discovery & names --------------------------------------------------------------

  /** Newest first. */
  listDiscoveredGroups(): DiscoveredGroup[] {
    return structuredClone([...this.discovered].sort((a, b) => b.lastSeenAt - a.lastSeenAt))
  }

  /**
   * Inserts or updates one discovered group (`updater` receives the current entry, if any) and
   * keeps the newest `MAX_DISCOVERED_GROUPS`.
   */
  async upsertDiscoveredGroup(
    chatId: string,
    updater: (current: DiscoveredGroup | undefined) => DiscoveredGroup
  ): Promise<DiscoveredGroup> {
    return this.enqueue(async () => {
      await this.load()
      const current = this.discovered.find((g) => g.chatId === chatId)
      const updated = updater(current ? structuredClone(current) : undefined)
      const next = [updated, ...this.discovered.filter((g) => g.chatId !== chatId)]
        .sort((a, b) => b.lastSeenAt - a.lastSeenAt)
        .slice(0, MAX_DISCOVERED_GROUPS)
      await writeBoundedValue(this.storage, STORAGE_KEYS.discoveredGroups, next)
      this.discovered = next
      return structuredClone(updated)
    })
  }

  async removeDiscoveredGroup(chatId: string): Promise<boolean> {
    return this.enqueue(async () => {
      await this.load()
      if (!this.discovered.some((g) => g.chatId === chatId)) return false
      const next = this.discovered.filter((g) => g.chatId !== chatId)
      await writeBoundedValue(this.storage, STORAGE_KEYS.discoveredGroups, next)
      this.discovered = next
      return true
    })
  }

  getChatName(chatId: string): ChatNameEntry | undefined {
    const found = this.chatNames.get(chatId)
    return found ? { ...found } : undefined
  }

  async saveChatName(entry: ChatNameEntry): Promise<void> {
    return this.enqueue(async () => {
      await this.load()
      const next = new Map(this.chatNames)
      next.set(entry.chatId, { ...entry })
      const entries = Array.from(next.values()).sort((a, b) => b.fetchedAt - a.fetchedAt).slice(0, MAX_CHAT_NAMES)
      await writeBoundedValue(this.storage, STORAGE_KEYS.chatNames, entries)
      this.chatNames = new Map(entries.map((e) => [e.chatId, e]))
    })
  }
}
