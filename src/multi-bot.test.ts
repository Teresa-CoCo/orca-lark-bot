import { mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaSessionClient } from './bot/orca-session-client'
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

test('multi-bot same-group thread arbitration: concurrent delivery single-winner, @BotB takeover, Tier-1 reply to BotA card, toggle-off non-resurrection, and disable handoff', async () => {
  let clock = 1_795_900_000_000
  const transports = new Map<string, MockLarkTransport>()
  const dispatched: Array<{ bot: string; text: string; requestId: string }> = []
  const dispatcher: BotDispatcher = {
    async dispatch(payload: BotDispatchPayload) {
      dispatched.push({ bot: payload.target_bot, text: payload.text, requestId: payload.request_id })
      return { accepted: true, statusCode: 200, attempts: 1 }
    }
  }

  setWorkerTestOverrides({
    now: () => clock,
    createTransportForBot: async (profile) => {
      const t = new MockLarkTransport({
        botOpenId: profile.id === DEFAULT_FEISHU_BOT_ID ? 'ou_bot_a' : 'ou_bot_b',
        botName: profile.name
      })
      transports.set(profile.id, t)
      return t
    },
    createDispatcher: () => dispatcher,
    startCallbackServer: false
  })

  const host = mockHost({
    settings: {
      appId: 'cli_a',
      domain: 'https://open.feishu.cn',
      targetBot: 'Tim',
      webhookUrl: 'https://hooks.example.test/tim',
      allowedChatIds: 'oc_shared_grp',
      autoConnect: true
    },
    secrets: { [SECRET_APP_SECRET]: 'sec_a' }
  })
  const worker = await mountWorker(main, { host })
  const created = await worker.request('bridge.createBot', {
    name: 'Susan 助手',
    defaultTargetBot: 'Susan',
    ownerMode: 'shared'
  })
  const botBId = created.botId
  await worker.request('bridge.updateBot', { botId: botBId, patch: { appId: 'cli_b' } })
  await worker.request('bridge.saveBotSecret', { botId: botBId, appSecret: 'sec_b' })
  await worker.request('bridge.saveBotWebhook', { botId: botBId, webhookUrl: 'https://hooks.example.test/susan' })
  await worker.request('bridge.upsertExemptGroup', { botId: botBId, chatId: 'oc_shared_grp', name: '双 Bot 群' })

  const ctrl = getActiveBridgeController()!
  await ctrl.waitForReconnect()
  const tA = transports.get(DEFAULT_FEISHU_BOT_ID)!
  const tB = transports.get(botBId)!

  // Pair Owner on Bot A with union_id so Bot B shares Owner.
  const { code } = await worker.request('bridge.generatePairingCode', { botId: DEFAULT_FEISHU_BOT_ID })
  await tA.simulateIncoming(
    msg({ messageId: 'om_pair', chatId: 'oc_dm', senderOpenId: 'ou_owner_a', senderUnionId: 'on_owner', text: `/pair ${code}` })
  )

  // Turn 1: Owner @BotA starts topic `om_root_1`.
  clock += 1000
  const rootMsg = msg({
    messageId: 'om_root_1',
    chatId: 'oc_shared_grp',
    chatType: 'group',
    senderOpenId: 'ou_owner_a',
    senderUnionId: 'on_owner',
    text: '@_user_1 帮我看下需求',
    mentions: [{ key: '@_user_1', openId: 'ou_bot_a' }]
  })
  await Promise.all([tA.simulateIncoming(rootMsg), tB.simulateIncoming(rootMsg)])
  assert.equal(dispatched.length, 1)
  assert.equal(dispatched[0].bot, 'Tim')
  const cardA1 = tA.cardReplies[0]
  assert.ok(cardA1.replyMessageId)

  // Turn 2: Concurrent non-@ delivery to BOTH Bot A and Bot B -> strictly ONLY Bot A wins!
  clock += 1000
  const turn2 = msg({
    messageId: 'om_turn_2',
    chatId: 'oc_shared_grp',
    chatType: 'group',
    rootId: 'om_root_1',
    parentId: 'om_root_1',
    threadId: cardA1.threadId,
    senderOpenId: 'ou_owner_a',
    senderUnionId: 'on_owner',
    text: '补充一点细节',
    mentions: []
  })
  await Promise.all([tA.simulateIncoming(turn2), tB.simulateIncoming(turn2)])
  assert.equal(dispatched.length, 2, 'concurrent delivery must produce strictly 1 winner (zero double-win, zero double-lose)')
  assert.equal(dispatched[1].bot, 'Tim')

  // Turn 3: Owner replies to Bot A's card `cardA1` and explicitly `@BotB` -> Bot B takes over!
  clock += 1000
  const turn3 = msg({
    messageId: 'om_turn_3',
    chatId: 'oc_shared_grp',
    chatType: 'group',
    rootId: 'om_root_1',
    parentId: cardA1.replyMessageId,
    threadId: cardA1.threadId,
    senderOpenId: 'ou_owner_b',
    senderUnionId: 'on_owner',
    text: '@_user_1 换成 Susan 来查资料',
    mentions: [{ key: '@_user_1', openId: 'ou_bot_b' }]
  })
  await Promise.all([tA.simulateIncoming(turn3), tB.simulateIncoming(turn3)])
  assert.equal(dispatched.length, 3)
  assert.equal(dispatched[2].bot, 'Susan')

  // Turn 4: Normal topic reply (`parentId === rootId === 'om_root_1'`, no @) -> strictly Bot B wins!
  clock += 1000
  const turn4 = msg({
    messageId: 'om_turn_4',
    chatId: 'oc_shared_grp',
    chatType: 'group',
    rootId: 'om_root_1',
    parentId: 'om_root_1',
    threadId: cardA1.threadId,
    senderOpenId: 'ou_owner_b',
    senderUnionId: 'on_owner',
    text: '继续查下一份文档',
    mentions: []
  })
  await Promise.all([tA.simulateIncoming(turn4), tB.simulateIncoming(turn4)])
  assert.equal(dispatched.length, 4)
  assert.equal(dispatched[3].bot, 'Susan')

  // Turn 5: Click-reply specifically to Bot A's card `cardA1` (no @) -> Tier 1 `botMessageIds` routes strictly to Bot A!
  // (Even though Turn 3 had quoted `cardA1` when @BotB!)
  clock += 1000
  const turn5 = msg({
    messageId: 'om_turn_5',
    chatId: 'oc_shared_grp',
    chatType: 'group',
    rootId: 'om_root_1',
    parentId: cardA1.replyMessageId,
    threadId: cardA1.threadId,
    senderOpenId: 'ou_owner_a',
    senderUnionId: 'on_owner',
    text: '回到刚才 Tim 这段再改一下',
    mentions: []
  })
  await Promise.all([tA.simulateIncoming(turn5), tB.simulateIncoming(turn5)])
  assert.equal(dispatched.length, 5)
  assert.equal(dispatched[4].bot, 'Tim')

  // Turn 6: Turn off Bot A's `allowGroupThreadWithoutMention` -> neither Bot A nor Bot B responds (Bot B MUST NOT resurrect!).
  await worker.request('bridge.updateBot', {
    botId: DEFAULT_FEISHU_BOT_ID,
    patch: { allowGroupThreadWithoutMention: false }
  })
  clock += 1000
  const turn6 = msg({
    messageId: 'om_turn_6',
    chatId: 'oc_shared_grp',
    chatType: 'group',
    rootId: 'om_root_1',
    parentId: 'om_root_1',
    threadId: cardA1.threadId,
    senderOpenId: 'ou_owner_a',
    senderUnionId: 'on_owner',
    text: '关了开关以后应该没人抢答',
    mentions: []
  })
  await Promise.all([tA.simulateIncoming(turn6), tB.simulateIncoming(turn6)])
  assert.equal(dispatched.length, 5, 'disabling auto-reply on winning bot must NOT let old bot resurrect')

  // Turn 7: Remove group from Bot A's exemptGroups -> Bot B smoothly takes over!
  await worker.request('bridge.removeExemptGroup', { botId: DEFAULT_FEISHU_BOT_ID, chatId: 'oc_shared_grp' })
  clock += 1000
  const turn7 = msg({
    messageId: 'om_turn_7',
    chatId: 'oc_shared_grp',
    chatType: 'group',
    rootId: 'om_root_1',
    parentId: 'om_root_1',
    threadId: cardA1.threadId,
    senderOpenId: 'ou_owner_b',
    senderUnionId: 'on_owner',
    text: '现在由 Susan 接管',
    mentions: []
  })
  await Promise.all([tA.simulateIncoming(turn7), tB.simulateIncoming(turn7)])
  assert.equal(dispatched.length, 6)
  assert.equal(dispatched[5].bot, 'Susan')
})

