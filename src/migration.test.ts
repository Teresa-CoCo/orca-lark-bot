import type { JsonValue } from 'orca/host'
import { assert, test } from 'orca/testing'
import {
  botAppSecretKey,
  botDefaultWebhookKey,
  botRouteWebhookKey,
  LEGACY_SECRET_APP_SECRET,
  migrateV1ToV2,
  parseBotsConfigV2,
  readBotAppSecret,
  stableRouteId
} from './migration'
import { BridgeStore, STORAGE_KEYS } from './store'
import { DEFAULT_FEISHU_BOT_ID, MAX_BINDING_ANCHOR_KEYS, type ConversationBinding } from './types'

function makeEnv(initial: {
  settings?: Record<string, JsonValue>
  secrets?: Record<string, string>
  storage?: Record<string, JsonValue>
  failSecretKeys?: Set<string>
  protection?: 'os-keyring' | 'unavailable' | 'unknown'
} = {}) {
  const settingsData = new Map<string, JsonValue>(Object.entries(initial.settings ?? {}))
  const secretsData = new Map<string, string>(Object.entries(initial.secrets ?? {}))
  const storageData = new Map<string, JsonValue>(Object.entries(initial.storage ?? {}))
  const logs: string[] = []

  const storage = {
    get: async (key: string) => structuredClone(storageData.get(key) ?? null),
    set: async (key: string, value: JsonValue) => {
      storageData.set(key, structuredClone(value))
    },
    delete: async (key: string) => {
      storageData.delete(key)
    },
    keys: async () => Array.from(storageData.keys())
  }
  const secrets = {
    get: async (key: string) => secretsData.get(key) ?? null,
    set: async (key: string, value: string) => {
      if (initial.failSecretKeys?.has(key)) throw new Error('keyring unavailable')
      secretsData.set(key, value)
    },
    delete: async (key: string) => {
      secretsData.delete(key)
    }
  }
  const settings = {
    get: async () => Object.fromEntries(settingsData.entries()),
    set: async (key: string, value: JsonValue) => {
      settingsData.set(key, structuredClone(value))
    }
  }

  return {
    storage,
    secrets,
    settings,
    settingsData,
    secretsData,
    storageData,
    logs,
    checkSecretsProtection: async () => initial.protection ?? 'os-keyring'
  }
}

