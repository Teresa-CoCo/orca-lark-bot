import type { JsonValue } from 'orca/host'
import { assert, test } from 'orca/testing'
import {
  CliOrcaSessionClient,
  parseOrcaSessionIdHint,
  type CliCommandResult,
  type OrcaChatCheckResult,
  type OrcaSendToChatResult,
  type OrcaSessionClient
} from './bot/orca-session-client'
import type { BotDispatchPayload } from './bot/webhook-dispatcher'
import { BridgeEngine, type BotEngineConfig } from './bridge-engine'
import type { LarkIncomingMessage } from './lark/types'
import { MockLarkTransport } from './mock-transport'
import { BridgeStore } from './store'
import { DEFAULT_FEISHU_BOT_ID, type BridgeSettings } from './types'

const OWNER = 'ou_owner_session'
const OWNER_DM = 'oc_dm_session'
const GROUP = 'oc_grp_session'
const BOT_MENTION = [{ key: '@_user_1', openId: 'ou_bot_demo', name: 'Tim' }]

function makeMsg(overrides: Partial<LarkIncomingMessage> = {}): LarkIncomingMessage {
  return {
    messageId: 'om_1',
    chatId: GROUP,
    chatType: 'group',
    senderOpenId: OWNER,
    senderType: 'user',
    messageType: 'text',
    rawContent: '{}',
    text: '@_user_1 hello',
    mentions: BOT_MENTION,
    createTimeMs: 1_795_800_000_000,
    ...overrides
  }
}

function makeHarness(options: {
  sessionClient?: OrcaSessionClient | null
  sessionReuseEnabled?: boolean
  groupReplyMode?: 'in-place' | 'owner-dm'
  allowNonOwner?: boolean
  sessionResolveDelaysMs?: number[]
  followUpPollDelaysMs?: number[]
} = {}) {
  const data = new Map<string, JsonValue>()
  const store = new BridgeStore({
    get: async (k) => structuredClone(data.get(k) ?? null),
    set: async (k, v) => {
      data.set(k, structuredClone(v))
    },
    delete: async (k) => {
      data.delete(k)
    }
  })
  const transport = new MockLarkTransport({ botOpenId: 'ou_bot_demo', botName: 'Tim' })
  const webhooks: BotDispatchPayload[] = []
  let now = 1_795_800_000_000

  const settings: BridgeSettings = {
    appId: 'cli_sess',
    domain: 'https://open.feishu.cn',
    targetBot: 'Tim',
    webhookUrl: 'https://hooks.example.test/tim',
    botRoutes: 'Coder=https://hooks.example.test/coder',
    allowedChatIds: GROUP,
    transportMode: 'direct',
    callbackPort: 0,
    requestTimeoutSec: 120,
    autoConnect: false,
    allowGroupPrefixWithoutMention: false,
    groupReplyMode: options.groupReplyMode ?? 'in-place'
  }

  const botConfig = (): BotEngineConfig => ({
    id: DEFAULT_FEISHU_BOT_ID,
    name: '主飞书助手',
    enabled: true,
    appId: settings.appId,
    domain: settings.domain,
    hasAppSecret: true,
    defaultRoute: { name: 'Tim', webhookUrl: settings.webhookUrl, isDefault: true },
    routes: [
      { name: 'Tim', webhookUrl: settings.webhookUrl, isDefault: true },
      { name: 'Coder', webhookUrl: 'https://hooks.example.test/coder', isDefault: false }
    ],
    extraRoutes: [{ id: 'rt_coder', name: 'Coder', webhookPreview: 'https://hooks.example.test/…' }],
    exemptGroups: [{ chatId: GROUP, name: 'Test Group', allowNonOwner: options.allowNonOwner ?? false, addedAt: 1 }],
    allowGroupPrefixWithoutMention: false,
    groupReplyMode: settings.groupReplyMode,
    ownerMode: 'isolated',
    transport,
    connection: transport.getStatus(),
    registration: { state: 'idle' }
  })

  const engine = new BridgeEngine({
    store,
    getSettings: () => settings,
    hasAppSecret: () => true,
    getTransport: () => transport,
    getDispatcher: () => ({
      dispatch: async (payload) => {
        webhooks.push(payload)
        return { accepted: true, statusCode: 200, attempts: 1 }
      }
    }),
    getConnectionSnapshot: () => transport.getStatus(),
    getBotConfig: () => botConfig(),
    listBotConfigs: () => [botConfig()],
    isSessionReuseEnabled: () => options.sessionReuseEnabled ?? true,
    getSessionClient: () => (options.sessionClient === undefined ? null : options.sessionClient),
    sessionResolveDelaysMs: options.sessionResolveDelaysMs ?? [5, 15],
    followUpPollDelaysMs: options.followUpPollDelaysMs ?? [0, 5, 10],
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => (now += 10)
  })

  return {
    store,
    transport,
    webhooks,
    engine,
    async init() {
      await store.saveOwnerState({ ownerOpenId: OWNER, ownerDmChatId: OWNER_DM, pairedAt: now - 1000 })
      await engine.initialize()
    }
  }
}