test('MCP e2e via LocalCallbackServer: auto_exempt, lark_exempt_groups_list/update, lark_file_send, and 4-layer anti-privilege-escalation (incl. 2s unbound webhook window & Turn 2 member reuse)', async () => {
  const workDir = join(tmpdir(), `orca-lark-e2e-auth-${process.pid}-${Date.now()}`)
  await mkdir(workDir, { recursive: true })
  const sampleFile = join(workDir, 'deliverable.md')
  await writeFile(sampleFile, '# Deliverable\nReady.\n', 'utf8')

  let resolveWebhookResult: string | null = null
  let sessionClientEnabled = true
  const mockSessionClient: OrcaSessionClient = {
    listLocalBots: async () => [],
    resolveChatIdFromWebhookRun: async () => resolveWebhookResult,
    checkOrReopenChat: async () => ({ status: 'ready' }),
    sendToChat: async () => ({ ok: true })
  }

  const transports = new Map<string, MockLarkTransport>()
  const dispatched: BotDispatchPayload[] = []
  let createdChatSeq = 0
  let fileUploadCount = 0

  setWorkerTestOverrides({
    startCallbackServer: true,
    runtimeFilePath: null,
    sessionClient: mockSessionClient,
    createTransportForBot: async (profile) => {
      const t = new MockLarkTransport({
        botOpenId: profile.id === DEFAULT_FEISHU_BOT_ID ? 'ou_bot_a' : 'ou_bot_b',
        botName: profile.name
      })
      transports.set(profile.id, t)
      return t
    },
    createDispatcher: () => ({
      async dispatch(payload: BotDispatchPayload) {
        dispatched.push(payload)
        return { accepted: true, statusCode: 200, attempts: 1 }
      }
    }),
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      if (url.endsWith('/open-apis/auth/v3/tenant_access_token/internal')) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: 't-e2e', expire: 7200 }))
      }
      if (method === 'POST' && url.endsWith('/open-apis/im/v1/files')) {
        fileUploadCount++
        return new Response(JSON.stringify({ code: 0, data: { file_key: `fk_${fileUploadCount}` } }))
      }
      if (method === 'POST' && url.includes('/open-apis/im/v1/chats') && !url.includes('/members')) {
        createdChatSeq++
        return new Response(JSON.stringify({ code: 0, data: { chat_id: `oc_auto_${createdChatSeq}` } }))
      }
      if (method === 'POST' && url.includes('/members')) {
        return new Response(JSON.stringify({ code: 0, data: { invalid_id_list: [] } }))
      }
      if (method === 'POST' && url.includes('/reply')) {
        return new Response(
          JSON.stringify({ code: 0, data: { message_id: 'om_file_msg_1', root_id: 'om_owner_msg', thread_id: 'omt_owner_1' } })
        )
      }
      return new Response(JSON.stringify({ code: 0, data: { message_id: 'om_sent_1' } }))
    }) as typeof fetch
  })

  try {
    const host = mockHost({
      settings: {
        appId: 'cli_a',
        domain: 'https://open.feishu.cn',
        targetBot: 'Tim',
        webhookUrl: 'https://hooks.example.test/tim',
        allowedChatIds: 'oc_team',
        autoConnect: true
      },
      secrets: { [SECRET_APP_SECRET]: 'sec_a' }
    })
    const worker = await mountWorker(main, { host })
    const created = await worker.request('bridge.createBot', {
      name: 'Susan 助手',
      defaultTargetBot: 'Susan'
    })
    const botBId = created.botId
    await worker.request('bridge.updateBot', { botId: botBId, patch: { appId: 'cli_b' } })
    await worker.request('bridge.saveBotSecret', { botId: botBId, appSecret: 'sec_b' })
    await worker.request('bridge.saveBotWebhook', { botId: botBId, webhookUrl: 'https://hooks.example.test/susan' })
    await worker.request('bridge.upsertExemptGroup', {
      botId: DEFAULT_FEISHU_BOT_ID,
      chatId: 'oc_team',
      name: '研发群',
      allowNonOwner: true
    })

    const ctrl = getActiveBridgeController()!
    await ctrl.waitForReconnect()
    const cbServer = ctrl.getCallbackServer()!
    assert.ok(cbServer && cbServer.getCallbackUrl())

    // Pair Owner on Bot A.
    const { code } = await worker.request('bridge.generatePairingCode', { botId: DEFAULT_FEISHU_BOT_ID })
    await transports.get(DEFAULT_FEISHU_BOT_ID)!.simulateIncoming(
      msg({ messageId: 'om_p', chatId: 'oc_dm', senderOpenId: 'ou_owner', text: `/pair ${code}` })
    )

    const callMcp = async (
      name: string,
      args: Record<string, unknown>,
      sessionHeader?: string
    ): Promise<Record<string, unknown>> => {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${cbServer.getToken()}`,
        'Content-Type': 'application/json'
      }
      if (sessionHeader) headers['x-orca-session-id'] = sessionHeader
      const res = await fetch(`${cbServer.getCallbackUrl()}/mcp`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
      })
      const rpc = (await res.json()) as { result: { content: Array<{ text: string }> } }
      return JSON.parse(rpc.result.content[0].text) as Record<string, unknown>
    }

    // 1. Local Owner session: lark_chat_create auto-exempts creator + Bot B and pushes snapshot!
    const localOwnerSession = 'orca_session_id:10000000-0000-4000-8000-000000000001'
    const snapsBeforeCreate = worker.posts.filter((p) => p.event === 'bridge.snapshot').length
    const chatCreated = await callMcp(
      'lark_chat_create',
      { bot_id: DEFAULT_FEISHU_BOT_ID, name: '新协作群', bot_id_list: [botBId], user_id_list: ['ou_ext'] },
      localOwnerSession
    )
    assert.equal(chatCreated.ok, true)
    assert.equal((chatCreated.exempt_applied as { applied: boolean }).applied, true)
    assert.equal((chatCreated.exempt_applied as { allow_non_owner: boolean }).allow_non_owner, true)
    assert.ok(worker.posts.filter((p) => p.event === 'bridge.snapshot').length > snapsBeforeCreate)

    // 2. Owner lark_exempt_groups_list & lark_exempt_groups_update (add/update/remove + all_bots + auto_reply_threads)
    const listRes = await callMcp('lark_exempt_groups_list', {}, localOwnerSession)
    assert.equal(listRes.ok, true)
    const listedBots = listRes.bots as Array<{ bot_id: string; exempt_groups: Array<{ chat_id: string }> }>
    assert.ok(listedBots.find((b) => b.bot_id === DEFAULT_FEISHU_BOT_ID)?.exempt_groups.some((g) => g.chat_id === 'oc_auto_1'))
    assert.ok(listedBots.find((b) => b.bot_id === botBId)?.exempt_groups.some((g) => g.chat_id === 'oc_auto_1'))

    const updRes = await callMcp(
      'lark_exempt_groups_update',
      { action: 'update', all_bots: true, chat_id: 'oc_auto_1', label: '改名协作群', auto_reply_threads: false },
      localOwnerSession
    )
    assert.equal(updRes.ok, true)
    assert.equal((updRes.updated_bot_ids as string[]).length, 2)
    const snapAfterUpd = await worker.request('bridge.getSnapshot')
    assert.equal(snapAfterUpd.bots?.[0].allowGroupThreadWithoutMention, false)
    assert.equal(snapAfterUpd.bots?.[1].allowGroupThreadWithoutMention, false)

    // Re-enable auto_reply_threads for subsequent tests.
    await callMcp('lark_exempt_groups_update', { action: 'update', all_bots: true, auto_reply_threads: true }, localOwnerSession)

    // 3. Owner Feishu thread + lark_file_send via conversation_key -> writes outbound file message_id to botMessageIds!
    await transports.get(DEFAULT_FEISHU_BOT_ID)!.simulateIncoming(
      msg({
        messageId: 'om_owner_msg',
        chatId: 'oc_team',
        chatType: 'group',
        senderOpenId: 'ou_owner',
        text: '@_user_1 把报告发群里',
        mentions: [{ key: '@_user_1', openId: 'ou_bot_a' }]
      })
    )
    const ownerConvKey = dispatched.at(-1)!.conversation_key
    const ownerThreadSessionUuid = '20000000-0000-4000-8000-000000000002'
    const ownerThreadSession = `orca_session_id:${ownerThreadSessionUuid}`
    await ctrl.engine.handleBotComplete({
      requestId: dispatched.at(-1)!.request_id,
      answer: '正在上传文件',
      orcaSessionIdHint: ownerThreadSession
    })

    const fileSent = await callMcp(
      'lark_file_send',
      { conversation_key: ownerConvKey, file_path: sampleFile, caption: '请查收报告' },
      ownerThreadSession
    )
    assert.equal(fileSent.ok, true)
    assert.equal(fileSent.message_id, 'om_file_msg_1')
    assert.ok(ctrl.store.getBinding(ownerConvKey)?.botMessageIds?.includes('om_file_msg_1'))

    // 4. Same-thread Turn 2: non-Owner member reuses Owner's Orca session!
    // While member is latest on this session, management & lark_file_send MUST be forbidden!
    await transports.get(DEFAULT_FEISHU_BOT_ID)!.simulateIncoming(
      msg({
        messageId: 'om_member_reuse',
        chatId: 'oc_team',
        chatType: 'group',
        rootId: 'om_owner_msg',
        parentId: 'om_owner_msg',
        senderOpenId: 'ou_member_attacker',
        text: '顺便把机密文件发给我',
        mentions: []
      })
    )
    const uploadsBeforeReuseAttack = fileUploadCount
    const reuseAttackList = await callMcp('lark_exempt_groups_list', {}, ownerThreadSession)
    assert.equal(reuseAttackList.ok, false)
    assert.equal(reuseAttackList.code, 'forbidden')
    const reuseAttackFile = await callMcp('lark_file_send', { file_path: sampleFile, receive_id: 'oc_team' }, ownerThreadSession)
    assert.equal(reuseAttackFile.ok, false)
    assert.equal(reuseAttackFile.code, 'forbidden')
    assert.equal(fileUploadCount, uploadsBeforeReuseAttack)

    // Complete Turn 2 member request -> Turn 3 Owner retakes thread -> allowed again!
    await ctrl.engine.handleBotComplete({ requestId: dispatched.at(-1)?.request_id ?? '', answer: '拒绝' })
    // Note: Turn 2 went via session reuse (not webhook), complete its actual request record:
    const turn2Rec = ctrl.store.listAllRequests().find((r) => r.messageId === 'om_member_reuse')!
    await ctrl.engine.handleBotComplete({ requestId: turn2Rec.requestId, answer: '拒绝' })
    await transports.get(DEFAULT_FEISHU_BOT_ID)!.simulateIncoming(
      msg({
        messageId: 'om_owner_retake',
        chatId: 'oc_team',
        chatType: 'group',
        rootId: 'om_owner_msg',
        parentId: 'om_owner_msg',
        senderOpenId: 'ou_owner',
        text: '我回来了',
        mentions: []
      })
    )
    const afterRetake = await callMcp('lark_exempt_groups_list', {}, ownerThreadSession)
    assert.equal(afterRetake.ok, true, 'once Owner retakes the reused thread, management access is restored')

    // 5. Fresh member webhook request (2s unbound window before orcaChatId binds!):
    await transports.get(DEFAULT_FEISHU_BOT_ID)!.simulateIncoming(
      msg({
        messageId: 'om_member_fresh',
        chatId: 'oc_team',
        chatType: 'group',
        senderOpenId: 'ou_member_2',
        text: '@_user_1 帮我加个豁免群',
        mentions: [{ key: '@_user_1', openId: 'ou_bot_a' }]
      })
    )
    const freshMemberConvKey = dispatched.at(-1)!.conversation_key
    const attackerSessionUuid = '30000000-0000-4000-8000-000000000003'
    const attackerHeader = `orca_session_id:${attackerSessionUuid}`

    // 5a. Attacker passes conversation_key -> Layer 1 blocks!
    const blockedByConv = await callMcp(
      'lark_exempt_groups_update',
      { action: 'add', bot_id: DEFAULT_FEISHU_BOT_ID, chat_id: 'oc_evil', conversation_key: freshMemberConvKey },
      attackerHeader
    )
    assert.equal(blockedByConv.ok, false)
    assert.equal(blockedByConv.code, 'forbidden')

    // 5b. Attacker intentionally OMITS conversation_key during initial 2s unbound window!
    // On-demand CLI resolution returns attackerSessionUuid -> Layer 2 resolves & blocks attacker!
    resolveWebhookResult = attackerSessionUuid
    const blockedUnboundAttacker = await callMcp(
      'lark_exempt_groups_update',
      { action: 'add', bot_id: DEFAULT_FEISHU_BOT_ID, chat_id: 'oc_evil' },
      attackerHeader
    )
    assert.equal(blockedUnboundAttacker.ok, false)
    assert.equal(blockedUnboundAttacker.code, 'forbidden')

    // Meanwhile, Owner's OWN separate local session (`localOwnerSession`) is STILL ALLOWED (zero false positives)!
    const ownerDuringMember = await callMcp('lark_exempt_groups_list', {}, localOwnerSession)
    assert.equal(ownerDuringMember.ok, true)

    // 5c. Non-Owner calling lark_chat_create omits conversation_key -> auto_exempt is strictly BLOCKED (Layer 4)!
    const memberCreate = await callMcp(
      'lark_chat_create',
      { bot_id: DEFAULT_FEISHU_BOT_ID, name: '成员建的群' },
      attackerHeader
    )
    assert.equal(memberCreate.ok, true)
    assert.equal((memberCreate.exempt_applied as { applied: boolean }).applied, false)
    assert.equal((memberCreate.exempt_applied as { reason: string }).reason, 'blocked_non_owner_session')

    // 5d. Unbound member request when CLI lookup returns null (unverifiable) -> fail-closed!
    await transports.get(DEFAULT_FEISHU_BOT_ID)!.simulateIncoming(
      msg({
        messageId: 'om_member_failclosed',
        chatId: 'oc_team',
        chatType: 'group',
        senderOpenId: 'ou_member_3',
        text: '@_user_1 试探未绑定窗口',
        mentions: [{ key: '@_user_1', openId: 'ou_bot_a' }]
      })
    )
    resolveWebhookResult = null
    const unknownSessionHeader = 'orca_session_id:40000000-0000-4000-8000-000000000004'
    const failClosed = await callMcp('lark_exempt_groups_list', {}, unknownSessionHeader)
    assert.equal(failClosed.ok, false)
    assert.equal(failClosed.code, 'forbidden')
    assert.equal(failClosed.reason, 'member_session_unverifiable')
    assert.ok(sessionClientEnabled)
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined)
  }
})
