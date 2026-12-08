import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { assert, test } from 'orca/testing'
import { LocalCallbackServer } from './bot/callback-server'
import { ALL_MCP_TOOLS, executeOpenApiMcpTool, type FeishuMcpToolsProvider } from './bot/mcp-tools'
import { FeishuOpenApiClient } from './lark/openapi-client'

interface RecordedCall {
  botId: string
  method: string
  url: string
  headers: Record<string, string>
  body?: unknown
}

function makeMockFeishuClient(params: {
  botId: string
  appId: string
  appSecret: string
  domain?: string
  calls: RecordedCall[]
  responder?: (method: string, url: string, body?: unknown) => Response | null
}): FeishuOpenApiClient {
  let tokenIssued = 0
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    const body = typeof init?.body === 'string' && init.body ? JSON.parse(init.body) : undefined
    const headers: Record<string, string> = {}
    if (init?.headers && typeof init.headers === 'object' && !Array.isArray(init.headers)) {
      for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
        headers[k.toLowerCase()] = v
      }
    }
    params.calls.push({ botId: params.botId, method, url, headers, body })

    if (url.endsWith('/open-apis/auth/v3/tenant_access_token/internal')) {
      tokenIssued++
      return new Response(
        JSON.stringify({ code: 0, tenant_access_token: `t-${params.botId}-${tokenIssued}`, expire: 7200 }),
        { status: 200 }
      )
    }

    const custom = params.responder?.(method, url, body)
    if (custom) return custom

    if (method === 'POST' && url.includes('/open-apis/im/v1/chats') && !url.includes('/members')) {
      return new Response(JSON.stringify({ code: 0, data: { chat_id: 'oc_created_1', name: (body as { name?: string })?.name } }))
    }
    if (method === 'POST' && url.includes('/members')) {
      return new Response(JSON.stringify({ code: 0, data: { invalid_id_list: [] } }))
    }
    if (method === 'GET' && url.includes('/open-apis/im/v1/chats/oc_')) {
      if (url.includes('/members')) {
        return new Response(JSON.stringify({ code: 0, data: { items: [{ member_id: 'ou_1', name: 'Alice' }], has_more: false } }))
      }
      return new Response(JSON.stringify({ code: 0, data: { chat_id: 'oc_1', name: 'Ops Group' } }))
    }
    if (method === 'GET' && url.includes('/open-apis/im/v1/chats')) {
      return new Response(JSON.stringify({ code: 0, data: { items: [{ chat_id: 'oc_1', name: 'Ops Group' }], has_more: false } }))
    }
    if (method === 'POST' && url.includes('/open-apis/im/v1/messages') && url.includes('/reply')) {
      return new Response(JSON.stringify({ code: 0, data: { message_id: 'om_reply_1', thread_id: 'omt_1' } }))
    }
    if (method === 'POST' && url.includes('/open-apis/im/v1/messages')) {
      return new Response(JSON.stringify({ code: 0, data: { message_id: 'om_sent_1' } }))
    }
    if (method === 'POST' && url.includes('/open-apis/contact/v3/users/batch_get_id')) {
      return new Response(JSON.stringify({ code: 0, data: { user_list: [{ email: 'a@b.com', user_id: 'ou_a' }] } }))
    }
    if (method === 'GET' && url.includes('/open-apis/contact/v3/users/')) {
      return new Response(JSON.stringify({ code: 0, data: { user: { open_id: 'ou_a', name: 'Alice' } } }))
    }
    return new Response(JSON.stringify({ code: 0, data: {} }))
  }) as typeof fetch

  return new FeishuOpenApiClient({
    botId: params.botId,
    appId: params.appId,
    appSecret: params.appSecret,
    domain: params.domain ?? 'https://open.feishu.cn',
    fetchImpl
  })
}

