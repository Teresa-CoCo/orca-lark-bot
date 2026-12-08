import type { JsonValue } from 'orca/host'
import { assert, test } from 'orca/testing'
import { BridgeEngine } from './bridge-engine'
import { STORAGE_VALUE_BYTES } from './bounded-storage'
import { buildAppScope } from './guard'
import { MockLarkTransport } from './mock-transport'
import { BridgeStore, STORAGE_KEYS } from './store'
import type { BridgeRequestRecord, BridgeSettings, ConversationBinding } from './types'

const ORCA_VALUE_LIMIT = 262_144
const NOW = 1_795_666_800_000
const OWNER = { ownerOpenId: 'ou_owner', ownerDmChatId: 'oc_owner', pairedAt: NOW - 10 }
const SETTINGS: BridgeSettings = {
  appId: 'cli_fixture',
  domain: 'https://open.feishu.cn',
  targetBot: 'Agent',
  webhookUrl: 'https://example.com/bridge',
  botRoutes: '',
  allowedChatIds: 'oc_group',
  transportMode: 'direct',
  callbackPort: 0,
  requestTimeoutSec: 60,
  autoConnect: false,
  allowGroupPrefixWithoutMention: true,
  groupReplyMode: 'in-place'
}

const GROUP: ConversationBinding = {
  conversationKey: 'conv_group',
  tenantAppScope: buildAppScope(SETTINGS.domain, SETTINGS.appId),
  chatId: 'oc_group',
  chatType: 'group',
  threadOrRootId: 'omt_group',
  targetBot: 'Agent',
  lastRequestId: 'req_active',
  lastMessageId: 'om_group',
  createdAt: NOW - 10,
  updatedAt: NOW - 10
}

const DM: ConversationBinding = {
  ...GROUP,
  conversationKey: 'conv_dm',
  chatId: OWNER.ownerDmChatId,
  chatType: 'p2p',
  threadOrRootId: `dm:${OWNER.ownerDmChatId}`
}

function request(id: string, overrides: Partial<BridgeRequestRecord> = {}): BridgeRequestRecord {
  return {
    requestId: id,
    messageId: `om_${id}`,
    chatId: GROUP.chatId,
    chatType: 'group',
    threadId: GROUP.threadOrRootId,
    conversationKey: GROUP.conversationKey,
    senderOpenId: OWNER.ownerOpenId,
    rawText: '原始请求',
    promptText: '原始请求',
    targetBot: 'Agent',
    status: 'dispatched',
    progressMessageId: `card_${id}`,
    progressHistory: [],
    createdAt: NOW,
    updatedAt: NOW,
    deadlineAt: NOW + 60_000,
    ...overrides
  }
}

function json(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value))
}

function bytes(value: unknown): number {
  return Buffer.from(JSON.stringify(value), 'utf8').length
}

function harness(records: BridgeRequestRecord[] = []) {
  const data = new Map<string, JsonValue>([
    [STORAGE_KEYS.owner, json(OWNER)],
    [STORAGE_KEYS.bindings, json([GROUP, DM])],
    [STORAGE_KEYS.requests, json(records)]
  ])
  const writes: Array<{ key: string; size: number }> = []
  const faults = new Set<string>()
  const storage = {
    get: async (key: string) => structuredClone(data.get(key) ?? null),
    set: async (key: string, value: JsonValue) => {
      const size = bytes(value)
      writes.push({ key, size })
      if (size > ORCA_VALUE_LIMIT) throw new Error(`value exceeds ${ORCA_VALUE_LIMIT} bytes`)
      if (faults.delete(key)) throw new Error('injected write failure')
      data.set(key, structuredClone(value))
    },
    delete: async (key: string) => void data.delete(key),
    keys: async () => Array.from(data.keys())
  }
  const transport = new MockLarkTransport()
  const clock = { now: NOW, online: true }
  const store = new BridgeStore(storage)
  const engine = new BridgeEngine({
    store,
    getSettings: () => SETTINGS,
    hasAppSecret: () => true,
    getTransport: () => clock.online ? transport : null,
    getConnectionSnapshot: () => transport.getStatus(),
    getDispatcher: () => ({ dispatch: async () => ({ accepted: true, attempts: 1 }) }),
    now: () => clock.now
  })
  return { data, writes, faults, storage, store, engine, transport, clock }
}

