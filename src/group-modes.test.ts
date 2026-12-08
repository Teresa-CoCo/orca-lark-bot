import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import type { BotDispatchOptions, BotDispatchPayload, BotDispatcher } from './bot/webhook-dispatcher'
import type { LarkIncomingMessage, LarkMessageItem } from './lark/types'
import { evaluateIncomingMessage, hasOtherMentionOrAll, resolveGroupThreadArbitration } from './guard'
import { FeishuDirectTransport, parseFeishuReceiveEvent } from './lark/feishu-transport'
import {
  BARE_FORWARD_TASK,
  OWNER_REQUEST_HEADER,
  UNTRUSTED_CONTEXT_CLOSE,
  UNTRUSTED_CONTEXT_OPEN
} from './lark/message-context'
import { FeishuNodeSdkTransport } from './lark/node-sdk-transport'
import { MockLarkTransport } from './mock-transport'
import type { OwnerPairingState } from './types'
import * as main from './worker'
import { getActiveBridgeController, SECRET_APP_SECRET, setWorkerTestOverrides } from './worker'

const BOT_MENTION = [{ key: '@_user_1', openId: 'ou_bot_demo', name: 'Rotta' }]
const APPLINK = 'https://applink.feishu.cn/client/chat/open?openChatId=oc_grp'

function msg(overrides: Partial<LarkIncomingMessage> = {}): LarkIncomingMessage {
  return {
    messageId: 'om_x',
    chatId: 'oc_grp',
    chatType: 'group',
    senderOpenId: 'ou_owner',
    senderType: 'user',
    senderName: 'Owner',
    messageType: 'text',
    rawContent: '{}',
    text: '',
    mentions: [],
    createTimeMs: 1_795_666_800_000,
    ...overrides
  }
}

/** Expected Bot prompt: third-party context fenced as untrusted data, then the Owner's task. */
function framed(blocks: string[], task: string): string {
  return [UNTRUSTED_CONTEXT_OPEN, ...blocks, UNTRUSTED_CONTEXT_CLOSE, '', OWNER_REQUEST_HEADER, task].join('\n')
}

function textItem(messageId: string, body: string, extra: Partial<LarkMessageItem> = {}): LarkMessageItem {
  return { messageId, msgType: 'text', content: JSON.stringify({ text: body }), createTimeMs: 0, senderType: 'user', ...extra }
}

async function setup(options: {
  settings?: Record<string, string | number | boolean>
  owner?: OwnerPairingState
}) {
  let fakeNow = 1_795_666_800_000
  const transport = new MockLarkTransport({ botOpenId: 'ou_bot_demo' })
  const dispatched: Array<{ payload: BotDispatchPayload; webhookUrl?: string }> = []
  const dispatcher: BotDispatcher = {
    async dispatch(payload: BotDispatchPayload, opts?: BotDispatchOptions) {
      dispatched.push({ payload, webhookUrl: opts?.webhookUrl })
      return { accepted: true, statusCode: 200, attempts: 1 }
    }
  }
  setWorkerTestOverrides({
    createTransport: async () => transport,
    createDispatcher: () => dispatcher,
    startCallbackServer: false,
    now: () => fakeNow
  })
  const host = mockHost({
    settings: {
      appId: 'cli_team_app',
      domain: 'https://open.feishu.cn',
      targetBot: 'Rotta',
      webhookUrl: 'https://orca.local/webhook/rotta',
      botRoutes: 'ayuta=https://orca.local/webhook/ayuta',
      allowedChatIds: 'oc_grp',
      requestTimeoutSec: 30,
      autoConnect: true,
      ...options.settings
    },
    secrets: { [SECRET_APP_SECRET]: 'sec_test_123' },
    storage: {
      'bridge:owner:v1': (options.owner ?? {
        ownerOpenId: 'ou_owner',
        ownerDmChatId: 'oc_owner_dm',
        pairedAt: fakeNow - 1000
      }) as Record<string, string | number>
    }
  })
  const worker = await mountWorker(main, { host })
  const controller = getActiveBridgeController()
  assert.ok(controller)
  return { worker, host, transport, dispatched, controller, advance: (ms: number) => (fakeNow += ms) }
}

afterEach(async () => {
  await main.deactivate()
  setWorkerTestOverrides(null)
})

