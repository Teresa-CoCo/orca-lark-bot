import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import type { BotDispatchOptions, BotDispatchPayload, BotDispatcher } from './bot/webhook-dispatcher'
import type { LarkIncomingMessage } from './lark/types'
import { MockLarkTransport } from './mock-transport'
import * as main from './worker'
import { getActiveBridgeController, SECRET_APP_SECRET, setWorkerTestOverrides } from './worker'
import { maskFeishuId } from './types'

function makeMessage(overrides: Partial<LarkIncomingMessage> = {}): LarkIncomingMessage {
  return {
    messageId: 'om_default_1',
    chatId: 'oc_dm_owner',
    chatType: 'p2p',
    senderOpenId: 'ou_owner_1',
    senderType: 'user',
    senderName: 'Owner',
    messageType: 'text',
    rawContent: JSON.stringify({ text: overrides.text ?? 'hello' }),
    text: 'hello',
    mentions: [],
    createTimeMs: 1_795_666_800_000,
    ...overrides
  }
}

function makeMockDispatcher(): {
  dispatcher: BotDispatcher
  dispatched: Array<{ payload: BotDispatchPayload; webhookUrl?: string }>
} {
  const dispatched: Array<{ payload: BotDispatchPayload; webhookUrl?: string }> = []
  return {
    dispatched,
    dispatcher: {
      async dispatch(payload: BotDispatchPayload, options?: BotDispatchOptions) {
        dispatched.push({ payload, webhookUrl: options?.webhookUrl })
        return { accepted: true, statusCode: 200, attempts: 1 }
      }
    }
  }
}

function cardText(card: Record<string, unknown>): string {
  return JSON.stringify(card)
}

afterEach(async () => {
  await main.deactivate()
  setWorkerTestOverrides(null)
})

test('concurrent out-of-order completion routes each answer back to its exact message_id & thread_id without crosstalk', async () => {
  let fakeNow = 1_795_666_800_000
  const transport = new MockLarkTransport({ botOpenId: 'ou_bot_demo' })
  const { dispatcher, dispatched } = makeMockDispatcher()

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
      targetBot: 'MyBot',
      webhookUrl: 'https://orca.local/webhook/mock',
      allowedChatIds: 'oc_team_group',
      requestTimeoutSec: 600,
      autoConnect: true
    },
    secrets: { [SECRET_APP_SECRET]: 'sec_test_123' }
  })

  const worker = await mountWorker(main, { host })

  // Pair owner via 6-digit pairing code first.
  const { code } = await worker.request('bridge.generatePairingCode')
  await transport.simulateIncoming(
    makeMessage({
      messageId: 'om_pair_1',
      chatId: 'oc_dm_owner',
      chatType: 'p2p',
      senderOpenId: 'ou_owner_1',
      text: `/pair ${code}`
    })
  )
  assert.equal(dispatched.length, 0, 'pairing message must not wake Bot')

  // Fire Req-1 and Req-2 back-to-back in the SAME opt-in group chat using /<BotName> (case-insensitive).
  await transport.simulateIncoming(
    makeMessage({
      messageId: 'om_req_1',
      chatId: 'oc_team_group',
      chatType: 'group',
      threadId: 'omt_thread_1',
      senderOpenId: 'ou_owner_1',
      text: '@MyBot /MyBot 检查任务一',
      mentions: [{ key: '@_user_1', openId: 'ou_bot_demo', name: 'MyBot' }]
    })
  )
  fakeNow += 50
  await transport.simulateIncoming(
    makeMessage({
      messageId: 'om_req_2',
      chatId: 'oc_team_group',
      chatType: 'group',
      threadId: 'omt_thread_2',
      senderOpenId: 'ou_owner_1',
      text: '@MyBot /mybot: 检查任务二',
      mentions: [{ key: '@_user_1', openId: 'ou_bot_demo', name: 'MyBot' }]
    })
  )

  assert.equal(dispatched.length, 2)
  const req1 = dispatched[0].payload
  const req2 = dispatched[1].payload
  assert.notEqual(req1.request_id, req2.request_id)
  assert.equal(req1.message_id, 'om_req_1')
  assert.equal(req1.thread_id, 'omt_thread_1')
  assert.equal(req1.target_bot, 'MyBot')
  assert.equal(req2.message_id, 'om_req_2')
  assert.equal(req2.thread_id, 'omt_thread_2')
  assert.equal(req2.target_bot, 'MyBot')

  // Initial cards were posted to their exact respective messages in-thread.
  assert.equal(transport.cardReplies.length, 2)
  const card1 = transport.cardReplies[0]
  const card2 = transport.cardReplies[1]
  assert.equal(card1.targetMessageId, 'om_req_1')
  assert.equal(card1.replyInThread, true)
  assert.equal(card2.targetMessageId, 'om_req_2')
  assert.equal(card2.replyInThread, true)

  const controller = getActiveBridgeController()
  assert.ok(controller)

  // Out-of-order completion: Req-2 finishes BEFORE Req-1!
  fakeNow += 1000
  const prog2 = await controller.engine.handleBotProgress({
    requestId: req2.request_id,
    stage: 'Testing',
    text: 'Req-2 正在跑测试'
  })
  assert.equal(prog2.ok, true)

  fakeNow += 500
  const done2 = await controller.engine.handleBotComplete({
    requestId: req2.request_id,
    answer: 'ANSWER_FOR_REQ_2_ONLY'
  })
  assert.equal(done2.ok, true)

  fakeNow += 1500
  const done1 = await controller.engine.handleBotComplete({
    requestId: req1.request_id,
    answer: 'ANSWER_FOR_REQ_1_ONLY'
  })
  assert.equal(done1.ok, true)

  // Verify card2 got Req-2's answer and NEVER Req-1's, and card1 got Req-1's answer and NEVER Req-2's!
  const card2FinalPatch = transport.cardPatches
    .filter((p) => p.messageId === card2.replyMessageId)
    .at(-1)
  const card1FinalPatch = transport.cardPatches
    .filter((p) => p.messageId === card1.replyMessageId)
    .at(-1)

  assert.ok(card2FinalPatch, 'Req-2 card must be patched with final answer')
  assert.ok(card1FinalPatch, 'Req-1 card must be patched with final answer')
  assert.match(cardText(card2FinalPatch.card), /ANSWER_FOR_REQ_2_ONLY/)
  assert.equal(/ANSWER_FOR_REQ_1_ONLY/.test(cardText(card2FinalPatch.card)), false)
  assert.match(cardText(card1FinalPatch.card), /ANSWER_FOR_REQ_1_ONLY/)
  assert.equal(/ANSWER_FOR_REQ_2_ONLY/.test(cardText(card1FinalPatch.card)), false)

  // Verify OnIt -> DONE reaction swap happened on BOTH original message IDs.
  assert.ok(
    transport.reactions.some(
      (r) => r.action === 'add' && r.messageId === 'om_req_1' && r.emojiType === 'OnIt'
    )
  )
  assert.ok(
    transport.reactions.some(
      (r) => r.action === 'add' && r.messageId === 'om_req_1' && r.emojiType === 'DONE'
    )
  )
  assert.ok(
    transport.reactions.some(
      (r) => r.action === 'add' && r.messageId === 'om_req_2' && r.emojiType === 'DONE'
    )
  )

  // Verify persisted records reflect final posted state and distinct conversation bindings.
  const rec1 = controller.store.getRequest(req1.request_id)
  const rec2 = controller.store.getRequest(req2.request_id)
  assert.equal(rec1?.status, 'posted')
  assert.equal(rec1?.outcome, 'completed')
  assert.equal(rec2?.status, 'posted')
  assert.equal(rec2?.outcome, 'completed')
  assert.notEqual(rec1?.conversationKey, rec2?.conversationKey)
  assert.deepEqual(worker.refusals, [])

  await worker.deactivate()
})

