import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import type { BotDispatchOptions, BotDispatchPayload, BotDispatcher } from './bot/webhook-dispatcher'
import type { LarkIncomingMessage } from './lark/types'
import { botAppSecretKey, botDefaultWebhookKey } from './migration'
import { MockLarkTransport } from './mock-transport'
import * as main from './worker'
import { getActiveBridgeController, SECRET_APP_SECRET, setWorkerTestOverrides } from './worker'
import { DEFAULT_FEISHU_BOT_ID } from './types'

function msg(overrides: Partial<LarkIncomingMessage> = {}): LarkIncomingMessage {
  return {
    messageId: `om_${Math.random().toString(36).slice(2, 10)}`,
    chatId: 'oc_dm',
    chatType: 'p2p',
    senderOpenId: 'ou_owner',
    senderType: 'user',
    messageType: 'text',
    rawContent: '{}',
    text: 'hello',
    mentions: [],
    createTimeMs: 1_795_900_000_000,
    ...overrides
  }
}

afterEach(async () => {
  await main.deactivate()
  setWorkerTestOverrides(null)
})

test('two Feishu bots run concurrently with isolated transports, secrets, webhooks, and exempt groups (zero crosstalk & zero leak)', async () => {
  const SECRET_A = 'sec_BOT_A_ULTRA_SECRET_111'
  const SECRET_B = 'sec_BOT_B_ULTRA_SECRET_222'
  const HOOK_A = 'https://hooks.example.test/wh/secret_tim_aaa'
  const HOOK_B = 'https://hooks.example.test/wh/secret_susan_bbb'

  const transportsByBot = new Map<string, MockLarkTransport>()
  const dispatched: Array<{ payload: BotDispatchPayload; webhookUrl?: string }> = []
  const dispatcher: BotDispatcher = {
    async dispatch(payload: BotDispatchPayload, opts?: BotDispatchOptions) {
      dispatched.push({ payload, webhookUrl: opts?.webhookUrl })
      return { accepted: true, statusCode: 200, attempts: 1 }
    }
  }

  setWorkerTestOverrides({
    createTransportForBot: async (profile, appSecret) => {
      const botOpenId = profile.id === DEFAULT_FEISHU_BOT_ID ? 'ou_bot_a' : 'ou_bot_b'
      const t = new MockLarkTransport({ botOpenId, botName: profile.name })
      transportsByBot.set(profile.id, t)
      // Sanity check: each bot receives its own secret.
      if (profile.id === DEFAULT_FEISHU_BOT_ID) assert.equal(appSecret, SECRET_A)
      else assert.equal(appSecret, SECRET_B)
      return t
    },
    createDispatcher: () => dispatcher,
    startCallbackServer: false
  })

  const host = mockHost({
    settings: {
      appId: 'cli_app_a',
      domain: 'https://open.feishu.cn',
      targetBot: 'Tim',
      webhookUrl: HOOK_A,
      allowedChatIds: 'oc_grp_a',
      autoConnect: true
    },
    secrets: { [SECRET_APP_SECRET]: SECRET_A }
  })

  const worker = await mountWorker(main, { host })

  // Create second Feishu bot bound to Susan with shared Owner mode.
  const created = await worker.request('bridge.createBot', {
    name: 'Susan 助手',
    defaultTargetBot: 'Susan',
    ownerMode: 'shared'
  })
  const botBId = created.botId
  assert.match(botBId, /^fb_[0-9a-f]{8}$/)

  await worker.request('bridge.updateBot', { botId: botBId, patch: { appId: 'cli_app_b' } })
  await worker.request('bridge.saveBotSecret', { botId: botBId, appSecret: SECRET_B })
  await worker.request('bridge.saveBotWebhook', { botId: botBId, webhookUrl: HOOK_B })
  await worker.request('bridge.upsertExemptGroup', {
    botId: botBId,
    chatId: 'oc_grp_b',
    name: 'Susan Group',
    allowNonOwner: true
  })

  const ctrl = getActiveBridgeController()!
  await ctrl.waitForReconnect()

  const tA = transportsByBot.get(DEFAULT_FEISHU_BOT_ID)!
  const tB = transportsByBot.get(botBId)!
  assert.ok(tA && tB, 'both transports connected concurrently')

  // Status bar aggregates both online bots.
  const statusCalls = worker.host.callsOf('statusBar.update') as Array<{ text?: string }>
  assert.match(statusCalls.at(-1)?.text ?? '', /2\/2 Online/)

  // Pair Owner on Bot A with union_id -> Bot B (ownerMode='shared') auto-recognizes the same Owner!
  const { code } = await worker.request('bridge.generatePairingCode', { botId: DEFAULT_FEISHU_BOT_ID })
  await tA.simulateIncoming(
    msg({
      messageId: 'om_pair_a',
      chatId: 'oc_dm_a',
      senderOpenId: 'ou_owner_on_app_a',
      senderUnionId: 'on_shared_person',
      text: `/pair ${code}`
    })
  )

  // Bot B DM from same union_id (different open_id) auto-pairs via 'shared'.
  await tB.simulateIncoming(
    msg({
      messageId: 'om_pair_b',
      chatId: 'oc_dm_b',
      senderOpenId: 'ou_owner_on_app_b',
      senderUnionId: 'on_shared_person',
      text: 'hi Susan'
    })
  )
  assert.match(tB.textReplies.at(-1)?.text ?? '', /共享 Owner/)

  // Bot A ignores Bot B's exempt group; Bot B ignores Bot A's exempt group.
  await tA.simulateIncoming(
    msg({
      messageId: 'om_wrong_grp_a',
      chatId: 'oc_grp_b',
      chatType: 'group',
      senderOpenId: 'ou_owner_on_app_a',
      text: '@_user_1 忽略',
      mentions: [{ key: '@_user_1', openId: 'ou_bot_a' }]
    })
  )
  assert.equal(dispatched.length, 0)

  // Fire concurrent requests on Bot A (owner in oc_grp_a) and Bot B (member in oc_grp_b).
  await Promise.all([
    tA.simulateIncoming(
      msg({
        messageId: 'om_req_a',
        chatId: 'oc_grp_a',
        chatType: 'group',
        senderOpenId: 'ou_owner_on_app_a',
        text: '@_user_1 给 Tim 的任务',
        mentions: [{ key: '@_user_1', openId: 'ou_bot_a' }]
      })
    ),
    tB.simulateIncoming(
      msg({
        messageId: 'om_req_b',
        chatId: 'oc_grp_b',
        chatType: 'group',
        senderOpenId: 'ou_group_member_b',
        text: '@_user_1 给 Susan 的任务',
        mentions: [{ key: '@_user_1', openId: 'ou_bot_b' }]
      })
    )
  ])

  assert.equal(dispatched.length, 2)
  const dA = dispatched.find((d) => d.payload.target_bot === 'Tim')!
  const dB = dispatched.find((d) => d.payload.target_bot === 'Susan')!
  assert.equal(dA.webhookUrl, HOOK_A)
  assert.equal(dA.payload.feishu_bot_id, DEFAULT_FEISHU_BOT_ID)
  assert.equal(dA.payload.sender_role, 'owner')
  assert.equal(dB.webhookUrl, HOOK_B)
  assert.equal(dB.payload.feishu_bot_id, botBId)
  assert.equal(dB.payload.sender_role, 'member')

  // Complete both requests -> each patches ONLY its own bot's transport!
  await ctrl.engine.handleBotComplete({ requestId: dA.payload.request_id, answer: 'ANS_FOR_TIM' })
  await ctrl.engine.handleBotComplete({ requestId: dB.payload.request_id, answer: 'ANS_FOR_SUSAN' })
  assert.match(JSON.stringify(tA.cardPatches.at(-1)?.card), /ANS_FOR_TIM/)
  assert.equal(JSON.stringify(tA.cardPatches).includes('ANS_FOR_SUSAN'), false)
  assert.match(JSON.stringify(tB.cardPatches.at(-1)?.card), /ANS_FOR_SUSAN/)
  assert.equal(JSON.stringify(tB.cardPatches).includes('ANS_FOR_TIM'), false)

  // Full zero-leak assertion across snapshot, storage, settings, and logs!
  const snap = await worker.request('bridge.getSnapshot')
  const dump = JSON.stringify({
    snap,
    storage: host.data().storage,
    settings: host.data().settings,
    logs: worker.logs
  })
  for (const secret of [SECRET_A, SECRET_B, 'secret_tim_aaa', 'secret_susan_bbb']) {
    assert.equal(dump.includes(secret), false, `secret leaked: ${secret}`)
  }

  // Delete Bot B -> cleanly stops its transport and deletes its secrets without harming Bot A.
  await worker.request('bridge.deleteBot', { botId: botBId })
  assert.equal(tB.getStatus().state, 'offline')
  assert.equal(host.data().secrets[botAppSecretKey(botBId)], undefined)
  assert.equal(host.data().secrets[botDefaultWebhookKey(botBId)], undefined)
  assert.equal(tA.getStatus().state, 'connected')
  assert.equal((await worker.request('bridge.getSnapshot')).bots?.length, 1)
  assert.deepEqual(worker.refusals, [])
})

