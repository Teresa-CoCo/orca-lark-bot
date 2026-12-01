import { assert, test } from 'orca/testing'
import { buildChatAppLink, buildStageCard } from './lark/cards'
import { FeishuDirectTransport, parseFeishuReceiveEvent } from './lark/feishu-transport'
import { describeMessageContent, parseRawMessageItems, truncateRunes } from './lark/message-content'
import {
  BARE_FORWARD_TASK,
  buildMessageContext,
  composePromptWithContext,
  CONTEXT_LIMITS,
  expandMergeForward,
  fetchQuotedMessage,
  FORWARDED_HEADER,
  OWNER_REQUEST_HEADER,
  QUOTED_HEADER,
  SenderLabeler,
  UNTRUSTED_CONTEXT_CLOSE,
  UNTRUSTED_CONTEXT_OPEN
} from './lark/message-context'
import { FeishuNodeSdkTransport } from './lark/node-sdk-transport'
import type { LarkIncomingMessage, LarkMessageItem } from './lark/types'
import { MockLarkTransport } from './mock-transport'

function item(overrides: Partial<LarkMessageItem> & { messageId: string }): LarkMessageItem {
  return {
    msgType: 'text',
    content: JSON.stringify({ text: overrides.messageId }),
    createTimeMs: 0,
    senderId: 'ou_someone',
    senderType: 'user',
    ...overrides
  }
}

function incoming(overrides: Partial<LarkIncomingMessage> = {}): LarkIncomingMessage {
  return {
    messageId: 'om_in',
    chatId: 'oc_dm',
    chatType: 'p2p',
    senderOpenId: 'ou_owner',
    senderType: 'user',
    messageType: 'text',
    rawContent: '{"text":"hi"}',
    text: 'hi',
    mentions: [],
    createTimeMs: 0,
    ...overrides
  }
}

const text = (t: string): string => JSON.stringify({ text: t })

test('describeMessageContent renders text/post/image/file/interactive/merge_forward without leaking raw JSON', () => {
  assert.equal(describeMessageContent('text', text('hello')), 'hello')
  assert.equal(describeMessageContent('text', 'not json'), 'not json')
  assert.equal(describeMessageContent('image', '{"image_key":"img_v2_secret"}'), '[图片]')
  assert.equal(describeMessageContent('file', '{"file_key":"file_v2_x","file_name":"spec.pdf"}'), '[文件: spec.pdf]')
  assert.equal(describeMessageContent('media', '{"file_key":"k"}'), '[视频]')
  assert.equal(describeMessageContent('merge_forward', '{"content":"Merged and Forwarded Message"}'), '[合并转发聊天记录]')
  assert.equal(describeMessageContent('vote', '{"x":1}'), '[vote]')
  assert.equal(describeMessageContent('image', 'garbage'), '[image]', 'malformed non-text payload never echoes raw content')

  const post = JSON.stringify({
    zh_cn: {
      title: '周报',
      content: [
        [{ tag: 'text', text: '进度 ' }, { tag: 'at', user_name: 'Alice' }],
        [{ tag: 'img', image_key: 'img_x' }],
        [{ tag: 'code_block', text: 'npm test' }]
      ]
    }
  })
  assert.equal(describeMessageContent('post', post), '周报\n进度 @Alice\n[图片]\nnpm test')

  const card = JSON.stringify({ title: '构建失败', elements: [[{ tag: 'text', text: 'job #42 red' }], [{ tag: 'img', img_key: 'k' }]] })
  assert.equal(describeMessageContent('interactive', card), '[卡片]\n构建失败\njob #42 red')

  // Event parser uses the same descriptors (image never routes raw image_key JSON to the Bot).
  const parsed = parseFeishuReceiveEvent(
    JSON.stringify({
      header: { event_type: 'im.message.receive_v1' },
      event: { message: { message_id: 'om_1', chat_id: 'oc_1', chat_type: 'p2p', message_type: 'image', content: '{"image_key":"k"}' } }
    })
  )
  assert.equal(parsed?.text, '[图片]')
})