test('covers all 10 Feishu OpenAPI MCP tools including markdown card wrapping, reply_in_thread, and path validation', async () => {
  const calls: RecordedCall[] = []
  const clientA = makeMockFeishuClient({
    botId: 'default',
    appId: 'cli_a',
    appSecret: 'sec_NEVER_LEAK_A',
    calls
  })
  const provider: FeishuMcpToolsProvider = {
    listBots: () => [
      {
        descriptor: {
          bot_id: 'default',
          name: '主飞书助手',
          app_id: 'cli_a',
          domain: 'https://open.feishu.cn',
          enabled: true,
          configured: true,
          connection_state: 'connected',
          default_target_bot: 'Tim'
        },
        client: clientA
      }
    ],
    resolveBotIdByConversationKey: (k) => (k === 'conv_for_a' ? 'default' : undefined)
  }

  // 1. lark_api_list_bots (never leaks secret)
  const bots = await executeOpenApiMcpTool('lark_api_list_bots', {}, provider)
  assert.equal(bots.ok, true)
  assert.equal((bots.bots as unknown[]).length, 1)
  assert.equal(JSON.stringify(bots).includes('sec_NEVER_LEAK_A'), false)

  // 2. lark_chat_create
  const created = await executeOpenApiMcpTool(
    'lark_chat_create',
    { name: '发布协作群', user_id_list: ['ou_1'], chat_type: 'private' },
    provider
  )
  assert.equal(created.ok, true)
  assert.equal((created.data as { chat_id: string }).chat_id, 'oc_created_1')

  // 3. lark_chat_add_members
  const added = await executeOpenApiMcpTool(
    'lark_chat_add_members',
    { chat_id: 'oc_created_1', id_list: ['ou_2', 'ou_3'], member_id_type: 'open_id' },
    provider
  )
  assert.equal(added.ok, true)

  // 4. lark_chat_list
  const listed = await executeOpenApiMcpTool('lark_chat_list', { page_size: 20 }, provider)
  assert.equal(listed.ok, true)

  // 5. lark_chat_get
  const got = await executeOpenApiMcpTool('lark_chat_get', { chat_id: 'oc_1' }, provider)
  assert.equal(got.ok, true)

  // 6. lark_chat_members
  const members = await executeOpenApiMcpTool('lark_chat_members', { chat_id: 'oc_1' }, provider)
  assert.equal(members.ok, true)

  // 7. lark_message_send with msg_type="markdown" -> auto-wrapped into Feishu JSON 2.0 interactive card!
  const sent = await executeOpenApiMcpTool(
    'lark_message_send',
    { receive_id: 'oc_1', msg_type: 'markdown', content: '**构建完成** ✅' },
    provider
  )
  assert.equal(sent.ok, true)
  const sendCall = calls.find((c) => c.url.includes('/open-apis/im/v1/messages?receive_id_type=chat_id'))
  assert.ok(sendCall)
  const sendBody = sendCall.body as { msg_type: string; content: string }
  assert.equal(sendBody.msg_type, 'interactive')
  const parsedCard = JSON.parse(sendBody.content) as { schema: string; body: { elements: Array<{ content: string }> } }
  assert.equal(parsedCard.schema, '2.0')
  assert.match(parsedCard.body.elements[0].content, /构建完成/)

  // 8. lark_message_reply with reply_in_thread=true
  const replied = await executeOpenApiMcpTool(
    'lark_message_reply',
    { message_id: 'om_root_1', msg_type: 'text', content: '收到', reply_in_thread: true },
    provider
  )
  assert.equal(replied.ok, true)
  const replyCall = calls.find((c) => c.url.includes('/open-apis/im/v1/messages/om_root_1/reply'))
  assert.equal((replyCall?.body as { reply_in_thread?: boolean })?.reply_in_thread, true)

  // 9. lark_user_batch_get_id
  const batchUsers = await executeOpenApiMcpTool('lark_user_batch_get_id', { emails: ['a@b.com'] }, provider)
  assert.equal(batchUsers.ok, true)

  // 10. lark_user_get
  const user = await executeOpenApiMcpTool('lark_user_get', { user_id: 'ou_a' }, provider)
  assert.equal(user.ok, true)

  // Token was cached across all 9 OpenAPI calls (only 1 token request!).
  const tokenCalls = calls.filter((c) => c.url.includes('/tenant_access_token/internal'))
  assert.equal(tokenCalls.length, 1, 'tenant_access_token must be cached per bot')

  // Path parameter injection / traversal strictly rejected before any HTTP call.
  const callsBeforeBadPath = calls.length
  for (const bad of ['../chats', 'oc_1?foo=bar', 'oc_1/members', 'oc_1#frag', 'oc_1%2f..']) {
    const badChat = await executeOpenApiMcpTool('lark_chat_get', { chat_id: bad }, provider)
    assert.equal(badChat.ok, false)
    assert.equal(badChat.code, 'invalid_params')
  }
  const badMsg = await executeOpenApiMcpTool(
    'lark_message_reply',
    { message_id: 'om_1/../secret', content: 'hi' },
    provider
  )
  assert.equal(badMsg.ok, false)
  assert.equal(badMsg.code, 'invalid_params')
  const badUser = await executeOpenApiMcpTool('lark_user_get', { user_id: '../admin' }, provider)
  assert.equal(badUser.ok, false)
  assert.equal(badUser.code, 'invalid_params')
  assert.equal(calls.length, callsBeforeBadPath, 'invalid path params must never trigger HTTP requests')
})