test('group thread round 1 -> async binds orcaChatId -> thread round 2 reuses Orca chat via sendToChat without Webhook', async () => {
  const resolvedChatId = 'bb415c81-46a8-4dc5-9e35-88dd66eafb8f'
  const sentToChat: Array<{ chatSessionId: string; text: string }> = []
  const checkedChats: string[] = []

  const sessionClient: OrcaSessionClient = {
    listLocalBots: async () => [{ name: 'Tim' }],
    resolveChatIdFromWebhookRun: async ({ requestId }) => (requestId ? resolvedChatId : null),
    checkOrReopenChat: async ({ chatSessionId }) => {
      checkedChats.push(chatSessionId)
      return { status: 'ready' }
    },
    sendToChat: async ({ chatSessionId, text }) => {
      sentToChat.push({ chatSessionId, text })
      return { ok: true, requestId: 'orca_req_1', delivery: 'admitted_submitted' }
    }
  }

  const h = makeHarness({ sessionClient })
  await h.init()

  // Round 1: top-level group @bot message -> creates Feishu thread and dispatches Webhook.
  const r1 = await h.engine.handleIncomingMessage(
    makeMsg({ messageId: 'om_g1', text: '@_user_1 /Coder 先看下 README' })
  )
  assert.equal(r1.reason, 'dispatched')
  assert.equal(h.webhooks.length, 1)
  assert.equal(h.webhooks[0].target_bot, 'Coder')
  const card1 = h.transport.cardReplies[0]
  assert.equal(card1.replyInThread, true)
  assert.ok(card1.threadId)

  // Wait briefly for async orcaChatId resolution.
  await new Promise((r) => setTimeout(r, 30))
  const bindingAfterR1 = h.store.getBinding(h.webhooks[0].conversation_key)
  assert.equal(bindingAfterR1?.orcaChatId, resolvedChatId)
  assert.ok(bindingAfterR1?.anchorKeys?.includes(`thread:${card1.threadId}`))
  assert.ok(bindingAfterR1?.anchorKeys?.includes(`msg:${card1.replyMessageId}`))

  // Round 2: user replies inside that Feishu thread WITHOUT specifying /Coder -> inherits Coder and reuses orcaChatId!
  const r2 = await h.engine.handleIncomingMessage(
    makeMsg({
      messageId: 'om_g2',
      rootId: 'om_g1',
      threadId: card1.threadId,
      parentId: card1.replyMessageId,
      text: '@_user_1 顺便检查一下测试'
    })
  )
  assert.equal(r2.reason, 'dispatched')
  assert.equal(h.webhooks.length, 1, 'round 2 must NOT dispatch a new Webhook')
  assert.equal(sentToChat.length, 1)
  assert.equal(sentToChat[0].chatSessionId, resolvedChatId)
  assert.match(sentToChat[0].text, /\[Feishu Thread Follow-up\]/)
  assert.match(sentToChat[0].text, new RegExp(r2.requestId!))
  assert.match(sentToChat[0].text, /顺便检查一下测试/)
  assert.deepEqual(checkedChats, [resolvedChatId])

  const rec2 = h.store.getRequest(r2.requestId!)
  assert.equal(rec2?.targetBot, 'Coder', 'thread follow-up inherits original targetBot')
  assert.equal(rec2?.sessionReused, true)
  assert.equal(rec2?.orcaChatId, resolvedChatId)
  assert.equal(rec2?.conversationKey, h.webhooks[0].conversation_key)
  assert.equal(h.engine.getSnapshot().recentRequests.find((r) => r.requestId === r2.requestId)?.sessionReused, true)
  h.engine.dispose()
})

