// Group items (design v2): ack-only group requests, Bot-chosen reply mode, thread bindings and
// stickiness, item cards, decision cards + card callbacks, per-group routing, group discovery and
// the scope / callback helper.
import { gunzipSync } from 'node:zlib'
import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import type { BotDispatchOptions, BotDispatchPayload, BotDispatcher } from './bot/webhook-dispatcher'
import { buildConversationKey, evaluateIncomingMessage } from './guard'
import { CARD_ACTION_EVENT_TYPE, parseCardActionEvent } from './lark/card-action'
import { FeishuDirectTransport } from './lark/feishu-transport'
import { buildItemCard, normalizeAskInput, normalizeItemCardSpec } from './lark/item-cards'
import { FeishuNodeSdkTransport } from './lark/node-sdk-transport'
import { FRAME_METHOD_DATA, marshalPbbp2Frame, unmarshalPbbp2Frame } from './lark/pbbp2-frame'
import type { LarkCardAction, LarkCardActionResponse, LarkIncomingMessage } from './lark/types'
import { MockLarkTransport } from './mock-transport'
import { appendAllowedChatId, parseAllowedGroups, routesForChat } from './routes'
import {
  AUTOMATION_GROUP_TRIGGER,
  AUTOMATION_MAX_PICK_PATHS,
  AUTOMATION_PROMPT,
  AUTOMATION_TRIGGER,
  buildAutomationCommand,
  buildGroupAutomationCommand
} from './setup-guide'
import type { OwnerPairingState } from './types'
import * as main from './worker'
import { getActiveBridgeController, SECRET_APP_SECRET, setWorkerTestOverrides } from './worker'

const NOW = 1_795_666_800_000
const BOT = [{ key: '@_user_1', openId: 'ou_bot_demo', name: 'Rotta' }]
const OWNER: OwnerPairingState = { ownerOpenId: 'ou_owner', ownerDmChatId: 'oc_owner_dm', pairedAt: NOW - 1000 }

function msg(overrides: Partial<LarkIncomingMessage> = {}): LarkIncomingMessage {
  return {
    messageId: 'om_x',
    chatId: 'oc_grp',
    chatType: 'group',
    senderOpenId: 'ou_owner',
    senderType: 'user',
    messageType: 'text',
    rawContent: '{}',
    text: '',
    mentions: [],
    createTimeMs: NOW,
    ...overrides
  }
}

/** `@bot <text>` from the Owner in the allowlisted group. */
function at(text: string, overrides: Partial<LarkIncomingMessage> = {}): LarkIncomingMessage {
  return msg({ text: `@_user_1 ${text}`, mentions: BOT, ...overrides })
}

function threadKey(threadId: string, targetBot = 'Rotta', chatId = 'oc_grp'): string {
  return buildConversationKey({
    domain: 'https://open.feishu.cn',
    appId: 'cli_team_app',
    targetBot,
    chatId,
    chatType: 'group',
    threadId,
    messageId: 'unused'
  }).conversationKey
}

/** Every button text on a card (buttons nested in column sets and forms included). */
function buttons(card: unknown): Array<{ text: string; type?: string; value?: Record<string, unknown> }> {
  const out: Array<{ text: string; type?: string; value?: Record<string, unknown> }> = []
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(walk)
    if (!node || typeof node !== 'object') return
    const rec = node as Record<string, unknown>
    if (rec.tag === 'button') {
      const behaviors = rec.behaviors as Array<{ value?: Record<string, unknown> }> | undefined
      out.push({
        text: (rec.text as { content: string }).content,
        type: rec.type as string | undefined,
        value: behaviors?.[0]?.value
      })
    }
    Object.values(rec).forEach(walk)
  }
  walk(card)
  return out
}

async function setup(options: {
  settings?: Record<string, string | number | boolean>
  owner?: OwnerPairingState
  transport?: MockLarkTransport
  host?: ReturnType<typeof mockHost>
} = {}) {
  let fakeNow = NOW
  const transport = options.transport ?? new MockLarkTransport({ botOpenId: 'ou_bot_demo' })
  const dispatched: Array<{ payload: BotDispatchPayload; webhookUrl?: string }> = []
  const webhook = { down: false }
  const dispatcher: BotDispatcher = {
    async dispatch(payload: BotDispatchPayload, opts?: BotDispatchOptions) {
      dispatched.push({ payload, webhookUrl: opts?.webhookUrl })
      return webhook.down
        ? { accepted: false, statusCode: 503, attempts: 3, error: 'Orca Webhook 返回 HTTP 503（已重试 3 次）' }
        : { accepted: true, statusCode: 200, attempts: 1 }
    }
  }
  setWorkerTestOverrides({
    createTransport: async () => transport,
    createDispatcher: () => dispatcher,
    startCallbackServer: false,
    now: () => fakeNow
  })
  const host =
    options.host ??
    mockHost({
      settings: {
        appId: 'cli_team_app',
        domain: 'https://open.feishu.cn',
        targetBot: 'Rotta',
        webhookUrl: 'https://orca.local/webhook/rotta',
        botRoutes: 'ayuta=https://orca.local/webhook/ayuta',
        allowedChatIds: 'oc_grp',
        requestTimeoutSec: 60,
        autoConnect: true,
        ...options.settings
      },
      secrets: { [SECRET_APP_SECRET]: 'sec_test_123' },
      storage: { 'bridge:owner:v1': (options.owner ?? OWNER) as Record<string, string | number> }
    })
  const worker = await mountWorker(main, { host })
  const controller = getActiveBridgeController()
  assert.ok(controller)
  return {
    worker,
    host,
    transport,
    dispatched,
    controller,
    engine: controller.engine,
    webhook,
    advance: (ms: number) => (fakeNow += ms)
  }
}

/** Owner @bot request in the group, then a thread opened for it. */
async function openThread(
  ctx: Awaited<ReturnType<typeof setup>>,
  messageId: string,
  itemCard?: Record<string, unknown>
) {
  await ctx.transport.simulateIncoming(at('建个事项跟进', { messageId }))
  const requestId = ctx.dispatched.at(-1)!.payload.request_id
  const opened = await ctx.engine.handleBotOpenThread({ requestId, introMarkdown: '已建事项，进展在这个话题里同步。', itemCard })
  assert.equal(opened.ok, true, opened.message)
  return { requestId, key: opened.conversation_key!, threadId: opened.thread_id!, opened }
}

function action(overrides: Partial<LarkCardAction>): LarkCardAction {
  return { operatorOpenId: 'ou_owner', chatId: 'oc_grp', value: {}, ...overrides }
}

afterEach(async () => {
  await main.deactivate()
  setWorkerTestOverrides(null)
})