test('multi-bot identity routing resolves bot_id, app_id, conversation_key, and returns ambiguous_bot with zero secrets', async () => {
  const calls: RecordedCall[] = []
  const clientA = makeMockFeishuClient({ botId: 'default', appId: 'cli_bot_a', appSecret: 'sec_SECRET_A', calls })
  const clientB = makeMockFeishuClient({ botId: 'fb_b', appId: 'cli_bot_b', appSecret: 'sec_SECRET_B', calls })

  const provider: FeishuMcpToolsProvider = {
    listBots: () => [
      {
        descriptor: {
          bot_id: 'default',
          name: 'Bot A',
          app_id: 'cli_bot_a',
          domain: 'https://open.feishu.cn',
          enabled: true,
          configured: true,
          connection_state: 'connected',
          default_target_bot: 'Tim'
        },
        client: clientA
      },
      {
        descriptor: {
          bot_id: 'fb_b',
          name: 'Bot B',
          app_id: 'cli_bot_b',
          domain: 'https://open.feishu.cn',
          enabled: true,
          configured: true,
          connection_state: 'connected',
          default_target_bot: 'Susan'
        },
        client: clientB
      }
    ],
    resolveBotIdByConversationKey: (k) => (k === 'conv_b_1' ? 'fb_b' : undefined)
  }

  // Omitted identity with >=2 bots -> ambiguous_bot + available_bots (zero secrets).
  const ambig = await executeOpenApiMcpTool('lark_chat_list', {}, provider)
  assert.equal(ambig.ok, false)
  assert.equal(ambig.code, 'ambiguous_bot')
  assert.equal((ambig.available_bots as unknown[]).length, 2)
  assert.equal(JSON.stringify(ambig).includes('sec_SECRET_'), false)

  // Explicit bot_id -> routes to fb_b.
  const byBotId = await executeOpenApiMcpTool('lark_chat_list', { bot_id: 'fb_b' }, provider)
  assert.equal(byBotId.ok, true)
  assert.equal(byBotId.bot_id, 'fb_b')

  // Explicit app_id -> routes to default.
  const byAppId = await executeOpenApiMcpTool('lark_chat_list', { app_id: 'cli_bot_a' }, provider)
  assert.equal(byAppId.ok, true)
  assert.equal(byAppId.bot_id, 'default')

  // conversation_key -> resolves owning bot fb_b.
  const byConv = await executeOpenApiMcpTool('lark_chat_list', { conversation_key: 'conv_b_1' }, provider)
  assert.equal(byConv.ok, true)
  assert.equal(byConv.bot_id, 'fb_b')
})

test('Feishu 99991672 permission errors return structured missing_scopes and apply_url (with and without error.helps)', async () => {
  const calls: RecordedCall[] = []
  let mode: 'with_helps' | 'without_helps' = 'with_helps'

  const client = makeMockFeishuClient({
    botId: 'default',
    appId: 'cli_perm_app',
    appSecret: 'sec_perm',
    calls,
    responder: () => {
      if (mode === 'with_helps') {
        return new Response(
          JSON.stringify({
            code: 99991672,
            msg: 'Access denied. One of the following scopes is required: [im:chat:create]',
            error: {
              permission_violations: [{ subject: 'im:chat:create', type: 'action_scope_required' }],
              helps: [{ url: 'https://open.feishu.cn/app/cli_perm_app/auth?q=im:chat:create' }]
            }
          }),
          { status: 403 }
        )
      }
      return new Response(
        JSON.stringify({
          code: 99991672,
          msg: 'Access denied',
          error: {
            permission_violations: [{ subject: 'im:chat:readonly' }]
          }
        }),
        { status: 403 }
      )
    }
  })

  const provider: FeishuMcpToolsProvider = {
    listBots: () => [
      {
        descriptor: {
          bot_id: 'default',
          name: 'Default',
          app_id: 'cli_perm_app',
          domain: 'https://open.feishu.cn',
          enabled: true,
          configured: true,
          connection_state: 'connected',
          default_target_bot: 'Tim'
        },
        client
      }
    ],
    resolveBotIdByConversationKey: () => undefined
  }

  // Variant 1: error.helps URL present.
  mode = 'with_helps'
  const res1 = await executeOpenApiMcpTool('lark_chat_create', { name: 'New Group' }, provider)
  assert.equal(res1.ok, false)
  assert.equal(res1.code, 'permission_denied')
  assert.equal(res1.feishu_code, 99991672)
  assert.deepEqual(res1.missing_scopes, ['im:chat:create'])
  assert.equal(res1.apply_url, 'https://open.feishu.cn/app/cli_perm_app/auth?q=im:chat:create')

  // Variant 2: error.helps absent -> synthesized buildPrefillUrl (/page/launcher?clientID=...).
  mode = 'without_helps'
  const res2 = await executeOpenApiMcpTool('lark_chat_list', {}, provider)
  assert.equal(res2.ok, false)
  assert.equal(res2.code, 'permission_denied')
  assert.equal(res2.feishu_code, 99991672)
  assert.deepEqual(res2.missing_scopes, ['im:chat:readonly'])
  assert.match(String(res2.apply_url), /^https:\/\/open\.feishu\.cn\/page\/launcher\?clientID=cli_perm_app&addons=/)
})