test('DM quoted reply reuses orcaChatId in-thread, while a brand-new top-level DM starts a fresh Orca session', async () => {
  const chatIds = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222']
  let nextIdx = 0
  const sentToChat: Array<{ chatSessionId: string; text: string }> = []

  const sessionClient: OrcaSessionClient = {
    listLocalBots: async () => [],
    resolveChatIdFromWebhookRun: async () => chatIds[nextIdx++] ?? null,
    checkOrReopenChat: async () => ({ status: 'ready' }),
    sendToChat: async (p) => {
      sentToChat.push({ chatSessionId: p.chatSessionId, text: p.text })
      return { ok: true }
    }
  }

  const h = makeHarness({ sessionClient })
  await h.init()

  // Top-level DM 1
  const r1 = await h.engine.handleIncomingMessage(
    makeMsg({ messageId: 'om_dm1', chatId: OWNER_DM, chatType: 'p2p', text: '第一个话题', mentions: [] })
  )
  assert.equal(h.webhooks.length, 1)
  const dmCard1 = h.transport.cardReplies[0]
  assert.equal(dmCard1.replyInThread, false)
  await new Promise((r) => setTimeout(r, 25))

  // Quoted reply to DM 1 card -> hits same binding and reuses chat 1!
  const r2 = await h.engine.handleIncomingMessage(
    makeMsg({
      messageId: 'om_dm1_quote',
      chatId: OWNER_DM,
      chatType: 'p2p',
      rootId: 'om_dm1',
      parentId: dmCard1.replyMessageId,
      text: '追问第一个话题',
      mentions: []
    })
  )
  assert.equal(h.webhooks.length, 1)
  assert.equal(sentToChat.length, 1)
  assert.equal(sentToChat[0].chatSessionId, chatIds[0])
  assert.equal(h.store.getRequest(r2.requestId!)?.sessionReused, true)
  assert.equal(h.transport.cardReplies[1].replyInThread, true, 'quoted DM reply prefers in-thread reply')

  // Brand-new top-level DM (no root_id / parent_id / thread_id) -> must NOT reuse chat 1!
  const r3 = await h.engine.handleIncomingMessage(
    makeMsg({ messageId: 'om_dm2_top', chatId: OWNER_DM, chatType: 'p2p', text: '全新话题', mentions: [] })
  )
  assert.equal(h.webhooks.length, 2, 'new top-level DM dispatches fresh Webhook')
  assert.equal(sentToChat.length, 1)
  assert.equal(h.store.getRequest(r3.requestId!)?.sessionReused, undefined)
  assert.equal(h.webhooks[1].conversation_key, h.webhooks[0].conversation_key, 'DM conversation_key stays stable')
  h.engine.dispose()
})