test('step 1: guard — Owner @bot goes to the default Bot (or the thread Bot); stickiness only for the Owner in bound threads', () => {
  const ctx = {
    ownerState: { ownerOpenId: 'ou_owner' },
    allowedChatIds: ['oc_grp'],
    defaultRoute: { name: 'Rotta', webhookUrl: 'https://w/r', isDefault: true },
    routes: [
      { name: 'Rotta', webhookUrl: 'https://w/r', isDefault: true },
      { name: 'ayuta', webhookUrl: 'https://w/a', isDefault: false }
    ],
    botOpenId: 'ou_bot_demo',
    now: 0
  }
  const sticky = { ...ctx, stickyThread: { targetBot: 'ayuta' } }
  const ignored = { action: 'ignore', reason: 'group_missing_mention_or_prefix' }

  const plain = evaluateIncomingMessage(at('帮我看下构建'), ctx)
  assert.equal(plain.action, 'dispatch')
  assert.equal(plain.action === 'dispatch' && plain.targetBot, 'Rotta')
  assert.equal(plain.action === 'dispatch' && plain.promptText, '帮我看下构建')
  // The bot's own mention placeholder is dropped anywhere in the text; others are kept.
  const mid = evaluateIncomingMessage(
    msg({ text: '看下 @_user_2 的 PR @_user_1', mentions: [...BOT, { key: '@_user_2', openId: 'ou_alice', name: 'Alice' }] }),
    ctx
  )
  assert.equal(mid.action === 'dispatch' && mid.promptText, '看下 @_user_2 的 PR')
  // Explicit routes still win; unknown routes get a hint instead of reaching another Bot.
  const routed = evaluateIncomingMessage(at('/AYUTA 修 flaky'), ctx)
  assert.equal(routed.action === 'dispatch' && routed.targetBot, 'ayuta')
  const unknown = evaluateIncomingMessage(at('/MyBot2 不误匹配'), ctx)
  assert.equal(unknown.action, 'reply_only')
  assert.match(unknown.action === 'reply_only' ? unknown.replyText : '', /没有名为 `\/MyBot2`/)
  assert.equal(evaluateIncomingMessage(at(''), ctx).action, 'reply_only')
  // Non-owner: plain @bot is silent, explicit @bot /<BotName> is refused.
  assert.deepEqual(evaluateIncomingMessage(at('帮我', { senderOpenId: 'ou_peer' }), ctx), ignored)
  assert.equal(evaluateIncomingMessage(at('/Rotta 删库', { senderOpenId: 'ou_peer' }), ctx).action, 'reply_only')
  // Not allowlisted: ignored.
  assert.deepEqual(evaluateIncomingMessage(at('hi', { chatId: 'oc_other' }), ctx), { action: 'ignore', reason: 'group_not_allowed' })

  // Thread stickiness: Owner replies without @bot go to the thread's Bot; nobody else, nowhere else.
  const reply = evaluateIncomingMessage(msg({ text: '这个方案可以' }), sticky)
  assert.equal(reply.action === 'dispatch' && reply.targetBot, 'ayuta')
  assert.equal(reply.action === 'dispatch' && reply.webhookUrl, 'https://w/a')
  assert.deepEqual(evaluateIncomingMessage(msg({ text: '这个方案可以' }), ctx), ignored)
  assert.deepEqual(evaluateIncomingMessage(msg({ text: '我也觉得', senderOpenId: 'ou_peer' }), sticky), ignored)
  // In the thread, `@bot <text>` also goes to the thread's Bot, and `/Rotta` (no @) is an explicit route.
  const mentioned = evaluateIncomingMessage(at('继续'), sticky)
  assert.equal(mentioned.action === 'dispatch' && mentioned.targetBot, 'ayuta')
  const explicit = evaluateIncomingMessage(msg({ text: '/Rotta 换你来' }), sticky)
  assert.equal(explicit.action === 'dispatch' && explicit.targetBot, 'Rotta')
  // A thread whose Bot left the route table says so instead of misrouting.
  const gone = evaluateIncomingMessage(msg({ text: '继续' }), { ...ctx, stickyThread: { targetBot: 'Removed' } })
  assert.equal(gone.action === 'reply_only' && gone.reason, 'route_missing')
})

test('step 1: a group @-message only gets OnIt; progress stays in the panel; DMs keep the progress card', async () => {
  const { worker, transport, dispatched, engine } = await setup()
  await transport.simulateIncoming(at('帮我查一下今天的构建', { messageId: 'om_g1' }))
  assert.equal(dispatched.length, 1)
  const payload = dispatched[0].payload
  assert.equal(payload.target_bot, 'Rotta')
  assert.equal(payload.text, '帮我查一下今天的构建')
  assert.equal(payload.chat_type, 'group')
  assert.equal(payload.chat_name, '')
  assert.equal(payload.message_id, 'om_g1')
  assert.equal(payload.source, 'message')
  assert.equal(payload.thread_bound, undefined)
  assert.equal(dispatched[0].webhookUrl, 'https://orca.local/webhook/rotta')
  assert.deepEqual(
    transport.reactions.map((r) => [r.action, r.messageId, r.emojiType]),
    [['add', 'om_g1', 'OnIt']]
  )
  assert.equal(transport.cardReplies.length + transport.textReplies.length + transport.sentCards.length, 0)

  // Progress before a reply mode is chosen: kept in the record / panel, nothing posted in the group.
  const progress = await engine.handleBotProgress({ requestId: payload.request_id, text: '正在拉取构建日志', stage: '分析' })
  assert.equal(progress.ok, true)
  assert.equal(transport.cardReplies.length, 0)
  const snap = await worker.request('bridge.getSnapshot')
  assert.equal(snap.recentRequests[0].status, 'dispatched')

  // DM behaviour is unchanged: OnIt + progress card replied to the message.
  await transport.simulateIncoming(msg({ messageId: 'om_dm', chatId: 'oc_owner_dm', chatType: 'p2p', text: '私聊需求' }))
  assert.equal(dispatched.at(-1)?.payload.chat_name, '私聊')
  assert.equal(transport.cardReplies.length, 1)
  assert.equal(transport.cardReplies[0].targetMessageId, 'om_dm')
  assert.equal(transport.cardReplies[0].replyInThread, false)
  assert.ok((transport.cardReplies[0].card as { header?: unknown }).header, 'DM cards keep their header')
})

test('step 2: complete answers inline by default; reply_mode "thread" opens and binds a thread', async () => {
  const { transport, dispatched, engine, controller } = await setup()
  await transport.simulateIncoming(at('一句话的问题', { messageId: 'om_quick' }))
  const quick = await engine.handleBotComplete({ requestId: dispatched[0].payload.request_id, answer: '快答：没问题' })
  assert.equal(quick.ok, true)
  assert.equal(quick.reply_mode, 'inline')
  assert.equal(quick.conversation_key, undefined)
  const inline = transport.cardReplies.at(-1)!
  assert.equal(inline.targetMessageId, 'om_quick')
  assert.equal(inline.replyInThread, false)
  assert.equal((inline.card as { header?: unknown }).header, undefined, 'group answers are compact')
  assert.match(JSON.stringify(inline.card), /快答：没问题/)
  assert.deepEqual(
    transport.reactions.filter((r) => r.messageId === 'om_quick').map((r) => [r.action, r.emojiType ?? '']),
    [
      ['add', 'OnIt'],
      ['delete', ''],
      ['add', 'DONE']
    ]
  )

  await transport.simulateIncoming(at('一件要跟进的活', { messageId: 'om_big' }))
  const big = await engine.handleBotComplete({
    requestId: dispatched[1].payload.request_id,
    answer: '已开工，进展在话题里',
    replyMode: 'thread'
  })
  assert.equal(big.ok, true)
  assert.equal(big.reply_mode, 'thread')
  assert.equal(big.thread_id, 'omt_reply_om_big')
  assert.equal(big.conversation_key, threadKey('omt_reply_om_big'))
  assert.match(big.thread_link ?? '', /^https:\/\/applink\.feishu\.cn\/client\/thread\/open\?/)
  assert.match(big.thread_link ?? '', /openthreadid=omt_reply_om_big/)
  assert.match(big.thread_link ?? '', /open_chat_id=oc_grp/)
  const threaded = transport.cardReplies.at(-1)!
  assert.equal(threaded.targetMessageId, 'om_big')
  assert.equal(threaded.replyInThread, true)
  const binding = controller.store.getThread(big.conversation_key!)
  assert.equal(binding?.threadId, 'omt_reply_om_big')
  assert.equal(binding?.anchorMessageId, 'om_big')
  assert.equal(controller.store.getBinding(big.conversation_key!)?.threadOrRootId, 'thread:omt_reply_om_big')
})