test('dedupes duplicate message_id, blocks non-owner DM and repeated owner /pair without waking Bot, and recovers across restart', async () => {
  let fakeNow = 1_795_667_000_000
  let transport = new MockLarkTransport()
  const { dispatcher, dispatched } = makeMockDispatcher()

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
      targetBot: 'MyBot',
      webhookUrl: 'https://orca.local/webhook/mock',
      allowedChatIds: '',
      requestTimeoutSec: 60,
      autoConnect: true
    },
    secrets: { [SECRET_APP_SECRET]: 'sec_test_123' }
  })

  const worker1 = await mountWorker(main, { host })

  // 1. Before pairing, DM is intercepted with pairing guidance and does NOT wake Bot.
  await transport.simulateIncoming(
    makeMessage({
      messageId: 'om_unpaired_dm',
      senderOpenId: 'ou_stranger',
      text: '帮我执行命令'
    })
  )
  assert.equal(dispatched.length, 0)
  assert.equal(transport.textReplies.length, 1)
  assert.match(transport.textReplies[0].text, /配对码/)

  // 2. Pair legitimate Owner via 6-digit code.
  const { code } = await worker1.request('bridge.generatePairingCode')
  await transport.simulateIncoming(
    makeMessage({
      messageId: 'om_pair_ok',
      senderOpenId: 'ou_owner_real',
      text: `/pair ${code}`
    })
  )

  // 3. Paired Owner sending `/pair` or `/pair 123456` is intercepted directly and NEVER wakes Bot.
  await transport.simulateIncoming(
    makeMessage({
      messageId: 'om_owner_repeat_pair_1',
      senderOpenId: 'ou_owner_real',
      text: '/pair 123456'
    })
  )
  await transport.simulateIncoming(
    makeMessage({
      messageId: 'om_owner_repeat_pair_2',
      senderOpenId: 'ou_owner_real',
      text: '/pair'
    })
  )
  assert.equal(dispatched.length, 0, 'already-paired owner /pair must not wake Bot')
  assert.match(transport.textReplies.at(-1)?.text ?? '', /已完成 Owner 配对/)

  // 4. Non-owner DM after pairing (without active pending code) is rejected without waking Bot.
  await transport.simulateIncoming(
    makeMessage({
      messageId: 'om_other_user_dm',
      senderOpenId: 'ou_stranger_2',
      text: '试探一下'
    })
  )
  assert.equal(dispatched.length, 0)
  assert.match(transport.textReplies.at(-1)?.text ?? '', /已绑定其他 Owner/)

  // 5. Non-owner sending `/pair <bad>` while a new pairing code exists still goes through pairing verification.
  await worker1.request('bridge.generatePairingCode')
  await transport.simulateIncoming(
    makeMessage({
      messageId: 'om_other_user_pair_bad',
      senderOpenId: 'ou_stranger_2',
      text: '/pair 000000'
    })
  )
  assert.equal(dispatched.length, 0)
  assert.match(transport.textReplies.at(-1)?.text ?? '', /配对码不正确/)

  // 6. Owner DM dispatches once; re-delivering the exact same message_id is deduped!
  await transport.simulateIncoming(
    makeMessage({
      messageId: 'om_owner_msg_1',
      senderOpenId: 'ou_owner_real',
      text: '总结一下今天的任务'
    })
  )
  await transport.simulateIncoming(
    makeMessage({
      messageId: 'om_owner_msg_1',
      senderOpenId: 'ou_owner_real',
      text: '总结一下今天的任务'
    })
  )
  assert.equal(dispatched.length, 1, 'duplicate message_id must only dispatch once')

  // 7. Simulate WORKER RESTART on the SAME host (preserving orca.storage, wiping in-memory state).
  await worker1.deactivate()
  transport = new MockLarkTransport()
  setWorkerTestOverrides({
    createTransport: async () => transport,
    createDispatcher: () => dispatcher,
    startCallbackServer: false,
    now: () => fakeNow
  })

  const worker2 = await mountWorker(main, { host })
  const snapAfterRestart = await worker2.request('bridge.getSnapshot')
  // Snapshot is a public projection: the owner id is masked, the store keeps the real one.
  assert.equal(snapAfterRestart.ownerPairing.ownerOpenId, 'ou_…real')
  assert.equal(JSON.stringify(snapAfterRestart).includes('ou_owner_real'), false)
  assert.equal(getActiveBridgeController()?.store.getOwnerState().ownerOpenId, 'ou_owner_real')
  assert.equal(snapAfterRestart.stats.bindingsCount, 1)
  assert.ok(snapAfterRestart.stats.dedupedMessages >= 6)

  // Replaying `om_owner_msg_1` AFTER restart must STILL be deduped from persisted storage!
  await transport.simulateIncoming(
    makeMessage({
      messageId: 'om_owner_msg_1',
      senderOpenId: 'ou_owner_real',
      text: '总结一下今天的任务'
    })
  )
  assert.equal(dispatched.length, 1, 'dedupe must survive worker restart')

  // Sending a brand-new message from the restored owner works immediately without re-pairing!
  await transport.simulateIncoming(
    makeMessage({
      messageId: 'om_owner_msg_2',
      senderOpenId: 'ou_owner_real',
      text: '继续刚才的话题'
    })
  )
  assert.equal(dispatched.length, 2)
  assert.equal(
    dispatched[1].payload.conversation_key,
    dispatched[0].payload.conversation_key,
    'same DM session keeps stable conversation_key across restart'
  )
  assert.deepEqual(worker2.refusals, [])

  await worker2.deactivate()
})