function assertBudget(writes: ReturnType<typeof harness>['writes']): void {
  assert.ok(writes.length > 0)
  for (const { key, size } of writes) assert.ok(size <= STORAGE_VALUE_BYTES, `${key}: ${size} UTF-8 bytes`)
}

const MARKDOWN = '**更新** 🌍 "\\\u0000\n'.repeat(13_000)

test('large progress, complete, fail, and notify callbacks stay within the KV budget on every write', async () => {
  const h = harness()
  for (let i = 0; i < 55; i++) {
    const id = `req_${i}`
    h.clock.now++
    await h.store.saveRequest(request(id, { createdAt: h.clock.now }))
    for (let step = 0; step < 8; step++) {
      const result = await h.engine.handleBotProgress({ requestId: id, text: `step-${step} ${MARKDOWN}` })
      assert.equal(result.ok, true)
    }
    assert.equal(h.store.getRequest(id)?.progressHistory.length, 5)
    const progress = JSON.stringify(h.transport.cardPatches.at(-1)?.card)
    assert.match(progress, /step-7/)
    assert.equal(progress.includes('step-0'), false)
    assert.equal((await h.engine.handleBotComplete({ requestId: id, answer: `answer-${i} ${MARKDOWN}` })).ok, true)
    assert.match(JSON.stringify(h.transport.cardPatches.at(-1)?.card), new RegExp(`answer-${i}`))
    assert.equal(h.store.getRequest(id)?.progressHistory.length, 0)
    assert.ok(Array.from(h.store.getRequest(id)?.finalAnswer ?? '').length <= 120)
    for (let n = 0; n < 4; n++) {
      h.clock.now++
      assert.equal((await h.engine.handleBotNotify({ conversationKey: DM.conversationKey, text: MARKDOWN })).ok, true)
    }
  }
  await h.store.saveRequest(request('req_fail', { createdAt: ++h.clock.now }))
  assert.equal((await h.engine.handleBotFail({ requestId: 'req_fail', error: `failed-marker ${MARKDOWN}` })).ok, true)
  assert.match(JSON.stringify(h.transport.cardPatches.at(-1)?.card), /failed-marker/)
  assert.equal(h.transport.cardSends.length, 220)
  assert.ok(h.store.listAllRequests().length <= 200)
  assert.equal(h.store.getRequest('req_0'), undefined)
  assert.equal(h.store.getRequest('req_54')?.status, 'posted')
  assertBudget(h.writes)
})