test('step 2: lark_bridge_open_thread posts the item card first, binds the thread, is idempotent; progress then lands in the thread', async () => {
  const ctx = await setup()
  const { transport, engine, controller } = ctx
  await transport.simulateIncoming(at('修复 flaky 测试并跟进', { messageId: 'om_item' }))
  const requestId = ctx.dispatched[0].payload.request_id
  await engine.handleBotProgress({ requestId, text: '分析中' })
  assert.equal(transport.cardReplies.length, 0)

  const opened = await engine.handleBotOpenThread({
    requestId,
    introMarkdown: '已建事项，进展在这里同步。',
    itemCard: {
      title: '修复 flaky 测试',
      status: 'in progress',
      done_means: 'CI 连续 3 次通过',
      links: [{ label: 'Orca 事项', url: 'https://orca.example/items/42' }]
    }
  })
  assert.equal(opened.ok, true)
  assert.equal(opened.conversation_key, threadKey('omt_reply_om_item'))
  assert.equal(opened.item_card_message_id, transport.cardReplies[0].replyMessageId)
  assert.equal(transport.cardReplies.length, 2)
  const [itemCard, intro] = transport.cardReplies
  for (const reply of [itemCard, intro]) {
    assert.equal(reply.targetMessageId, 'om_item')
    assert.equal(reply.replyInThread, true)
  }
  assert.equal((itemCard.card as { header: { title: { content: string } } }).header.title.content, '修复 flaky 测试')
  assert.deepEqual(buttons(itemCard.card).map((b) => b.text), ['完成', '暂缓', '取消'])
  assert.match(JSON.stringify(itemCard.card), /CI 连续 3 次通过/)
  assert.match(JSON.stringify(itemCard.card), /\[Orca 事项\]\(https:\/\/orca\.example\/items\/42\)/)
  assert.match(JSON.stringify(intro.card), /已建事项/)
  assert.equal(controller.store.getThread(opened.conversation_key!)?.itemCard?.spec.status, 'in_progress')

  const again = await engine.handleBotOpenThread({ requestId, introMarkdown: '再开一次' })
  assert.equal(again.already_open, true)
  assert.equal(again.conversation_key, opened.conversation_key)
  assert.equal(transport.cardReplies.length, 2, 'nothing new is posted')

  await engine.handleBotProgress({ requestId, text: '跑测试' })
  assert.equal(transport.cardReplies.length, 3)
  const progressCard = transport.cardReplies[2]
  assert.equal(progressCard.replyInThread, true)
  const done = await engine.handleBotComplete({ requestId, answer: '修好了' })
  assert.equal(done.reply_mode, 'thread')
  assert.equal(done.conversation_key, opened.conversation_key)
  assert.equal(transport.cardPatches.at(-1)?.messageId, progressCard.replyMessageId)
  assert.match(JSON.stringify(transport.cardPatches.at(-1)?.card), /修好了/)
})

test('step 2: open_thread refuses DMs, owner-dm requests and a refused thread without posting in the group', async () => {
  const ctx = await setup()
  const { transport, engine } = ctx
  await transport.simulateIncoming(msg({ messageId: 'om_dm', chatId: 'oc_owner_dm', chatType: 'p2p', text: '私聊' }))
  const dm = await engine.handleBotOpenThread({ requestId: ctx.dispatched[0].payload.request_id, introMarkdown: 'x' })
  assert.equal(dm.code, 'invalid_params')
  assert.equal((await engine.handleBotOpenThread({ requestId: 'req_unknown', introMarkdown: 'x' })).code, 'not_found')
  const badCard = await engine.handleBotOpenThread({
    requestId: ctx.dispatched[0].payload.request_id,
    introMarkdown: 'x',
    itemCard: { title: 't', status: 'someday' }
  })
  assert.equal(badCard.code, 'invalid_params')

  transport.failThreadReplyForMessageIds.add('om_refused')
  await transport.simulateIncoming(at('开不了话题的消息', { messageId: 'om_refused' }))
  const before = transport.cardReplies.length
  const refused = await engine.handleBotOpenThread({ requestId: ctx.dispatched.at(-1)!.payload.request_id, introMarkdown: 'x' })
  assert.equal(refused.code, 'delivery_failed')
  assert.equal(transport.cardReplies.length, before, 'no quoted-reply fallback in the group')
  assert.equal(transport.sentCards.length, 0)

  await main.deactivate()
  const ownerDm = await setup({ settings: { groupReplyMode: 'owner-dm' } })
  await ownerDm.transport.simulateIncoming(at('私密模式', { messageId: 'om_private' }))
  const forbidden = await ownerDm.engine.handleBotOpenThread({
    requestId: ownerDm.dispatched[0].payload.request_id,
    introMarkdown: 'x'
  })
  assert.equal(forbidden.code, 'forbidden')
  assert.equal(ownerDm.transport.cardReplies.length, 0)
})

