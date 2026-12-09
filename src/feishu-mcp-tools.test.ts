import { spawn } from 'node:child_process'
import { mkdir, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { assert, test } from 'orca/testing'
import { LocalCallbackServer } from './bot/callback-server'
import { ALL_MCP_TOOLS, executeOpenApiMcpTool, resolveBotIdsToAppIds, type FeishuMcpToolsProvider } from './bot/mcp-tools'
import { FeishuOpenApiClient, inferFeishuFileType, MAX_FEISHU_FILE_BYTES } from './lark/openapi-client'
import { MCP_TOOL_QUICK_REFERENCE } from './setup-guide'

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

test('real subprocess scripts/mcp-bridge.mjs proxies OpenAPI tools via /mcp and falls back to all 20 tools with 3-way schema parity when offline', async () => {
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

  // Offline fallback: missing runtime.json still returns all 20 tools from tools/list AND matches ALL_MCP_TOOLS + MCP_TOOL_QUICK_REFERENCE!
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
  const offlineTools = (
    offlineLine.result as {
      tools: Array<{ name: string; inputSchema: { required?: string[]; properties?: Record<string, unknown> } }>
    }
  ).tools
  assert.equal(offlineTools.length, 20)
  assert.equal(ALL_MCP_TOOLS.length, 20)
  assert.equal(MCP_TOOL_QUICK_REFERENCE.length, 20)

  // 3-way strict consistency: tool names & exact order across offline mcp-bridge, ALL_MCP_TOOLS, and MCP_TOOL_QUICK_REFERENCE.
  const offlineNames = offlineTools.map((t) => t.name)
  const serverNames = ALL_MCP_TOOLS.map((t) => t.name)
  const guideNames = MCP_TOOL_QUICK_REFERENCE.map((t) => t.name)
  assert.deepEqual(offlineNames, serverNames)
  assert.deepEqual(guideNames, serverNames)

  // Per-tool schema parity: `required` and `Object.keys(properties)` must match identically.
  for (let i = 0; i < ALL_MCP_TOOLS.length; i++) {
    const serverSchema = ALL_MCP_TOOLS[i].inputSchema as {
      required?: string[]
      properties?: Record<string, unknown>
    }
    const offlineSchema = offlineTools[i].inputSchema
    assert.deepEqual(
      offlineSchema.required ?? [],
      serverSchema.required ?? [],
      `required mismatch for ${ALL_MCP_TOOLS[i].name}`
    )
    assert.deepEqual(
      Object.keys(offlineSchema.properties ?? {}).sort(),
      Object.keys(serverSchema.properties ?? {}).sort(),
      `properties keys mismatch for ${ALL_MCP_TOOLS[i].name}`
    )
  }
})

test('Contact v3 tools (tenant_access_token): departments, bounded keyword user search, dedupe, 40004 scopes fallback, and 99991672', async () => {
  const calls: RecordedCall[] = []
  let mode: 'normal' | 'scope_limited' | 'perm_denied' = 'normal'

  const client = makeMockFeishuClient({
    botId: 'default',
    appId: 'cli_contact',
    appSecret: 'sec_contact',
    calls,
    responder: (method, url) => {
      if (mode === 'perm_denied') {
        return new Response(
          JSON.stringify({
            code: 99991672,
            msg: 'missing scope',
            error: { permission_violations: [{ subject: 'contact:contact.base:readonly' }] }
          }),
          { status: 403 }
        )
      }
      if (method === 'GET' && url.includes('/open-apis/contact/v3/scopes')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: { department_ids: ['od_auth_1'], user_ids: ['ou_direct_1'], group_ids: [], has_more: false }
          })
        )
      }
      if (method === 'GET' && url.includes('/open-apis/contact/v3/departments/0/children')) {
        if (mode === 'scope_limited') {
          return new Response(JSON.stringify({ code: 40004, msg: 'no dept authority' }), { status: 403 })
        }
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              items: [
                { open_department_id: 'od_eng', name: 'Engineering' },
                { open_department_id: 'od_ops', name: 'Operations' }
              ],
              has_more: false
            }
          })
        )
      }
      if (method === 'GET' && url.includes('/open-apis/contact/v3/departments/od_auth_1/children')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: { items: [{ open_department_id: 'od_auth_sub', name: 'Auth Sub' }], has_more: false }
          })
        )
      }
      if (method === 'GET' && url.includes('/open-apis/contact/v3/users/find_by_department')) {
        const parsed = new URL(url)
        const dept = parsed.searchParams.get('department_id')
        if (mode === 'scope_limited' && dept === '0') {
          return new Response(JSON.stringify({ code: 40004, msg: 'no dept authority' }), { status: 403 })
        }
        if (dept === '0') {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                items: [
                  { open_id: 'ou_alice', name: 'Alice Zhang', email: 'alice@co.test', extra_noise: 'drop_me' }
                ],
                has_more: false
              }
            })
          )
        }
        if (dept === 'od_eng') {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                items: [
                  { open_id: 'ou_alice', name: 'Alice Zhang', email: 'alice@co.test' }, // duplicate across depts
                  { open_id: 'ou_bob', name: 'Bob Li', en_name: 'Bobby', email: 'bob@co.test', job_title: 'SRE' }
                ],
                has_more: false
              }
            })
          )
        }
        if (dept === 'od_ops') {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                items: [{ open_id: 'ou_carol', name: 'Carol Chen', nickname: 'AliceFan', email: 'carol@co.test' }],
                has_more: false
              }
            })
          )
        }
        if (dept === 'od_auth_1') {
          return new Response(
            JSON.stringify({
              code: 0,
              data: { items: [{ open_id: 'ou_scoped_dept', name: 'Scoped Member' }], has_more: false }
            })
          )
        }
        return new Response(JSON.stringify({ code: 0, data: { items: [], has_more: false } }))
      }
      if (method === 'GET' && url.includes('/open-apis/contact/v3/users/ou_direct_1')) {
        return new Response(
          JSON.stringify({ code: 0, data: { user: { open_id: 'ou_direct_1', name: 'Direct Scoped Alice' } } })
        )
      }
      return null
    }
  })

  const provider: FeishuMcpToolsProvider = {
    listBots: () => [
      {
        descriptor: {
          bot_id: 'default',
          name: 'Main',
          app_id: 'cli_contact',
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

  // 1. Normal department list & direct user list
  const depts = await executeOpenApiMcpTool('lark_contact_list_departments', {}, provider)
  assert.equal(depts.ok, true)
  assert.equal(((depts.data as { items: unknown[] }).items).length, 2)

  const directUsers = await executeOpenApiMcpTool('lark_contact_list_users', { department_id: '0' }, provider)
  assert.equal(directUsers.ok, true)
  const firstUser = (directUsers.data as { items: Array<Record<string, unknown>> }).items[0]
  assert.equal(firstUser.open_id, 'ou_alice')
  assert.equal(firstUser.extra_noise, undefined, 'compact projection strips non-whitelisted fields')

  // 2. Keyword query across sub-departments with deduplication & max_results early stop
  const searchAlice = await executeOpenApiMcpTool('lark_contact_list_users', { query: 'alice' }, provider)
  assert.equal(searchAlice.ok, true)
  const matchedAlice = (searchAlice.data as { items: Array<{ open_id: string }> }).items
  assert.deepEqual(matchedAlice.map((u) => u.open_id), ['ou_alice', 'ou_carol'])

  const capped = await executeOpenApiMcpTool('lark_contact_list_users', { query: 'alice', max_results: 1 }, provider)
  assert.equal(capped.ok, true)
  assert.equal((capped.data as { items: unknown[] }).items.length, 1)
  assert.equal(capped.truncated, true)

  // 3. 40004 no dept authority -> auto-degrades to contact/v3/scopes for BOTH departments and users!
  mode = 'scope_limited'
  const scopedDepts = await executeOpenApiMcpTool('lark_contact_list_departments', {}, provider)
  assert.equal(scopedDepts.ok, true)
  assert.equal(scopedDepts.scope_limited, true)
  assert.deepEqual(scopedDepts.authorized_department_ids, ['od_auth_1'])
  assert.equal(scopedDepts.authorized_user_ids_count, 1)

  const scopedUsers = await executeOpenApiMcpTool('lark_contact_list_users', { query: 'alice' }, provider)
  assert.equal(scopedUsers.ok, true)
  assert.equal(scopedUsers.scope_limited, true)
  assert.deepEqual(
    (scopedUsers.data as { items: Array<{ open_id: string }> }).items.map((u) => u.open_id),
    ['ou_direct_1']
  )

  // 4. 99991672 missing scope returns structured missing_scopes + apply_url
  mode = 'perm_denied'
  const denied = await executeOpenApiMcpTool('lark_contact_list_users', {}, provider)
  assert.equal(denied.ok, false)
  assert.equal(denied.code, 'permission_denied')
  assert.deepEqual(denied.missing_scopes, ['contact:contact.base:readonly'])
  assert.match(String(denied.apply_url), /clientID=cli_contact/)

  // Verify search/v1/user (user_access_token only) is NEVER called!
  assert.equal(calls.some((c) => c.url.includes('search/v1/user')), false)
})

test('lark_chat_create (include_owner, bot_id_list resolution, auto_exempt) & lark_chat_add_members (human/bot split + partial failure)', async () => {
  const calls: RecordedCall[] = []
  let failBotsAdd = false
  let invalidBotApps: string[] = []

  const clientA = makeMockFeishuClient({
    botId: 'default',
    appId: 'cli_a',
    appSecret: 'sec_a',
    calls,
    responder: (method, url) => {
      if (method === 'POST' && url.includes('/members') && url.includes('member_id_type=app_id')) {
        if (failBotsAdd) {
          return new Response(JSON.stringify({ code: 232001, msg: 'bot add failed' }), { status: 400 })
        }
        return new Response(JSON.stringify({ code: 0, data: { invalid_id_list: invalidBotApps } }))
      }
      return null
    }
  })

  const mutatedCalls: Array<{ action: string; botIds: string[]; chatId?: string; allowNonOwner?: boolean; name?: string }> = []
  const provider: FeishuMcpToolsProvider = {
    listBots: () => [
      {
        descriptor: {
          bot_id: 'default',
          name: 'Tim 助手',
          app_id: 'cli_a',
          domain: 'https://open.feishu.cn',
          enabled: true,
          configured: true,
          connection_state: 'connected',
          default_target_bot: 'Tim',
          bot_open_id: 'ou_bot_a',
          bot_name: 'TimBot',
          has_owner: true,
          allow_group_thread_without_mention: true,
          exempt_groups_count: 1
        },
        client: clientA,
        ownerOpenId: 'ou_owner_secret_never_leak',
        ownerUnionId: 'on_owner_union',
        exemptGroups: [{ chatId: 'oc_existing', name: '已有群', allowNonOwner: true, addedAt: 1 }]
      },
      {
        descriptor: {
          bot_id: 'fb_b',
          name: 'Susan 助手',
          app_id: 'cli_b',
          domain: 'https://open.feishu.cn',
          enabled: true,
          configured: true,
          connection_state: 'connected',
          default_target_bot: 'Susan',
          bot_open_id: 'ou_bot_b',
          has_owner: false,
          allow_group_thread_without_mention: true,
          exempt_groups_count: 0
        },
        client: clientA
      }
    ],
    resolveBotIdByConversationKey: () => undefined,
    mutateExemptGroups: async (input) => {
      mutatedCalls.push({
        action: input.action,
        botIds: input.botIds,
        chatId: input.chatId,
        allowNonOwner: input.allowNonOwner,
        name: input.name
      })
      return { ok: true, updated_bot_ids: input.botIds, bots: [] }
    }
  }

  // lark_api_list_bots exposes bot_open_id / metadata and NEVER leaks ownerOpenId or secrets.
  const listedBots = await executeOpenApiMcpTool('lark_api_list_bots', {}, provider)
  assert.equal(listedBots.ok, true)
  const firstDesc = (listedBots.bots as Array<Record<string, unknown>>)[0]
  assert.equal(firstDesc.bot_open_id, 'ou_bot_a')
  assert.equal(firstDesc.has_owner, true)
  assert.equal(firstDesc.allow_group_thread_without_mention, true)
  assert.equal(firstDesc.exempt_groups_count, 1)
  assert.equal(JSON.stringify(listedBots).includes('ou_owner_secret_never_leak'), false)

  // resolveBotIdsToAppIds skips self and resolves bot_id / display name / external cli_.
  const resolved = resolveBotIdsToAppIds(['cli_a', 'fb_b', 'cli_ext_9'], provider.listBots(), 'cli_a')
  assert.equal(resolved.ok, true)
  if (resolved.ok) {
    assert.deepEqual(resolved.appIds, ['cli_b', 'cli_ext_9'])
    assert.deepEqual(resolved.managedBotIds, ['fb_b'])
    assert.equal(resolved.skippedSelf, true)
  }

  // lark_chat_create: auto-includes owner, filters self app_id, resolves 'Susan' name, auto-exempts both bots with allow_non_owner=true (external user ou_colleague).
  const created = await executeOpenApiMcpTool(
    'lark_chat_create',
    {
      bot_id: 'default',
      name: '项目协作群',
      user_id_list: ['ou_colleague'],
      bot_id_list: ['cli_a', 'Susan']
    },
    provider
  )
  assert.equal(created.ok, true)
  assert.equal(created.owner_auto_included, true)
  assert.equal(created.skipped_self_bot, true)
  const createCall = calls.find((c) => c.method === 'POST' && c.url.includes('/im/v1/chats') && !c.url.includes('/members'))!
  assert.deepEqual((createCall.body as { user_id_list: string[] }).user_id_list, ['ou_colleague', 'ou_owner_secret_never_leak'])
  assert.deepEqual((createCall.body as { bot_id_list: string[] }).bot_id_list, ['cli_b'])
  assert.deepEqual(mutatedCalls.at(-1), {
    action: 'add',
    botIds: ['default', 'fb_b'],
    chatId: 'oc_created_1',
    allowNonOwner: true,
    name: '项目协作群'
  })

  // Owner-only group -> auto_exempt defaults allowNonOwner=false!
  await executeOpenApiMcpTool('lark_chat_create', { bot_id: 'default', name: '私人工作群' }, provider)
  assert.equal(mutatedCalls.at(-1)?.allowNonOwner, false)

  // lark_chat_add_members: splits users (open_id) and bots (app_id) into two separate HTTP calls, syncs exemptGroups for valid managed bots!
  calls.length = 0
  mutatedCalls.length = 0
  const addedBoth = await executeOpenApiMcpTool(
    'lark_chat_add_members',
    {
      bot_id: 'default',
      chat_id: 'oc_existing',
      user_id_list: ['ou_u1', 'ou_u2'],
      bot_id_list: ['cli_a', 'fb_b', 'cli_ext_2']
    },
    provider
  )
  assert.equal(addedBoth.ok, true)
  const memberCalls = calls.filter((c) => c.url.includes('/oc_existing/members'))
  assert.equal(memberCalls.length, 2)
  assert.ok(memberCalls.some((c) => c.url.includes('member_id_type=open_id') && (c.body as { id_list: string[] }).id_list.includes('ou_u1')))
  assert.ok(memberCalls.some((c) => c.url.includes('member_id_type=app_id') && (c.body as { id_list: string[] }).id_list.includes('cli_b')))
  assert.equal(mutatedCalls.length, 1)
  assert.deepEqual(mutatedCalls[0].botIds, ['fb_b'])
  assert.equal(mutatedCalls[0].name, '已有群')

  // Partial failure: user add succeeds, bot add fails -> partial_success=true, NO exempt sync!
  mutatedCalls.length = 0
  failBotsAdd = true
  const partial = await executeOpenApiMcpTool(
    'lark_chat_add_members',
    { bot_id: 'default', chat_id: 'oc_existing', user_id_list: ['ou_u3'], bot_id_list: ['fb_b'] },
    provider
  )
  assert.equal(partial.ok, false)
  assert.equal(partial.partial_success, true)
  assert.equal(mutatedCalls.length, 0)

  // Invalid bot in invalid_id_list -> excluded from auto-exempt sync!
  failBotsAdd = false
  invalidBotApps = ['cli_b']
  const withInvalid = await executeOpenApiMcpTool(
    'lark_chat_add_members',
    { bot_id: 'default', chat_id: 'oc_existing', bot_id_list: ['fb_b'] },
    provider
  )
  assert.equal(withInvalid.ok, true)
  assert.equal(mutatedCalls.length, 0, 'invalid_id_list bot must not be added to exemptGroups')
})

test('lark_file_send: file_type mapping, upload+send/reply/conversation_key/caption, validation (missing/dir/empty/>30MB/99991672), and non-owner forbidden before disk read', async () => {
  // 1. Extension -> Feishu file_type mapping
  assert.equal(inferFeishuFileType('/tmp/report.md'), 'stream')
  assert.equal(inferFeishuFileType('/tmp/spec.pdf'), 'pdf')
  assert.equal(inferFeishuFileType('/tmp/notes.doc'), 'doc')
  assert.equal(inferFeishuFileType('/tmp/notes.docx'), 'doc')
  assert.equal(inferFeishuFileType('/tmp/sheet.xls'), 'xls')
  assert.equal(inferFeishuFileType('/tmp/sheet.xlsx'), 'xls')
  assert.equal(inferFeishuFileType('/tmp/deck.ppt'), 'ppt')
  assert.equal(inferFeishuFileType('/tmp/deck.pptx'), 'ppt')
  assert.equal(inferFeishuFileType('/tmp/demo.mp4'), 'mp4')
  assert.equal(inferFeishuFileType('/tmp/voice.opus'), 'opus')
  assert.equal(inferFeishuFileType('/tmp/archive.zip'), 'stream')
  assert.equal(inferFeishuFileType('/tmp/README'), 'stream')

  const workDir = join(tmpdir(), `orca-lark-file-test-${process.pid}-${Date.now()}`)
  await mkdir(workDir, { recursive: true })
  const mdFile = join(workDir, 'summary.md')
  const pdfFile = join(workDir, 'report.pdf')
  const emptyFile = join(workDir, 'empty.txt')
  const bigFile = join(workDir, 'too-big.bin')
  await writeFile(mdFile, '# Report\nAll checks passed.\n', 'utf8')
  await writeFile(pdfFile, '%PDF-1.4 fake pdf content', 'utf8')
  await writeFile(emptyFile, '', 'utf8')
  await writeFile(bigFile, '', 'utf8')
  await truncate(bigFile, MAX_FEISHU_FILE_BYTES + 1)

  try {
    const uploadedForms: Array<{ fileType: unknown; fileName: unknown; size: number }> = []
    const apiCalls: Array<{ method: string; url: string; body?: unknown }> = []
    let denyUploadScope = false

    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      if (url.endsWith('/open-apis/auth/v3/tenant_access_token/internal')) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: 't-file', expire: 7200 }))
      }
      if (method === 'POST' && url.endsWith('/open-apis/im/v1/files')) {
        if (denyUploadScope) {
          return new Response(
            JSON.stringify({
              code: 99991672,
              msg: 'missing scope',
              error: { permission_violations: [{ subject: 'im:resource' }] }
            }),
            { status: 403 }
          )
        }
        const form = init?.body as FormData
        const blob = form.get('file') as Blob
        uploadedForms.push({
          fileType: form.get('file_type'),
          fileName: form.get('file_name'),
          size: blob.size
        })
        return new Response(JSON.stringify({ code: 0, data: { file_key: `file_v3_${uploadedForms.length}` } }))
      }
      const body = typeof init?.body === 'string' && init.body ? JSON.parse(init.body) : undefined
      apiCalls.push({ method, url, body })
      if (url.includes('/reply')) {
        return new Response(
          JSON.stringify({ code: 0, data: { message_id: `om_file_reply_${apiCalls.length}`, root_id: 'om_root_1', thread_id: 'omt_1' } })
        )
      }
      return new Response(JSON.stringify({ code: 0, data: { message_id: `om_file_sent_${apiCalls.length}` } }))
    }) as typeof fetch

    const client = new FeishuOpenApiClient({
      botId: 'default',
      appId: 'cli_file',
      appSecret: 'sec_file',
      domain: 'https://open.feishu.cn',
      fetchImpl
    })

    let callerAllowed = true
    const recordedAnchors: Array<{ convKey: string; messageId: string }> = []
    const provider: FeishuMcpToolsProvider = {
      listBots: () => [
        {
          descriptor: {
            bot_id: 'default',
            name: 'FileBot',
            app_id: 'cli_file',
            domain: 'https://open.feishu.cn',
            enabled: true,
            configured: true,
            connection_state: 'connected',
            default_target_bot: 'Tim'
          },
          client
        }
      ],
      resolveBotIdByConversationKey: (k) => (k === 'conv_grp_thread' ? 'default' : undefined),
      authorizeManagementAction: async () =>
        callerAllowed ? { allowed: true } : { allowed: false, reason: 'member_session', message: 'member forbidden' },
      resolveConversationTarget: (k) =>
        k === 'conv_grp_thread'
          ? {
              botId: 'default',
              receiveId: 'oc_grp_1',
              receiveIdType: 'chat_id',
              replyToMessageId: 'om_root_1',
              replyInThread: true,
              isOwnerDm: false
            }
          : null,
      recordOutboundAnchors: async (convKey, reply) => {
        recordedAnchors.push({ convKey, messageId: reply.messageId })
      }
    }

    // A. Direct receive_id send (.md -> stream)
    const directRes = await executeOpenApiMcpTool(
      'lark_file_send',
      { file_path: mdFile, receive_id: 'oc_direct_1' },
      provider
    )
    assert.equal(directRes.ok, true)
    assert.equal(directRes.file_type, 'stream')
    assert.equal(directRes.file_name, 'summary.md')
    assert.equal(uploadedForms[0].fileType, 'stream')
    assert.equal((apiCalls[0].body as { msg_type: string }).msg_type, 'file')
    assert.equal(JSON.parse((apiCalls[0].body as { content: string }).content).file_key, 'file_v3_1')

    // B. Explicit reply_to_message_id + reply_in_thread (.pdf -> pdf)
    const replyRes = await executeOpenApiMcpTool(
      'lark_file_send',
      { file_path: pdfFile, reply_to_message_id: 'om_parent_9', reply_in_thread: true },
      provider
    )
    assert.equal(replyRes.ok, true)
    assert.equal(replyRes.file_type, 'pdf')
    assert.ok(apiCalls.at(-1)?.url.includes('/messages/om_parent_9/reply'))
    assert.equal((apiCalls.at(-1)?.body as { reply_in_thread: boolean }).reply_in_thread, true)

    // C. conversation_key auto-resolution + caption + outbound anchor writeback!
    const convRes = await executeOpenApiMcpTool(
      'lark_file_send',
      { file_path: mdFile, conversation_key: 'conv_grp_thread', caption: '这是最新的总结报告' },
      provider
    )
    assert.equal(convRes.ok, true)
    assert.ok(convRes.message_id)
    assert.ok(convRes.caption_message_id)
    assert.equal(recordedAnchors.length, 2, 'both file message and caption message recorded in botMessageIds')
    assert.equal(recordedAnchors[0].convKey, 'conv_grp_thread')

    // D. Local file validation errors (no Feishu upload called!)
    const uploadsBeforeErr = uploadedForms.length
    const missing = await executeOpenApiMcpTool(
      'lark_file_send',
      { file_path: join(workDir, 'does-not-exist.md'), receive_id: 'oc_1' },
      provider
    )
    assert.equal(missing.ok, false)
    assert.equal(missing.code, 'invalid_params')

    const isDir = await executeOpenApiMcpTool('lark_file_send', { file_path: workDir, receive_id: 'oc_1' }, provider)
    assert.equal(isDir.ok, false)
    assert.equal(isDir.code, 'invalid_params')

    const isEmpty = await executeOpenApiMcpTool('lark_file_send', { file_path: emptyFile, receive_id: 'oc_1' }, provider)
    assert.equal(isEmpty.ok, false)
    assert.equal(isEmpty.code, 'invalid_params')

    const tooBig = await executeOpenApiMcpTool('lark_file_send', { file_path: bigFile, receive_id: 'oc_1' }, provider)
    assert.equal(tooBig.ok, false)
    assert.equal(tooBig.code, 'invalid_params')
    assert.match(String(tooBig.message), /30 MB/)
    assert.equal(uploadedForms.length, uploadsBeforeErr, 'invalid local files must never trigger upload HTTP calls')

    // E. Missing im:resource (99991672) returns structured missing_scopes + apply_url
    denyUploadScope = true
    const noScope = await executeOpenApiMcpTool('lark_file_send', { file_path: mdFile, receive_id: 'oc_1' }, provider)
    assert.equal(noScope.ok, false)
    assert.equal(noScope.code, 'permission_denied')
    assert.deepEqual(noScope.missing_scopes, ['im:resource'])
    assert.match(String(noScope.apply_url), /clientID=cli_file/)
    denyUploadScope = false

    // F. Non-Owner session -> immediately returns forbidden WITHOUT reading file or calling Feishu!
    callerAllowed = false
    const uploadsBeforeBlock = uploadedForms.length
    const blocked = await executeOpenApiMcpTool(
      'lark_file_send',
      { file_path: '/etc/nonexistent-secret-file', receive_id: 'oc_1' },
      provider
    )
    assert.equal(blocked.ok, false)
    assert.equal(blocked.code, 'forbidden')
    assert.equal(uploadedForms.length, uploadsBeforeBlock)
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined)
  }
})