test('updates Feishu card to timeout state when Bot never calls back and posts a late complete as a new message once', async () => {
  let fakeNow = 1_795_668_000_000
  const transport = new MockLarkTransport()
  const { dispatcher, dispatched } = makeMockDispatcher()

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
      targetBot: 'MyBot',
      webhookUrl: 'https://orca.local/webhook/mock',
      requestTimeoutSec: 30,
      autoConnect: true
    },
    secrets: { [SECRET_APP_SECRET]: 'sec_test_123' },
    storage: {
      'bridge:owner:v1': {
        ownerOpenId: 'ou_owner_1',
        ownerDmChatId: 'oc_dm_owner',
        pairedAt: fakeNow - 10_000
      }
    }
  })

  const worker = await mountWorker(main, { host })

  await transport.simulateIncoming(
    makeMessage({
      messageId: 'om_slow_msg',
      senderOpenId: 'ou_owner_1',
      text: '帮我查一个超时任务'
    })
  )
  assert.equal(dispatched.length, 1)
  const reqId = dispatched[0].payload.request_id
  const initialCardId = transport.cardReplies[0].replyMessageId

  // Advance clock past 30s deadline and sweep timeouts.
  fakeNow += 31_000
  const { timedOutIds } = await worker.request('bridge.sweepTimeouts')
  assert.deepEqual(timedOutIds, [reqId])

  // Feishu card was patched with clear timeout notice (not hung indefinitely).
  const timeoutPatch = transport.cardPatches
    .filter((p) => p.messageId === initialCardId)
    .at(-1)
  assert.ok(timeoutPatch)
  assert.match(cardText(timeoutPatch.card), /TIMEOUT/)
  assert.match(cardText(timeoutPatch.card), /超时/)

  // Desktop notification surfaced to user.
  assert.ok(worker.host.callsOf('notifications.show').length >= 1)

  // A complete arriving after the timeout is NOT dropped: it is posted to the original
  // conversation as a new message and the Bot is told so.
  const controller = getActiveBridgeController()
  assert.ok(controller)
  const repliesBeforeLate = transport.cardReplies.length
  const late = await controller.engine.handleBotComplete({
    requestId: reqId,
    answer: '迟到的回复'
  })
  assert.equal(late.ok, true)
  assert.equal(late.delivery, 'new_message')
  assert.match(late.message ?? '', /new message/)
  assert.equal(transport.cardReplies.length, repliesBeforeLate + 1)
  const lateReply = transport.cardReplies.at(-1)!
  assert.equal(lateReply.targetMessageId, 'om_slow_msg', 'late answer quotes the original Feishu message')
  assert.notEqual(lateReply.replyMessageId, initialCardId)
  assert.match(cardText(lateReply.card), /迟到的回复/)
  assert.match(cardText(lateReply.card), /已等待超时/)
  const lateRecord = controller.store.getRequest(reqId)
  assert.equal(lateRecord?.status, 'posted')
  assert.equal(lateRecord?.outcome, 'completed')
  assert.equal(lateRecord?.deliveredLate, true)
  assert.equal(lateRecord?.errorMessage, undefined)
  assert.equal(
    (await worker.request('bridge.getSnapshot')).recentRequests.find((r) => r.requestId === reqId)?.deliveredLate,
    true
  )

  // Delivered exactly once: a repeated late callback is rejected as already settled.
  const lateAgain = await controller.engine.handleBotComplete({ requestId: reqId, answer: '再发一次' })
  assert.equal(lateAgain.ok, false)
  assert.equal(lateAgain.code, 'already_settled')
  assert.equal(transport.cardReplies.length, repliesBeforeLate + 1)

  // Verify reply_in_thread fallback behavior when thread creation is rejected.
  transport.failThreadReplyForMessageIds.add('om_fallback_msg')
  await transport.simulateIncoming(
    makeMessage({
      messageId: 'om_fallback_msg',
      chatId: 'oc_dm_owner',
      chatType: 'p2p',
      rootId: 'om_root_1',
      senderOpenId: 'ou_owner_1',
      text: '测试 thread 回退'
    })
  )
  const fbReply = transport.cardReplies.find((r) => r.targetMessageId === 'om_fallback_msg')
  assert.ok(fbReply)
  assert.equal(fbReply.replyInThread, false, 'falls back to quoted reply when thread creation rejected')

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('lark_bridge_notify pushes by opaque conversation_key to Owner DM and allowlisted group, survives restart, and rejects unknown or revoked targets', async () => {
  let fakeNow = 1_795_670_000_000
  let transport = new MockLarkTransport({ botOpenId: 'ou_bot_demo' })
  const { dispatcher, dispatched } = makeMockDispatcher()
  const overrides = () => ({
    createTransport: async () => transport,
    createDispatcher: () => dispatcher,
    startCallbackServer: false,
    now: () => fakeNow
  })
  setWorkerTestOverrides(overrides())

  const host = mockHost({
    settings: {
      appId: 'cli_team_app',
      domain: 'https://open.feishu.cn',
      targetBot: 'MyBot',
      webhookUrl: 'https://orca.local/webhook/mock',
      allowedChatIds: 'oc_team_group',
      requestTimeoutSec: 600,
      autoConnect: true
    },
    secrets: { [SECRET_APP_SECRET]: 'sec_test_123' },
    storage: {
      'bridge:owner:v1': {
        ownerOpenId: 'ou_owner_1',
        ownerDmChatId: 'oc_dm_owner',
        pairedAt: fakeNow - 10_000
      }
    }
  })

  const worker1 = await mountWorker(main, { host })

  // Owner DM request + allowlisted group request (no thread) wake the Bot.
  await transport.simulateIncoming(
    makeMessage({ messageId: 'om_dm_async', senderOpenId: 'ou_owner_1', text: '跑一个很久的任务' })
  )
  await transport.simulateIncoming(
    makeMessage({
      messageId: 'om_group_async',
      chatId: 'oc_team_group',
      chatType: 'group',
      senderOpenId: 'ou_owner_1',
      text: '@MyBot /MyBot 跑全量回归',
      mentions: [{ key: '@_user_1', openId: 'ou_bot_demo', name: 'MyBot' }]
    })
  )
  assert.equal(dispatched.length, 2)
  const dmKey = dispatched[0].payload.conversation_key
  const groupKey = dispatched[1].payload.conversation_key
  for (const key of [dmKey, groupKey]) {
    assert.match(key, /^conv_[0-9a-f]{32}$/, 'conversation_key is opaque')
    assert.equal(key.includes('oc_'), false, 'conversation_key never exposes chat_id')
    assert.equal(key.includes('cli_team_app'), false, 'conversation_key never exposes app_id')
  }

  const ctrl1 = getActiveBridgeController()
  assert.ok(ctrl1)
  // Bot acknowledges with complete and ends its turn: the request is now closed.
  const ack = await ctrl1.engine.handleBotComplete({
    requestId: dispatched[0].payload.request_id,
    answer: '已开工，完成后通知你'
  })
  assert.equal(ack.ok, true)

  // 1. Later turn: notify the DM by conversation_key -> brand-new chat message in the Owner DM.
  fakeNow += 15 * 60_000
  const dmNotify = await ctrl1.engine.handleBotNotify({ conversationKey: dmKey, text: '**回归完成**：全部通过' })
  assert.equal(dmNotify.ok, true)
  assert.equal(dmNotify.delivery, 'new_message')
  assert.match(dmNotify.notify_id ?? '', /^ntf_/)
  assert.equal(transport.cardSends.length, 1)
  assert.equal(transport.cardSends[0].chatId, 'oc_dm_owner')
  assert.match(cardText(transport.cardSends[0].card), /回归完成/)
  assert.match(cardText(transport.cardSends[0].card), /NOTIFY/)
  assert.equal(JSON.stringify(dmNotify).includes('oc_dm_owner'), false)

  // 2. Group notify replies in-thread under the original group message.
  const repliesBeforeGroup = transport.cardReplies.length
  const groupNotify = await ctrl1.engine.handleBotNotify({ conversationKey: groupKey, text: '群里的异步结果' })
  assert.equal(groupNotify.ok, true)
  assert.equal(transport.cardReplies.length, repliesBeforeGroup + 1)
  const groupReply = transport.cardReplies.at(-1)!
  assert.equal(groupReply.targetMessageId, 'om_group_async')
  assert.equal(groupReply.replyInThread, true)
  assert.match(cardText(groupReply.card), /群里的异步结果/)

  // 3. Unknown conversation_key is rejected explicitly and sends nothing.
  const sendsBeforeUnknown = transport.cardSends.length
  const unknown = await ctrl1.engine.handleBotNotify({ conversationKey: 'conv_0000000000000000', text: 'x' })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.code, 'not_found')
  assert.equal(transport.cardSends.length, sendsBeforeUnknown)

  // 4. Notify pushes show up in the panel request flow, tagged as notify and counted separately.
  const snap = await worker1.request('bridge.getSnapshot')
  assert.equal(snap.stats.totalRequests, 2)
  assert.equal(snap.stats.notifications, 2)
  const notifyEntries = snap.recentRequests.filter((r) => r.kind === 'notify')
  assert.equal(notifyEntries.length, 2)
  assert.ok(notifyEntries.every((r) => r.status === 'posted' && r.outcome === 'completed'))
  assert.ok(notifyEntries.some((r) => /回归完成/.test(r.promptSummary)))

  // A notify id is not a request_id: complete/fail with it are rejected.
  const misuse = await ctrl1.engine.handleBotComplete({ requestId: dmNotify.notify_id!, answer: 'x' })
  assert.equal(misuse.code, 'not_found')

  // 5. Worker restart: conversation_key -> chat mapping is restored from storage:own.
  await worker1.deactivate()
  transport = new MockLarkTransport({ botOpenId: 'ou_bot_demo' })
  setWorkerTestOverrides(overrides())
  const worker2 = await mountWorker(main, { host })
  const ctrl2 = getActiveBridgeController()
  assert.ok(ctrl2)
  const afterRestart = await ctrl2.engine.handleBotNotify({ conversationKey: dmKey, text: '重启后的推送' })
  assert.equal(afterRestart.ok, true)
  assert.equal(transport.cardSends.at(-1)?.chatId, 'oc_dm_owner')
  assert.match(cardText(transport.cardSends.at(-1)!.card), /重启后的推送/)

  // 6. Group removed from allowedChatIds -> notify refused, nothing sent, chat_id not echoed.
  await worker2.request('bridge.updateSettings', { allowedChatIds: '' })
  const sendsBefore = transport.cardSends.length
  const repliesBefore = transport.cardReplies.length
  const delisted = await ctrl2.engine.handleBotNotify({ conversationKey: groupKey, text: '不应送达' })
  assert.equal(delisted.ok, false)
  assert.equal(delisted.code, 'forbidden')
  assert.equal(JSON.stringify(delisted).includes('oc_team_group'), false)

  // 7. Owner pairing revoked -> the old DM conversation can no longer be messaged either.
  await worker2.request('bridge.revokePairing')
  const revoked = await ctrl2.engine.handleBotNotify({ conversationKey: dmKey, text: '不应送达' })
  assert.equal(revoked.ok, false)
  assert.equal(revoked.code, 'forbidden')

  // 8. ...and it stays refused after a different Feishu user pairs as the new Owner.
  const { code } = await worker2.request('bridge.generatePairingCode')
  await transport.simulateIncoming(
    makeMessage({
      messageId: 'om_repair_new_owner',
      chatId: 'oc_dm_new_owner',
      senderOpenId: 'ou_owner_2',
      text: `/pair ${code}`
    })
  )
  assert.equal((await worker2.request('bridge.getSnapshot')).ownerPairing.ownerOpenId, maskFeishuId('ou_owner_2'))
  const repaired = await ctrl2.engine.handleBotNotify({ conversationKey: dmKey, text: '不应送达' })
  assert.equal(repaired.ok, false)
  assert.equal(repaired.code, 'forbidden')
  assert.match(repaired.message ?? '', /not the paired Owner/)
  assert.equal(transport.cardSends.length, sendsBefore)
  assert.equal(transport.cardReplies.length, repliesBefore)
  assert.deepEqual(worker2.refusals, [])

  await worker2.deactivate()
})

