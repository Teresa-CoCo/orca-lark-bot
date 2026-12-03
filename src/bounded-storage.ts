import type { JsonValue } from 'orca/host'

export interface KeyValueStorage {
  get(key: string): Promise<JsonValue | null>
  set(key: string, value: JsonValue): Promise<void>
  delete(key: string): Promise<void>
  keys?(): Promise<string[]>
}

// Orca rejects individual values above 262,144 bytes. Leave room below that ceiling.
export const STORAGE_VALUE_BYTES = 200_000
const encoder = new TextEncoder()

export function serializedBytes(value: unknown): number {
  return encoder.encode(JSON.stringify(value)).length
}

export async function writeBoundedValue(storage: KeyValueStorage, key: string, value: unknown): Promise<void> {
  const json = JSON.stringify(value)
  if (encoder.encode(json).length > STORAGE_VALUE_BYTES) {
    throw new Error(`Bridge storage budget exceeded for ${key}`)
  }
  // Strip undefined properties before handing the value to Orca's strict JSON API.
  await storage.set(key, JSON.parse(json) as JsonValue)
}

/** Keeps the v1 array in place when it fits. If durable records alone exceed one value, write
 * pages to the inactive slot, then switch the root in one write. A failed write preserves the
 * previous snapshot. Old and interrupted pages can be reclaimed without touching the live slot. */
export class BoundedCollection {
  private activePages: string[] = []

  constructor(private readonly storage: KeyValueStorage, private readonly key: string) {}

  async load(): Promise<JsonValue[]> {
    const root = await this.storage.get(this.key)
    let records: JsonValue[] = []
    if (Array.isArray(root)) {
      records = root
    } else if (root && typeof root === 'object' && 'pages' in root) {
      const keys = root.pages
      if (!Array.isArray(keys) || !keys.every((key): key is string =>
        typeof key === 'string' && key.startsWith(this.pagePrefix)
      )) {
        throw new Error(`Invalid bridge storage page index for ${this.key}`)
      }
      const pages = await Promise.all(keys.map((key) => this.storage.get(key)))
      for (const page of pages) {
        if (!Array.isArray(page)) throw new Error(`Missing bridge storage page for ${this.key}`)
        records.push(...page)
      }
      this.activePages = keys
    }
    try {
      const keys = await this.storage.keys?.() ?? []
      await this.removePages(keys.filter((key) => key.startsWith(this.pagePrefix) && !this.activePages.includes(key)))
    } catch {
      // Cleanup is optional. Only the root decides which pages are active.
    }
    return records
  }

  async save(records: readonly unknown[]): Promise<void> {
    const previousPages = this.activePages
    if (serializedBytes(records) <= STORAGE_VALUE_BYTES) {
      await writeBoundedValue(this.storage, this.key, records)
      this.activePages = []
    } else {
      const slot = previousPages[0]?.startsWith(`${this.pagePrefix}0:`) ? 1 : 0
      const nextPages: string[] = []
      let page: unknown[] = []
      let bytes = 2 // []
      const writePage = async () => {
        const pageKey = `${this.pagePrefix}${slot}:${nextPages.length}`
        nextPages.push(pageKey)
        await writeBoundedValue(this.storage, pageKey, page)
      }
      try {
        for (const record of records) {
          const size = serializedBytes(record)
          if (page.length && bytes + size + 1 > STORAGE_VALUE_BYTES) {
            await writePage()
            page = []
            bytes = 2
          }
          bytes += size + (page.length ? 1 : 0)
          page.push(record)
        }
        await writePage()
        await writeBoundedValue(this.storage, this.key, { pages: nextPages })
      } catch (err) {
        await this.removePages(nextPages)
        throw err
      }
      this.activePages = nextPages
    }
    await this.removePages(previousPages)
  }

  private get pagePrefix(): string {
    return `${this.key}:page:`
  }

  private async removePages(keys: string[]): Promise<void> {
    await Promise.allSettled(keys.map(async (key) => this.storage.delete(key)))
  }
}