test('steps 3+4: thread binding survives a restart; only the Owner is sticky; notify posts strictly into the thread', async () => {
  const ctx = await setup()
  const { key, threadId } = await openThread(ctx, 'om_root')
  const { transport, dispatched } = ctx

  // The Owner's plain reply in the thread (no @bot) is a comment for the thread's Bot.
  await transport.simulateIncoming(msg({ messageId: 'om_t1', threadId, rootId: 'om_root', text: '这个方案可以' }))
  assert.equal(dispatched.length, 2)
  const sticky = dispatched[1].payload
  assert.equal(sticky.conversation_key, key)
  assert.equal(sticky.thread_bound, true)
  assert.equal(sticky.thread_id, threadId)
  assert.match(sticky.thread_link ?? '', /openthreadid=omt_reply_om_root/)
  assert.equal(sticky.text, '这个方案可以')
  assert.ok(transport.reactions.some((r) => r.messageId === 'om_t1' && r.emojiType === 'OnIt'))
  const snap = await ctx.worker.request('bridge.getSnapshot')
  assert.ok(snap.signals?.groupMsgSeenAt, 'a group message without @bot proves im:message.group_msg')

  // Others in the thread, the Owner outside it, and other threads are silently ignored.
  const repliesBefore = transport.textReplies.length + transport.cardReplies.length
  await transport.simulateIncoming(msg({ messageId: 'om_peer', threadId, text: '我也觉得', senderOpenId: 'ou_peer' }))
  await transport.simulateIncoming(at('帮我', { messageId: 'om_peer_at', threadId, senderOpenId: 'ou_peer' }))
  await transport.simulateIncoming(msg({ messageId: 'om_top', text: '群里随便说一句' }))
  await transport.simulateIncoming(msg({ messageId: 'om_other_thread', threadId: 'omt_human', text: '别的话题' }))
  assert.equal(dispatched.length, 2)
  assert.equal(transport.textReplies.length + transport.cardReplies.length, repliesBefore)

  // `@bot /ayuta` inside the thread routes explicitly, with ayuta's own key.
  await transport.simulateIncoming(at('/ayuta 你也看看', { messageId: 'om_t2', threadId }))
  assert.equal(dispatched[2].payload.target_bot, 'ayuta')
  assert.notEqual(dispatched[2].payload.conversation_key, key)
  assert.equal(dispatched[2].payload.thread_bound, undefined)

  // The answer to a thread reply stays in the thread.
  const answered = await ctx.engine.handleBotComplete({ requestId: sticky.request_id, answer: '收到，继续' })
  assert.equal(answered.reply_mode, 'thread')
  assert.equal(transport.cardReplies.at(-1)?.targetMessageId, 'om_t1')
  assert.equal(transport.cardReplies.at(-1)?.replyInThread, true)

  // Notify by the thread key replies inside the thread (anchored on the root), never in the main chat.
  const notified = await ctx.engine.handleBotNotify({ conversationKey: key, text: 'worker 跑完了' })
  assert.equal(notified.ok, true)
  assert.equal(transport.cardReplies.at(-1)?.targetMessageId, 'om_root')
  assert.equal(transport.cardReplies.at(-1)?.replyInThread, true)
  transport.failThreadReplyForMessageIds.add('om_root')
  const refused = await ctx.engine.handleBotNotify({ conversationKey: key, text: '不能落到群里' })
  assert.equal(refused.code, 'delivery_failed')
  assert.equal(transport.sentCards.length, 0, 'no main-chat fallback for a bound thread')

  // Restart: the binding is persisted in plugin storage and stickiness keeps working.
  await ctx.worker.deactivate()
  const restarted = await setup({ host: ctx.host })
  await restarted.transport.simulateIncoming(msg({ messageId: 'om_t3', threadId, rootId: 'om_root', text: '重启后继续' }))
  assert.equal(restarted.dispatched.length, 1)
  assert.equal(restarted.dispatched[0].payload.conversation_key, key)
  assert.equal(restarted.dispatched[0].payload.thread_bound, true)
  const restartedSnap = await restarted.worker.request('bridge.getSnapshot')
  assert.equal(restartedSnap.stats.threadsCount, 1)
  assert.equal(restartedSnap.threads?.[0].conversationKey, key)
})

test('step 5: item card is posted once and patched in place; done/canceled keep only 重开; validation', async () => {
  const ctx = await setup()
  const { key } = await openThread(ctx, 'om_root')
  const { transport, engine, controller } = ctx

  const first = await engine.handleBotItemCard({ conversationKey: key, card: { title: '发版', status: 'planned' } })
  assert.equal(first.ok, true)
  assert.equal(first.created, true)
  const posted = transport.cardReplies.at(-1)!
  assert.equal(posted.targetMessageId, 'om_root')
  assert.equal(posted.replyInThread, true)
  assert.equal(first.message_id, posted.replyMessageId)

  const second = await engine.handleBotItemCard({
    conversationKey: key,
    card: { title: '发版', status: 'needs_you', question: '周五还是周一发？', description: '2.3 版本' }
  })
  assert.equal(second.created, false)
  assert.equal(transport.cardPatches.at(-1)?.messageId, posted.replyMessageId)
  assert.match(JSON.stringify(transport.cardPatches.at(-1)?.card), /周五还是周一发/)
  assert.deepEqual(buttons(transport.cardPatches.at(-1)?.card).map((b) => b.text), ['完成', '暂缓', '取消'])

  for (const status of ['done', 'canceled', 'cancelled']) {
    await engine.handleBotItemCard({ conversationKey: key, card: { title: '发版', status } })
    assert.deepEqual(buttons(transport.cardPatches.at(-1)?.card).map((b) => b.text), ['重开'])
  }
  assert.equal(controller.store.getThread(key)?.itemCard?.spec.status, 'canceled')

  // A recalled card is re-posted (and the new message id is kept).
  transport.failPatchForMessageIds.add(posted.replyMessageId)
  const reposted = await engine.handleBotItemCard({ conversationKey: key, card: { title: '发版', status: 'in_progress' } })
  assert.equal(reposted.created, true)
  assert.notEqual(reposted.message_id, posted.replyMessageId)
  assert.equal(controller.store.getThread(key)?.itemCard?.messageId, reposted.message_id)

  assert.equal((await engine.handleBotItemCard({ conversationKey: 'conv_nope', card: { title: 'x', status: 'done' } })).code, 'not_found')
  assert.equal((await engine.handleBotItemCard({ conversationKey: key, card: { title: 'x', status: 'later' } })).code, 'invalid_params')
  assert.equal((await engine.handleBotItemCard({ conversationKey: key, card: { status: 'done' } })).code, 'invalid_params')

  // A group taken off the allowlist can no longer be written to.
  await ctx.worker.request('bridge.updateSettings', { allowedChatIds: '' })
  assert.equal((await engine.handleBotItemCard({ conversationKey: key, card: { title: 'x', status: 'done' } })).code, 'forbidden')
})