test('closed or missing Orca chat clears stale orcaChatId, rebuilds via Webhook with notice, and binds new orcaChatId', async () => {
  let resolveCount = 0
  let checkResult: OrcaChatCheckResult = { status: 'closed_or_missing', reason: 'Tim has no open chat' }
  const sentToChat: string[] = []

  const sessionClient: OrcaSessionClient = {
    listLocalBots: async () => [],
    resolveChatIdFromWebhookRun: async () => {
      resolveCount++
      return resolveCount === 1
        ? 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
        : 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    },
    checkOrReopenChat: async () => checkResult,
    sendToChat: async ({ chatSessionId }) => {
      sentToChat.push(chatSessionId)
      return { ok: true }
    }
  }

  const h = makeHarness({ sessionClient })
  await h.init()

  await h.engine.handleIncomingMessage(makeMsg({ messageId: 'om_c1', text: '@_user_1 开始任务' }))
  const card1 = h.transport.cardReplies[0]
  await new Promise((r) => setTimeout(r, 25))
  assert.equal(h.store.getBinding(h.webhooks[0].conversation_key)?.orcaChatId, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')

  // Round 2: session is closed -> rebuild via Webhook with notice, then bind new chat id!
  await h.engine.handleIncomingMessage(
    makeMsg({ messageId: 'om_c2', rootId: 'om_c1', threadId: card1.threadId, text: '@_user_1 继续' })
  )
  assert.equal(h.webhooks.length, 2)
  assert.equal(sentToChat.length, 0)
  assert.match(h.webhooks[1].text, /原 Orca 会话已关闭或不可用/)
  await new Promise((r) => setTimeout(r, 25))
  assert.equal(h.store.getBinding(h.webhooks[0].conversation_key)?.orcaChatId, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb')

  // Round 3: rebuilt session is ready -> reuses new chat id!
  checkResult = { status: 'ready' }
  await h.engine.handleIncomingMessage(
    makeMsg({ messageId: 'om_c3', rootId: 'om_c1', threadId: card1.threadId, text: '@_user_1 第三轮' })
  )
  assert.equal(h.webhooks.length, 2)
  assert.deepEqual(sentToChat, ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'])
  h.engine.dispose()
})

test('concurrent rapid thread messages serialize dispatch and poll until orcaChatId resolves (zero duplicate sessions)', async () => {
  let runAppeared = false
  const resolvedId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
  const sentToChat: Array<{ chatSessionId: string; text: string }> = []

  const sessionClient: OrcaSessionClient = {
    listLocalBots: async () => [],
    resolveChatIdFromWebhookRun: async () => (runAppeared ? resolvedId : null),
    checkOrReopenChat: async () => ({ status: 'ready' }),
    sendToChat: async (p) => {
      sentToChat.push({ chatSessionId: p.chatSessionId, text: p.text })
      return { ok: true }
    }
  }

  // Slow async resolve so round 2 enters before background timer fires, testing followUpPollDelaysMs.
  const h = makeHarness({
    sessionClient,
    sessionResolveDelaysMs: [500, 1000],
    followUpPollDelaysMs: [0, 15, 30]
  })
  await h.init()

  const p1 = h.engine.handleIncomingMessage(makeMsg({ messageId: 'om_fast1', text: '@_user_1 第一句' }))
  await p1
  assert.equal(h.webhooks.length, 1)
  const card1 = h.transport.cardReplies[0]

  // Simulate run appearing 10ms later while round 2 is already polling.
  setTimeout(() => {
    runAppeared = true
  }, 10)

  const r2 = await h.engine.handleIncomingMessage(
    makeMsg({ messageId: 'om_fast2', rootId: 'om_fast1', threadId: card1.threadId, text: '@_user_1 第二句' })
  )
  assert.equal(r2.reason, 'dispatched')
  assert.equal(h.webhooks.length, 1, 'round 2 waited for orcaChatId and reused via sendToChat')
  assert.equal(sentToChat.length, 1)
  assert.equal(sentToChat[0].chatSessionId, resolvedId)
  h.engine.dispose()
})

test('CliOrcaSessionClient checks unmounted sessions via bot chats open (no --focus) and degrades cleanly when CLI is missing', async () => {
  const calls: string[][] = []
  const client = new CliOrcaSessionClient({
    cliCommand: '/fake/orca',
    runCommand: async (_bin, args): Promise<CliCommandResult> => {
      calls.push([...args])
      if (args[0] === 'webhooks' && args[1] === 'list') {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            result: { hooks: [{ hookId: 'wh_1', automationId: 'auto_1' }] }
          }),
          stderr: ''
        }
      }
      if (args[0] === 'automations' && args[1] === 'runs') {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            result: {
              runs: [
                {
                  id: 'run_1',
                  chatSessionId: '97561cec-0000-4000-8000-000000000001',
                  event: { subject: 'req_hook_test', text: 'body.request_id: "req_hook_test"' }
                }
              ]
            }
          }),
          stderr: ''
        }
      }
      if (args[0] === 'agent' && args[1] === 'show') {
        return { ok: true, code: 0, stdout: JSON.stringify({ ok: true, result: { places: [] } }), stderr: '' }
      }
      if (args[0] === 'bot' && args[1] === 'chats' && args[2] === 'open') {
        return { ok: true, code: 0, stdout: JSON.stringify({ ok: true, result: { opened: true } }), stderr: '' }
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({ ok: true, result: { status: 'accepted', receipt: { requestId: 'r1', delivery: 'admitted_submitted' } } }),
          stderr: ''
        }
      }
      return { ok: false, code: 1, stdout: '', stderr: 'unexpected' }
    }
  })

  const resolvedChatId = await client.resolveChatIdFromWebhookRun({
    targetBot: 'Tim',
    requestId: 'req_hook_test'
  })
  assert.equal(resolvedChatId, '97561cec-0000-4000-8000-000000000001')

  const check = await client.checkOrReopenChat({ targetBot: 'Tim', chatSessionId: '97561cec-0000-4000-8000-000000000001' })
  assert.equal(check.status, 'ready')
  assert.equal(calls.length, 4)
  assert.deepEqual(calls[3], ['bot', 'chats', 'open', '97561cec-0000-4000-8000-000000000001', '--bot', 'Tim', '--json'])
  assert.equal(calls[3].includes('--focus'), false, 'reopen must stay in background without --focus')

  const send: OrcaSendToChatResult = await client.sendToChat({
    chatSessionId: '97561cec-0000-4000-8000-000000000001',
    text: 'hello'
  })
  assert.equal(send.ok, true)

  // Missing binary degrades cleanly to Webhook without errors.
  const missingCli = new CliOrcaSessionClient({
    cliCommand: '/definitely/nonexistent/orca-bin',
    runCommand: async () => ({ ok: false, code: null, stdout: '', stderr: 'ENOENT', spawnErrorCode: 'ENOENT' })
  })
  const h = makeHarness({ sessionClient: missingCli })
  await h.init()
  const r1 = await h.engine.handleIncomingMessage(makeMsg({ messageId: 'om_nocli1', text: '@_user_1 hi' }))
  assert.equal(r1.reason, 'dispatched')
  await h.store.updateBinding(h.webhooks[0].conversation_key, (b) => ({
    ...b,
    orcaChatId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
  }))
  const r2 = await h.engine.handleIncomingMessage(
    makeMsg({ messageId: 'om_nocli2', rootId: 'om_nocli1', text: '@_user_1 follow up' })
  )
  assert.equal(r2.reason, 'dispatched')
  assert.equal(h.webhooks.length, 2, 'missing CLI degrades smoothly to Webhook')
  h.engine.dispose()
})