test('replaceMentionKeys replaces exact placeholder tokens only', async () => {
  const { replaceMentionKeys } = await import('./lark/message-content')
  const mentions = Array.from({ length: 11 }, (_, i) => ({ key: `@_user_${i + 1}`, name: `N${i + 1}` }))
  assert.equal(replaceMentionKeys('@_user_1 @_user_10 @_user_11 @_user_99', mentions), '@N1 @N10 @N11 @_user_99')
})

test('truncateRunes caps by code points without splitting emoji / CJK', () => {
  assert.equal(truncateRunes('短文本', 10), '短文本')
  assert.equal(truncateRunes('一二三四五', 3), '一二…')
  const emoji = '😀😀😀😀'
  const out = truncateRunes(emoji, 3)
  assert.equal(out, '😀😀…')
  assert.equal(Array.from(out).length, 3)
})

test('parseRawMessageItems normalizes GET /im/v1/messages items', () => {
  const items = parseRawMessageItems([
    {
      message_id: 'om_child',
      msg_type: 'text',
      create_time: '1700000000123',
      upper_message_id: 'om_parent',
      sender: { id: 'ou_a', id_type: 'open_id', sender_type: 'user' },
      body: { content: text('hi @_user_1') },
      mentions: [{ key: '@_user_1', id: 'ou_b', id_type: 'open_id', name: 'Bob' }]
    },
    { msg_type: 'text' },
    'junk'
  ])
  assert.equal(items.length, 1)
  assert.deepEqual(items[0], {
    messageId: 'om_child',
    msgType: 'text',
    content: text('hi @_user_1'),
    createTimeMs: 1700000000123,
    senderId: 'ou_a',
    senderType: 'user',
    upperMessageId: 'om_parent',
    deleted: undefined,
    mentions: [{ key: '@_user_1', openId: 'ou_b', name: 'Bob' }]
  })
  assert.deepEqual(parseRawMessageItems(undefined), [])
})

test('expandMergeForward renders a chronological, anonymized transcript and fetches nested forwards lazily', async () => {
  const transport = new MockLarkTransport()
  transport.messageLookup.set('om_mf', [
    item({ messageId: 'om_mf', msgType: 'merge_forward', content: '{"content":"Merged"}' }),
    item({ messageId: 'om_c2', content: text('second'), createTimeMs: 2000, senderId: 'ou_b', upperMessageId: 'om_mf' }),
    item({
      messageId: 'om_c1',
      content: text('first @_user_1'),
      createTimeMs: 1000,
      senderId: 'ou_owner',
      upperMessageId: 'om_mf',
      mentions: [{ key: '@_user_1', name: 'Alice' }]
    }),
    item({ messageId: 'om_c3', msgType: 'image', content: '{"image_key":"k"}', createTimeMs: 3000, senderId: 'ou_c', upperMessageId: 'om_mf' }),
    item({ messageId: 'om_c4', msgType: 'file', content: '{"file_name":"spec.pdf"}', createTimeMs: 4000, senderId: 'cli_app', senderType: 'app', upperMessageId: 'om_mf' }),
    item({ messageId: 'om_nested', msgType: 'merge_forward', content: '{}', createTimeMs: 5000, senderId: 'ou_b', upperMessageId: 'om_mf' }),
    item({ messageId: 'om_gone', createTimeMs: 6000, senderId: 'ou_c', upperMessageId: 'om_mf', deleted: true })
  ])
  transport.messageLookup.set('om_nested', [
    item({ messageId: 'om_nested', msgType: 'merge_forward', content: '{}' }),
    item({ messageId: 'om_n1', content: text('deep\nline2'), createTimeMs: 10, senderId: 'ou_d', upperMessageId: 'om_nested' })
  ])

  const transcript = await expandMergeForward(transport, 'om_mf', new SenderLabeler('ou_owner'))
  assert.equal(
    transcript,
    [
      FORWARDED_HEADER,
      'Owner: first @Alice',
      'User 1: second',
      'User 2: [图片]',
      'Bot: [文件: spec.pdf]',
      'User 1: [合并转发聊天记录]',
      '  User 3: deep',
      '    line2',
      'User 2: [消息已撤回]'
    ].join('\n')
  )
  assert.deepEqual(transport.getMessageCalls, ['om_mf', 'om_nested'])
  assert.equal(/ou_|cli_app/.test(transcript), false, 'no Feishu ids leak into the transcript')
})