test('late fail after timeout falls back to a new chat message when the original is gone, and late results never reach de-listed groups', async () => {
  let fakeNow = 1_795_671_000_000
  const transport = new MockLarkTransport({ botOpenId: 'ou_bot_demo' })
  const { dispatcher, dispatched } = makeMockDispatcher()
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
      targetBot: 'MyBot',
      webhookUrl: 'https://orca.local/webhook/mock',
      allowedChatIds: 'oc_team_group',
      requestTimeoutSec: 30,
      autoConnect: true
    },
    secrets: { [SECRET_APP_SECRET]: 'sec_test_123' },
    storage: {
      'bridge:owner:v1': {
        ownerOpenId: 'ou_owner_1',
        ownerDmChatId: 'oc_dm_owner',
        pairedAt: fakeNow - 10_000
      }
    }
  })

  const worker = await mountWorker(main, { host })
  await transport.simulateIncoming(
    makeMessage({ messageId: 'om_dm_late', senderOpenId: 'ou_owner_1', text: '编译一下' })
  )
  await transport.simulateIncoming(
    makeMessage({
      messageId: 'om_group_late',
      chatId: 'oc_team_group',
      chatType: 'group',
      senderOpenId: 'ou_owner_1',
      text: '@MyBot /MyBot 编译一下群里的',
      mentions: [{ key: '@_user_1', openId: 'ou_bot_demo', name: 'MyBot' }]
    })
  )
  assert.equal(dispatched.length, 2)
  const dmReqId = dispatched[0].payload.request_id
  const groupReqId = dispatched[1].payload.request_id

  fakeNow += 31_000
  const { timedOutIds } = await worker.request('bridge.sweepTimeouts')
  assert.deepEqual([...timedOutIds].sort(), [dmReqId, groupReqId].sort())

  const ctrl = getActiveBridgeController()
  assert.ok(ctrl)

  // Original DM message was recalled: the late fail is still delivered as a plain chat message.
  transport.failReplyForMessageIds.add('om_dm_late')
  const lateFail = await ctrl.engine.handleBotFail({ requestId: dmReqId, error: '编译失败：缺少依赖' })
  assert.equal(lateFail.ok, true)
  assert.equal(lateFail.delivery, 'new_message')
  const sent = transport.cardSends.at(-1)
  assert.ok(sent)
  assert.equal(sent.chatId, 'oc_dm_owner')
  assert.match(cardText(sent.card), /编译失败：缺少依赖/)
  assert.match(cardText(sent.card), /FAILED/)
  const dmRecord = ctrl.store.getRequest(dmReqId)
  assert.equal(dmRecord?.outcome, 'failed')
  assert.equal(dmRecord?.deliveredLate, true)

  // Group was removed from the allowlist before the late complete arrived: refused, nothing posted.
  await worker.request('bridge.updateSettings', { allowedChatIds: '' })
  const repliesBefore = transport.cardReplies.length
  const sendsBefore = transport.cardSends.length
  const lateGroup = await ctrl.engine.handleBotComplete({ requestId: groupReqId, answer: '群里结果' })
  assert.equal(lateGroup.ok, false)
  assert.equal(lateGroup.code, 'forbidden')
  assert.equal(transport.cardReplies.length, repliesBefore)
  assert.equal(transport.cardSends.length, sendsBefore)
  assert.equal(ctrl.store.getRequest(groupReqId)?.outcome, 'timeout')
  assert.deepEqual(worker.refusals, [])

  await worker.deactivate()
})