test('v1 -> v2 migration moves webhooks to secrets:own, keeps legacy keys for downgrade, and is zero-leak', async () => {
  const now = 1_795_700_000_000
  const secretValue = 'sec_fake_app_secret_001'
  const defaultHook = 'https://hooks.example.test/v1/wh/default_secret_token'
  const coderHook = 'https://hooks.example.test/v1/wh/coder_secret_token'
  const legacyBinding: ConversationBinding = {
    conversationKey: 'https://open.feishu.cn|cli_live_v1|tim|oc_legacy_grp|thread:omt_legacy_1',
    tenantAppScope: 'https://open.feishu.cn|cli_live_v1|tim',
    chatId: 'oc_legacy_grp',
    chatType: 'group',
    threadOrRootId: 'thread:omt_legacy_1',
    targetBot: 'Tim',
    lastRequestId: 'req_legacy_1',
    lastMessageId: 'om_legacy_1',
    createdAt: now - 50_000,
    updatedAt: now - 10_000
  }

  const env = makeEnv({
    settings: {
      appId: 'cli_live_v1',
      domain: 'https://open.feishu.cn',
      targetBot: 'Tim',
      webhookUrl: defaultHook,
      botRoutes: `Coder=${coderHook}`,
      allowedChatIds: 'oc_legacy_grp, oc_second_grp',
      allowGroupPrefixWithoutMention: true,
      groupReplyMode: 'owner-dm'
    },
    secrets: {
      [LEGACY_SECRET_APP_SECRET]: secretValue
    },
    storage: {
      [STORAGE_KEYS.owner]: {
        ownerOpenId: 'ou_owner_v1',
        ownerDmChatId: 'oc_dm_v1',
        pairedAt: now - 100_000
      },
      [STORAGE_KEYS.bindings]: [legacyBinding] as unknown as JsonValue,
      [STORAGE_KEYS.dedupe]: [{ messageId: 'om_legacy_1', seenAt: now - 10_000 }]
    }
  })

  const res = await migrateV1ToV2({
    storage: env.storage,
    secrets: env.secrets,
    settings: env.settings,
    checkSecretsProtection: env.checkSecretsProtection,
    now: () => now,
    log: (m) => env.logs.push(m)
  })

  assert.equal(res.migrated, true)
  assert.equal(res.clearedPlaintextSettings, true)
  assert.equal(res.plaintextFallbackWebhooks, undefined)
  assert.equal(res.config.version, 2)
  assert.equal(res.config.bots.length, 1)

  const def = res.config.bots[0]
  assert.equal(def.id, DEFAULT_FEISHU_BOT_ID)
  assert.equal(def.appId, 'cli_live_v1')
  assert.equal(def.defaultTargetBot, 'Tim')
  assert.equal(def.defaultWebhookPreview, 'https://hooks.example.test/…')
  assert.equal(def.allowGroupPrefixWithoutMention, true)
  assert.equal(def.groupReplyMode, 'owner-dm')
  assert.equal(def.ownerMode, 'isolated')
  assert.equal(def.ownerPairing.ownerOpenId, 'ou_owner_v1')
  assert.equal(def.exemptGroups.length, 2)
  assert.equal(def.exemptGroups[0].chatId, 'oc_legacy_grp')
  assert.equal(def.exemptGroups[0].allowNonOwner, false)
  assert.equal(def.extraRoutes.length, 1)
  assert.equal(def.extraRoutes[0].name, 'Coder')
  assert.equal(def.extraRoutes[0].id, stableRouteId('Coder'))
  assert.equal(def.extraRoutes[0].webhookPreview, 'https://hooks.example.test/…')

  // All secrets stored in secrets:own and legacy keys preserved intact.
  assert.equal(env.secretsData.get(LEGACY_SECRET_APP_SECRET), secretValue)
  assert.equal(env.secretsData.get(botAppSecretKey(DEFAULT_FEISHU_BOT_ID)), secretValue)
  assert.equal(env.secretsData.get(botDefaultWebhookKey(DEFAULT_FEISHU_BOT_ID)), defaultHook)
  assert.equal(env.secretsData.get(botRouteWebhookKey(DEFAULT_FEISHU_BOT_ID, def.extraRoutes[0].id)), coderHook)
  assert.equal(await readBotAppSecret(env.secrets, DEFAULT_FEISHU_BOT_ID), secretValue)

  // Plaintext webhook settings cleared after verified secret writes.
  assert.equal(env.settingsData.get('webhookUrl'), '')
  assert.equal(env.settingsData.get('botRoutes'), '')

  // Legacy bridge:owner:v1 preserved for downgrade safety.
  assert.deepEqual(env.storageData.get(STORAGE_KEYS.owner), {
    ownerOpenId: 'ou_owner_v1',
    ownerDmChatId: 'oc_dm_v1',
    pairedAt: now - 100_000
  })

  // Zero secret/webhook leakage in storage or logs.
  const persistedJson = JSON.stringify(Object.fromEntries(env.storageData.entries()))
  assert.equal(persistedJson.includes(secretValue), false)
  assert.equal(persistedJson.includes('default_secret_token'), false)
  assert.equal(persistedJson.includes('coder_secret_token'), false)
  assert.equal(env.logs.join('\n').includes('secret_token'), false)

  // Legacy bindings & dedupe remain fully readable via BridgeStore.
  const store = new BridgeStore(env.storage)
  await store.load()
  assert.equal(store.hasMessageId('om_legacy_1', DEFAULT_FEISHU_BOT_ID), true)
  assert.equal(store.hasMessageId('om_legacy_1', 'fb_other'), false)
  const foundByAnchor = store.findBindingByAnchors({
    feishuBotId: DEFAULT_FEISHU_BOT_ID,
    chatId: 'oc_legacy_grp',
    anchors: ['thread:omt_legacy_1']
  })
  assert.equal(foundByAnchor?.conversationKey, legacyBinding.conversationKey)
})

test('v1 -> v2 migration is idempotent and never overwrites post-migration edits', async () => {
  const now = 1_795_700_100_000
  const env = makeEnv({
    settings: {
      appId: 'cli_initial',
      targetBot: 'Tim',
      webhookUrl: 'https://hooks.example.test/v1/wh/tok1'
    }
  })

  const first = await migrateV1ToV2({
    storage: env.storage,
    secrets: env.secrets,
    settings: env.settings,
    now: () => now
  })
  assert.equal(first.migrated, true)

  // User edits v2 config (adds a second bot and renames default bot).
  const edited = structuredClone(first.config)
  edited.bots[0].name = '重命名后的机器人'
  edited.bots.push({
    ...edited.bots[0],
    id: 'fb_second01',
    name: '第二个机器人',
    appId: 'cli_second',
    defaultTargetBot: 'Susan'
  })
  await env.storage.set(STORAGE_KEYS.botsV2, edited as unknown as JsonValue)

  // Second run on startup skips migration completely.
  const second = await migrateV1ToV2({
    storage: env.storage,
    secrets: env.secrets,
    settings: env.settings,
    now: () => now + 5000
  })
  assert.equal(second.migrated, false)
  assert.equal(second.config.bots.length, 2)
  assert.equal(second.config.bots[0].name, '重命名后的机器人')
  assert.equal(second.config.bots[1].id, 'fb_second01')
})