test('step 6: decision card — Owner-only, answered once, dispatched as [按钮] with structured fields', async () => {
  const ctx = await setup()
  const { key, threadId } = await openThread(ctx, 'om_root')
  const { transport, engine, dispatched, controller } = ctx

  const asked = await engine.handleBotAsk({
    conversationKey: key,
    args: { question: '用哪个方案？', options: [{ label: '方案A', detail: '快但粗' }, { label: '方案B' }], recommended_index: 1 }
  })
  assert.equal(asked.ok, true)
  const card = transport.cardReplies.at(-1)!
  assert.equal(card.targetMessageId, 'om_root')
  assert.equal(card.replyInThread, true)
  assert.deepEqual(
    buttons(card.card).map((b) => [b.text, b.type]),
    [
      ['方案A', 'default'],
      ['方案B（推荐）', 'primary_filled']
    ]
  )
  const value = (i: number) => ({ lbb: 1, kind: 'ask', q: asked.question_id, i })

  const stranger = await transport.simulateCardAction(action({ operatorOpenId: 'ou_peer', messageId: asked.message_id, value: value(0) }))
  assert.equal(stranger.toast?.type, 'warning')
  assert.equal(stranger.card, undefined)
  assert.equal(dispatched.length, 1)
  assert.equal(controller.store.getQuestion(asked.question_id!)?.answered, undefined)

  const notOurs = await transport.simulateCardAction(action({ messageId: asked.message_id, value: { foo: 1 } }))
  assert.deepEqual(notOurs, {})

  const chosen = await transport.simulateCardAction(action({ messageId: asked.message_id, value: value(0) }))
  assert.equal(chosen.toast?.type, 'success')
  const answeredCard = JSON.stringify(chosen.card)
  assert.match(answeredCard, /Owner 于 .* 选择了：\*\*方案A\*\*/)
  assert.equal(buttons(chosen.card?.data).length, 0, 'answered cards have no buttons')
  assert.equal(dispatched.length, 2)
  const press = dispatched[1].payload
  assert.equal(press.text, '[按钮] 选择：方案A')
  assert.equal(press.source, 'card_action')
  assert.equal(press.action, 'answer')
  assert.equal(press.question_id, asked.question_id)
  assert.deepEqual(press.option_labels, ['方案A'])
  assert.equal(press.conversation_key, key)
  assert.equal(press.thread_bound, true)
  assert.equal(press.thread_id, threadId)
  assert.equal(dispatched[1].webhookUrl, 'https://orca.local/webhook/rotta')

  const twice = await transport.simulateCardAction(action({ messageId: asked.message_id, value: value(1) }))
  assert.equal(twice.toast?.type, 'info')
  assert.match(JSON.stringify(twice.card), /方案A/)
  assert.equal(dispatched.length, 2, 'cannot be answered twice')

  // The Bot answers the button request inside the thread.
  const reply = await engine.handleBotComplete({ requestId: press.request_id, answer: '好，按方案A' })
  assert.equal(reply.reply_mode, 'thread')
  assert.equal(transport.cardReplies.at(-1)?.targetMessageId, asked.message_id)
  assert.equal(transport.cardReplies.at(-1)?.replyInThread, true)

  // Forged / stale references are rejected.
  const forged = await transport.simulateCardAction(action({ messageId: 'om_other_card', value: value(0) }))
  assert.equal(forged.toast?.type, 'error')
  const another = await engine.handleBotAsk({ conversationKey: key, args: { question: '再问一个', options: ['甲', '乙'] } })
  const outOfRange = await transport.simulateCardAction(
    action({ messageId: another.message_id, value: { lbb: 1, kind: 'ask', q: another.question_id, i: 9 } })
  )
  assert.equal(outOfRange.toast?.type, 'warning')

  assert.equal((await engine.handleBotAsk({ conversationKey: 'conv_nope', args: { question: 'q', options: ['a'] } })).code, 'not_found')
  assert.equal((await engine.handleBotAsk({ conversationKey: key, args: { question: 'q', options: [] } })).code, 'invalid_params')
})

test('step 6: multi-select decision cards and item card buttons go through the same callback path', async () => {
  const ctx = await setup()
  const { key } = await openThread(ctx, 'om_root', { title: '迁移数据库', status: 'in_progress' })
  const { transport, engine, dispatched, controller } = ctx
  const itemMessageId = controller.store.getThread(key)!.itemCard!.messageId

  const multi = await engine.handleBotAsk({
    conversationKey: key,
    args: { question: '要哪些检查？', options: ['单测', 'E2E', '压测'], multi: true, recommended_index: 0 }
  })
  const formCard = JSON.stringify(transport.cardReplies.at(-1)!.card)
  assert.match(formCard, /"tag":"form"/)
  assert.match(formCard, /"name":"lbb_opt_2"/)
  assert.match(formCard, /"form_action_type":"submit"/)
  assert.match(formCard, /单测（推荐）/)
  const empty = await transport.simulateCardAction(
    action({ messageId: multi.message_id, name: 'lbb_ask_submit', formValue: { lbb_opt_0: false } })
  )
  assert.equal(empty.toast?.type, 'warning')
  const submitted = await transport.simulateCardAction(
    action({ messageId: multi.message_id, name: 'lbb_ask_submit', formValue: { lbb_opt_0: true, lbb_opt_1: false, lbb_opt_2: 'true' } })
  )
  assert.equal(submitted.toast?.type, 'success')
  assert.equal(dispatched.at(-1)?.payload.text, '[按钮] 选择：单测、压测')
  assert.deepEqual(dispatched.at(-1)?.payload.option_labels, ['单测', '压测'])

  // Item card: 完成 -> [按钮] 完成, pending note on the card, duplicates suppressed while in flight.
  const press = (a: string, messageId = itemMessageId): Promise<LarkCardActionResponse> =>
    transport.simulateCardAction(action({ messageId, value: { lbb: 1, kind: 'item', action: a } }))
  const done = await press('done')
  assert.equal(done.toast?.type, 'success')
  assert.match(JSON.stringify(done.card), /点了「完成」/)
  const doneReq = dispatched.at(-1)!.payload
  assert.equal(doneReq.text, '[按钮] 完成')
  assert.equal(doneReq.action, 'done')
  assert.equal(doneReq.conversation_key, key)
  const count = dispatched.length
  const dup = await press('done')
  assert.equal(dup.toast?.type, 'info')
  assert.equal(dispatched.length, count)
  assert.equal((await press('snooze')).toast?.type, 'success')
  assert.equal(dispatched.at(-1)?.payload.action, 'snooze')
  assert.equal((await press('done', 'om_not_the_item_card')).toast?.type, 'error')
  assert.equal((await press('explode')).toast?.type, 'error')
  assert.equal(
    (await transport.simulateCardAction(action({ operatorOpenId: 'ou_peer', messageId: itemMessageId, value: { lbb: 1, kind: 'item', action: 'cancel' } })))
      .toast?.type,
    'warning'
  )

  // The Bot closes the item: the pending note clears and 完成 on the stale card only refreshes it.
  await engine.handleBotItemCard({ conversationKey: key, card: { title: '迁移数据库', status: 'done' } })
  assert.equal(controller.store.getThread(key)?.itemCard?.pendingAction, undefined)
  const stale = await press('done')
  assert.equal(stale.toast?.type, 'info')
  assert.deepEqual(buttons(stale.card?.data).map((b) => b.text), ['重开'])
  const reopen = await press('reopen')
  assert.equal(reopen.toast?.type, 'success')
  assert.equal(dispatched.at(-1)?.payload.text, '[按钮] 重开')
  const snap = await ctx.worker.request('bridge.getSnapshot')
  assert.ok(snap.signals?.cardActionSeenAt)
  assert.equal(snap.threads?.[0].pendingAction, 'reopen')
})