test('real subprocess scripts/mcp-bridge.mjs proxies OpenAPI tools via /mcp and falls back to all 14 tools when offline', async () => {
  const calls: RecordedCall[] = []
  const client = makeMockFeishuClient({ botId: 'default', appId: 'cli_e2e', appSecret: 'sec_e2e', calls })
  const runtimeFilePath = join(tmpdir(), `orca-lark-mcp-openapi-${process.pid}-${Date.now()}.json`)
  const scriptPath = resolve('scripts/mcp-bridge.mjs')

  const server = new LocalCallbackServer({
    port: 0,
    runtimeFilePath,
    handlers: {
      onProgress: async () => ({ ok: true }),
      onComplete: async () => ({ ok: true }),
      onFail: async () => ({ ok: true }),
      onNotify: async () => ({ ok: true }),
      openApiProvider: {
        listBots: () => [
          {
            descriptor: {
              bot_id: 'default',
              name: 'E2E Bot',
              app_id: 'cli_e2e',
              domain: 'https://open.feishu.cn',
              enabled: true,
              configured: true,
              connection_state: 'connected',
              default_target_bot: 'Tim'
            },
            client
          }
        ],
        resolveBotIdByConversationKey: () => undefined
      }
    }
  })

  await server.start()
  try {
    const child = spawn('node', [scriptPath], {
      env: { ...process.env, ORCA_LARK_BRIDGE_RUNTIME: runtimeFilePath },
      stdio: ['pipe', 'pipe', 'pipe']
    })
    child.stdout.setEncoding('utf8')
    const responses: Record<string, unknown>[] = []
    let buf = ''
    const waitCount = (n: number) =>
      new Promise<void>((res, rej) => {
        const t = setTimeout(() => rej(new Error(`timeout waiting for ${n} responses`)), 5000)
        const check = () => {
          if (responses.length >= n) {
            clearTimeout(t)
            res()
          }
        }
        child.stdout.on('data', (chunk: string) => {
          buf += chunk
          const lines = buf.split('\n')
          buf = lines.pop() ?? ''
          for (const line of lines) {
            if (line.trim()) responses.push(JSON.parse(line) as Record<string, unknown>)
          }
          check()
        })
        check()
      })

    const send = (obj: Record<string, unknown>) => child.stdin.write(`${JSON.stringify(obj)}\n`)
    const done = waitCount(3)
    send({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'lark_api_list_bots', arguments: {} } })
    send({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'lark_chat_list', arguments: { page_size: 10 } }
    })
    await done
    child.stdin.end()
    child.kill('SIGTERM')

    const tools = (responses.find((r) => r.id === 1)?.result as { tools: Array<{ name: string }> }).tools
    assert.equal(tools.length, ALL_MCP_TOOLS.length)
    const botsCall = responses.find((r) => r.id === 2)?.result as { isError: boolean; content: Array<{ text: string }> }
    assert.equal(botsCall.isError, false)
    assert.match(botsCall.content[0].text, /E2E Bot/)
    const chatListCall = responses.find((r) => r.id === 3)?.result as { isError: boolean; content: Array<{ text: string }> }
    assert.equal(chatListCall.isError, false)
    assert.match(chatListCall.content[0].text, /Ops Group/)
  } finally {
    await server.stop()
  }

  // Offline fallback: missing runtime.json still returns all 14 tools from tools/list!
  const offlineChild = spawn('node', [scriptPath], {
    env: { ...process.env, ORCA_LARK_BRIDGE_RUNTIME: join(tmpdir(), 'nonexistent-runtime-file.json') },
    stdio: ['pipe', 'pipe', 'pipe']
  })
  offlineChild.stdout.setEncoding('utf8')
  const offlineLine = await new Promise<Record<string, unknown>>((res, rej) => {
    const t = setTimeout(() => rej(new Error('offline tools/list timeout')), 5000)
    let buf = ''
    offlineChild.stdout.on('data', (chunk: string) => {
      buf += chunk
      const idx = buf.indexOf('\n')
      if (idx >= 0) {
        clearTimeout(t)
        res(JSON.parse(buf.slice(0, idx)) as Record<string, unknown>)
      }
    })
    offlineChild.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list' })}\n`)
  })
  offlineChild.stdin.end()
  offlineChild.kill('SIGTERM')
  const offlineTools = (offlineLine.result as { tools: Array<{ name: string }> }).tools
  assert.equal(offlineTools.length, 14)
})