test('v1 -> v2 migration preserves plaintext settings when keyring is unavailable or secret write fails', async () => {
  const now = 1_795_700_200_000
  const hook = 'https://hooks.example.test/v1/wh/keep_me_safe'

  // Case A: secrets.protection === 'unavailable'
  const envUnavailable = makeEnv({
    settings: {
      appId: 'cli_nokeyring',
      targetBot: 'Tim',
      webhookUrl: hook,
      botRoutes: 'Coder=https://hooks.example.test/v1/wh/coder_keep'
    },
    protection: 'unavailable'
  })
  const resA = await migrateV1ToV2({
    storage: envUnavailable.storage,
    secrets: envUnavailable.secrets,
    settings: envUnavailable.settings,
    checkSecretsProtection: envUnavailable.checkSecretsProtection,
    now: () => now
  })
  assert.equal(resA.migrated, true)
  assert.equal(resA.clearedPlaintextSettings, false)
  assert.equal(envUnavailable.settingsData.get('webhookUrl'), hook, 'must not wipe settings when keyring unavailable')
  assert.equal(resA.plaintextFallbackWebhooks?.[DEFAULT_FEISHU_BOT_ID]?.defaultUrl, hook)
  assert.equal(
    resA.plaintextFallbackWebhooks?.[DEFAULT_FEISHU_BOT_ID]?.routeUrls[stableRouteId('Coder')],
    'https://hooks.example.test/v1/wh/coder_keep'
  )

  // Case B: secrets.set throws mid-migration
  const envFail = makeEnv({
    settings: {
      appId: 'cli_fail',
      targetBot: 'Tim',
      webhookUrl: hook
    },
    failSecretKeys: new Set([botDefaultWebhookKey(DEFAULT_FEISHU_BOT_ID)])
  })
  const resB = await migrateV1ToV2({
    storage: envFail.storage,
    secrets: envFail.secrets,
    settings: envFail.settings,
    checkSecretsProtection: envFail.checkSecretsProtection,
    now: () => now
  })
  assert.equal(resB.migrated, true)
  assert.equal(resB.clearedPlaintextSettings, false)
  assert.equal(envFail.settingsData.get('webhookUrl'), hook, 'must not wipe settings when secret write fails')
  assert.equal(resB.plaintextFallbackWebhooks?.[DEFAULT_FEISHU_BOT_ID]?.defaultUrl, hook)
})