test('allowGroupPrefixWithoutMention: Owner /<BotName> works without @bot; everyone else stays silently ignored', async () => {
  const { worker, host, transport, dispatched } = await setup({})

  // Default (off): Owner prefix without @bot is ignored, and ignored chatter never touches dedupe storage.
  const before = (await worker.request('bridge.getSnapshot')).stats.dedupedMessages
  await transport.simulateIncoming(msg({ messageId: 'om_off', text: '/Rotta 看下构建' }))
  assert.equal(dispatched.length, 0)
  assert.equal(transport.textReplies.length + transport.cardReplies.length, 0)
  assert.equal((await worker.request('bridge.getSnapshot')).stats.dedupedMessages, before)

  // Invalid values are rejected without persisting.
  await assert.rejects(worker.request('bridge.updateSettings', { allowGroupPrefixWithoutMention: 'yes' as unknown as boolean }))
  await assert.rejects(worker.request('bridge.updateSettings', { groupReplyMode: 'loud' as unknown as 'owner-dm' }))
  assert.equal(host.data().settings.allowGroupPrefixWithoutMention, undefined)

  const snap = await worker.request('bridge.updateSettings', { allowGroupPrefixWithoutMention: true })
  assert.equal(snap.allowGroupPrefixWithoutMention, true)
  assert.equal(host.data().settings.allowGroupPrefixWithoutMention, true)

  // Owner, no @bot: default bot and botRoutes entries, case-insensitive.
  await transport.simulateIncoming(msg({ messageId: 'om_rotta', text: '/rotta 看下构建' }))
  await transport.simulateIncoming(msg({ messageId: 'om_ayuta', text: '/AYUTA: 修一下 flaky test' }))
  assert.equal(dispatched.length, 2)
  assert.equal(dispatched[0].payload.target_bot, 'Rotta')
  assert.equal(dispatched[0].payload.text, '看下构建')
  assert.equal(dispatched[1].payload.target_bot, 'ayuta')
  assert.equal(dispatched[1].webhookUrl, 'https://orca.local/webhook/ayuta')
  assert.equal(transport.cardReplies.length, 2, 'in-place mode still replies in the group thread')

  // Owner, no @bot, but not a configured route / no prefix / unlisted group -> silently ignored.
  await transport.simulateIncoming(msg({ messageId: 'om_prefix_collision', text: '/Rottabot 不误匹配' }))
  await transport.simulateIncoming(msg({ messageId: 'om_plain', text: '大家好' }))
  await transport.simulateIncoming(msg({ messageId: 'om_pair', text: '/pair 123456' }))
  await transport.simulateIncoming(msg({ messageId: 'om_unlisted', chatId: 'oc_other', text: '/Rotta hi' }))
  // Non-owner without @bot -> silently ignored (no reply, no dispatch).
  await transport.simulateIncoming(msg({ messageId: 'om_stranger', senderOpenId: 'ou_stranger', text: '/Rotta 删库' }))
  assert.equal(dispatched.length, 2)
  assert.equal(transport.textReplies.length, 0)

  // Non-owner WITH @bot keeps the existing explicit rejection.
  await transport.simulateIncoming(
    msg({ messageId: 'om_stranger_at', senderOpenId: 'ou_stranger', text: '@_user_1 /Rotta 删库', mentions: BOT_MENTION })
  )
  assert.match(transport.textReplies.at(-1)?.text ?? '', /仅已配对的本机 Owner/)

  // Owner prefix-only with empty prompt gets a hint without the @bot example.
  await transport.simulateIncoming(msg({ messageId: 'om_empty', text: '/Rotta' }))
  assert.match(transport.textReplies.at(-1)?.text ?? '', /例如：`\/Rotta 帮我看下/)
  assert.equal(dispatched.length, 2)
  assert.deepEqual(worker.refusals, [])
})

test('groupReplyMode owner-dm: cards go to the Owner DM with AppLink; the group sees no card or reaction', async () => {
  const { worker, transport, dispatched, controller, advance } = await setup({ settings: { groupReplyMode: 'owner-dm' } })
  assert.equal((await worker.request('bridge.getSnapshot')).groupReplyMode, 'owner-dm')

  // Request 1 quotes a merge_forward message in the group.
  transport.messageLookup.set('om_fw', [
    { messageId: 'om_fw', msgType: 'merge_forward', content: '{}', createTimeMs: 0, senderId: 'ou_peer', senderType: 'user' },
    textItem('om_fw_1', '线上 500 了', { createTimeMs: 1, senderId: 'ou_peer', upperMessageId: 'om_fw' }),
    textItem('om_fw_2', '我先回滚', { createTimeMs: 2, senderId: 'ou_owner', upperMessageId: 'om_fw' })
  ])
  await transport.simulateIncoming(
    msg({ messageId: 'om_req_1', parentId: 'om_fw', rootId: 'om_fw', text: '@_user_1 /Rotta 总结一下', mentions: BOT_MENTION })
  )
  assert.equal(dispatched.length, 1)
  assert.equal(
    dispatched[0].payload.text,
    framed(['[Quoted message]\nUser 1: [合并转发聊天记录]\n  User 1: 线上 500 了\n  Owner: 我先回滚'], '总结一下')
  )
  assert.equal(transport.cardReplies.length, 0, 'nothing is posted into the group')
  assert.equal(transport.reactions.length, 0, 'no OnIt reaction in silent mode')
  assert.equal(transport.sentCards.length, 1)
  const dmCard = transport.sentCards[0]
  assert.deepEqual(dmCard.target, { receiveIdType: 'chat_id', receiveId: 'oc_owner_dm' })
  assert.match(JSON.stringify(dmCard.card), new RegExp(APPLINK.replace(/[?.]/g, '\\$&')))
  assert.match(JSON.stringify(dmCard.card), /总结一下/)
  assert.equal(/线上 500/.test(JSON.stringify(dmCard.card)), false, 'card preview shows only the user prompt')

  const req1 = dispatched[0].payload.request_id
  advance(1000)
  assert.equal((await controller.engine.handleBotProgress({ requestId: req1, stage: 'Reading', text: '阅读记录' })).ok, true)
  assert.equal((await controller.engine.handleBotComplete({ requestId: req1, answer: 'FINAL_1' })).ok, true)
  const patches = transport.cardPatches.filter((p) => p.messageId === dmCard.messageId)
  assert.ok(patches.length >= 3, 'processing + progress + final patches target the DM card')
  for (const p of patches) assert.match(JSON.stringify(p.card), /applink\.feishu\.cn/)
  assert.match(JSON.stringify(patches.at(-1)!.card), /FINAL_1/)
  assert.equal(transport.reactions.length, 0, 'no DONE reaction in silent mode')
  assert.equal(controller.store.getRequest(req1)?.status, 'posted')

  // Request 2: DM card patch fails on terminal -> a fresh DM card, never a group reply.
  await transport.simulateIncoming(msg({ messageId: 'om_req_2', text: '@_user_1 /ayuta 跑测试', mentions: BOT_MENTION }))
  const req2 = dispatched[1].payload.request_id
  const req2Card = transport.sentCards.at(-1)!
  transport.failPatchForMessageIds.add(req2Card.messageId)
  await controller.engine.handleBotFail({ requestId: req2, error: 'BOOM' })
  const fallback = transport.sentCards.at(-1)!
  assert.notEqual(fallback.messageId, req2Card.messageId)
  assert.deepEqual(fallback.target, { receiveIdType: 'chat_id', receiveId: 'oc_owner_dm' })
  assert.match(JSON.stringify(fallback.card), /BOOM/)
  assert.equal(controller.store.getRequest(req2)?.replyMessageId, fallback.messageId)

  // Request 3: timeout is patched onto its DM card.
  await transport.simulateIncoming(msg({ messageId: 'om_req_3', text: '@_user_1 /Rotta 慢任务', mentions: BOT_MENTION }))
  const req3Card = transport.sentCards.at(-1)!
  advance(31_000)
  const { timedOutIds } = await worker.request('bridge.sweepTimeouts')
  assert.deepEqual(timedOutIds, [dispatched[2].payload.request_id])
  assert.match(JSON.stringify(transport.cardPatches.filter((p) => p.messageId === req3Card.messageId).at(-1)!.card), /TIMEOUT/)

  // Owner guard hints (empty prompt) also stay private: DM notice card, nothing in the group.
  const textRepliesBefore = transport.textReplies.length
  await transport.simulateIncoming(msg({ messageId: 'om_empty_dm_mode', text: '@_user_1 /Rotta', mentions: BOT_MENTION }))
  assert.equal(transport.textReplies.length, textRepliesBefore)
  assert.match(JSON.stringify(transport.sentCards.at(-1)!.card), /附带具体任务内容/)
  assert.match(JSON.stringify(transport.sentCards.at(-1)!.card), /applink\.feishu\.cn/)
  // ...and a non-owner's explicit @bot attempt is dropped silently: private mode never replies in the group.
  const cardsBefore = transport.sentCards.length
  await transport.simulateIncoming(
    msg({ messageId: 'om_stranger_dm_mode', senderOpenId: 'ou_stranger', text: '@_user_1 /Rotta x', mentions: BOT_MENTION })
  )
  assert.equal(transport.textReplies.length, textRepliesBefore)
  assert.equal(transport.cardReplies.length, 0)
  assert.equal(transport.sentCards.length, cardsBefore)

  // DM-originated requests are unaffected by owner-dm mode (still a reply to the DM message).
  await transport.simulateIncoming(msg({ messageId: 'om_dm', chatId: 'oc_owner_dm', chatType: 'p2p', text: '私聊' }))
  assert.equal(transport.cardReplies.at(-1)?.targetMessageId, 'om_dm')
  assert.equal(transport.cardReplies.length, 1)

  const snap = await worker.request('bridge.getSnapshot')
  assert.equal(snap.recentRequests.find((r) => r.messageId === 'om_req_1')?.repliedToOwnerDm, true)
  assert.equal(snap.recentRequests.find((r) => r.messageId === 'om_dm')?.repliedToOwnerDm, undefined)
  assert.deepEqual(worker.refusals, [])
})

test('owner-dm falls back to open_id when ownerDmChatId is missing (legacy state) or rejected', async () => {
  // Legacy owner state without ownerDmChatId.
  const legacy = await setup({ settings: { groupReplyMode: 'owner-dm' }, owner: { ownerOpenId: 'ou_owner', pairedAt: 1 } })
  await legacy.transport.simulateIncoming(msg({ messageId: 'om_l1', text: '@_user_1 /Rotta hi', mentions: BOT_MENTION }))
  assert.deepEqual(legacy.transport.sentCards[0].target, { receiveIdType: 'open_id', receiveId: 'ou_owner' })
  assert.equal(legacy.transport.cardReplies.length, 0)
  await main.deactivate()

  // chat_id rejected -> retried via open_id with a distinct idempotency uuid.
  const rejected = await setup({ settings: { groupReplyMode: 'owner-dm' } })
  rejected.transport.failSendCardForReceiveIds.add('oc_owner_dm')
  await rejected.transport.simulateIncoming(msg({ messageId: 'om_r1', text: '@_user_1 /Rotta hi', mentions: BOT_MENTION }))
  const sent = rejected.transport.sentCards[0]
  const reqId = rejected.dispatched[0].payload.request_id
  assert.deepEqual(sent.target, { receiveIdType: 'open_id', receiveId: 'ou_owner' })
  assert.equal(sent.uuid, reqId, 'same idempotency uuid so a delivered-but-timed-out chat_id send cannot duplicate')
  assert.equal(rejected.controller.store.getRequest(reqId)?.progressMessageId, sent.messageId)
  assert.equal(rejected.transport.cardReplies.length, 0)
})

test('DM merge_forward is expanded into the Bot prompt; lookup failure still dispatches with a note', async () => {
  const { transport, dispatched } = await setup({})
  transport.messageLookup.set('om_mf_dm', [
    { messageId: 'om_mf_dm', msgType: 'merge_forward', content: '{}', createTimeMs: 0, senderType: 'user' },
    textItem('om_a', 'A 说', { createTimeMs: 1, senderId: 'ou_a', upperMessageId: 'om_mf_dm' }),
    { messageId: 'om_b', msgType: 'file', content: '{"file_name":"log.txt"}', createTimeMs: 2, senderId: 'ou_b', senderType: 'user', upperMessageId: 'om_mf_dm' }
  ])
  const forward = (id: string) =>
    msg({
      messageId: id,
      chatId: 'oc_owner_dm',
      chatType: 'p2p',
      messageType: 'merge_forward',
      rawContent: '{"content":"Merged and Forwarded Message"}',
      text: '[合并转发聊天记录]'
    })

  await transport.simulateIncoming(forward('om_mf_dm'))
  // A bare forward is reference data with a fixed read-only task, never the Owner's instruction.
  assert.equal(dispatched[0].payload.text, framed(['[Forwarded chat history]\nUser 1: A 说\nUser 2: [文件: log.txt]'], BARE_FORWARD_TASK))
  assert.equal(dispatched[0].payload.sender_name, 'Owner')
  assert.match(JSON.stringify(transport.cardReplies[0].card), /合并转发聊天记录/)

  // Missing scope / API failure: dispatch is not blocked.
  transport.messageLookup.set('om_mf_denied', new Error('code=230027'))
  await transport.simulateIncoming(forward('om_mf_denied'))
  assert.equal(dispatched.length, 2)
  assert.equal(dispatched[1].payload.text, framed(['[Forwarded chat history]\n(无法展开合并转发内容)'], BARE_FORWARD_TASK))
})

test('group routing requires a verified @bot mention and a raw /<BotName> prefix (no wrong-person wake-ups)', () => {
  const base = {
    ownerState: { ownerOpenId: 'ou_owner' },
    allowedChatIds: ['oc_grp'],
    defaultRoute: { name: 'Rotta', webhookUrl: 'https://w/r', isDefault: true },
    routes: [{ name: 'Rotta', webhookUrl: 'https://w/r', isDefault: true }],
    botOpenId: undefined as string | undefined,
    now: 0
  }
  const atAlice = msg({ text: '@_user_1 /Rotta hi', mentions: [{ key: '@_user_1', openId: 'ou_alice', name: 'Alice' }] })
  const atBot = msg({ text: '@_user_1 /Rotta hi', mentions: BOT_MENTION })
  const opted = { ...base, allowGroupPrefixWithoutMention: true }
  const known = { ...base, botOpenId: 'ou_bot_demo' }
  const knownOpted = { ...known, allowGroupPrefixWithoutMention: true }
  const ignored = { action: 'ignore', reason: 'group_missing_mention_or_prefix' }

  // Unknown bot open_id: no mention ever counts as @bot (no legacy any-mention fallback).
  assert.deepEqual(evaluateIncomingMessage(atAlice, base), ignored)
  assert.deepEqual(evaluateIncomingMessage(atBot, base), ignored)
  // Known bot id: only the verified self-mention routes.
  assert.equal(evaluateIncomingMessage(atBot, known).action, 'dispatch')
  assert.deepEqual(evaluateIncomingMessage(atAlice, known), ignored)
  // Prefix-only: `@Alice /Rotta hi` is addressed to Alice, so it is not a bare command, even for the Owner.
  assert.deepEqual(evaluateIncomingMessage(atAlice, opted), ignored)
  assert.deepEqual(evaluateIncomingMessage(atAlice, knownOpted), ignored)
  assert.deepEqual(evaluateIncomingMessage({ ...atAlice, senderOpenId: 'ou_stranger' }, knownOpted), ignored)
  // ...while the raw prefix still works, and mentions inside the Owner's request are fine.
  const bare = msg({ text: '/Rotta 问下 @_user_1 的意见', mentions: [{ key: '@_user_1', openId: 'ou_alice', name: 'Alice' }] })
  const decision = evaluateIncomingMessage(bare, opted)
  assert.equal(decision.action, 'dispatch')
  assert.equal(decision.action === 'dispatch' && decision.promptText, '问下 @_user_1 的意见')
})

test('concurrent wrong /pair attempts are serialized so the 5-attempt lockout cannot be bypassed', async () => {
  const { worker, transport } = await setup({ owner: {} })
  await worker.request('bridge.generatePairingCode')
  await Promise.all(
    Array.from({ length: 5 }, (_, i) =>
      transport.simulateIncoming(
        msg({ messageId: `om_race_${i}`, chatId: 'oc_dm_x', chatType: 'p2p', senderOpenId: 'ou_attacker', text: `/pair 00000${i}` })
      )
    )
  )
  const snap = await worker.request('bridge.getSnapshot')
  assert.equal(snap.ownerPairing.pendingCode, undefined, 'code is invalidated after 5 concurrent failures')
  assert.equal(snap.ownerPairing.ownerOpenId, undefined)
  assert.ok(transport.textReplies.some((r) => /已达上限/.test(r.text)))
})

test('ignored group chatter does not rebuild / broadcast the panel snapshot per message; state changes still push', async () => {
  const { worker, transport, dispatched } = await setup({})
  const snapshots = () => worker.posts.filter((p) => p.event === 'bridge.snapshot').length
  const before = snapshots()
  for (let i = 0; i < 20; i++) {
    await transport.simulateIncoming(msg({ messageId: `om_noise_${i}`, senderOpenId: 'ou_peer', text: `闲聊 ${i}` }))
  }
  assert.equal(dispatched.length, 0)
  assert.equal(snapshots(), before, 'lastEventAt-only status churn is coalesced')
  await transport.stop()
  assert.equal(snapshots(), before + 1, 'connection-state changes are pushed immediately')
})

test('R2-P1-2: a transport-managed reconnect (error -> connected) flushes undelivered answers once', async () => {
  const { transport, dispatched, controller } = await setup({ settings: { groupReplyMode: 'owner-dm' } })
  await transport.simulateIncoming(msg({ messageId: 'om_rc', text: '@_user_1 /Rotta hi', mentions: BOT_MENTION }))
  const reqId = dispatched[0].payload.request_id
  transport.failPatchForMessageIds.add(transport.sentCards[0].messageId)
  transport.failSendCardForReceiveIds.add('oc_owner_dm')
  transport.failSendCardForReceiveIds.add('ou_owner')
  transport.simulateStatus('error', 'WebSocket connection closed')
  assert.equal((await controller.engine.handleBotComplete({ requestId: reqId, answer: 'FINAL_RC' })).code, 'delivery_failed')
  assert.equal(controller.store.getRequest(reqId)?.status, 'completed')

  transport.failPatchForMessageIds.clear()
  transport.failSendCardForReceiveIds.clear()
  const patchesBefore = transport.cardPatches.length
  transport.simulateStatus('connected') // internal reconnect: no explicit transport.start()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(controller.store.getRequest(reqId)?.status, 'posted')
  assert.equal(transport.cardPatches.length, patchesBefore + 1)
  assert.match(JSON.stringify(transport.cardPatches.at(-1)?.card), /FINAL_RC/)
})

test('R3-P1-2: SDK publishes connected only at the real handshake (onReady), which flushes pending answers', async () => {
  const replies: string[] = []
  let ws: { onReady?: () => void; onReconnecting?: () => void; onReconnected?: () => void } = {}
  class Client {
    request = async (req: { method: string; url: string }) => {
      if (req.url === '/open-apis/bot/v3/info') return { code: 0, bot: { open_id: 'ou_bot_demo', app_name: 'Rotta' } }
      if (req.url.endsWith('/reply')) {
        replies.push(req.url)
        return { code: 0, data: { message_id: `om_reply_${replies.length}` } }
      }
      return { code: 0, data: {} }
    }
  }
  class EventDispatcher {
    register() {
      return this
    }
  }
  class WSClient {
    constructor(opts: typeof ws) {
      ws = opts
    }
    async start() {} // SDK 1.77.0: launches reConnect(true) and returns before any handshake
  }
  const sdk = new FeishuNodeSdkTransport(
    { Client, EventDispatcher, WSClient } as unknown as ConstructorParameters<typeof FeishuNodeSdkTransport>[0],
    { appId: 'cli_team_app', appSecret: 'sec_test_123', domain: 'https://open.feishu.cn' }
  )
  const now = 1_795_666_800_000
  setWorkerTestOverrides({
    createTransport: async () => sdk,
    createDispatcher: () => ({ dispatch: async () => ({ accepted: true, statusCode: 200, attempts: 1 }) }),
    startCallbackServer: false,
    now: () => now
  })
  const pending = (id: string, createdAt: number) => ({
    requestId: id,
    messageId: `om_${id}`,
    chatId: 'oc_owner_dm',
    chatType: 'p2p',
    conversationKey: 'k',
    senderOpenId: 'ou_owner',
    rawText: 'x',
    promptText: 'x',
    targetBot: 'Rotta',
    status: 'completed',
    outcome: 'completed',
    finalAnswer: 'PENDING_ANSWER',
    deliveryError: 'offline',
    progressHistory: [],
    createdAt,
    updatedAt: createdAt,
    deadlineAt: now + 60_000
  })
  const host = mockHost({
    settings: { appId: 'cli_team_app', domain: 'https://open.feishu.cn', targetBot: 'Rotta', webhookUrl: 'https://orca.local/webhook/rotta', autoConnect: true },
    secrets: { [SECRET_APP_SECRET]: 'sec_test_123' },
    storage: {
      'bridge:owner:v1': { ownerOpenId: 'ou_owner', ownerDmChatId: 'oc_owner_dm', pairedAt: now - 1000 },
      'bridge:requests:v1': [pending('req_a', now - 2)] as never
    }
  })
  const worker = await mountWorker(main, { host })
  const controller = getActiveBridgeController()
  assert.ok(controller)
  const settle = () => new Promise((r) => setTimeout(r, 10))
  await settle()
  assert.equal((await worker.request('bridge.getSnapshot')).connection.state, 'connecting', 'start() returning is not a handshake')
  assert.equal(replies.length, 0, 'no delivery attempt before the handshake')

  ws.onReady?.() // first successful handshake (possibly after failed startup attempts)
  await settle()
  assert.equal((await worker.request('bridge.getSnapshot')).connection.state, 'connected')
  assert.equal(replies.length, 1)
  assert.equal(controller.store.getRequest('req_a')?.status, 'posted')

  // Later disconnect / recovery flushes again.
  await controller.store.saveRequest(pending('req_b', now - 1) as never)
  ws.onReconnecting?.()
  ws.onReconnected?.()
  await settle()
  assert.equal(replies.length, 2)
  assert.equal(controller.store.getRequest('req_b')?.status, 'posted')
})

test('sync: owner-dm late results stay in the Owner DM and clear a pending timeout delivery; lark_bridge_notify still posts to the group thread', async () => {
  const { worker, transport, dispatched, controller, advance } = await setup({ settings: { groupReplyMode: 'owner-dm' } })
  await transport.simulateIncoming(msg({ messageId: 'om_late', text: '@_user_1 /Rotta 慢任务', mentions: BOT_MENTION }))
  const { request_id: reqId, conversation_key: convKey } = dispatched[0].payload

  // Timeout while Feishu is unreachable: the outcome is durable, delivery is pending.
  transport.failPatchForMessageIds.add(transport.sentCards[0].messageId)
  transport.failSendCardForReceiveIds.add('oc_owner_dm')
  transport.failSendCardForReceiveIds.add('ou_owner')
  advance(31_000)
  assert.deepEqual((await worker.request('bridge.sweepTimeouts')).timedOutIds, [reqId])
  assert.equal(controller.store.getRequest(reqId)?.status, 'timeout')
  assert.ok(controller.store.getRequest(reqId)?.deliveryError)
  transport.failPatchForMessageIds.clear()
  transport.failSendCardForReceiveIds.clear()

  // Late complete: one new card in the Owner DM (with jump-back link), nothing in the group.
  const late = await controller.engine.handleBotComplete({ requestId: reqId, answer: 'FINAL_LATE' })
  assert.equal(late.ok, true)
  assert.equal(late.delivery, 'new_message')
  const lateCard = transport.sentCards.at(-1)!
  assert.deepEqual(lateCard.target, { receiveIdType: 'chat_id', receiveId: 'oc_owner_dm' })
  assert.match(JSON.stringify(lateCard.card), /FINAL_LATE/)
  assert.match(JSON.stringify(lateCard.card), /applink\.feishu\.cn/)
  assert.equal(transport.cardReplies.length, 0)
  assert.equal(transport.cardSends.filter((s) => s.chatId === 'oc_grp').length, 0)
  assert.equal(transport.reactions.length, 0)
  const settled = controller.store.getRequest(reqId)
  assert.equal(settled?.status, 'posted')
  assert.equal(settled?.deliveredLate, true)
  assert.equal(settled?.deliveryError, undefined)
  // Delivered once; the pending timeout card is no longer flushed.
  assert.equal((await controller.engine.handleBotComplete({ requestId: reqId, answer: 'AGAIN' })).code, 'already_settled')
  assert.deepEqual(await controller.engine.flushPendingDeliveries(), [])

  // Proactive notify ignores owner-dm mode: it posts back into the original group thread.
  const dmCardsBefore = transport.sentCards.length
  const pushed = await controller.engine.handleBotNotify({ conversationKey: convKey, text: 'NOTIFY_GROUP' })
  assert.equal(pushed.ok, true)
  assert.equal(transport.sentCards.length, dmCardsBefore, 'nothing extra in the Owner DM')
  const groupReply = transport.cardReplies.at(-1)!
  assert.equal(groupReply.targetMessageId, 'om_late')
  assert.equal(groupReply.replyInThread, true)
  assert.match(JSON.stringify(groupReply.card), /NOTIFY_GROUP/)
  assert.equal(/applink\.feishu\.cn/.test(JSON.stringify(groupReply.card)), false, 'no jump-back link in the group')

  // Anchor recalled: falls back to a plain message in the same group chat (still not the DM).
  transport.failReplyForMessageIds.add('om_late')
  assert.equal((await controller.engine.handleBotNotify({ conversationKey: convKey, text: 'NOTIFY_FALLBACK' })).ok, true)
  assert.equal(transport.cardSends.at(-1)?.chatId, 'oc_grp')
  assert.match(JSON.stringify(transport.cardSends.at(-1)?.card), /NOTIFY_FALLBACK/)
  transport.failReplyForMessageIds.clear()

  // Guards still apply in owner-dm mode: a group removed from the allowlist is refused.
  await worker.request('bridge.updateSettings', { allowedChatIds: '' })
  const refused = await controller.engine.handleBotNotify({ conversationKey: convKey, text: 'NOPE' })
  assert.equal(refused.ok, false)
  assert.equal(refused.code, 'forbidden')
  assert.deepEqual(worker.refusals, [])
})

test('exempt groups: direct @bot hits default bot, /<BotName> overrides, thread inherits bot, and per-group allowNonOwner gates members', () => {
  const routes = [
    { name: 'Tim', webhookUrl: 'https://w/tim', isDefault: true },
    { name: 'Coder', webhookUrl: 'https://w/coder', isDefault: false }
  ]
  const baseCtx = {
    ownerState: { ownerOpenId: 'ou_owner', ownerUnionId: 'on_owner' },
    allowedChatIds: [] as string[],
    exemptGroups: [
      { chatId: 'oc_strict', name: 'Strict', allowNonOwner: false, addedAt: 1 },
      { chatId: 'oc_open', name: 'Open Team', allowNonOwner: true, addedAt: 2 }
    ],
    defaultRoute: routes[0],
    routes,
    botOpenId: 'ou_bot_demo',
    allowGroupPrefixWithoutMention: true,
    now: 1000
  }

  // 1. Direct @bot without /<BotName> hits default bot Tim.
  const direct = evaluateIncomingMessage(
    msg({ chatId: 'oc_strict', text: '@_user_1 总结今天的变更', mentions: BOT_MENTION }),
    baseCtx
  )
  assert.equal(direct.action, 'dispatch')
  assert.equal(direct.targetBot, 'Tim')
  assert.equal(direct.promptText, '总结今天的变更')
  assert.equal(direct.senderRole, 'owner')
  assert.equal(direct.replyInThreadPreferred, true)

  // 2. Explicit /<BotName> overrides default bot.
  const override = evaluateIncomingMessage(
    msg({ chatId: 'oc_strict', text: '@_user_1 /coder 跑单测', mentions: BOT_MENTION }),
    baseCtx
  )
  assert.equal(override.action, 'dispatch')
  assert.equal(override.targetBot, 'Coder')
  assert.equal(override.promptText, '跑单测')

  // 3. Inside an existing thread without /<BotName>, inherits thread's original targetBot.
  const inherited = evaluateIncomingMessage(
    msg({ chatId: 'oc_strict', threadId: 'omt_1', text: '@_user_1 再查一下日志', mentions: BOT_MENTION }),
    { ...baseCtx, inheritedTargetBot: 'Coder' }
  )
  assert.equal(inherited.action, 'dispatch')
  assert.equal(inherited.targetBot, 'Coder')
  assert.equal(inherited.promptText, '再查一下日志')

  // 4. Non-exempt group stays silently ignored even with @bot.
  const unlisted = evaluateIncomingMessage(
    msg({ chatId: 'oc_random', text: '@_user_1 你好', mentions: BOT_MENTION }),
    baseCtx
  )
  assert.deepEqual(unlisted, { action: 'ignore', reason: 'group_not_allowed' })

  // 5. Strict exempt group (allowNonOwner: false) rejects non-owner @bot.
  const rejectedMember = evaluateIncomingMessage(
    msg({ chatId: 'oc_strict', senderOpenId: 'ou_member', text: '@_user_1 帮我查下', mentions: BOT_MENTION }),
    baseCtx
  )
  assert.equal(rejectedMember.action, 'reply_only')
  assert.equal(rejectedMember.reason, 'unauthorized_sender')

  // 6. Open exempt group (allowNonOwner: true) allows non-owner @bot with senderRole='member'.
  const allowedMember = evaluateIncomingMessage(
    msg({ chatId: 'oc_open', senderOpenId: 'ou_member', text: '@_user_1 帮我查下文档', mentions: BOT_MENTION }),
    baseCtx
  )
  assert.equal(allowedMember.action, 'dispatch')
  assert.equal(allowedMember.targetBot, 'Tim')
  assert.equal(allowedMember.senderRole, 'member')
  assert.equal(allowedMember.promptText, '帮我查下文档')

  // 7. Non-owner in open exempt group WITHOUT @bot is STILL silently ignored (even with allowGroupPrefixWithoutMention).
  const memberNoAt = evaluateIncomingMessage(
    msg({ chatId: 'oc_open', senderOpenId: 'ou_member', text: '/Tim 偷跑', mentions: [] }),
    baseCtx
  )
  assert.deepEqual(memberNoAt, { action: 'ignore', reason: 'group_missing_mention_or_prefix' })

  // 8. Empty @bot prompt returns empty_prompt hint.
  const emptyAt = evaluateIncomingMessage(
    msg({ chatId: 'oc_strict', text: '@_user_1   ', mentions: BOT_MENTION }),
    baseCtx
  )
  assert.equal(emptyAt.action, 'reply_only')
  assert.equal(emptyAt.reason, 'empty_prompt')
})

test('shared ownerMode matches verified union_id across Feishu apps while isolated mode stays isolated', () => {
  const route = { name: 'Susan', webhookUrl: 'https://w/susan', isDefault: true }
  const sharedOwner = { ownerUnionId: 'on_verified_owner', pairedAt: 500, sourceBotId: 'default' }
  const dmFromOwnerOnSecondApp = msg({
    chatId: 'oc_dm_app2',
    chatType: 'p2p',
    senderOpenId: 'ou_different_app_open_id',
    senderUnionId: 'on_verified_owner',
    text: '你好 Susan'
  })

  // Isolated mode: does NOT auto-pair despite matching union_id.
  const isolatedRes = evaluateIncomingMessage(dmFromOwnerOnSecondApp, {
    ownerState: {},
    allowedChatIds: [],
    defaultRoute: route,
    routes: [route],
    ownerMode: 'isolated',
    sharedOwner,
    now: 2000
  })
  assert.equal(isolatedRes.action, 'reply_only')
  assert.equal(isolatedRes.reason, 'pairing_required')

  // Shared mode + matching union_id: auto-pairs via 'shared'.
  const sharedRes = evaluateIncomingMessage(dmFromOwnerOnSecondApp, {
    ownerState: {},
    allowedChatIds: [],
    defaultRoute: route,
    routes: [route],
    ownerMode: 'shared',
    sharedOwner,
    now: 2000
  })
  assert.equal(sharedRes.action, 'pair_success')
  assert.equal(sharedRes.via, 'shared')
  assert.equal(sharedRes.nextOwnerState.ownerOpenId, 'ou_different_app_open_id')
  assert.equal(sharedRes.nextOwnerState.ownerUnionId, 'on_verified_owner')
  assert.equal(sharedRes.nextOwnerState.ownerDmChatId, 'oc_dm_app2')

  // Shared mode + different or missing union_id: falls back to normal pairing.
  const strangerRes = evaluateIncomingMessage(
    { ...dmFromOwnerOnSecondApp, senderUnionId: 'on_someone_else' },
    {
      ownerState: {},
      allowedChatIds: [],
      defaultRoute: route,
      routes: [route],
      ownerMode: 'shared',
      sharedOwner,
      now: 2000
    }
  )
  assert.equal(strangerRes.action, 'reply_only')
  assert.equal(strangerRes.reason, 'pairing_required')

  // Shared mode in exempt group before DMing this bot: recognizes owner and returns autoPairedOwnerState.
  const groupShared = evaluateIncomingMessage(
    msg({
      chatId: 'oc_grp',
      chatType: 'group',
      senderOpenId: 'ou_different_app_open_id',
      senderUnionId: 'on_verified_owner',
      text: '@_user_1 查一下',
      mentions: BOT_MENTION
    }),
    {
      ownerState: {},
      allowedChatIds: ['oc_grp'],
      defaultRoute: route,
      routes: [route],
      botOpenId: 'ou_bot_demo',
      ownerMode: 'shared',
      sharedOwner,
      now: 2000
    }
  )
  assert.equal(groupShared.action, 'dispatch')
  assert.equal(groupShared.senderRole, 'owner')
  assert.equal(groupShared.autoPairedOwnerState?.ownerOpenId, 'ou_different_app_open_id')
  assert.equal(groupShared.autoPairedOwnerState?.ownerUnionId, 'on_verified_owner')
})

test('both transports extract senderUnionId and parse rootId/threadId from reply responses', async () => {
  // Direct event parser extracts union_id.
  const parsed = parseFeishuReceiveEvent(
    JSON.stringify({
      header: { event_id: 'ev_u', event_type: 'im.message.receive_v1', create_time: '1795666800000' },
      event: {
        sender: { sender_id: { open_id: 'ou_1', union_id: 'on_1' }, sender_type: 'user' },
        message: { message_id: 'om_1', chat_id: 'oc_1', chat_type: 'p2p', message_type: 'text', content: '{"text":"hi"}' }
      }
    })
  )
  assert.equal(parsed?.senderUnionId, 'on_1')

  // Direct transport replyCard returns rootId and threadId.
  const direct = new FeishuDirectTransport({
    appId: 'cli_x',
    appSecret: 'sec_x',
    domain: 'https://open.feishu.cn',
    fetchImpl: (async (url: string | URL) => {
      if (String(url).endsWith('/tenant_access_token/internal')) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: 't-1', expire: 7200 }))
      }
      return new Response(
        JSON.stringify({ code: 0, data: { message_id: 'om_card_1', root_id: 'om_1', thread_id: 'omt_1' } })
      )
    }) as typeof fetch
  })
  const directReply = await direct.replyCard({ messageId: 'om_1', card: {}, replyInThread: true })
  assert.equal(directReply.messageId, 'om_card_1')
  assert.equal(directReply.rootId, 'om_1')
  assert.equal(directReply.threadId, 'omt_1')

  // Node SDK transport extracts union_id and returns rootId/threadId.
  let handler: ((data: unknown) => Promise<void> | void) | undefined
  class Client {
    request = async (req: { url: string }) => {
      if (req.url === '/open-apis/bot/v3/info') return { code: 0, bot: { open_id: 'ou_bot' } }
      return { code: 0, data: { message_id: 'om_sdk_card', root_id: 'om_root', thread_id: 'omt_sdk' } }
    }
  }
  class EventDispatcher {
    register(h: Record<string, (data: unknown) => Promise<void> | void>) {
      handler = h['im.message.receive_v1']
      return this
    }
  }
  class WSClient {
    async start() {}
  }
  const sdk = new FeishuNodeSdkTransport(
    { Client, EventDispatcher, WSClient } as unknown as ConstructorParameters<typeof FeishuNodeSdkTransport>[0],
    { appId: 'cli_x', appSecret: 'sec_x', domain: 'https://open.feishu.cn' }
  )
  let seenMsg: LarkIncomingMessage | undefined
  await sdk.start((m) => {
    seenMsg = m
  })
  await handler?.({
    sender: { sender_id: { open_id: 'ou_2', union_id: 'on_2' }, sender_type: 'user' },
    message: { message_id: 'om_2', chat_id: 'oc_2', chat_type: 'p2p', message_type: 'text', content: '{"text":"yo"}' }
  })
  assert.equal(seenMsg?.senderUnionId, 'on_2')
  const sdkReply = await sdk.replyText({ messageId: 'om_root', text: 'ok', replyInThread: true })
  assert.equal(sdkReply.rootId, 'om_root')
  assert.equal(sdkReply.threadId, 'omt_sdk')
})

test('exempt-group non-@ thread auto-reply: @other/@all/post-all/botOpenId-unknown yield, non-owner stays silent, allowNonOwner works', () => {
  // hasOtherMentionOrAll checks
  assert.equal(hasOtherMentionOrAll(msg({ text: 'hello @_all please see' })), true)
  assert.equal(hasOtherMentionOrAll(msg({ text: '@all 大家看下' })), true)
  assert.equal(hasOtherMentionOrAll(msg({ text: 'contact foo@all.com for info' })), false)
  assert.equal(hasOtherMentionOrAll(msg({ text: 'use @allow flag' })), false)
  assert.equal(
    hasOtherMentionOrAll(
      msg({
        messageType: 'post',
        text: '@所有人 请确认',
        rawContent: JSON.stringify({ zh_cn: { content: [[{ tag: 'at', user_id: 'all' }, { tag: 'text', text: ' 请确认' }]] } })
      })
    ),
    true
  )
  assert.equal(
    hasOtherMentionOrAll(
      msg({
        messageType: 'post',
        text: '请确认',
        rawContent: JSON.stringify({ content: [[{ tag: 'at', userId: 'all' }]] })
      })
    ),
    true
  )
  assert.equal(
    hasOtherMentionOrAll(msg({ text: '@_user_1 看看', mentions: [{ key: '@_user_1', openId: 'ou_colleague' }] })),
    true
  )

  const defaultRoute = { name: 'Tim', webhookUrl: 'https://w/tim', isDefault: true }
  const coderRoute = { name: 'Coder', webhookUrl: 'https://w/coder', isDefault: false }
  const baseCtx = {
    ownerState: { ownerOpenId: 'ou_owner' },
    allowedChatIds: ['oc_grp'],
    exemptGroups: [{ chatId: 'oc_grp', allowNonOwner: false, addedAt: 1 }],
    defaultRoute,
    routes: [defaultRoute, coderRoute],
    botOpenId: 'ou_bot_demo',
    allowGroupThreadWithoutMention: true,
    matchedThreadForAutoReply: true,
    inheritedTargetBot: 'Coder',
    now: 100
  }

  // 1. Owner non-@ thread continuation inherits Coder and dispatches.
  const okOwner = evaluateIncomingMessage(
    msg({ rootId: 'om_r1', threadId: 'omt_1', text: '再补个单测', mentions: [] }),
    baseCtx
  )
  assert.equal(okOwner.action, 'dispatch')
  if (okOwner.action === 'dispatch') {
    assert.equal(okOwner.targetBot, 'Coder')
    assert.equal(okOwner.senderRole, 'owner')
    assert.equal(okOwner.viaGroupThreadAutoReply, true)
    assert.equal(okOwner.replyInThreadPreferred, true)
  }

  // 2. Toggle off -> silently ignored; explicit @bot still dispatches.
  const disabled = evaluateIncomingMessage(
    msg({ rootId: 'om_r1', threadId: 'omt_1', text: '再补个单测', mentions: [] }),
    { ...baseCtx, allowGroupThreadWithoutMention: false }
  )
  assert.deepEqual(disabled, { action: 'ignore', reason: 'group_missing_mention_or_prefix' })
  const disabledAtBot = evaluateIncomingMessage(
    msg({ rootId: 'om_r1', threadId: 'omt_1', text: '@_user_1 再补个单测', mentions: BOT_MENTION }),
    { ...baseCtx, allowGroupThreadWithoutMention: false }
  )
  assert.equal(disabledAtBot.action, 'dispatch')

  // 3. Explicit @colleague, @_all, @all, post user_id="all" silently yield.
  for (const m of [
    msg({ rootId: 'om_r1', threadId: 'omt_1', text: '@_user_1 你看下', mentions: [{ key: '@_user_1', openId: 'ou_colleague' }] }),
    msg({ rootId: 'om_r1', threadId: 'omt_1', text: '@_all 通知一下', mentions: [] }),
    msg({ rootId: 'om_r1', threadId: 'omt_1', text: '@all 通知一下', mentions: [] }),
    msg({
      rootId: 'om_r1',
      threadId: 'omt_1',
      messageType: 'post',
      text: '@所有人 通知',
      rawContent: JSON.stringify({ content: [[{ tag: 'at', user_id: 'all' }]] }),
      mentions: []
    })
  ]) {
    assert.deepEqual(evaluateIncomingMessage(m, baseCtx), { action: 'ignore', reason: 'group_mentions_other' })
  }

  // Email foo@all.com and @allow do NOT false-trigger @all yield.
  const emailMsg = evaluateIncomingMessage(
    msg({ rootId: 'om_r1', threadId: 'omt_1', text: '发给 foo@all.com 并开启 @allow', mentions: [] }),
    baseCtx
  )
  assert.equal(emailMsg.action, 'dispatch')

  // 4. @selfBot + @colleague dispatches via Branch A.
  const selfAndOther = evaluateIncomingMessage(
    msg({
      rootId: 'om_r1',
      threadId: 'omt_1',
      text: '@_user_1 @_user_2 帮我们看下',
      mentions: [
        { key: '@_user_1', openId: 'ou_bot_demo' },
        { key: '@_user_2', openId: 'ou_colleague' }
      ]
    }),
    baseCtx
  )
  assert.equal(selfAndOther.action, 'dispatch')

  // 5. botOpenId=undefined: thread msg with mentions yields conservatively; plain text thread continuation still works.
  const unknownBotWithMention = evaluateIncomingMessage(
    msg({ rootId: 'om_r1', threadId: 'omt_1', text: '@_user_1 你看下', mentions: [{ key: '@_user_1', openId: 'ou_other' }] }),
    { ...baseCtx, botOpenId: undefined }
  )
  assert.deepEqual(unknownBotWithMention, { action: 'ignore', reason: 'group_mentions_other' })
  const unknownBotPlain = evaluateIncomingMessage(
    msg({ rootId: 'om_r1', threadId: 'omt_1', text: '继续执行', mentions: [] }),
    { ...baseCtx, botOpenId: undefined }
  )
  assert.equal(unknownBotPlain.action, 'dispatch')

  // 6. Non-owner with allowNonOwner=false -> strictly silent ignore (NEVER reply_only error in group!).
  const memberBlocked = evaluateIncomingMessage(
    msg({ rootId: 'om_r1', threadId: 'omt_1', senderOpenId: 'ou_member', text: '我也问一句', mentions: [] }),
    baseCtx
  )
  assert.deepEqual(memberBlocked, { action: 'ignore', reason: 'group_thread_auto_reply_unauthorized' })

  // 7. Non-owner with allowNonOwner=true -> dispatches as member.
  const memberAllowed = evaluateIncomingMessage(
    msg({ rootId: 'om_r1', threadId: 'omt_1', senderOpenId: 'ou_member', text: '我也问一句', mentions: [] }),
    { ...baseCtx, exemptGroups: [{ chatId: 'oc_grp', allowNonOwner: true, addedAt: 1 }] }
  )
  assert.equal(memberAllowed.action, 'dispatch')
  if (memberAllowed.action === 'dispatch') assert.equal(memberAllowed.senderRole, 'member')

  // 8. Empty/whitespace non-@ thread message -> silent ignore.
  const emptyThread = evaluateIncomingMessage(
    msg({ rootId: 'om_r1', threadId: 'omt_1', text: '   ', mentions: [] }),
    baseCtx
  )
  assert.deepEqual(emptyThread, { action: 'ignore', reason: 'group_thread_empty_message' })

  // 9. Shared Owner auto-continues without @bot and auto-pairs.
  const sharedOwnerContinue = evaluateIncomingMessage(
    msg({ rootId: 'om_r1', threadId: 'omt_1', senderOpenId: 'ou_owner_app2', senderUnionId: 'on_shared', text: '继续', mentions: [] }),
    {
      ...baseCtx,
      ownerState: {},
      ownerMode: 'shared',
      sharedOwner: { ownerUnionId: 'on_shared', pairedAt: 50, sourceBotId: 'default' }
    }
  )
  assert.equal(sharedOwnerContinue.action, 'dispatch')
  if (sharedOwnerContinue.action === 'dispatch') {
    assert.equal(sharedOwnerContinue.senderRole, 'owner')
    assert.equal(sharedOwnerContinue.autoPairedOwnerState?.ownerOpenId, 'ou_owner_app2')
  }

  // 10. Top-level message without @ or pure human thread -> silent ignore.
  assert.deepEqual(
    evaluateIncomingMessage(msg({ text: '顶层闲聊', mentions: [] }), baseCtx),
    { action: 'ignore', reason: 'group_missing_mention_or_prefix' }
  )
  assert.deepEqual(
    evaluateIncomingMessage(msg({ rootId: 'om_human', threadId: 'omt_human', text: '纯人类话题', mentions: [] }), {
      ...baseCtx,
      matchedThreadForAutoReply: false
    }),
    { action: 'ignore', reason: 'group_missing_mention_or_prefix' }
  )

  // 11. resolveGroupThreadArbitration deterministic tie-breaker on equal updatedAt.
  const b1 = {
    conversationKey: 'conv_b',
    feishuBotId: 'bot_b',
    tenantAppScope: 's',
    chatId: 'oc_grp',
    chatType: 'group' as const,
    threadOrRootId: 'thread:omt_eq',
    threadId: 'omt_eq',
    targetBot: 'B',
    lastRequestId: 'r1',
    lastMessageId: 'om_1',
    createdAt: 100,
    updatedAt: 500
  }
  const b2 = {
    ...b1,
    conversationKey: 'conv_a',
    feishuBotId: 'bot_a',
    targetBot: 'A'
  }
  const arb = resolveGroupThreadArbitration(
    msg({ rootId: 'om_r', threadId: 'omt_eq', text: 'hi' }),
    [b1, b2],
    new Set(['bot_a', 'bot_b'])
  )
  assert.equal(arb?.binding.feishuBotId, 'bot_a')
  assert.equal(arb?.matchKind, 'topic_latest')
})