test('bridge.fetchFeishuChats lists joined groups and surfaces structured permission_denied + applyUrl on 99991672', async () => {
  let failPerm = false
  setWorkerTestOverrides({
    startCallbackServer: false,
    fetchImpl: (async (url: string | URL) => {
      if (String(url).endsWith('/tenant_access_token/internal')) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: 't-fetch', expire: 7200 }))
      }
      if (failPerm) {
        return new Response(
          JSON.stringify({
            code: 99991672,
            msg: 'missing scope',
            error: { permission_violations: [{ subject: 'im:chat:readonly' }] }
          }),
          { status: 403 }
        )
      }
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            items: [
              { chat_id: 'oc_ops', name: '运维值班群' },
              { chat_id: 'oc_dev', name: '研发讨论群' }
            ],
            has_more: false
          }
        })
      )
    }) as typeof fetch
  })

  const host = mockHost({
    settings: { appId: 'cli_chats_app', targetBot: 'Tim', autoConnect: false },
    secrets: { [SECRET_APP_SECRET]: 'sec_chats' }
  })
  const worker = await mountWorker(main, { host })

  const ok = await worker.request('bridge.fetchFeishuChats', { botId: DEFAULT_FEISHU_BOT_ID })
  assert.equal(ok.ok, true)
  if (ok.ok) {
    assert.equal(ok.chats.length, 2)
    assert.equal(ok.chats[0].chatId, 'oc_ops')
    assert.equal(ok.chats[0].name, '运维值班群')
  }

  failPerm = true
  const denied = await worker.request('bridge.fetchFeishuChats', { botId: DEFAULT_FEISHU_BOT_ID })
  assert.equal(denied.ok, false)
  if (!denied.ok) {
    assert.equal(denied.code, 'permission_denied')
    assert.equal(denied.feishuCode, 99991672)
    assert.deepEqual(denied.missingScopes, ['im:chat:readonly'])
    assert.match(denied.applyUrl ?? '', /clientID=cli_chats_app/)
  }
})