test('supports /<BotName> case-insensitive multi-bot routing, boundary guards, pairing lockout/expiry, and restart timeout recovery', async () => {
  let fakeNow = 1_795_669_000_000
  let transport = new MockLarkTransport({ botOpenId: 'ou_bot_demo' })
  const { dispatcher, dispatched } = makeMockDispatcher()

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
      targetBot: 'MyBot',
      webhookUrl: 'https://orca.local/webhook/mybot',
      botRoutes: 'Coder=https://orca.local/webhook/coder\nReviewer=https://orca.local/webhook/reviewer',
      allowedChatIds: 'oc_allowed_group',
      requestTimeoutSec: 30,
      autoConnect: true
    },
    secrets: { [SECRET_APP_SECRET]: 'sec_test_123' }
  })

  const worker1 = await mountWorker(main, { host })

  // 1. Pairing lockout after 5 invalid attempts.
  await worker1.request('bridge.generatePairingCode')
  for (let i = 1; i <= 5; i++) {
    await transport.simulateIncoming(
      makeMessage({
        messageId: `om_bad_pair_${i}`,
        senderOpenId: 'ou_owner_1',
        text: `/pair 00000${i}`
      })
    )
  }
  assert.match(transport.textReplies.at(-1)?.text ?? '', /已达上限/)
  assert.equal((await worker1.request('bridge.getSnapshot')).ownerPairing.pendingCode, undefined)

  // 2. Pairing expiry after > 10 minutes.
  const { code: expCode } = await worker1.request('bridge.generatePairingCode')
  fakeNow += 11 * 60 * 1000
  await transport.simulateIncoming(
    makeMessage({
      messageId: 'om_expired_pair',
      senderOpenId: 'ou_owner_1',
      text: `/pair ${expCode}`
    })
  )
  assert.match(transport.textReplies.at(-1)?.text ?? '', /已过期/)

  // 3. Valid pairing succeeds.
  const { code: okCode } = await worker1.request('bridge.generatePairingCode')
  await transport.simulateIncoming(
    makeMessage({
      messageId: 'om_good_pair',
      senderOpenId: 'ou_owner_1',
      text: okCode
    })
  )
  assert.equal((await worker1.request('bridge.getSnapshot')).ownerPairing.ownerOpenId, 'ou_…er_1')

  // 4. Unlisted group is silently ignored (zero replies, zero dispatch).
  const repliesBefore = transport.textReplies.length
  await transport.simulateIncoming(
    makeMessage({
      messageId: 'om_unlisted_group',
      chatId: 'oc_random_group',
      chatType: 'group',
      senderOpenId: 'ou_owner_1',
      text: '@MyBot /MyBot 忽略我',
      mentions: [{ key: '@_user_1', openId: 'ou_bot_demo', name: 'MyBot' }]
    })
  )
  assert.equal(transport.textReplies.length, repliesBefore)
  assert.equal(dispatched.length, 0)

  // 5. Exempt group direct @bot + boundary guards:
  //    Without @bot, bare `/agent` or `/MyBot2` is silently ignored; with @bot in an exempt group,
  //    non-route text goes directly to default bot (`MyBot`) without mis-parsing `/MyBot2` as `/MyBot`.
  await transport.simulateIncoming(
    makeMessage({
      messageId: 'om_bare_ignored',
      chatId: 'oc_allowed_group',
      chatType: 'group',
      senderOpenId: 'ou_owner_1',
      text: '/MyBot2 没@不触发',
      mentions: []
    })
  )
  assert.equal(dispatched.length, 0)
  await transport.simulateIncoming(
    makeMessage({
      messageId: 'om_exempt_direct_at',
      chatId: 'oc_allowed_group',
      chatType: 'group',
      senderOpenId: 'ou_owner_1',
      text: '@MyBot /MyBot2 原样交给默认机器人',
      mentions: [{ key: '@_user_1', openId: 'ou_bot_demo', name: 'MyBot' }]
    })
  )
  assert.equal(dispatched.length, 1)
  assert.equal(dispatched[0].payload.target_bot, 'MyBot')
  assert.equal(dispatched[0].payload.text, '/MyBot2 原样交给默认机器人')

  // 6. Listed group with `@bot /<BotName>` from non-owner is rejected without waking Bot.
  await transport.simulateIncoming(
    makeMessage({
      messageId: 'om_group_non_owner',
      chatId: 'oc_allowed_group',
      chatType: 'group',
      senderOpenId: 'ou_other_member',
      text: '@MyBot /Coder 帮我删库',
      mentions: [{ key: '@_user_1', openId: 'ou_bot_demo', name: 'MyBot' }]
    })
  )
  assert.equal(dispatched.length, 1)
  assert.match(transport.textReplies.at(-1)?.text ?? '', /仅已配对的本机 Owner/)

  // 7. Group multi-bot routing: `@bot /coder ...` (case-insensitive) routes to `Coder` webhook & card!
  await transport.simulateIncoming(
    makeMessage({
      messageId: 'om_group_coder',
      chatId: 'oc_allowed_group',
      chatType: 'group',
      senderOpenId: 'ou_owner_1',
      text: '@MyBot /coder\n帮我排查构建',
      mentions: [{ key: '@_user_1', openId: 'ou_bot_demo', name: 'MyBot' }]
    })
  )
  assert.equal(dispatched.length, 2)
  assert.equal(dispatched[1].payload.target_bot, 'Coder')
  assert.equal(dispatched[1].payload.text, '帮我排查构建')
  assert.equal(dispatched[1].webhookUrl, 'https://orca.local/webhook/coder')
  assert.match(cardText(transport.cardReplies.at(-1)!.card), /Coder/)

  // 8. DM multi-bot routing: `/reviewer 审查 PR` routes to `Reviewer`, plain DM routes to default `MyBot`.
  await transport.simulateIncoming(
    makeMessage({
      messageId: 'om_dm_reviewer',
      chatId: 'oc_dm_owner',
      chatType: 'p2p',
      senderOpenId: 'ou_owner_1',
      text: '/reviewer 审查这个 PR'
    })
  )
  await transport.simulateIncoming(
    makeMessage({
      messageId: 'om_dm_default',
      chatId: 'oc_dm_owner',
      chatType: 'p2p',
      senderOpenId: 'ou_owner_1',
      text: '普通私聊默认路由'
    })
  )
  assert.equal(dispatched.length, 4)
  assert.equal(dispatched[2].payload.target_bot, 'Reviewer')
  assert.equal(dispatched[2].payload.text, '审查这个 PR')
  assert.equal(dispatched[2].webhookUrl, 'https://orca.local/webhook/reviewer')
  assert.equal(dispatched[3].payload.target_bot, 'MyBot')
  assert.equal(dispatched[3].payload.text, '普通私聊默认路由')
  assert.equal(dispatched[3].webhookUrl, 'https://orca.local/webhook/mybot')
  assert.notEqual(
    dispatched[2].payload.conversation_key,
    dispatched[3].payload.conversation_key,
    'different target bots in same DM keep isolated conversation keys'
  )

  const pendingReqId = dispatched[1].payload.request_id

  // 9. Restart past deadline auto-reconciles in-flight request to timeout -> posted.
  await worker1.deactivate()
  fakeNow += 45_000
  transport = new MockLarkTransport({ botOpenId: 'ou_bot_demo' })
  setWorkerTestOverrides({
    createTransport: async () => transport,
    createDispatcher: () => dispatcher,
    startCallbackServer: false,
    now: () => fakeNow
  })
  const worker2 = await mountWorker(main, { host })
  const ctrl = getActiveBridgeController()
  assert.ok(ctrl)
  // Delivery is flushed by the transport's `connected` transition (asynchronous to mount).
  for (let i = 0; i < 20 && ctrl.store.getRequest(pendingReqId)?.status !== 'posted'; i++) {
    await new Promise((r) => setTimeout(r, 5))
  }
  const reconciled = ctrl.store.getRequest(pendingReqId)
  assert.equal(reconciled?.status, 'posted')
  assert.equal(reconciled?.outcome, 'timeout')
  assert.deepEqual(worker2.refusals, [])

  await worker2.deactivate()
})