test('expandMergeForward guards cycles, depth, message count and rune caps', async () => {
  // Cycle: A contains B, B contains A.
  const cyc = new MockLarkTransport()
  cyc.messageLookup.set('om_a', [item({ messageId: 'om_b', msgType: 'merge_forward', upperMessageId: 'om_a' })])
  cyc.messageLookup.set('om_b', [item({ messageId: 'om_a', msgType: 'merge_forward', upperMessageId: 'om_b' })])
  const cycOut = await expandMergeForward(cyc, 'om_a')
  assert.match(cycOut, /循环引用/)
  assert.deepEqual(cyc.getMessageCalls, ['om_a', 'om_b'])

  // Depth: d1 > d2 > d3 > d4 — d4 is never fetched.
  const deep = new MockLarkTransport()
  for (const [parent, child] of [['d1', 'd2'], ['d2', 'd3'], ['d3', 'd4']]) {
    deep.messageLookup.set(parent, [item({ messageId: child, msgType: 'merge_forward', upperMessageId: parent })])
  }
  const deepOut = await expandMergeForward(deep, 'd1')
  assert.match(deepOut, /嵌套层级过深/)
  assert.deepEqual(deep.getMessageCalls, ['d1', 'd2', 'd3'])

  // Count + rune caps.
  const big = new MockLarkTransport()
  const many = Array.from({ length: 60 }, (_, i) =>
    item({ messageId: `m${i}`, content: text(i === 0 ? '长'.repeat(900) : `msg ${i}`), createTimeMs: i, upperMessageId: 'om_big' })
  )
  big.messageLookup.set('om_big', many)
  const bigOut = await expandMergeForward(big, 'om_big')
  const lines = bigOut.split('\n')
  assert.equal(lines.filter((l) => l.startsWith('User 1: ')).length, CONTEXT_LIMITS.maxMessages)
  assert.match(lines.at(-1) ?? '', /已达 50 条上限/)
  assert.equal(Array.from(lines[1]).length, 'User 1: '.length + CONTEXT_LIMITS.maxRunesPerMessage)
  assert.ok(Array.from(bigOut).length <= CONTEXT_LIMITS.maxRunesTotal)
})

test('fetchQuotedMessage quotes plain messages and expands a quoted merge_forward', async () => {
  const transport = new MockLarkTransport()
  transport.messageLookup.set('om_plain', [item({ messageId: 'om_plain', content: text('请看这个报错'), senderId: 'ou_x' })])
  assert.equal(await fetchQuotedMessage(transport, 'om_plain'), `${QUOTED_HEADER}\nUser 1: 请看这个报错`)

  transport.messageLookup.set('om_qmf', [
    item({ messageId: 'om_qmf', msgType: 'merge_forward', senderId: 'ou_x' }),
    item({ messageId: 'om_q1', content: text('a'), createTimeMs: 1, senderId: 'ou_y', upperMessageId: 'om_qmf' }),
    item({ messageId: 'om_q2', content: text('b'), createTimeMs: 2, senderId: 'ou_x', upperMessageId: 'om_qmf' })
  ])
  assert.equal(
    await fetchQuotedMessage(transport, 'om_qmf'),
    [QUOTED_HEADER, 'User 1: [合并转发聊天记录]', '  User 2: a', '  User 1: b'].join('\n')
  )
  assert.deepEqual(transport.getMessageCalls, ['om_plain', 'om_qmf'], 'children come from the same GET')
})