test('step 6: both transports deliver card.action.trigger and answer in the ACK', async () => {
  const envelope = {
    schema: '2.0',
    header: { event_id: 'ev_1', event_type: CARD_ACTION_EVENT_TYPE, token: 'verif' },
    event: {
      operator: { open_id: 'ou_owner' },
      token: 'c-delayed-update-token',
      action: { tag: 'button', value: { lbb: 1, kind: 'ask', q: 'q_1', i: 0 } },
      context: { open_message_id: 'om_card', open_chat_id: 'oc_grp' }
    }
  }
  assert.deepEqual(parseCardActionEvent(envelope), {
    eventId: 'ev_1',
    operatorOpenId: 'ou_owner',
    messageId: 'om_card',
    chatId: 'oc_grp',
    tag: 'button',
    name: undefined,
    value: { lbb: 1, kind: 'ask', q: 'q_1', i: 0 },
    formValue: undefined
  })
  // The official Node SDK hands handlers `{ ...header, ...event }`.
  const flattened = { ...envelope.header, ...envelope.event }
  assert.equal(parseCardActionEvent(flattened)?.messageId, 'om_card')
  const legacy = { open_id: 'ou_owner', open_message_id: 'om_card', action: { value: '{"lbb":1}', tag: 'button' } }
  assert.deepEqual(parseCardActionEvent(legacy)?.value, { lbb: 1 })
  assert.equal(parseCardActionEvent({ header: { event_type: 'im.message.receive_v1' }, event: {} }), null)
  assert.equal(parseCardActionEvent({ ...envelope, event: { ...envelope.event, operator: {} } }), null)

  // Direct (built-in) transport: the toast/card travels back base64-encoded in the ACK `data`.
  const direct = new FeishuDirectTransport({
    appId: 'cli_team_app',
    appSecret: 'sec_test_123',
    domain: 'https://open.feishu.cn',
    fetchImpl: (async () => {
      throw new Error('offline')
    }) as typeof fetch
  })
  const internals = direct as unknown as {
    onCardAction?: (a: LarkCardAction) => Promise<{ response: LarkCardActionResponse; completion?: Promise<unknown> }>
    handleWsMessage(ws: unknown, data: unknown): Promise<void>
  }
  const seen: LarkCardAction[] = []
  let throwNext = false
  internals.onCardAction = async (a) => {
    if (throwNext) throw new Error('storage down')
    seen.push(a)
    return { response: { toast: { type: 'success', content: '已提交' } }, completion: Promise.resolve() }
  }
  const sent: Uint8Array[] = []
  const ws = { readyState: WebSocket.OPEN, send: (bytes: Uint8Array) => sent.push(bytes) }
  const frame = marshalPbbp2Frame({
    seqId: 7n,
    logId: 0n,
    service: 1,
    method: FRAME_METHOD_DATA,
    headers: [
      { key: 'type', value: 'event' },
      { key: 'message_id', value: 'frame_1' }
    ],
    payloadEncoding: '',
    payloadType: '',
    payload: new TextEncoder().encode(JSON.stringify(envelope)),
    logIdNew: ''
  })
  const ackOf = (bytes: Uint8Array) => {
    const ack = unmarshalPbbp2Frame(bytes)
    const body = JSON.parse(new TextDecoder().decode(ack!.payload)) as { code: number; data: string | null }
    return { code: body.code, data: body.data ? JSON.parse(Buffer.from(body.data, 'base64').toString('utf8')) : null }
  }
  await internals.handleWsMessage(ws, frame)
  assert.equal(seen[0].messageId, 'om_card')
  assert.deepEqual(ackOf(sent[0]), { code: 200, data: { toast: { type: 'success', content: '已提交' } } })
  throwNext = true
  await internals.handleWsMessage(ws, frame)
  assert.deepEqual(ackOf(sent[1]), { code: 200, data: { toast: { type: 'error', content: '处理失败，请稍后重试' } } })

  // Node SDK transport: a `card.action.trigger` handler is registered and returns the response.
  const registered: Record<string, (data: unknown) => Promise<unknown>> = {}
  class Client {
    request = async () => ({ code: 0, bot: { open_id: 'ou_bot_demo', app_name: 'Rotta' }, data: {} })
  }
  class EventDispatcher {
    register(handlers: Record<string, (data: unknown) => Promise<unknown>>) {
      Object.assign(registered, handlers)
      return this
    }
  }
  class WSClient {
    async start() {}
  }
  const sdk = new FeishuNodeSdkTransport(
    { Client, EventDispatcher, WSClient } as unknown as ConstructorParameters<typeof FeishuNodeSdkTransport>[0],
    { appId: 'cli_team_app', appSecret: 'sec_test_123', domain: 'https://open.feishu.cn' }
  )
  await sdk.start(
    async () => undefined,
    undefined,
    async (a) => ({ response: { toast: { type: 'info', content: `got ${a.messageId}` } } })
  )
  assert.ok(registered['im.message.receive_v1'])
  assert.deepEqual(await registered[CARD_ACTION_EVENT_TYPE](flattened), { toast: { type: 'info', content: 'got om_card' } })
  assert.equal(await registered[CARD_ACTION_EVENT_TYPE]({ event_type: CARD_ACTION_EVENT_TYPE }), undefined)
})

test('step 7: allowedChatIds accepts "oc_xxx = <webhook url>" per line and routes that group default-Bot traffic', async () => {
  const raw = 'oc_a, oc_b\noc_c = https://orca.local/hook?x=1&y=2\n# comment = ignored\noc_d;oc_e\noc_c\noc_bad oc_worse = https://x'
  assert.deepEqual(parseAllowedGroups(raw), [
    { chatId: 'oc_a' },
    { chatId: 'oc_b' },
    { chatId: 'oc_c', webhookUrl: 'https://orca.local/hook?x=1&y=2' },
    { chatId: 'oc_d' },
    { chatId: 'oc_e' }
  ])
  assert.deepEqual(parseAllowedGroups('oc_a oc_b, oc_c;oc_a'), [{ chatId: 'oc_a' }, { chatId: 'oc_b' }, { chatId: 'oc_c' }])
  assert.equal(appendAllowedChatId('oc_a, oc_b\n', 'oc_c'), 'oc_a, oc_b\noc_c')
  assert.equal(appendAllowedChatId('oc_a = https://x', 'oc_a'), 'oc_a = https://x')
  assert.equal(appendAllowedChatId('', 'oc_a'), 'oc_a')
  const base = {
    defaultRoute: { name: 'Rotta', webhookUrl: 'https://w/default', isDefault: true },
    routes: [
      { name: 'Rotta', webhookUrl: 'https://w/default', isDefault: true },
      { name: 'ayuta', webhookUrl: 'https://w/ayuta', isDefault: false }
    ]
  }
  const routed = routesForChat(base, 'https://w/group')
  assert.equal(routed.defaultRoute.webhookUrl, 'https://w/group')
  assert.deepEqual(routed.routes.map((r) => r.webhookUrl), ['https://w/group', 'https://w/ayuta'])
  assert.equal(routesForChat(base, undefined), base)

  // Names are scripted before connecting: the worker reads allowlisted group names on connect.
  const scripted = new MockLarkTransport({ botOpenId: 'ou_bot_demo' })
  scripted.chatNames.set('oc_team', '项目群')
  scripted.chatNames.set(
    'oc_grp',
    new Error('Feishu API GET /open-apis/im/v1/chats/oc_grp failed (HTTP 400, code=99991672): no permission')
  )
  const ctx = await setup({
    transport: scripted,
    settings: { allowedChatIds: 'oc_grp\noc_team = https://orca.local/webhook/team-chat' }
  })
  const { transport, dispatched } = ctx
  await transport.simulateIncoming(at('帮忙看下', { messageId: 'om_team', chatId: 'oc_team' }))
  await transport.simulateIncoming(at('/ayuta 你来', { messageId: 'om_team_ayuta', chatId: 'oc_team' }))
  await transport.simulateIncoming(at('默认群', { messageId: 'om_grp' }))
  await transport.simulateIncoming(msg({ messageId: 'om_dm', chatId: 'oc_owner_dm', chatType: 'p2p', text: '私聊' }))
  assert.deepEqual(
    dispatched.map((d) => [d.payload.message_id, d.payload.target_bot, d.webhookUrl, d.payload.chat_name]),
    [
      ['om_team', 'Rotta', 'https://orca.local/webhook/team-chat', '项目群'],
      ['om_team_ayuta', 'ayuta', 'https://orca.local/webhook/ayuta', '项目群'],
      ['om_grp', 'Rotta', 'https://orca.local/webhook/rotta', ''],
      ['om_dm', 'Rotta', 'https://orca.local/webhook/rotta', '私聊']
    ]
  )
  // Names are cached: the second oc_team request did not ask Feishu again.
  assert.equal(transport.getChatNameCalls.filter((id) => id === 'oc_team').length, 1)
  assert.ok(ctx.worker.logs.some((line) => /group name lookup failed/.test(line)))
  assert.equal(ctx.worker.logs.some((line) => line.includes('oc_grp') || line.includes('oc_team')), false, 'chat_id never logged')

  const snap = await ctx.worker.request('bridge.getSnapshot')
  assert.deepEqual(snap.allowedGroups, [
    { chatId: 'oc_grp', ownWebhook: false },
    { chatId: 'oc_team', name: '项目群', ownWebhook: true, webhookUrlPreview: 'https://orca.local/…' }
  ])
  assert.deepEqual(snap.allowedChatIds, ['oc_grp', 'oc_team'])
  assert.equal(JSON.stringify(snap).includes('team-chat'), false, 'webhook URLs never reach the panel')
  assert.equal(snap.signals?.chatNameReadAt !== undefined && snap.signals?.chatNameErrorAt !== undefined, true)
})