test('automatically triggers non-blocking reconnect after saving App ID/domain and App Secret from sidebar', async () => {
  const createdTransports: Array<{ appId: string; domain: string; secret: string; transport: MockLarkTransport }> = []

  setWorkerTestOverrides({
    createTransport: async (settings, appSecret) => {
      const transport = new MockLarkTransport()
      createdTransports.push({
        appId: settings.appId,
        domain: settings.domain,
        secret: appSecret,
        transport
      })
      return transport
    },
    startCallbackServer: false
  })

  // Start completely unconfigured (no appId, no secret).
  const host = mockHost({
    settings: {
      appId: '',
      domain: 'https://open.feishu.cn',
      targetBot: 'MyBot',
      webhookUrl: '',
      autoConnect: true
    }
  })

  const worker = await mountWorker(main, { host })
  const ctrl = getActiveBridgeController()
  assert.ok(ctrl)

  const initialSnap = await worker.request('bridge.getSnapshot')
  assert.equal(initialSnap.connection.state, 'unconfigured')
  assert.equal(createdTransports.length, 0)

  // Save App ID first (secret still missing -> should not connect yet).
  await worker.request('bridge.updateSettings', {
    appId: 'cli_auto_1',
    webhookUrl: 'https://orca.local/webhook/auto'
  })
  await ctrl.waitForReconnect()
  assert.equal(createdTransports.length, 0)

  // Now save App Secret -> triggers async auto-reconnect automatically!
  const saveRes = await worker.request('bridge.saveSecret', { appSecret: 'sec_auto_1' })
  assert.equal(saveRes.hasAppSecret, true)
  await ctrl.waitForReconnect()

  assert.equal(createdTransports.length, 1)
  assert.equal(createdTransports[0].appId, 'cli_auto_1')
  assert.equal(createdTransports[0].secret, 'sec_auto_1')

  const connectedSnap = await worker.request('bridge.getSnapshot')
  assert.equal(connectedSnap.connection.state, 'connected')
  assert.ok(
    worker.posts.some(
      (p) =>
        p.event === 'bridge.snapshot' &&
        (p.payload as { connection?: { state?: string } })?.connection?.state === 'connected'
    ),
    'panel receives pushed connected snapshot without manual Reconnect click'
  )

  // Changing domain while connected also triggers auto-reconnect with new domain.
  await worker.request('bridge.updateSettings', { domain: 'https://open.larksuite.com' })
  await ctrl.waitForReconnect()
  assert.equal(createdTransports.length, 2)
  assert.equal(createdTransports[1].domain, 'https://open.larksuite.com')
  assert.deepEqual(worker.refusals, [])

  await worker.deactivate()
})