test('buildMessageContext degrades on API errors and timeouts; composePromptWithContext orders blocks', async () => {
  // No parent, not a forward -> no lookups at all.
  const idle = new MockLarkTransport()
  assert.deepEqual(await buildMessageContext({ transport: idle, msg: incoming() }), {})
  assert.equal(idle.getMessageCalls.length, 0)

  // Permission error (e.g. missing im:message:readonly) -> short notes, never throws.
  const denied = new MockLarkTransport()
  denied.messageLookup.set('om_parent', new Error('code=230027 permission denied'))
  const logs: string[] = []
  const ctx = await buildMessageContext({
    transport: denied,
    msg: incoming({ messageId: 'om_fw', messageType: 'merge_forward', parentId: 'om_parent' }),
    log: (m) => logs.push(m)
  })
  assert.equal(ctx.quoted, `${QUOTED_HEADER}\n(无法获取引用消息内容)`)
  assert.equal(ctx.forwarded, `${FORWARDED_HEADER}\n(无法展开合并转发内容)`)
  assert.equal(logs.length, 2)

  // Hung API -> bounded by timeout.
  const hung = new MockLarkTransport()
  hung.getMessage = () => new Promise<LarkMessageItem[]>(() => undefined)
  const started = Date.now()
  const slow = await buildMessageContext({ transport: hung, msg: incoming({ parentId: 'om_p' }), timeoutMs: 30 })
  assert.ok(Date.now() - started < 2000)
  assert.equal(slow.quoted, `${QUOTED_HEADER}\n(获取引用消息超时)`)
  assert.equal(slow.forwarded, undefined)

  // Third-party context is fenced as untrusted data; the Owner's request stays separate.
  const fence = (blocks: string[], task: string) =>
    [UNTRUSTED_CONTEXT_OPEN, ...blocks, UNTRUSTED_CONTEXT_CLOSE, '', OWNER_REQUEST_HEADER, task].join('\n')
  assert.equal(composePromptWithContext('总结', { quoted: 'Q' }, false), fence(['Q'], '总结'))
  // A bare merge_forward never turns the transcript into the request: fixed read-only task.
  assert.equal(composePromptWithContext('[合并转发聊天记录]', { forwarded: 'F' }, true), fence(['F'], BARE_FORWARD_TASK))
  assert.equal(composePromptWithContext('[合并转发聊天记录]', { quoted: 'Q', forwarded: 'F' }, true), fence(['Q', 'F'], BARE_FORWARD_TASK))
  assert.equal(composePromptWithContext('总结', {}, false), '总结')
})

