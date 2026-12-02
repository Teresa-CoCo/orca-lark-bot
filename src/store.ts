import type { JsonValue } from 'orca/host'
import type {
  BridgeRequestRecord,
  ConversationBinding,
  OwnerPairingState
} from './types'

export interface KeyValueStorage {
  get(key: string): Promise<JsonValue | null>
  set(key: string, value: JsonValue): Promise<void>
  delete(key: string): Promise<void>
}

export const STORAGE_KEYS = {
  dedupe: 'bridge:dedupe:v1',
  bindings: 'bridge:bindings:v1',
  requests: 'bridge:requests:v1',
  owner: 'bridge:owner:v1',
  /** Setup wizard facts that survive restarts (MCP bridge last seen). */
  setup: 'bridge:setup:v1'
} as const

const MAX_DEDUPE_ENTRIES = 1000
const MAX_BINDING_ENTRIES = 500
const MAX_REQUEST_RECORDS = 200

interface DedupeEntry {
  messageId: string
  seenAt: number
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Strips explicit `undefined` properties so values conform strictly to Orca's JsonValue schema. */
function toPlainJson<T>(value: T): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue
}

/**
 * Persistent state store backed by Orca plugin storage (`storage:own`).
 * Serializes mutations via an internal promise queue so concurrent Feishu events
 * or out-of-order Bot callbacks never clobber each other's writes.
 */
export class BridgeStore {
  private readonly storage: KeyValueStorage
  private loaded = false
  private dedupeMap = new Map<string, number>()
  private bindingsMap = new Map<string, ConversationBinding>()
  private requestsMap = new Map<string, BridgeRequestRecord>()
  private ownerState: OwnerPairingState = {}
  private writeChain: Promise<unknown> = Promise.resolve()

  constructor(storage: KeyValueStorage) {
    this.storage = storage
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.writeChain.then(fn, fn)
    this.writeChain = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  async load(): Promise<void> {
    if (this.loaded) return
    const [rawDedupe, rawBindings, rawRequests, rawOwner] = await Promise.all([
      this.storage.get(STORAGE_KEYS.dedupe),
      this.storage.get(STORAGE_KEYS.bindings),
      this.storage.get(STORAGE_KEYS.requests),
      this.storage.get(STORAGE_KEYS.owner)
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
    if (Array.isArray(rawBindings)) {
      for (const item of rawBindings) {
        if (isObject(item) && typeof item.conversationKey === 'string') {
          this.bindingsMap.set(item.conversationKey, item as unknown as ConversationBinding)
        }
      }
    }

    this.requestsMap.clear()
    if (Array.isArray(rawRequests)) {
      for (const item of rawRequests) {
        if (isObject(item) && typeof item.requestId === 'string') {
          this.requestsMap.set(item.requestId, item as unknown as BridgeRequestRecord)
        }
      }
    }

    if (isObject(rawOwner)) {
      this.ownerState = rawOwner as unknown as OwnerPairingState
    } else {
      this.ownerState = {}
    }

    this.loaded = true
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
      if (next.size > MAX_DEDUPE_ENTRIES) {
        const entries = Array.from(next.entries()).sort((a, b) => a[1] - b[1])
        const overflow = entries.length - MAX_DEDUPE_ENTRIES
        for (let i = 0; i < overflow; i++) {
          next.delete(entries[i][0])
        }
      }
      const serialized: DedupeEntry[] = Array.from(next.entries()).map(([id, seenAt]) => ({
        messageId: id,
        seenAt
      }))
      await this.storage.set(STORAGE_KEYS.dedupe, toPlainJson(serialized))
      this.dedupeMap = next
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
      const serialized: DedupeEntry[] = Array.from(next.entries()).map(([id, seenAt]) => ({
        messageId: id,
        seenAt
      }))
      await this.storage.set(STORAGE_KEYS.dedupe, toPlainJson(serialized))
      this.dedupeMap = next
    })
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
      await this.storage.set(STORAGE_KEYS.owner, toPlainJson(next))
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
      this.bindingsMap.set(binding.conversationKey, structuredClone(binding))
      if (this.bindingsMap.size > MAX_BINDING_ENTRIES) {
        const ordered = Array.from(this.bindingsMap.values()).sort((a, b) => a.updatedAt - b.updatedAt)
        const overflow = ordered.length - MAX_BINDING_ENTRIES
        for (let i = 0; i < overflow; i++) {
          this.bindingsMap.delete(ordered[i].conversationKey)
        }
      }
      await this.storage.set(
        STORAGE_KEYS.bindings,
        toPlainJson(Array.from(this.bindingsMap.values()))
      )
      return structuredClone(binding)
    })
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
    await this.storage.set(STORAGE_KEYS.requests, toPlainJson(Array.from(next.values())))
    this.requestsMap = next
  }

  async saveRequest(record: BridgeRequestRecord): Promise<BridgeRequestRecord> {
    return this.enqueue(async () => {
      await this.load()
      const next = new Map(this.requestsMap)
      next.set(record.requestId, structuredClone(record))
      if (next.size > MAX_REQUEST_RECORDS) {
        // Retention applies only to settled history (posted requests and notify pushes): in-flight
        // and undelivered terminal records are never evicted, otherwise a pending answer could be
        // lost — even under a burst of proactive notifications.
        const prunable = Array.from(next.values())
          .filter((r) => r.status === 'posted')
          .sort((a, b) => a.createdAt - b.createdAt)
        const overflow = Math.min(next.size - MAX_REQUEST_RECORDS, prunable.length)
        for (let i = 0; i < overflow; i++) {
          next.delete(prunable[i].requestId)
        }
      }
      await this.commitRequests(next)
      return structuredClone(record)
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
      const updated = updater(structuredClone(current))
      const next = new Map(this.requestsMap)
      next.set(requestId, structuredClone(updated))
      await this.commitRequests(next)
      return structuredClone(updated)
    })
  }
}