test('step 8: groups that @-mention the bot off the allowlist are listed for the panel and can be allowlisted', async () => {
  const ctx = await setup()
  const { transport, dispatched, worker, host } = ctx
  transport.chatNames.set('oc_new', '新项目群')
  await transport.simulateIncoming(at('你好', { messageId: 'om_d1', chatId: 'oc_new' }))
  await transport.simulateIncoming(msg({ messageId: 'om_d2', chatId: 'oc_quiet', text: '没有 @ 机器人' }))
  await transport.simulateIncoming(at('别人 @', { messageId: 'om_d3', chatId: 'oc_new', senderOpenId: 'ou_peer' }))
  assert.equal(dispatched.length, 0)
  assert.equal(transport.textReplies.length + transport.cardReplies.length + transport.reactions.length, 0, 'still silent in Feishu')
  let snap = await worker.request('bridge.getSnapshot')
  assert.equal(snap.discoveredGroups?.length, 1)
  assert.deepEqual(
    { ...snap.discoveredGroups![0], firstSeenAt: 0, lastSeenAt: 0 },
    { chatId: 'oc_new', name: '新项目群', firstSeenAt: 0, lastSeenAt: 0, mentions: 1, ownerMentioned: true },
    'a repeat within a minute is not re-recorded'
  )
  ctx.advance(61_000)
  await transport.simulateIncoming(at('再来', { messageId: 'om_d4', chatId: 'oc_new', senderOpenId: 'ou_peer' }))
  snap = await worker.request('bridge.getSnapshot')
  assert.equal(snap.discoveredGroups![0].mentions, 2)
  assert.equal(snap.discoveredGroups![0].ownerMentioned, false)
  assert.equal(worker.logs.some((line) => line.includes('oc_new')), false, 'chat_id never logged')

  await assert.rejects(worker.request('bridge.allowDiscoveredGroup', { chatId: 'oc_x = https://evil' }))
  const allowed = await worker.request('bridge.allowDiscoveredGroup', { chatId: 'oc_new' })
  assert.equal(host.data().settings.allowedChatIds, 'oc_grp\noc_new')
  assert.deepEqual(allowed.discoveredGroups, [])
  assert.deepEqual(allowed.allowedChatIds, ['oc_grp', 'oc_new'])
  await transport.simulateIncoming(at('现在可以了', { messageId: 'om_d5', chatId: 'oc_new' }))
  assert.equal(dispatched.length, 1)
  assert.equal(dispatched[0].payload.chat_name, '新项目群')

  // Dismissing, and the 20-entry bound.
  for (let i = 0; i < 25; i++) {
    ctx.advance(1000)
    await transport.simulateIncoming(at('hi', { messageId: `om_many_${i}`, chatId: `oc_many_${i}` }))
  }
  snap = await worker.request('bridge.getSnapshot')
  assert.equal(snap.discoveredGroups?.length, 20)
  assert.equal(snap.discoveredGroups?.[0].chatId, 'oc_many_24')
  const dismissed = await worker.request('bridge.dismissDiscoveredGroup', { chatId: 'oc_many_24' })
  assert.equal(dismissed.discoveredGroups?.some((g) => g.chatId === 'oc_many_24'), false)
})

test('step 9: scope helper builds a launcher link adding group_msg, chat:readonly and the card callback', async () => {
  const { worker } = await setup()
  const helper = await worker.request('bridge.getScopeHelper')
  const url = new URL(helper.url!)
  assert.equal(`${url.origin}${url.pathname}`, 'https://open.feishu.cn/page/launcher')
  assert.equal(url.searchParams.get('clientID'), 'cli_team_app')
  const addons = JSON.parse(gunzipSync(Buffer.from(url.searchParams.get('addons')!, 'base64url')).toString('utf8'))
  assert.deepEqual(addons, {
    scopes: { tenant: ['im:message.group_msg', 'im:chat:readonly'], user: [] },
    callbacks: { items: ['card.action.trigger'] }
  })
  assert.equal(helper.consoleUrl, 'https://open.feishu.cn/app/cli_team_app')
  assert.equal(helper.manualSteps.length, 4)
  assert.ok(helper.manualSteps.some((s) => s.includes('使用长连接接收回调') && s.includes('card.action.trigger')))

  await main.deactivate()
  const unconfigured = await setup({ settings: { appId: '' } })
  const none = await unconfigured.worker.request('bridge.getScopeHelper')
  assert.equal(none.url, undefined)
  assert.deepEqual(none.scopes, ['im:message.group_msg', 'im:chat:readonly'])
})