test('callback x-orca-session-id hint binds orcaChatId immediately, and exempt group member never leaks to owner-dm', async () => {
  assert.equal(parseOrcaSessionIdHint('orca_session_id:BB415C81-46A8-4DC5-9E35-88DD66EAFB8F'), 'bb415c81-46a8-4dc5-9e35-88dd66eafb8f')
  assert.equal(parseOrcaSessionIdHint('not-a-uuid'), null)

  const sentToChat: string[] = []
  const sessionClient: OrcaSessionClient = {
    listLocalBots: async () => [],
    resolveChatIdFromWebhookRun: async () => null, // CLI lookup unavailable/not found
    checkOrReopenChat: async () => ({ status: 'ready' }),
    sendToChat: async ({ chatSessionId }) => {
      sentToChat.push(chatSessionId)
      return { ok: true }
    }
  }

  const h = makeHarness({
    sessionClient,
    groupReplyMode: 'owner-dm',
    allowNonOwner: true
  })
  await h.init()

  // Non-owner member triggers in exempt group even when groupReplyMode is owner-dm.
  const r1 = await h.engine.handleIncomingMessage(
    makeMsg({ messageId: 'om_mem1', senderOpenId: 'ou_colleague', text: '@_user_1 帮我查 API' })
  )
  assert.equal(r1.reason, 'dispatched')
  assert.equal(h.transport.sentCards.length, 0, 'member request MUST NOT go to owner-dm')
  assert.equal(h.transport.cardReplies.length, 1, 'member request replies in group thread')
  assert.equal(h.webhooks[0].sender_role, 'member')
  assert.equal(h.webhooks[0].sender_name, 'Group Member')
  assert.match(h.webhooks[0].text, /非 Owner 成员/)

  // Bot completes with x-orca-session-id hint -> fast-path binds orcaChatId!
  const hintUuid = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
  const done = await h.engine.handleBotComplete({
    requestId: r1.requestId!,
    answer: 'API 文档在这里',
    orcaSessionIdHint: `orca_session_id:${hintUuid}`
  })
  assert.equal(done.ok, true)
  assert.equal(h.store.getBinding(h.webhooks[0].conversation_key)?.orcaChatId, hintUuid)

  // Follow-up in same thread reuses hinted session immediately!
  const card1 = h.transport.cardReplies[0]
  await h.engine.handleIncomingMessage(
    makeMsg({
      messageId: 'om_mem2',
      senderOpenId: 'ou_colleague',
      rootId: 'om_mem1',
      threadId: card1.threadId,
      text: '@_user_1 谢谢，再给个示例'
    })
  )
  assert.deepEqual(sentToChat, [hintUuid])
  assert.equal(h.transport.sentCards.length, 0)
  h.engine.dispose()
})