test('the first request write compacts a near-limit v1 snapshot and keeps pairing, routing and pending deliveries', async () => {
  const active = request('req_active')
  const pending = request('req_pending', { status: 'completed', outcome: 'completed', finalAnswer: 'RETRY_THIS' })
  const history = request('req_history', {
    status: 'posted', outcome: 'completed', finalAnswer: '旧'.repeat(44_000),
    progressHistory: [{ at: NOW - 1, text: '👋'.repeat(31_500) }]
  })
  const h = harness([active, pending, history])
  const legacyBytes = bytes(h.data.get(STORAGE_KEYS.requests))
  assert.ok(legacyBytes >= 258_000 && legacyBytes <= ORCA_VALUE_LIMIT)
  await h.store.load()
  assert.equal(h.writes.length, 0)
  assert.equal((await h.engine.handleBotProgress({ requestId: active.requestId, text: '继续执行' })).ok, true)
  assert.ok(bytes(h.data.get(STORAGE_KEYS.requests)) < 10_000)
  assert.deepEqual(h.data.get(STORAGE_KEYS.owner), OWNER)
  assert.deepEqual(h.data.get(STORAGE_KEYS.bindings), [GROUP, DM])
  const restored = new BridgeStore(h.storage)
  await restored.load()
  assert.deepEqual(restored.getOwnerState(), OWNER)
  assert.deepEqual(restored.getBinding(GROUP.conversationKey), GROUP)
  assert.deepEqual(restored.getBinding(DM.conversationKey), DM)
  assert.equal(restored.getRequest(active.requestId)?.status, 'dispatched')
  assert.equal(restored.getRequest(active.requestId)?.progressMessageId, active.progressMessageId)
  assert.equal(restored.getRequest(active.requestId)?.threadId, active.threadId)
  assert.equal(restored.getRequest(pending.requestId)?.finalAnswer, 'RETRY_THIS')
  assert.deepEqual(await h.engine.flushPendingDeliveries(), [pending.requestId])
  assert.match(JSON.stringify(h.transport.cardPatches.at(-1)?.card), /RETRY_THIS/)
  assert.equal((await h.engine.handleBotNotify({ conversationKey: GROUP.conversationKey, text: 'allowlist still works' })).ok, true)
  assert.equal(h.transport.cardReplies.at(-1)?.targetMessageId, GROUP.lastMessageId)
  assert.equal((await h.engine.handleBotComplete({ requestId: active.requestId, answer: 'finished' })).ok, true)
  assertBudget(h.writes)
})

test('undelivered answers can exceed one value and a failed page switch leaves the previous snapshot intact', async () => {
  const records = Array.from({ length: 7 }, (_, i) => request(`req_offline_${i}`))
  const h = harness(records)
  const answer = '🧪'.repeat(11_999)
  h.clock.online = false
  for (const [i, item] of records.entries()) {
    const result = await h.engine.handleBotComplete({ requestId: item.requestId, answer: `${i}${answer}` })
    assert.equal(result.code, 'delivery_failed')
  }
  assert.ok(h.writes.some(({ key }) => key.startsWith(`${STORAGE_KEYS.requests}:page:`)))
  const originalRoot = structuredClone(h.data.get(STORAGE_KEYS.requests))
  h.faults.add(STORAGE_KEYS.requests)
  await assert.rejects(h.store.updateRequest(records[0].requestId, (record) => ({ ...record, finalAnswer: 'other' })))
  assert.deepEqual(h.data.get(STORAGE_KEYS.requests), originalRoot)
  const afterRestart = new BridgeStore(h.storage)
  await afterRestart.load()
  for (const [i, item] of records.entries()) {
    assert.equal(afterRestart.getRequest(item.requestId)?.finalAnswer, `${i}${answer}`)
  }
  assert.equal(afterRestart.listAllRequests().length, records.length)
  h.clock.online = true
  assert.deepEqual(await h.engine.flushPendingDeliveries(), records.map(({ requestId }) => requestId))
  assert.ok(Array.isArray(h.data.get(STORAGE_KEYS.requests)))
  assert.ok(!Array.from(h.data.keys()).some((key) => key.startsWith(`${STORAGE_KEYS.requests}:page:`)))
  assertBudget(h.writes)
})

test('notify returns the send outcome when optional history and binding recency writes fail', async () => {
  const h = harness()
  h.faults.add(STORAGE_KEYS.requests)
  h.faults.add(STORAGE_KEYS.bindings)
  const sent = await h.engine.handleBotNotify({ conversationKey: DM.conversationKey, text: 'deliver once' })
  assert.equal(sent.ok, true)
  assert.equal(h.transport.cardSends.length, 1)
  assert.equal(h.store.getRequest(sent.notify_id!), undefined)
  assert.deepEqual(h.store.getBinding(DM.conversationKey), DM)
  assertBudget(h.writes)
})