test('item card / ask inputs are validated and bounded', () => {
  const spec = normalizeItemCardSpec({
    title: 'x'.repeat(500),
    status: 'Needs-You',
    links: Array.from({ length: 30 }, (_, i) => ({ label: `L${i}`, url: `https://e.example/${i}` })),
    question: 'q'
  })
  assert.ok(spec.ok)
  if (spec.ok) {
    assert.equal(spec.value.status, 'needs_you')
    assert.equal([...spec.value.title].length, 100)
    assert.equal(spec.value.links?.length, 10)
  }
  assert.equal(normalizeItemCardSpec({ title: 't', status: 'done', links: [{ label: 'x' }] }).ok, false)
  assert.equal(normalizeItemCardSpec('nope').ok, false)
  const card = JSON.stringify(
    buildItemCard({
      spec: { title: 't', status: 'in_progress', links: [{ label: 'a[b]', url: 'https://e.example/x_(y)' }, { label: 'local', url: 'orca://item/1' }] },
      botName: 'Rotta'
    })
  )
  assert.match(card, /\[a［b］\]\(https:\/\/e\.example\/x_%28y%29\)/)
  assert.match(card, /local：`orca:\/\/item\/1`/)
  assert.ok(new TextEncoder().encode(card).length < 28 * 1024)

  assert.equal(normalizeAskInput({ question: 'q', options: ['a', 'a'] }).ok, false)
  assert.equal(normalizeAskInput({ question: 'q', options: Array.from({ length: 11 }, (_, i) => `o${i}`) }).ok, false)
  assert.equal(normalizeAskInput({ question: 'q', options: ['a'], recommended_index: 1 }).ok, false)
  assert.equal(normalizeAskInput({ question: 'q', options: ['a'], multi: 'yes' }).ok, false)
  assert.equal(normalizeAskInput({ options: ['a'] }).ok, false)
  const ok = normalizeAskInput({ question: 'q', options: [{ label: 'a', detail: 'd' }, 'b'], recommended_index: 0, multi: true })
  assert.deepEqual(ok, {
    ok: true,
    value: { question: 'q', options: [{ label: 'a', detail: 'd' }, { label: 'b' }], recommendedIndex: 0, multi: true }
  })
})

test('setup guide: the recommended automations stay within Orca limits (at most 12 pick= paths) and their prompt pastes into a shell unchanged', () => {
  const picks = (trigger: string) => {
    const match = / pick=(\S+)/.exec(trigger)
    assert.ok(match, trigger)
    return match[1].split(',')
  }
  for (const trigger of [AUTOMATION_TRIGGER, AUTOMATION_GROUP_TRIGGER]) {
    const paths = picks(trigger)
    assert.ok(paths.length <= 12, `Orca refuses more than 12 pick= paths (got ${paths.length})`)
    assert.equal(paths.length, AUTOMATION_MAX_PICK_PATHS)
    assert.equal(new Set(paths).size, paths.length)
    assert.deepEqual(paths, [
      'body.request_id',
      'body.conversation_key',
      'body.chat_type',
      'body.chat_name',
      'body.text',
      'body.thread_id',
      'body.target_bot',
      'body.thread_bound',
      'body.thread_link',
      'body.source',
      'body.action',
      'body.option_labels'
    ])
    assert.equal((trigger.match(/ where=/g) ?? []).length, 0)
  }
  // Default automation: one run per request. Per-group automation: merged by conversation_key.
  assert.match(AUTOMATION_TRIGGER, /^webhook\.call subject-from=body\.request_id pick=/)
  assert.match(AUTOMATION_GROUP_TRIGGER, /^webhook\.call subject-from=body\.conversation_key pick=/)

  assert.equal(/["`$\\]/.test(AUTOMATION_PROMPT), false, 'no characters a double-quoted shell argument would change')
  for (const tool of ['lark_bridge_open_thread', 'lark_bridge_item_card', 'lark_bridge_ask', "'inline'", "'thread'"]) {
    assert.ok(AUTOMATION_PROMPT.includes(tool), tool)
  }
  // Fields left out of pick= are pointed at the full request body file the run gets.
  assert.match(AUTOMATION_PROMPT, /question_id、message_id[^。]*完整请求体文件/)
  assert.match(AUTOMATION_PROMPT, /每个 request_id 都要各自用 lark_bridge_complete 或 lark_bridge_fail 收尾/)

  const command = buildAutomationCommand('MyBot')
  assert.ok(command.includes(`--on "${AUTOMATION_TRIGGER}"`))
  assert.ok(command.includes(`--prompt "${AUTOMATION_PROMPT}"`))
  assert.ok(command.includes('--runs-in new'))
  const group = buildGroupAutomationCommand('My Bot')
  assert.ok(group.includes("--bot 'My Bot'"))
  assert.ok(group.includes("--runs-in 'chat:<CHAT_ID>'"))
  assert.ok(group.includes(`--on "${AUTOMATION_GROUP_TRIGGER}"`))
  assert.ok(group.includes(`--prompt "${AUTOMATION_PROMPT}"`))
  assert.ok(buildGroupAutomationCommand('MyBot', 'chat_123').includes('--runs-in chat:chat_123'))
})

test('step 6: presses are tied to their card message and chat; a failed dispatch reopens the question / clears the pending note', async () => {
  const ctx = await setup()
  const { key } = await openThread(ctx, 'om_root', { title: '迁移', status: 'in_progress' })
  const { transport, engine, controller, dispatched } = ctx
  const asked = await engine.handleBotAsk({ conversationKey: key, args: { question: '选一个', options: ['甲', '乙'] } })
  const value = { lbb: 1, kind: 'ask', q: asked.question_id, i: 0 }
  assert.equal((await transport.simulateCardAction(action({ messageId: undefined, value }))).toast?.type, 'error')
  assert.equal((await transport.simulateCardAction(action({ messageId: asked.message_id, chatId: 'oc_elsewhere', value }))).toast?.type, 'error')
  const itemMessageId = controller.store.getThread(key)!.itemCard!.messageId
  const itemPress = action({ messageId: itemMessageId, chatId: 'oc_elsewhere', value: { lbb: 1, kind: 'item', action: 'done' } })
  assert.equal((await transport.simulateCardAction(itemPress)).toast?.type, 'error')
  assert.equal(dispatched.length, 1, 'only the original group request was dispatched')

  // Webhook down: the press is reported to the Owner, and the card can be pressed again.
  ctx.webhook.down = true
  const failed = await transport.simulateCardAction(action({ messageId: asked.message_id, value }))
  assert.equal(failed.toast?.type, 'success', 'the press itself was accepted')
  assert.equal(controller.store.getQuestion(asked.question_id!)?.answered, undefined)
  const restored = transport.cardPatches.filter((p) => p.messageId === asked.message_id).at(-1)
  assert.ok(restored, 'the decision card is patched back to unanswered')
  assert.deepEqual(buttons(restored.card).map((b) => b.text), ['甲', '乙'])
  assert.match(JSON.stringify(transport.cardReplies.at(-1)?.card), /执行出错/)

  const pressDone = await transport.simulateCardAction(action({ messageId: itemMessageId, value: { lbb: 1, kind: 'item', action: 'done' } }))
  assert.equal(pressDone.toast?.type, 'success')
  assert.equal(controller.store.getThread(key)?.itemCard?.pendingAction, undefined)
  assert.equal(
    /点了「完成」/.test(JSON.stringify(transport.cardPatches.filter((p) => p.messageId === itemMessageId).at(-1)?.card)),
    false
  )

  ctx.webhook.down = false
  const retried = await transport.simulateCardAction(action({ messageId: asked.message_id, value }))
  assert.equal(retried.toast?.type, 'success')
  assert.ok(controller.store.getQuestion(asked.question_id!)?.answered)
  assert.equal(dispatched.at(-1)?.payload.text, '[按钮] 选择：甲')
})