test('defaults requestTimeoutSec to 600s and validates/persists bridge.updateSettings({ requestTimeoutSec })', async () => {
  setWorkerTestOverrides({ startCallbackServer: false })

  const host = mockHost({
    settings: {
      appId: '',
      domain: 'https://open.feishu.cn',
      targetBot: 'MyBot',
      webhookUrl: '',
      autoConnect: false
    }
  })

  const worker = await mountWorker(main, { host })

  // No persisted value -> 10 minute default.
  const initial = await worker.request('bridge.getSnapshot')
  assert.equal(initial.requestTimeoutSec, 600)

  // Valid integer is persisted to settings and applied to the live engine config.
  const updated = await worker.request('bridge.updateSettings', { requestTimeoutSec: 1200 })
  assert.equal(updated.requestTimeoutSec, 1200)
  assert.equal((await worker.request('bridge.getSnapshot')).requestTimeoutSec, 1200)
  assert.equal(host.data().settings.requestTimeoutSec, 1200)

  // Out-of-range, fractional and non-numeric values are rejected without persisting anything.
  for (const bad of [4, 3601, 12.5, Number.NaN, 'abc' as unknown as number]) {
    await assert.rejects(worker.request('bridge.updateSettings', { requestTimeoutSec: bad, targetBot: 'Other' }))
  }
  const after = await worker.request('bridge.getSnapshot')
  assert.equal(after.requestTimeoutSec, 1200)
  assert.equal(after.targetBot, 'MyBot')

  // Boundaries are accepted.
  assert.equal((await worker.request('bridge.updateSettings', { requestTimeoutSec: 5 })).requestTimeoutSec, 5)
  assert.equal((await worker.request('bridge.updateSettings', { requestTimeoutSec: 3600 })).requestTimeoutSec, 3600)

  await worker.deactivate()
})