test('BridgeStore caps anchorKeys at 16, isolates multi-bot dedupe, and mirrors default owner state to v1 key', async () => {
  const env = makeEnv()
  const store = new BridgeStore(env.storage)
  await store.saveBotsConfig({
    version: 2,
    bots: [
      {
        id: DEFAULT_FEISHU_BOT_ID,
        name: 'Default',
        enabled: true,
        appId: 'cli_1',
        domain: 'https://open.feishu.cn',
        defaultTargetBot: 'Tim',
        extraRoutes: [],
        exemptGroups: [],
        allowGroupPrefixWithoutMention: false,
        groupReplyMode: 'in-place',
        ownerMode: 'isolated',
        ownerPairing: {},
        createdAt: 1,
        updatedAt: 1
      },
      {
        id: 'fb_2',
        name: 'Second',
        enabled: true,
        appId: 'cli_2',
        domain: 'https://open.feishu.cn',
        defaultTargetBot: 'Susan',
        extraRoutes: [],
        exemptGroups: [],
        allowGroupPrefixWithoutMention: false,
        groupReplyMode: 'in-place',
        ownerMode: 'shared',
        ownerPairing: {},
        createdAt: 1,
        updatedAt: 1
      }
    ],
    global: { sessionReuseEnabled: true }
  })

  // Saving default owner mirrors to bridge:owner:v1 and populates sharedOwner.ownerUnionId.
  await store.saveOwnerState(
    { ownerOpenId: 'ou_def_1', ownerUnionId: 'on_shared_1', ownerDmChatId: 'oc_dm_def', pairedAt: 100 },
    DEFAULT_FEISHU_BOT_ID
  )
  assert.equal(store.getOwnerState(DEFAULT_FEISHU_BOT_ID).ownerOpenId, 'ou_def_1')
  assert.equal(store.getOwnerState('fb_2').ownerOpenId, undefined)
  assert.equal(store.getSharedOwner().ownerUnionId, 'on_shared_1')
  assert.equal((env.storageData.get(STORAGE_KEYS.owner) as { ownerOpenId?: string })?.ownerOpenId, 'ou_def_1')

  // Multi-bot dedupe isolation for same messageId across two bots.
  assert.equal(await store.claimMessageId('om_same', 100, DEFAULT_FEISHU_BOT_ID), true)
  assert.equal(await store.claimMessageId('om_same', 101, 'fb_2'), true)
  assert.equal(await store.claimMessageId('om_same', 102, DEFAULT_FEISHU_BOT_ID), false)
  assert.equal(await store.claimMessageId('om_same', 103, 'fb_2'), false)

  // anchorKeys strictly bounded at MAX_BINDING_ANCHOR_KEYS (16), keeping newest entries.
  const manyAnchors = Array.from({ length: 24 }, (_, i) => `msg:om_${i}`)
  const saved = await store.upsertBinding({
    conversationKey: 'conv_anchor_cap',
    feishuBotId: DEFAULT_FEISHU_BOT_ID,
    tenantAppScope: 'https://open.feishu.cn|cli_1|tim',
    chatId: 'oc_grp_1',
    chatType: 'group',
    threadOrRootId: 'msg:om_0',
    targetBot: 'Tim',
    lastRequestId: 'req_1',
    lastMessageId: 'om_23',
    anchorKeys: manyAnchors,
    createdAt: 1,
    updatedAt: 100
  })
  assert.equal(saved.anchorKeys?.length, MAX_BINDING_ANCHOR_KEYS)
  assert.equal(saved.anchorKeys?.[0], 'msg:om_8')
  assert.equal(saved.anchorKeys?.at(-1), 'msg:om_23')
})

test('legacy v2 profile defaults allowGroupThreadWithoutMention to true, botMessageIds caps at 16, and updateBotsConfig is atomic', async () => {
  const parsed = parseBotsConfigV2(
    {
      version: 2,
      bots: [
        {
          id: DEFAULT_FEISHU_BOT_ID,
          name: 'Legacy Bot',
          enabled: true,
          appId: 'cli_legacy',
          domain: 'https://open.feishu.cn',
          defaultTargetBot: 'Tim',
          extraRoutes: [],
          exemptGroups: [{ chatId: 'oc_1', addedAt: 10 }],
          allowGroupPrefixWithoutMention: false,
          groupReplyMode: 'in-place',
          ownerMode: 'isolated',
          ownerPairing: {},
          createdAt: 10,
          updatedAt: 10
        }
      ]
    },
    100
  )
  assert.ok(parsed)
  assert.equal(parsed.bots[0].allowGroupThreadWithoutMention, true)
  assert.equal(parsed.bots[0].exemptGroups[0].chatId, 'oc_1')

  const env = makeEnv()
  const store = new BridgeStore(env.storage)
  await store.saveBotsConfig(parsed)

  const binding = await store.upsertBinding({
    conversationKey: 'conv_bot_msgs',
    feishuBotId: DEFAULT_FEISHU_BOT_ID,
    tenantAppScope: 'https://open.feishu.cn|cli_legacy|tim',
    chatId: 'oc_1',
    chatType: 'group',
    threadOrRootId: 'root:om_0',
    targetBot: 'Tim',
    lastRequestId: 'req_1',
    lastMessageId: 'om_0',
    botMessageIds: Array.from({ length: 20 }, (_, i) => `om_card_${i}`),
    lastSenderRole: 'owner',
    createdAt: 1,
    updatedAt: 50
  })
  assert.equal(binding.botMessageIds?.length, MAX_BINDING_ANCHOR_KEYS)
  assert.equal(binding.botMessageIds?.[0], 'om_card_4')
  assert.equal(binding.botMessageIds?.at(-1), 'om_card_19')
  assert.equal(binding.lastSenderRole, 'owner')

  await Promise.all([
    store.updateBotsConfig((cur) => {
      if (!cur) return null
      cur.bots[0].exemptGroups.push({ chatId: 'oc_2', addedAt: 20 })
      return cur
    }),
    store.updateBotsConfig((cur) => {
      if (!cur) return null
      cur.bots[0].exemptGroups.push({ chatId: 'oc_3', addedAt: 30 })
      return cur
    })
  ])
  const finalIds = store.getBotsConfig()!.bots[0].exemptGroups.map((g) => g.chatId)
  assert.deepEqual(finalIds, ['oc_1', 'oc_2', 'oc_3'])
})
