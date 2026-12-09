import { mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import { executeOpenApiMcpTool, type FeishuMcpToolsProvider, type OutboundTakeoverBindingInput } from './bot/mcp-tools'
import type { OrcaSessionClient } from './bot/orca-session-client'
import type { BotDispatchPayload, BotDispatcher } from './bot/webhook-dispatcher'
import { buildFollowUpPrompt } from './bridge-engine'
import { FeishuOpenApiClient } from './lark/openapi-client'
import type { LarkIncomingMessage } from './lark/types'
import { MockLarkTransport } from './mock-transport'
import { DEFAULT_FEISHU_BOT_ID } from './types'
import * as main from './worker'
import { getActiveBridgeController, SECRET_APP_SECRET, setWorkerTestOverrides } from './worker'

function msg(overrides: Partial<LarkIncomingMessage> = {}): LarkIncomingMessage {
  return {
    messageId: `om_${Math.random().toString(36).slice(2, 10)}`,
    chatId: 'oc_exempt_grp',
    chatType: 'group',
    senderOpenId: 'ou_owner',
    senderType: 'user',
    messageType: 'text',
    rawContent: '{}',
    text: 'hello',
    mentions: [],
    createTimeMs: 1_796_000_000_000,
    ...overrides
  }
}

afterEach(async () => {
  await main.deactivate()
  setWorkerTestOverrides(null)
})

test('lark_bridge_takeover & lark_message_send(bind_current_chat): parameter validation, aliases, auth-before-send, and return fields', async () => {
  const apiCalls: Array<{ url: string; body?: Record<string, unknown> }> = []
  let seq = 0
  let sendResponseOverride: Record<string, unknown> | null = null

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    if (url.endsWith('/open-apis/auth/v3/tenant_access_token/internal')) {
      return new Response(JSON.stringify({ code: 0, tenant_access_token: 't-takeover', expire: 7200 }))
    }
    const body = typeof init?.body === 'string' && init.body ? (JSON.parse(init.body) as Record<string, unknown>) : undefined
    apiCalls.push({ url, body })
    seq++
    const data = sendResponseOverride ?? { message_id: `om_out_${seq}` }
    sendResponseOverride = null
    return new Response(JSON.stringify({ code: 0, data }))
  }) as typeof fetch

  const client = new FeishuOpenApiClient({
    botId: 'default',
    appId: 'cli_takeover',
    appSecret: 'sec_takeover',
    domain: 'https://open.feishu.cn',
    fetchImpl
  })

  let authAllowed = true
  const registered: OutboundTakeoverBindingInput[] = []
  const exemptSet = new Set(['oc_exempt_1'])

  const provider: FeishuMcpToolsProvider = {
    listBots: () => [
      {
        descriptor: {
          bot_id: 'default',
          name: '主飞书助手',
          app_id: 'cli_takeover',
          domain: 'https://open.feishu.cn',
          enabled: true,
          configured: true,
          connection_state: 'connected',
          default_target_bot: 'Tim'
        },
        client,
        exemptGroups: [{ chatId: 'oc_exempt_1', name: '豁免群', allowNonOwner: false, addedAt: 1 }]
      }
    ],
    resolveBotIdByConversationKey: () => undefined,
    authorizeManagementAction: async () =>
      authAllowed ? { allowed: true } : { allowed: false, reason: 'member_session', message: 'member forbidden' },
    registerOutboundTakeoverBinding: async (input) => {
      registered.push(input)
      return {
        conversationKey: `conv_takeover_${registered.length}`,
        targetBot: input.targetBot ?? 'Tim',
        chatId: input.chatId,
        rootMessageId: input.rootId ?? input.messageId,
        ...(input.threadId ? { threadId: input.threadId } : {}),
        isExemptGroup: exemptSet.has(input.chatId)
      }
    }
  }

  const explicitUuid = '11111111-2222-4333-8444-555555555555'
  const headerUuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'

  // 1. Missing orca_chat_id and missing header -> rejected with invalid_argument BEFORE any Feishu HTTP call!
  const missingSession = await executeOpenApiMcpTool(
    'lark_bridge_takeover',
    { receive_id: 'oc_exempt_1', content: '接管摘要' },
    provider
  )
  assert.equal(missingSession.ok, false)
  assert.equal(missingSession.code, 'invalid_argument')
  assert.equal(apiCalls.length, 0)

  // 2. Invalid explicit orca_chat_id -> rejected with invalid_argument even if header is valid!
  const invalidExplicit = await executeOpenApiMcpTool(
    'lark_bridge_takeover',
    { receive_id: 'oc_exempt_1', content: '接管摘要', orca_chat_id: 'not-a-uuid' },
    provider,
    { orcaSessionIdHint: `orca_session_id:${headerUuid}` }
  )
  assert.equal(invalidExplicit.ok, false)
  assert.equal(invalidExplicit.code, 'invalid_argument')
  assert.equal(apiCalls.length, 0)

  // 3. Missing both receive_id and chat_id -> invalid_argument BEFORE sending!
  const missingTarget = await executeOpenApiMcpTool(
    'lark_bridge_takeover',
    { content: '接管摘要', orca_chat_id: explicitUuid },
    provider
  )
  assert.equal(missingTarget.ok, false)
  assert.equal(missingTarget.code, 'invalid_argument')
  assert.equal(apiCalls.length, 0)

  // 4. Invalid msg_type / chat_type -> invalid_argument BEFORE sending!
  const badMsgType = await executeOpenApiMcpTool(
    'lark_bridge_takeover',
    { receive_id: 'oc_exempt_1', content: 'hi', msg_type: 'audio', orca_chat_id: explicitUuid },
    provider
  )
  assert.equal(badMsgType.ok, false)
  assert.equal(badMsgType.code, 'invalid_argument')
  const badChatType = await executeOpenApiMcpTool(
    'lark_bridge_takeover',
    { receive_id: 'oc_exempt_1', content: 'hi', chat_type: 'channel', orca_chat_id: explicitUuid },
    provider
  )
  assert.equal(badChatType.ok, false)
  assert.equal(badChatType.code, 'invalid_argument')
  assert.equal(apiCalls.length, 0)

  // 5. Explicit orca_chat_id + default markdown card + fallback chat_id from receive_id + is_exempt_group=true.
  const res1 = await executeOpenApiMcpTool(
    'lark_bridge_takeover',
    {
      receive_id: 'oc_exempt_1',
      chat_id: 'oc_ignored_alias',
      content: '**已接管会话**',
      orca_chat_id: `orca_session_id:${explicitUuid.toUpperCase()}`
    },
    provider
  )
  assert.equal(res1.ok, true)
  assert.equal(res1.bot_id, 'default')
  assert.equal(res1.conversation_key, 'conv_takeover_1')
  assert.equal(res1.orca_chat_id, explicitUuid)
  assert.equal(res1.target_bot, 'Tim')
  assert.equal(res1.chat_id, 'oc_exempt_1')
  assert.equal(res1.message_id, 'om_out_1')
  assert.equal(res1.root_id, 'om_out_1')
  assert.equal(res1.is_exempt_group, true)
  assert.equal(apiCalls[0].body?.receive_id, 'oc_exempt_1', 'receive_id takes precedence over chat_id alias')
  assert.equal(apiCalls[0].body?.msg_type, 'interactive', 'default msg_type=markdown wraps as JSON 2.0 interactive card')
  assert.equal(registered[0].chatType, 'group')
  assert.equal(registered[0].orcaChatId, explicitUuid)

  // 6. chat_id alias + x-orca-session-id header auto-resolution + non-exempt group -> is_exempt_group=false.
  const res2 = await executeOpenApiMcpTool(
    'lark_bridge_takeover',
    {
      chat_id: 'oc_other_group',
      content: '纯文本接管',
      msg_type: 'text',
      target_bot: 'Coder'
    },
    provider,
    { orcaSessionIdHint: `orca_session_id:${headerUuid}` }
  )
  assert.equal(res2.ok, true)
  assert.equal(res2.orca_chat_id, headerUuid)
  assert.equal(res2.chat_id, 'oc_other_group')
  assert.equal(res2.target_bot, 'Coder')
  assert.equal(res2.is_exempt_group, false)
  assert.equal(apiCalls[1].body?.msg_type, 'text')
  assert.equal(registered[1].chatId, 'oc_other_group')
  assert.equal(registered[1].orcaChatId, headerUuid)
  assert.equal(registered[1].targetBot, 'Coder')

  // 7. DM takeover via receive_id_type="open_id" -> default chat_type="p2p" and uses Feishu response data.chat_id.
  sendResponseOverride = { message_id: 'om_dm_1', chat_id: 'oc_p2p_from_feishu' }
  const resDm = await executeOpenApiMcpTool(
    'lark_bridge_takeover',
    {
      receive_id: 'ou_owner_dm',
      receive_id_type: 'open_id',
      content: '私聊接管'
    },
    provider,
    { orcaSessionIdHint: headerUuid }
  )
  assert.equal(resDm.ok, true)
  assert.equal(resDm.chat_id, 'oc_p2p_from_feishu')
  assert.equal(registered[2].chatType, 'p2p')
  assert.equal(registered[2].chatId, 'oc_p2p_from_feishu')

  // 8. lark_message_send({ bind_current_chat: true }): binds atomically and returns extended fields.
  const sendBound = await executeOpenApiMcpTool(
    'lark_message_send',
    {
      receive_id: 'oc_exempt_1',
      msg_type: 'markdown',
      content: '进度同步并绑定会话',
      bind_current_chat: true
    },
    provider,
    { orcaSessionIdHint: `orca_session_id:${headerUuid}` }
  )
  assert.equal(sendBound.ok, true)
  assert.equal(sendBound.bot_id, 'default')
  assert.equal(sendBound.bound, true)
  assert.equal(sendBound.conversation_key, 'conv_takeover_4')
  assert.equal(sendBound.orca_chat_id, headerUuid)
  assert.equal(sendBound.target_bot, 'Tim')
  assert.equal(sendBound.is_exempt_group, true)
  assert.ok(sendBound.data)
  assert.equal(registered.length, 4)

  // 9. lark_message_send({ bind_current_chat: true }) missing orca_chat_id -> invalid_argument BEFORE sending!
  const callsBeforeMissing = apiCalls.length
  const sendBoundMissing = await executeOpenApiMcpTool(
    'lark_message_send',
    { receive_id: 'oc_exempt_1', content: 'hi', bind_current_chat: true },
    provider
  )
  assert.equal(sendBoundMissing.ok, false)
  assert.equal(sendBoundMissing.code, 'invalid_argument')
  assert.equal(apiCalls.length, callsBeforeMissing)

  // 10. lark_message_send WITHOUT bind_current_chat (or false): unchanged behavior, no binding written, even if authAllowed=false!
  authAllowed = false
  const regBeforePlain = registered.length
  const plainSend = await executeOpenApiMcpTool(
    'lark_message_send',
    { receive_id: 'oc_exempt_1', content: '普通消息' },
    provider
  )
  assert.equal(plainSend.ok, true)
  assert.equal(plainSend.bound, undefined)
  assert.equal(plainSend.conversation_key, undefined)
  assert.equal(registered.length, regBeforePlain)

  // 11. Non-owner session calling lark_bridge_takeover or lark_message_send({ bind_current_chat: true }) -> forbidden BEFORE sending!
  const callsBeforeForbidden = apiCalls.length
  const forbiddenTakeover = await executeOpenApiMcpTool(
    'lark_bridge_takeover',
    { receive_id: 'oc_exempt_1', content: '劫持尝试', orca_chat_id: explicitUuid },
    provider
  )
  assert.equal(forbiddenTakeover.ok, false)
  assert.equal(forbiddenTakeover.code, 'forbidden')

  const forbiddenSendBind = await executeOpenApiMcpTool(
    'lark_message_send',
    { receive_id: 'oc_exempt_1', content: '劫持尝试', bind_current_chat: true, orca_chat_id: explicitUuid },
    provider
  )
  assert.equal(forbiddenSendBind.ok, false)
  assert.equal(forbiddenSendBind.code, 'forbidden')
  assert.equal(apiCalls.length, callsBeforeForbidden, 'forbidden calls must never send Feishu messages')
})