test('exempt-group non-@ thread continuation reuses Orca session, supports extraRoutes inheritance & switching, and records all 4 outbound anchor paths', async () => {
  const sentToChat: Array<{ chatSessionId: string; text: string }> = []
  let resolvedUuid = '11111111-1111-4111-8111-111111111111'
  const sessionClient: OrcaSessionClient = {
    listLocalBots: async () => [],
    resolveChatIdFromWebhookRun: async () => resolvedUuid,
    checkOrReopenChat: async () => ({ status: 'ready' }),
    sendToChat: async ({ chatSessionId, text }) => {
      sentToChat.push({ chatSessionId, text })
      return { ok: true }
    }
  }

  const h = makeHarness({ sessionClient })
  await h.init()

  // Turn 1: @Tim /Coder starts a group thread.
  const r1 = await h.engine.handleIncomingMessage(
    makeMsg({ messageId: 'om_route_1', text: '@_user_1 /Coder 帮我写测试', mentions: BOT_MENTION })
  )
  assert.equal(r1.reason, 'dispatched')
  assert.equal(h.webhooks[0].target_bot, 'Coder')
  const cardCoder1 = h.transport.cardReplies[0]
  const convCoder = h.webhooks[0].conversation_key
  assert.ok(h.store.getBinding(convCoder)?.botMessageIds?.includes(cardCoder1.replyMessageId), 'initial progress card recorded in botMessageIds')

  // Complete turn 1 with session hint.
  await h.engine.handleBotComplete({
    requestId: r1.requestId!,
    answer: 'Coder 初版完成',
    orcaSessionIdHint: `orca_session_id:${resolvedUuid}`
  })

  // Turn 2: non-@ thread continuation -> inherits Coder and reuses Coder Orca session!
  const r2 = await h.engine.handleIncomingMessage(
    makeMsg({
      messageId: 'om_route_2',
      rootId: 'om_route_1',
      parentId: 'om_route_1',
      threadId: cardCoder1.threadId,
      text: '再补一个边界用例',
      mentions: []
    })
  )
  assert.equal(r2.reason, 'dispatched')
  assert.equal(sentToChat.length, 1)
  assert.equal(sentToChat[0].chatSessionId, resolvedUuid)
  assert.match(sentToChat[0].text, /再补一个边界用例/)

  // Turn 3: non-@ thread reply with `/Tim` switches route to Tim!
  resolvedUuid = '22222222-2222-4222-8222-222222222222'
  const r3 = await h.engine.handleIncomingMessage(
    makeMsg({
      messageId: 'om_route_3',
      rootId: 'om_route_1',
      parentId: 'om_route_1',
      threadId: cardCoder1.threadId,
      text: '/Tim 总结一下刚才的改动',
      mentions: []
    })
  )
  assert.equal(r3.reason, 'dispatched')
  assert.equal(h.webhooks.at(-1)?.target_bot, 'Tim')
  const convTim = h.webhooks.at(-1)!.conversation_key

  // Turn 4: click-reply directly to Coder's older card (`parentId === cardCoder1.replyMessageId`) -> switches back to Coder via Tier 1!
  const r4 = await h.engine.handleIncomingMessage(
    makeMsg({
      messageId: 'om_route_4',
      rootId: 'om_route_1',
      parentId: cardCoder1.replyMessageId,
      threadId: cardCoder1.threadId,
      text: '再跑一遍测试',
      mentions: []
    })
  )
  assert.equal(r4.reason, 'dispatched')
  assert.equal(sentToChat.length, 2)
  assert.equal(sentToChat[1].chatSessionId, '11111111-1111-4111-8111-111111111111')

  // Verify outbound path #2 (terminal fallback new card when patchCard fails):
  const r3ProgressId = h.store.getRequest(r3.requestId!)?.progressMessageId
  assert.ok(r3ProgressId)
  h.transport.failPatchForMessageIds.add(r3ProgressId)
  await h.engine.handleBotComplete({ requestId: r3.requestId!, answer: 'Tim 终端回退新卡' })
  const fallbackCard = h.transport.cardReplies.at(-1)!
  assert.ok(h.store.getBinding(convTim)?.botMessageIds?.includes(fallbackCard.replyMessageId), 'terminal fallback card recorded in botMessageIds')

  // Verify outbound path #3 (late timeout result new message):
  const rLate = await h.engine.handleIncomingMessage(
    makeMsg({ messageId: 'om_late_1', text: '@_user_1 慢任务', mentions: BOT_MENTION })
  )
  const convLate = h.webhooks.at(-1)!.conversation_key
  await h.engine.handleTimeout(rLate.requestId!)
  await h.engine.handleBotComplete({ requestId: rLate.requestId!, answer: '迟到结果' })
  const lateCard = h.transport.cardReplies.at(-1)!
  assert.ok(h.store.getBinding(convLate)?.botMessageIds?.includes(lateCard.replyMessageId), 'late result card recorded in botMessageIds')
  // Replying without @ to the late card hits the same conversation!
  const rLateReply = await h.engine.handleIncomingMessage(
    makeMsg({
      messageId: 'om_late_2',
      rootId: 'om_late_1',
      parentId: lateCard.replyMessageId,
      text: '收到，继续下一步',
      mentions: []
    })
  )
  assert.equal(rLateReply.reason, 'dispatched')

  // Verify outbound path #4 (lark_bridge_notify including top-level sendCard fallback):
  const timBindingBeforeNotify = h.store.getBinding(convTim)!
  h.transport.failReplyForMessageIds.add(timBindingBeforeNotify.rootMessageId ?? timBindingBeforeNotify.lastMessageId)
  const notifyRes = await h.engine.handleBotNotify({ conversationKey: convTim, text: '主动通知卡' })
  assert.equal(notifyRes.ok, true)
  const topNotifyCard = h.transport.sentCards.at(-1)!
  assert.ok(h.store.getBinding(convTim)?.botMessageIds?.includes(topNotifyCard.messageId), 'notify top-level sendCard recorded in botMessageIds')
  // Replying directly to top-level notify card (`parentId === rootId === topNotifyCard.messageId`) matches via Tier 1!
  const rNotifyReply = await h.engine.handleIncomingMessage(
    makeMsg({
      messageId: 'om_notify_reply',
      rootId: topNotifyCard.messageId,
      parentId: topNotifyCard.messageId,
      text: '这个通知我看完了',
      mentions: []
    })
  )
  assert.equal(rNotifyReply.reason, 'dispatched')
  assert.equal(h.store.getRequest(rNotifyReply.requestId!)?.conversationKey, convTim)

  // Non-exempt group / pure human thread / top-level non-@ leave zero dedupe records.
  const dedupeBefore = h.store.dedupeCount()
  assert.equal((await h.engine.handleIncomingMessage(makeMsg({ messageId: 'om_ign_1', text: '顶层闲聊', mentions: [] }))).handled, false)
  assert.equal((await h.engine.handleIncomingMessage(makeMsg({ messageId: 'om_ign_2', chatId: 'oc_other_grp', text: '@_user_1 hi', mentions: BOT_MENTION }))).handled, false)
  assert.equal((await h.engine.handleIncomingMessage(makeMsg({ messageId: 'om_ign_3', rootId: 'om_human', threadId: 'omt_human', text: '纯人类话题', mentions: [] }))).handled, false)
  assert.equal(h.store.dedupeCount(), dedupeBefore)

  h.engine.dispose()
})

test('non-owner non-@ thread auto-reply works when allowNonOwner=true and stays strictly out of owner-dm', async () => {
  const h = makeHarness({ groupReplyMode: 'owner-dm', allowNonOwner: true })
  await h.init()

  const r1 = await h.engine.handleIncomingMessage(
    makeMsg({ messageId: 'om_m1', senderOpenId: 'ou_member_x', text: '@_user_1 帮我查下报错', mentions: BOT_MENTION })
  )
  assert.equal(r1.reason, 'dispatched')
  const card1 = h.transport.cardReplies[0]
  assert.equal(h.transport.sentCards.length, 0)

  // Turn 2: non-owner continues thread without @bot.
  const r2 = await h.engine.handleIncomingMessage(
    makeMsg({
      messageId: 'om_m2',
      senderOpenId: 'ou_member_x',
      rootId: 'om_m1',
      parentId: 'om_m1',
      threadId: card1.threadId,
      text: '顺便看下第二行',
      mentions: []
    })
  )
  assert.equal(r2.reason, 'dispatched')
  assert.equal(h.webhooks.at(-1)?.sender_role, 'member')
  assert.equal(h.transport.sentCards.length, 0, 'member non-@ continuation must never leak to owner-dm')
  h.engine.dispose()
})