test('stage card adds source note + localized AppLink button only for owner-DM replies', () => {
  assert.equal(
    buildChatAppLink('https://open.feishu.cn', 'oc_grp/1'),
    'https://applink.feishu.cn/client/chat/open?openChatId=oc_grp%2F1'
  )
  assert.equal(
    buildChatAppLink('https://open.larksuite.com', 'oc_g'),
    'https://applink.larksuite.com/client/chat/open?openChatId=oc_g'
  )
  const base = { stage: 'completed' as const, botName: 'Rotta', requestId: 'req_1', promptPreview: 'p', finalAnswer: 'done' }
  const plain = JSON.stringify(buildStageCard(base))
  assert.equal(/applink|open_url/.test(plain), false)
  const dm = buildStageCard({ ...base, source: { chatId: 'oc_grp', domain: 'https://open.feishu.cn' } })
  const elements = (dm.body as { elements: Array<Record<string, unknown>> }).elements
  const button = elements.find((e) => e.tag === 'button')
  assert.ok(button)
  assert.deepEqual(button.behaviors, [
    { type: 'open_url', default_url: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_grp' }
  ])
})

test('FeishuDirectTransport getMessage / sendCard call the IM v1 REST endpoints and surface API errors', async () => {
  const calls: Array<{ url: string; method: string; body?: unknown }> = []
  let nextBody: unknown = {}
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url)
    calls.push({ url: u, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined })
    if (u.endsWith('/tenant_access_token/internal')) {
      return new Response(JSON.stringify({ code: 0, tenant_access_token: 't-1', expire: 7200 }))
    }
    return new Response(JSON.stringify(nextBody))
  }) as typeof fetch
  const transport = new FeishuDirectTransport({ appId: 'cli_x', appSecret: 's', domain: 'https://open.feishu.cn/', fetchImpl })

  nextBody = {
    code: 0,
    data: {
      items: [
        { message_id: 'om_1', msg_type: 'merge_forward', body: { content: '{}' }, create_time: '1' },
        { message_id: 'om_2', msg_type: 'text', body: { content: text('x') }, upper_message_id: 'om_1', sender: { id: 'ou_a', sender_type: 'user' } }
      ]
    }
  }
  const items = await transport.getMessage('om_1')
  assert.equal(items.length, 2)
  assert.equal(items[1].upperMessageId, 'om_1')
  const get = calls.at(-1)!
  assert.equal(get.method, 'GET')
  assert.equal(get.url, 'https://open.feishu.cn/open-apis/im/v1/messages/om_1')

  nextBody = { code: 0, data: { message_id: 'om_sent' } }
  const sent = await transport.sendCard({ target: { receiveIdType: 'open_id', receiveId: 'ou_owner' }, card: { a: 1 }, uuid: 'u-1' })
  assert.equal(sent.messageId, 'om_sent')
  const post = calls.at(-1)!
  assert.equal(post.method, 'POST')
  assert.equal(post.url, 'https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=open_id')
  assert.deepEqual(post.body, { receive_id: 'ou_owner', msg_type: 'interactive', content: '{"a":1}', uuid: 'u-1' })

  nextBody = { code: 230027, msg: 'Lack of necessary permissions' }
  await assert.rejects(transport.getMessage('om_1'), /230027/)
})

test('FeishuNodeSdkTransport getMessage / sendCard map to im.message.get / create and throw on business errors', async () => {
  const calls: Array<{ op: string; req: unknown }> = []
  let getRes: unknown = {}
  let createRes: unknown = {}
  class FakeClient {
    im = {
      message: {
        reply: async () => ({}),
        patch: async () => ({}),
        get: async (req: unknown) => {
          calls.push({ op: 'get', req })
          return getRes
        },
        create: async (req: unknown) => {
          calls.push({ op: 'create', req })
          return createRes
        }
      },
      messageReaction: { create: async () => ({}), delete: async () => ({}) }
    }
  }
  const sdk = { Client: FakeClient, WSClient: class {}, EventDispatcher: class {} }
  const transport = new FeishuNodeSdkTransport(
    sdk as unknown as ConstructorParameters<typeof FeishuNodeSdkTransport>[0],
    { appId: 'cli_x', appSecret: 's', domain: 'https://open.feishu.cn' }
  )

  getRes = { code: 0, data: { items: [{ message_id: 'om_q', msg_type: 'text', body: { content: text('hi') } }] } }
  const items = await transport.getMessage('om_q')
  assert.equal(items[0].messageId, 'om_q')
  assert.deepEqual(calls.at(-1), { op: 'get', req: { path: { message_id: 'om_q' } } })

  createRes = { code: 0, data: { message_id: 'om_dm' } }
  const sent = await transport.sendCard({ target: { receiveIdType: 'chat_id', receiveId: 'oc_dm' }, card: { b: 2 } })
  assert.equal(sent.messageId, 'om_dm')
  assert.deepEqual(calls.at(-1), {
    op: 'create',
    req: { params: { receive_id_type: 'chat_id' }, data: { receive_id: 'oc_dm', msg_type: 'interactive', content: '{"b":2}' } }
  })

  getRes = { code: 230027, msg: 'no permission' }
  await assert.rejects(transport.getMessage('om_q'), /230027/)
})