test('end-to-end takeover via /mcp -> exempt-group non-@ thread reply reuses orcaChatId (no webhook, NO_REPLY hint), lark_file_send writes back anchors, and non-owner is blocked', async () => {
  const workDir = join(tmpdir(), `orca-lark-takeover-e2e-${process.pid}-${Date.now()}`)
  await mkdir(workDir, { recursive: true })
  const reportFile = join(workDir, 'takeover-report.md')
  await writeFile(reportFile, '# Takeover Summary\nAll checks green.\n', 'utf8')

  const transports = new Map<string, MockLarkTransport>()
  const webhooks: BotDispatchPayload[] = []
  const sentToChat: Array<{ chatSessionId: string; text: string }> = []
  const feishuApiCalls: Array<{ method: string; url: string; body?: Record<string, unknown> }> = []
  let msgSeq = 0

  const dispatcher: BotDispatcher = {
    async dispatch(payload) {
      webhooks.push(payload)
      return { accepted: true, statusCode: 200, attempts: 1 }
    }
  }

  const sessionClient: OrcaSessionClient = {
    listLocalBots: async () => [{ name: 'Tim' }, { name: 'Susan' }],
    resolveChatIdFromWebhookRun: async () => null,
    checkOrReopenChat: async () => ({ status: 'ready' }),
    sendToChat: async ({ chatSessionId, text }) => {
      sentToChat.push({ chatSessionId, text })
      return { ok: true, requestId: 'orca_send_1', delivery: 'admitted_submitted' }
    }
  }

  setWorkerTestOverrides({
    createTransportForBot: async (profile) => {
      const botOpenId = profile.id === DEFAULT_FEISHU_BOT_ID ? 'ou_bot_tim' : 'ou_bot_susan'
      const t = new MockLarkTransport({ botOpenId, botName: profile.name })
      transports.set(profile.id, t)
      return t
    },
    createDispatcher: () => dispatcher,
    sessionClient,
    runtimeFilePath: null,
    startCallbackServer: true,
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      if (url.endsWith('/open-apis/auth/v3/tenant_access_token/internal')) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: 't-e2e', expire: 7200 }))
      }
      if (method === 'POST' && url.endsWith('/open-apis/im/v1/files')) {
        feishuApiCalls.push({ method, url })
        return new Response(JSON.stringify({ code: 0, data: { file_key: 'fk_takeover_1' } }))
      }
      const body =
        typeof init?.body === 'string' && init.body ? (JSON.parse(init.body) as Record<string, unknown>) : undefined
      feishuApiCalls.push({ method, url, body })
      msgSeq++
      if (method === 'POST' && url.includes('/reply')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              message_id: `om_file_reply_${msgSeq}`,
              root_id: 'om_takeover_2',
              thread_id: 'omt_file_thread_2'
            }
          })
        )
      }
      // Top-level takeover message in Feishu group: NO thread_id and NO root_id yet!
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            message_id: `om_takeover_${msgSeq}`,
            chat_id: 'oc_exempt_grp'
          }
        })
      )
    }) as typeof fetch
  })

  try {
    const host = mockHost({
      settings: {
        appId: 'cli_tim',
        domain: 'https://open.feishu.cn',
        targetBot: 'Tim',
        webhookUrl: 'https://hooks.example.test/tim',
        allowedChatIds: 'oc_exempt_grp',
        autoConnect: true
      },
      secrets: { [SECRET_APP_SECRET]: 'sec_tim' }
    })
    const worker = await mountWorker(main, { host })

    // Add a second Feishu bot in the same exempt group to verify multi-bot arbitration picks the takeover bot!
    const createdB = await worker.request('bridge.createBot', {
      name: 'Susan 助手',
      defaultTargetBot: 'Susan'
    })
    const botBId = createdB.botId
    await worker.request('bridge.updateBot', { botId: botBId, patch: { appId: 'cli_susan' } })
    await worker.request('bridge.saveBotSecret', { botId: botBId, appSecret: 'sec_susan' })
    await worker.request('bridge.saveBotWebhook', { botId: botBId, webhookUrl: 'https://hooks.example.test/susan' })
    await worker.request('bridge.upsertExemptGroup', {
      botId: DEFAULT_FEISHU_BOT_ID,
      chatId: 'oc_exempt_grp',
      name: '跨渠道接管群',
      allowNonOwner: true
    })
    await worker.request('bridge.upsertExemptGroup', {
      botId: botBId,
      chatId: 'oc_exempt_grp',
      name: '跨渠道接管群',
      allowNonOwner: true
    })

    const ctrl = getActiveBridgeController()!
    await ctrl.waitForReconnect()
    const cbServer = ctrl.getCallbackServer()!
    assert.ok(cbServer && cbServer.getCallbackUrl())

    // Pair Owner on Bot A (Tim).
    const { code } = await worker.request('bridge.generatePairingCode', { botId: DEFAULT_FEISHU_BOT_ID })
    await transports.get(DEFAULT_FEISHU_BOT_ID)!.simulateIncoming(
      msg({ messageId: 'om_pair', chatId: 'oc_dm_owner', chatType: 'p2p', senderOpenId: 'ou_owner', text: `/pair ${code}` })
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

    // --- Flow 1: lark_bridge_takeover (Slack -> Feishu) + real Feishu non-@ topic reply ---
    const slackOrcaSessionUuid = '77777777-8888-4999-8aaa-bbbbbbbbbbbb'
    const slackSessionHeader = `orca_session_id:${slackOrcaSessionUuid}`
    const takeover1 = await callMcp(
      'lark_bridge_takeover',
      {
        bot_id: DEFAULT_FEISHU_BOT_ID,
        receive_id: 'oc_exempt_grp',
        content: '已从 Slack 接管此 Orca 会话，可直接在此回复继续讨论。'
      },
      slackSessionHeader
    )
    assert.equal(takeover1.ok, true)
    assert.equal(takeover1.bot_id, DEFAULT_FEISHU_BOT_ID)
    assert.equal(takeover1.orca_chat_id, slackOrcaSessionUuid)
    assert.equal(takeover1.chat_id, 'oc_exempt_grp')
    assert.equal(takeover1.message_id, 'om_takeover_1')
    assert.equal(takeover1.root_id, 'om_takeover_1')
    assert.equal(takeover1.is_exempt_group, true)
    const convKey1 = String(takeover1.conversation_key)

    const binding1 = ctrl.store.getBinding(convKey1)
    assert.ok(binding1)
    assert.equal(binding1.orcaChatId, slackOrcaSessionUuid)
    assert.equal(binding1.rootMessageId, 'om_takeover_1')
    assert.equal(binding1.lastMessageId, 'om_takeover_1')
    assert.equal(binding1.lastSenderRole, 'owner')
    assert.ok(binding1.anchorKeys?.includes('msg:om_takeover_1'))
    assert.ok(binding1.anchorKeys?.includes('root:om_takeover_1'))
    assert.deepEqual(binding1.botMessageIds, ['om_takeover_1'])

    // Real Feishu payload: Owner replies to top-level takeover message WITHOUT @Bot!
    // Feishu creates a brand-new thread_id (`omt_first_reply_1`) with root_id === parent_id === takeoverMessageId.
    const replyEvent = msg({
      messageId: 'om_owner_reply_1',
      chatId: 'oc_exempt_grp',
      chatType: 'group',
      senderOpenId: 'ou_owner',
      parentId: 'om_takeover_1',
      rootId: 'om_takeover_1',
      threadId: 'omt_first_reply_1',
      mentions: [],
      text: '好的，接下来在飞书里继续推进发布'
    })
    // Deliver to BOTH Bot A and Bot B concurrently: Bot A must win arbitration and Bot B must stay silent!
    await Promise.all([
      transports.get(DEFAULT_FEISHU_BOT_ID)!.simulateIncoming(replyEvent),
      transports.get(botBId)!.simulateIncoming(replyEvent)
    ])

    assert.equal(webhooks.length, 0, 'takeover follow-up MUST reuse orcaChatId via orca agent send and NEVER trigger a new Webhook')
    assert.equal(sentToChat.length, 1)
    assert.equal(sentToChat[0].chatSessionId, slackOrcaSessionUuid)
    assert.match(sentToChat[0].text, /\[Feishu Thread Follow-up\]/)
    assert.match(sentToChat[0].text, /好的，接下来在飞书里继续推进发布/)
    assert.match(
      sentToChat[0].text,
      /若当前 Orca 会话原绑定于 Slack 等其他渠道（已被飞书接管），调用 lark_bridge_complete \/ lark_bridge_fail 完成飞书回传后，最终输出请仅回复 NO_REPLY，避免向原渠道重复发送。/
    )

    // Verify new thread_id was merged back into the SAME takeover binding!
    const binding1AfterReply = ctrl.store.getBinding(convKey1)
    assert.equal(binding1AfterReply?.threadId, 'omt_first_reply_1')
    assert.ok(binding1AfterReply?.anchorKeys?.includes('thread:omt_first_reply_1'))
    assert.equal(binding1AfterReply?.orcaChatId, slackOrcaSessionUuid)

    // --- Flow 2: Takeover + immediate lark_file_send(conversation_key) -> reply_in_thread & anchor writeback ---
    const fileSessionUuid = '88888888-9999-4aaa-8bbb-cccccccccccc'
    const takeover2 = await callMcp(
      'lark_bridge_takeover',
      {
        bot_id: DEFAULT_FEISHU_BOT_ID,
        chat_id: 'oc_exempt_grp',
        content: '即将发送完整排查报告附件',
        target_bot: 'CustomTakeoverBot',
        orca_chat_id: fileSessionUuid
      },
      `orca_session_id:${fileSessionUuid}`
    )
    assert.equal(takeover2.ok, true)
    assert.equal(takeover2.message_id, 'om_takeover_2')
    const convKey2 = String(takeover2.conversation_key)

    const fileRes = await callMcp(
      'lark_file_send',
      {
        conversation_key: convKey2,
        file_path: reportFile
      },
      `orca_session_id:${fileSessionUuid}`
    )
    assert.equal(fileRes.ok, true)
    assert.equal(fileRes.message_id, 'om_file_reply_3')

    const replyApiCall = feishuApiCalls.find((c) => c.url.includes('/open-apis/im/v1/messages/om_takeover_2/reply'))
    assert.ok(replyApiCall, 'lark_file_send must reply to takeover message_id')
    assert.equal(replyApiCall.body?.reply_in_thread, true)
    assert.equal(replyApiCall.body?.msg_type, 'file')

    const binding2AfterFile = ctrl.store.getBinding(convKey2)
    assert.equal(binding2AfterFile?.threadId, 'omt_file_thread_2')
    assert.ok(binding2AfterFile?.anchorKeys?.includes('thread:omt_file_thread_2'))
    assert.ok(binding2AfterFile?.anchorKeys?.includes('msg:om_file_reply_3'))
    assert.ok(binding2AfterFile?.botMessageIds?.includes('om_takeover_2'))
    assert.ok(binding2AfterFile?.botMessageIds?.includes('om_file_reply_3'))

    // Even with custom target_bot not listed in extraRoutes, replying to the file message routes back to fileSessionUuid!
    await transports.get(DEFAULT_FEISHU_BOT_ID)!.simulateIncoming(
      msg({
        messageId: 'om_owner_reply_to_file',
        chatId: 'oc_exempt_grp',
        chatType: 'group',
        senderOpenId: 'ou_owner',
        parentId: 'om_file_reply_3',
        rootId: 'om_takeover_2',
        threadId: 'omt_file_thread_2',
        mentions: [],
        text: '附件收到了，继续下一步'
      })
    )
    assert.equal(webhooks.length, 0)
    assert.equal(sentToChat.length, 2)
    assert.equal(sentToChat[1].chatSessionId, fileSessionUuid)

    // --- Flow 3: Non-Owner group member session calling lark_bridge_takeover & lark_message_send(bind_current_chat: true) -> BLOCKED! ---
    const memberSessionUuid = '99999999-aaaa-4bbb-8ccc-dddddddddddd'
    const memberSessionHeader = `orca_session_id:${memberSessionUuid}`
    await transports.get(DEFAULT_FEISHU_BOT_ID)!.simulateIncoming(
      msg({
        messageId: 'om_member_trigger',
        chatId: 'oc_exempt_grp',
        chatType: 'group',
        senderOpenId: 'ou_member_attacker',
        text: '@_user_1 帮我看下这个',
        mentions: [{ key: '@_user_1', openId: 'ou_bot_tim' }]
      })
    )
    const memberReq = webhooks.at(-1)!
    assert.equal(memberReq.sender_role, 'member')
    // Bind the member's session via a progress callback carrying their unforgeable x-orca-session-id header.
    await ctrl.engine.handleBotProgress({
      requestId: memberReq.request_id,
      text: 'processing',
      orcaSessionIdHint: memberSessionHeader
    })

    const apiCountBeforeAttack = feishuApiCalls.length
    const bindingsBeforeAttack = ctrl.store.listBindings().length

    const attackTakeover = await callMcp(
      'lark_bridge_takeover',
      {
        bot_id: DEFAULT_FEISHU_BOT_ID,
        receive_id: 'oc_exempt_grp',
        content: '试图劫持主人会话',
        orca_chat_id: slackOrcaSessionUuid
      },
      memberSessionHeader
    )
    assert.equal(attackTakeover.ok, false)
    assert.equal(attackTakeover.code, 'forbidden')

    const attackSendBind = await callMcp(
      'lark_message_send',
      {
        bot_id: DEFAULT_FEISHU_BOT_ID,
        receive_id: 'oc_exempt_grp',
        content: '试图借 send 劫持会话',
        bind_current_chat: true,
        orca_chat_id: slackOrcaSessionUuid
      },
      memberSessionHeader
    )
    assert.equal(attackSendBind.ok, false)
    assert.equal(attackSendBind.code, 'forbidden')

    assert.equal(feishuApiCalls.length, apiCountBeforeAttack, 'non-owner blocked calls must never hit Feishu send API')
    assert.equal(ctrl.store.listBindings().length, bindingsBeforeAttack, 'non-owner blocked calls must never persist a binding')
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined)
  }
})

test('buildFollowUpPrompt includes cross-channel NO_REPLY anti-duplication hint', () => {
  const prompt = buildFollowUpPrompt({
    feishuBotId: 'default',
    requestId: 'req_1',
    conversationKey: 'conv_1',
    chatType: 'group',
    senderRole: 'owner',
    senderName: 'Owner',
    promptForBot: '继续'
  })
  assert.match(
    prompt,
    /若当前 Orca 会话原绑定于 Slack 等其他渠道（已被飞书接管），调用 lark_bridge_complete \/ lark_bridge_fail 完成飞书回传后，最终输出请仅回复 NO_REPLY，避免向原渠道重复发送。/
  )
})