test('dedupe prunes the oldest IDs by serialized bytes and keeps the new durable claim', async () => {
  const h = harness()
  const entries = Array.from({ length: 810 }, (_, i) => ({ messageId: `${i}-${'界'.repeat(92)}`, seenAt: NOW + i }))
  const snapshot = json(entries)
  assert.ok(bytes(snapshot) > STORAGE_VALUE_BYTES && bytes(snapshot) < ORCA_VALUE_LIMIT)
  h.data.set(STORAGE_KEYS.dedupe, snapshot)
  assert.equal(await h.store.claimMessageId('new-claim', NOW - 1), true)
  assert.equal(h.store.hasMessageId(entries[0].messageId), false)
  assert.equal(h.store.hasMessageId(entries.at(-1)!.messageId), true)
  assert.equal(await h.store.claimMessageId('new-claim', NOW), false)
  assertBudget(h.writes)
})

test('binding LRU preserves active and recent routes when the retained mappings span multiple values', async () => {
  const h = harness([request('req_active')])
  const bindings = [GROUP, DM, ...Array.from({ length: 498 }, (_, i) => ({
    ...GROUP,
    conversationKey: `conv_${i}`,
    targetBot: '路'.repeat(60),
    updatedAt: NOW + i
  }))]
  const legacy = json(bindings)
  assert.ok(bytes(legacy) > STORAGE_VALUE_BYTES && bytes(legacy) <= ORCA_VALUE_LIMIT)
  h.data.set(STORAGE_KEYS.bindings, legacy)
  const latest = { ...GROUP, conversationKey: 'conv_latest', updatedAt: NOW + 500 }
  await h.store.upsertBinding(latest)
  assert.ok(h.writes.some(({ key }) => key.startsWith(`${STORAGE_KEYS.bindings}:page:`)))
  const restored = new BridgeStore(h.storage)
  await restored.load()
  assert.equal(restored.listBindings().length, 500)
  assert.deepEqual(restored.getBinding(GROUP.conversationKey), GROUP)
  assert.deepEqual(restored.getBinding(latest.conversationKey), latest)
  assert.equal(restored.getBinding(DM.conversationKey), undefined)
  assertBudget(h.writes)
})

test('multi-bot v2 config and bounded anchorKeys stay within the KV budget on every write', async () => {
  const h = harness()
  const bots = Array.from({ length: 10 }, (_, i) => ({
    id: i === 0 ? 'default' : `fb_bot_${i}`,
    name: `飞书机器人 ${i}`,
    enabled: true,
    appId: `cli_app_${i}`,
    domain: 'https://open.feishu.cn',
    defaultTargetBot: `Bot${i}`,
    defaultWebhookPreview: 'https://hooks.example.test/…',
    extraRoutes: Array.from({ length: 5 }, (_, r) => ({
      id: `rt_${i}_${r}`,
      name: `Route${r}`,
      webhookPreview: 'https://hooks.example.test/…'
    })),
    exemptGroups: Array.from({ length: 10 }, (_, g) => ({
      chatId: `oc_grp_${i}_${g}`,
      name: `测试群 ${g}`,
      allowNonOwner: g % 2 === 0,
      addedAt: NOW + g
    })),
    allowGroupPrefixWithoutMention: false,
    groupReplyMode: 'in-place' as const,
    ownerMode: 'isolated' as const,
    ownerPairing: { ownerOpenId: `ou_owner_${i}`, pairedAt: NOW },
    createdAt: NOW,
    updatedAt: NOW
  }))
  await h.store.saveBotsConfig({ version: 2, bots, global: { sessionReuseEnabled: true } })
  const anchors = Array.from({ length: 40 }, (_, i) => `msg:om_long_anchor_${i}`)
  const saved = await h.store.upsertBinding({
    ...GROUP,
    conversationKey: 'conv_bounded_anchors',
    anchorKeys: anchors
  })
  assert.equal(saved.anchorKeys?.length, 16)
  assertBudget(h.writes)
})
