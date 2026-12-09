import type { JsonValue } from 'orca/host'
import { assert, test } from 'orca/testing'
import { LocalCallbackServer } from './bot/callback-server'
import {
  CliOrcaSessionClient,
  parseOrcaTimestampMs,
  type CliCommandResult,
  type OrcaActiveWorkerInfo,
  type OrcaBotWorkItem,
  type OrcaDispatchLineageInfo,
  type OrcaSessionClient,
  type OrcaSessionReadResult,
  type OrcaSessionShowResult,
  type OrcaWebhookRunStatus,
  type OrcaWorkerReadResult
} from './bot/orca-session-client'
import type { BotDispatchPayload } from './bot/webhook-dispatcher'
import { BridgeEngine, buildFollowUpPrompt, type BotEngineConfig } from './bridge-engine'
import { buildStageCard, jsonByteLength, MAX_CARD_BYTES } from './lark/cards'
import { FeishuNodeSdkTransport } from './lark/node-sdk-transport'
import { FeishuOpenApiClient, FeishuOpenApiError, parseRetryAfterMs } from './lark/openapi-client'
import { redactProgressText, sanitizeCommand, shortenPath, summarizeWorkerToolCall } from './lark/redact'
import type { LarkIncomingMessage, LarkTransport } from './lark/types'
import { MockLarkTransport } from './mock-transport'
import { BridgeStore } from './store'
import { DEFAULT_FEISHU_BOT_ID, type BridgeSettings } from './types'

const OWNER = 'ou_owner_live'
const OWNER_DM = 'oc_dm_live'
const GROUP = 'oc_grp_live'
const GROUP_2 = 'oc_grp_live_2'
const BOT_MENTION = [{ key: '@_user_1', openId: 'ou_bot_demo', name: 'Tim' }]

function makeMsg(overrides: Partial<LarkIncomingMessage> = {}): LarkIncomingMessage {
  return {
    messageId: 'om_live_1',
    chatId: GROUP,
    chatType: 'group',
    senderOpenId: OWNER,
    senderType: 'user',
    messageType: 'text',
    rawContent: '{}',
    text: '@_user_1 run task',
    mentions: BOT_MENTION,
    createTimeMs: 1_796_800_000_000,
    ...overrides
  }
}

interface MockObsState {
  readCalls: Array<{ chatSessionId: string; limit?: number }>
  showCalls: string[]
  webhookCalls: Array<{ targetBot: string; requestId: string }>
  workerListCalls: number
  lineageCalls: string[]
  parentLookupCalls: string[]
  botWorkCalls: string[]
  workerReadCalls: Array<{ dispatchId: string; cursor?: string; limit?: number }>

  readByChat: Map<string, OrcaSessionReadResult>
  readByChatAndLimit: Map<string, OrcaSessionReadResult>
  showByChat: Map<string, OrcaSessionShowResult>
  webhookByReq: Map<string, OrcaWebhookRunStatus | null>
  activeWorkers: OrcaActiveWorkerInfo[]
  lineageByTask: Map<string, OrcaDispatchLineageInfo>
  parentTaskByDispatch: Map<string, string>
  botWorkByBot: Map<string, OrcaBotWorkItem[]>
  workerReadHandler?: (params: { dispatchId: string; cursor?: string; limit?: number }) => OrcaWorkerReadResult
}

function makeMockObsClient(): { client: OrcaSessionClient; state: MockObsState } {
  const state: MockObsState = {
    readCalls: [],
    showCalls: [],
    webhookCalls: [],
    workerListCalls: 0,
    lineageCalls: [],
    parentLookupCalls: [],
    botWorkCalls: [],
    workerReadCalls: [],
    readByChat: new Map(),
    readByChatAndLimit: new Map(),
    showByChat: new Map(),
    webhookByReq: new Map(),
    activeWorkers: [],
    lineageByTask: new Map(),
    parentTaskByDispatch: new Map(),
    botWorkByBot: new Map()
  }

  const client: OrcaSessionClient = {
    listLocalBots: async () => [{ name: 'Tim' }],
    resolveChatIdFromWebhookRun: async ({ targetBot, requestId }) => {
      const status = state.webhookByReq.get(requestId) ?? null
      void targetBot
      return status?.chatSessionId ?? null
    },
    checkOrReopenChat: async () => ({ status: 'ready' }),
    sendToChat: async () => ({ ok: true }),
    readSession: async (params) => {
      state.readCalls.push(params)
      const specific = state.readByChatAndLimit.get(`${params.chatSessionId}:${params.limit ?? 15}`)
      if (specific) return specific
      return state.readByChat.get(params.chatSessionId) ?? { ok: true, state: 'working', entries: [] }
    },
    showSession: async ({ chatSessionId }) => {
      state.showCalls.push(chatSessionId)
      return state.showByChat.get(chatSessionId) ?? { ok: true, places: [] }
    },
    getWebhookRunStatus: async (params) => {
      state.webhookCalls.push(params)
      return state.webhookByReq.get(params.requestId) ?? null
    },
    listActiveWorkers: async () => {
      state.workerListCalls++
      return { ok: true, workers: [...state.activeWorkers] }
    },
    getDispatchLineage: async ({ taskId }) => {
      state.lineageCalls.push(taskId)
      const lineage = state.lineageByTask.get(taskId)
      if (!lineage) return { ok: false, error: 'not_found' }
      return { ok: true, lineage }
    },
    getWorkerParentTaskId: async ({ dispatchId }) => {
      state.parentLookupCalls.push(dispatchId)
      return state.parentTaskByDispatch.get(dispatchId) ?? null
    },
    listBotWork: async ({ targetBot }) => {
      state.botWorkCalls.push(targetBot)
      return state.botWorkByBot.get(targetBot) ?? []
    },
    readWorker: async (params) => {
      state.workerReadCalls.push(params)
      if (state.workerReadHandler) return state.workerReadHandler(params)
      return { ok: true, messages: [], terminalLines: [] }
    }
  }

  return { client, state }
}

function makeHarness(options: {
  sessionClient?: OrcaSessionClient | null
  sessionReuseEnabled?: boolean
  requestTimeoutSec?: number
  maxRequestDurationMs?: number
  livePollIntervalMs?: number
  liveMinPatchIntervalMs?: number
  transportConnected?: boolean
  exemptGroups?: string[]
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
  let activeTransport: LarkTransport | null = options.transportConnected === false ? null : transport
  let exemptGroups = (options.exemptGroups ?? [GROUP, GROUP_2]).map((chatId) => ({
    chatId,
    name: `Group ${chatId}`,
    allowNonOwner: false,
    addedAt: 1
  }))
  const webhooks: BotDispatchPayload[] = []
  let now = 1_796_800_000_000

  const settings: BridgeSettings = {
    appId: 'cli_live',
    domain: 'https://open.feishu.cn',
    targetBot: 'Tim',
    webhookUrl: 'https://hooks.example.test/tim',
    botRoutes: '',
    allowedChatIds: exemptGroups.map((g) => g.chatId).join(','),
    transportMode: 'direct',
    callbackPort: 0,
    requestTimeoutSec: options.requestTimeoutSec ?? 600,
    autoConnect: false,
    allowGroupPrefixWithoutMention: false,
    groupReplyMode: 'in-place'
  }

  const botConfig = (): BotEngineConfig => ({
    id: DEFAULT_FEISHU_BOT_ID,
    name: '主飞书助手',
    enabled: true,
    appId: settings.appId,
    domain: settings.domain,
    hasAppSecret: true,
    defaultRoute: { name: 'Tim', webhookUrl: settings.webhookUrl, isDefault: true },
    routes: [{ name: 'Tim', webhookUrl: settings.webhookUrl, isDefault: true }],
    extraRoutes: [],
    exemptGroups,
    allowGroupPrefixWithoutMention: false,
    groupReplyMode: 'in-place',
    ownerMode: 'isolated',
    transport: activeTransport,
    connection: transport.getStatus(),
    registration: { state: 'idle' }
  })

  const engine = new BridgeEngine({
    store,
    getSettings: () => settings,
    hasAppSecret: () => true,
    getTransport: () => activeTransport,
    getDispatcher: () => ({
      dispatch: async (payload) => {
        webhooks.push(payload)
        return { accepted: true, statusCode: 200, attempts: 1 }
      }
    }),
    getConnectionSnapshot: () => transport.getStatus(),
    getBotConfig: () => botConfig(),
    listBotConfigs: () => [botConfig()],
    getRequestTimeoutSec: () => settings.requestTimeoutSec,
    isSessionReuseEnabled: () => options.sessionReuseEnabled ?? true,
    getSessionClient: () => options.sessionClient ?? null,
    // Keep async background resolution dormant during deterministic pollOnce tests.
    sessionResolveDelaysMs: [],
    followUpPollDelaysMs: [0],
    livePollIntervalMs: options.livePollIntervalMs ?? 60_000,
    liveMinPatchIntervalMs: options.liveMinPatchIntervalMs ?? 2_500,
    maxRequestDurationMs: options.maxRequestDurationMs,
    sleep: async () => undefined,
    now: () => now
  })

  const init = async () => {
    await engine.initialize()
    await store.saveOwnerState({ ownerOpenId: OWNER, ownerDmChatId: OWNER_DM, pairedAt: 1 }, DEFAULT_FEISHU_BOT_ID)
    await transport.start((msg) => engine.acceptIncomingMessage(msg, DEFAULT_FEISHU_BOT_ID))
  }

  return {
    store,
    transport,
    engine,
    webhooks,
    init,
    getNow: () => now,
    advance: (ms: number) => {
      now += ms
    },
    setTransport: (t: LarkTransport | null) => {
      activeTransport = t
    },
    setExemptGroups: (chatIds: string[]) => {
      exemptGroups = chatIds.map((chatId) => ({ chatId, name: chatId, allowNonOwner: false, addedAt: 1 }))
      settings.allowedChatIds = chatIds.join(',')
    }
  }
}

function cardJson(card: Record<string, unknown>): string {
  return JSON.stringify(card)
}

// ============================================================================
// 1. Zero-idle discipline
// ============================================================================
test('1. zero-idle discipline: 0 CLI calls & 0 timers when idle or offline; stops immediately upon settle', async () => {
  const { client, state } = makeMockObsClient()
  const h = makeHarness({ sessionClient: client, transportConnected: false })
  await h.init()

  try {
    // Idle with no requests: 0 timers, 0 CLI calls.
    assert.equal(h.engine.hasPendingLivePollTimer(), false)
    await h.engine.pollLiveProgressOnce()
    assert.equal(state.readCalls.length, 0)
    assert.equal(state.workerListCalls, 0)
    assert.equal(state.webhookCalls.length, 0)

    // Even with an in-flight request, while transport is disconnected (panel.check offline scenario),
    // poller does not run or spawn CLI calls.
    const r1 = await h.engine.handleIncomingMessage(makeMsg({ messageId: 'om_idle_1' }))
    assert.equal(r1.reason, 'dispatched')
    assert.equal(h.engine.hasPendingLivePollTimer(), false)
    await h.engine.pollLiveProgressOnce()
    assert.equal(state.webhookCalls.length, 0)

    // Once transport connects, onTransportConnected arms the poller!
    h.setTransport(h.transport)
    h.engine.onTransportConnected(DEFAULT_FEISHU_BOT_ID)
    assert.equal(h.engine.hasPendingLivePollTimer(), true)

    // Settle the request -> timer immediately cleared, next pollOnce makes 0 CLI calls.
    const done = await h.engine.handleBotComplete({ requestId: r1.requestId!, answer: 'All set' })
    assert.equal(done.ok, true)
    assert.equal(h.engine.hasPendingLivePollTimer(), false)

    const callsBefore = state.readCalls.length + state.webhookCalls.length + state.workerListCalls
    await h.engine.pollLiveProgressOnce()
    const callsAfter = state.readCalls.length + state.webhookCalls.length + state.workerListCalls
    assert.equal(callsAfter, callsBefore)
  } finally {
    h.engine.dispose()
  }
})

// ============================================================================
// 2. Live card rendering, content-hash dedup, incremental cursor & manual progress
// ============================================================================
test('2. live card rendering, content-hash dedup, incremental worker-read cursor, source_changed reset & manual progress merge', async () => {
  const { client, state } = makeMockObsClient()
  const h = makeHarness({ sessionClient: client })
  await h.init()

  try {
    const res = await h.engine.handleIncomingMessage(makeMsg({ messageId: 'om_live_card' }))
    const reqId = res.requestId!
    const chatId = 'e8763fe8-2d38-433a-b106-9105e0926188'
    state.webhookByReq.set(reqId, { id: 'run_1', status: 'running', chatSessionId: chatId })

    // Tick 1: main session working with `execute` running -> patches card once.
    state.readByChat.set(chatId, {
      ok: true,
      state: 'working',
      entries: [
        { kind: 'message', role: 'user', text: `body.request_id: "${reqId}"\nrun task` },
        { kind: 'tool', name: 'execute', state: 'running' }
      ]
    })
    const patchesBefore = h.transport.cardPatches.length
    await h.engine.pollLiveProgressOnce()
    assert.equal(h.transport.cardPatches.length, patchesBefore + 1)
    const tick1Text = cardJson(h.transport.cardPatches.at(-1)!.card)
    assert.match(tick1Text, /主会话/)
    assert.match(tick1Text, /execute/)
    assert.match(tick1Text, /运行中/)
    assert.match(tick1Text, /Status: WORKING/)

    // Tick 2 (clock advanced 3s, identical state): content-hash dedup suppresses PATCH!
    h.advance(3_000)
    await h.engine.pollLiveProgressOnce()
    assert.equal(h.transport.cardPatches.length, patchesBefore + 1)

    // Tick 3: attributed worker appears with read_file + waitingOnHuman signal (NOT root_completion!).
    h.advance(3_000)
    const workerStartMs = h.getNow()
    state.activeWorkers = [
      {
        dispatchId: 'ctx_worker_1',
        taskId: 'task_worker_1',
        providerId: 'antigravity',
        model: 'gemini-4-neon',
        workspace: 'live-progress-timeout-fix',
        stageActivity: 'working',
        livenessObservedAt: h.getNow(),
        evidenceLastObservedAt: h.getNow(),
        attentionRequiresAction: true,
        attentionCategories: ['root_completion'] // must NOT trigger waitingOnHuman!
      }
    ]
    state.lineageByTask.set('task_worker_1', {
      dispatchId: 'ctx_worker_1',
      taskId: 'task_worker_1',
      creatorOrcaSessionId: chatId,
      creatorDispatchId: null,
      depth: 1,
      createdAtMs: workerStartMs,
      dispatchedAtMs: workerStartMs,
      completedAtMs: null
    })
    state.botWorkByBot.set('Tim', [
      {
        dispatchId: 'ctx_worker_1',
        title: 'Stage 2: Live Progress Implementation',
        workspace: 'live-progress-timeout-fix',
        startedAtMs: workerStartMs
      }
    ])
    let workerReadStep = 0
    state.workerReadHandler = ({ cursor }) => {
      workerReadStep++
      if (workerReadStep === 1) {
        assert.equal(cursor, undefined)
        return {
          ok: true,
          source: 'transcript',
          cursor: 'owr1_cursor_1',
          messages: [
            {
              timestamp: h.getNow(),
              role: 'assistant',
              blocks: [
                {
                  type: 'tool-call',
                  name: 'read_file',
                  input: {
                    Path: '/Users/teresa/orca/workspaces/orca-lark-bot/live-progress-timeout-fix/src/bridge-engine.ts'
                  },
                  state: 'completed'
                }
              ]
            }
          ],
          terminalLines: []
        }
      }
      if (workerReadStep === 2) {
        // Verify incremental cursor was passed, then simulate source_changed!
        assert.equal(cursor, 'owr1_cursor_1')
        return { ok: false, sourceChanged: true, error: 'source_changed', messages: [], terminalLines: [] }
      }
      // Step 3: cursor MUST have been reset to undefined after source_changed!
      assert.equal(cursor, undefined)
      return {
        ok: true,
        source: 'transcript',
        cursor: 'owr1_cursor_fresh',
        waitingOnHuman: true,
        messages: [
          {
            timestamp: h.getNow(),
            role: 'reasoning',
            blocks: [{ type: 'text', text: 'Waiting for human approval in Orca' }]
          }
        ],
        terminalLines: []
      }
    }

    await h.engine.pollLiveProgressOnce()
    assert.equal(h.transport.cardPatches.length, patchesBefore + 2)
    const tick3Text = cardJson(h.transport.cardPatches.at(-1)!.card)
    assert.match(tick3Text, /antigravity\/gemini-4-neon/)
    assert.match(tick3Text, /live-progress-timeout-fix/)
    assert.match(tick3Text, /read_file/)
    assert.match(tick3Text, /src\/bridge-engine\.ts/)
    assert.equal(tick3Text.includes('待人工确认'), false, 'root_completion alone must not trigger waitingOnHuman')

    // Tick 4: incremental worker-read sends owr1_cursor_1 and receives source_changed -> resets cursor.
    h.advance(3_000)
    await h.engine.pollLiveProgressOnce()
    assert.equal(workerReadStep, 2)

    // Tick 5: recovers cleanly with cursor=undefined and renders waitingOnHuman badge!
    h.advance(3_000)
    await h.engine.pollLiveProgressOnce()
    assert.equal(workerReadStep, 3)
    const tick5Text = cardJson(h.transport.cardPatches.at(-1)!.card)
    assert.match(tick5Text, /待人工确认/)
    assert.match(tick5Text, /需要人工在 Orca 中确认后继续/)

    // Manual handleBotProgress preserves live worker section and updates dedup hash.
    const patchesBeforeManual = h.transport.cardPatches.length
    const prog = await h.engine.handleBotProgress({ requestId: reqId, stage: 'Testing', text: '正在跑单测' })
    assert.equal(prog.ok, true)
    assert.equal(h.transport.cardPatches.length, patchesBeforeManual + 1)
    const manualText = cardJson(h.transport.cardPatches.at(-1)!.card)
    assert.match(manualText, /antigravity\/gemini-4-neon/, 'manual progress preserves live worker section')
    assert.match(manualText, /正在跑单测/)

    // Next unchanged tick does NOT redundantly patch (manual hash synced!).
    state.workerReadHandler = () => ({ ok: true, cursor: 'owr1_cursor_fresh', waitingOnHuman: true, messages: [], terminalLines: [] })
    h.advance(3_000)
    await h.engine.pollLiveProgressOnce()
    assert.equal(h.transport.cardPatches.length, patchesBeforeManual + 1)
  } finally {
    h.engine.dispose()
  }
})

// ============================================================================
// 3. Attribution anti-crosstalk (concurrent chats, depth-2 helper, stale worker, unbound req)
// ============================================================================
test('3. zero-crosstalk worker attribution across concurrent chats, depth-2 helpers, stale workers, unbound requests & sessionReuseEnabled=false', async () => {
  const { client, state } = makeMockObsClient()
  // Also verifies sessionReuseEnabled: false still binds req.orcaChatId for live progress & attribution!
  const h = makeHarness({ sessionClient: client, sessionReuseEnabled: false })
  await h.init()

  try {
    const rA = await h.engine.handleIncomingMessage(makeMsg({ messageId: 'om_chat_a', chatId: GROUP, text: '@_user_1 task A' }))
    const rB = await h.engine.handleIncomingMessage(makeMsg({ messageId: 'om_chat_b', chatId: GROUP_2, text: '@_user_1 task B' }))
    const rC = await h.engine.handleIncomingMessage(makeMsg({ messageId: 'om_chat_c', chatId: GROUP, text: '@_user_1 task C unbound' }))

    const chatA = 'e8763fe8-2d38-433a-b106-9105e0926188'
    const chatB = '3e9225e2-8d5a-46aa-b3f1-c66769b555a1'
    const now = h.getNow()

    state.webhookByReq.set(rA.requestId!, { id: 'run_a', status: 'running', chatSessionId: chatA })
    state.webhookByReq.set(rB.requestId!, { id: 'run_b', status: 'running', chatSessionId: chatB })
    state.webhookByReq.set(rC.requestId!, null) // unbound request C: !orcaChatId -> 0 workers!

    state.readByChat.set(chatA, {
      ok: true,
      state: 'working',
      entries: [{ kind: 'message', role: 'user', text: `request_id: ${rA.requestId!}` }]
    })
    state.readByChat.set(chatB, {
      ok: true,
      state: 'working',
      entries: [{ kind: 'message', role: 'user', text: `request_id: ${rB.requestId!}` }]
    })

    state.activeWorkers = [
      // Depth-1 worker belonging to Chat A (current turn)
      { dispatchId: 'ctx_a_d1', taskId: 'task_a_d1', providerId: 'antigravity', model: 'model-a-d1', stageActivity: 'working' },
      // Depth-2 helper spawned by Chat A's worker (resolved via creatorDispatchId -> getWorkerParentTaskId)
      { dispatchId: 'ctx_a_d2', taskId: 'task_a_d2', providerId: 'antigravity', model: 'model-a-d2', stageActivity: 'working' },
      // Pre-existing stale worker on Chat A created 30 minutes BEFORE current turn
      { dispatchId: 'ctx_a_stale', taskId: 'task_a_stale', providerId: 'antigravity', model: 'model-a-stale', stageActivity: 'working' },
      // Depth-1 worker belonging to Chat B
      { dispatchId: 'ctx_b_d1', taskId: 'task_b_d1', providerId: 'antigravity', model: 'model-b-d1', stageActivity: 'working' }
    ]

    state.lineageByTask.set('task_a_d1', {
      dispatchId: 'ctx_a_d1',
      taskId: 'task_a_d1',
      creatorOrcaSessionId: chatA,
      creatorDispatchId: null,
      depth: 1,
      createdAtMs: now + 1_000,
      dispatchedAtMs: now + 1_000,
      completedAtMs: null
    })
    state.lineageByTask.set('task_a_d2', {
      dispatchId: 'ctx_a_d2',
      taskId: 'task_a_d2',
      creatorOrcaSessionId: '7d3b4c7a-40ec-426f-93fa-f65c8a00969e',
      creatorDispatchId: 'ctx_a_d1',
      depth: 2,
      createdAtMs: now + 2_000,
      dispatchedAtMs: now + 2_000,
      completedAtMs: null
    })
    state.parentTaskByDispatch.set('ctx_a_d1', 'task_a_d1')
    state.lineageByTask.set('task_a_stale', {
      dispatchId: 'ctx_a_stale',
      taskId: 'task_a_stale',
      creatorOrcaSessionId: chatA,
      creatorDispatchId: null,
      depth: 1,
      createdAtMs: now - 30 * 60_000,
      dispatchedAtMs: now - 30 * 60_000,
      completedAtMs: null
    })
    state.lineageByTask.set('task_b_d1', {
      dispatchId: 'ctx_b_d1',
      taskId: 'task_b_d1',
      creatorOrcaSessionId: chatB,
      creatorDispatchId: null,
      depth: 1,
      createdAtMs: now + 1_000,
      dispatchedAtMs: now + 1_000,
      completedAtMs: null
    })

    await h.engine.pollLiveProgressOnce()

    // Request records got orcaChatId bound even with sessionReuseEnabled: false.
    assert.equal(h.store.getRequest(rA.requestId!)?.orcaChatId, chatA)
    assert.equal(h.store.getRequest(rB.requestId!)?.orcaChatId, chatB)
    assert.equal(h.store.getRequest(rC.requestId!)?.orcaChatId, undefined)

    const cardAId = h.store.getRequest(rA.requestId!)!.progressMessageId!
    const cardBId = h.store.getRequest(rB.requestId!)!.progressMessageId!
    const cardCId = h.store.getRequest(rC.requestId!)!.progressMessageId!

    const patchA = cardJson(h.transport.cardPatches.filter((p) => p.messageId === cardAId).at(-1)!.card)
    const patchB = cardJson(h.transport.cardPatches.filter((p) => p.messageId === cardBId).at(-1)!.card)
    const patchC = cardJson(h.transport.cardPatches.filter((p) => p.messageId === cardCId).at(-1)!.card)

    // Chat A shows ONLY depth-1 + depth-2 current-turn workers; zero crosstalk from B or stale worker!
    assert.match(patchA, /model-a-d1/)
    assert.match(patchA, /model-a-d2/)
    assert.equal(patchA.includes('model-b-d1'), false)
    assert.equal(patchA.includes('model-a-stale'), false)

    // Chat B shows ONLY Chat B's worker!
    assert.match(patchB, /model-b-d1/)
    assert.equal(patchB.includes('model-a-d1'), false)
    assert.equal(patchB.includes('model-a-d2'), false)

    // Unbound request C shows 0 workers!
    assert.equal(patchC.includes('model-a-d1'), false)
    assert.equal(patchC.includes('model-b-d1'), false)

    // Lineage cache hit on tick 2: dispatch-show is NOT called again for cached tasks!
    const lineageCallsAfterTick1 = state.lineageCalls.length
    h.advance(3_000)
    await h.engine.pollLiveProgressOnce()
    assert.equal(state.lineageCalls.length, lineageCallsAfterTick1)
  } finally {
    h.engine.dispose()
  }
})

// ============================================================================
// 4. Secret & URL redaction + 28 KB card byte budget
// ============================================================================
test('4. secret, token, header, env, flag, heredoc & URL redaction + 28 KB fitCard budget', () => {
  const dirtyCmd = [
    'API_KEY=xyz_super_secret',
    'curl -H "Authorization: Bearer my_bearer_999"',
    '--token sk-1234567890abcdef1234',
    'https://hooks.orca.sh/secret/path/abc?token=123&sig=999',
    "cat <<'EOF'\nSECRET_HEREDOC_BODY=should_never_appear\nEOF"
  ].join(' ')

  const cleanCmd = sanitizeCommand(dirtyCmd, 300)
  assert.equal(cleanCmd.includes('xyz_super_secret'), false)
  assert.equal(cleanCmd.includes('my_bearer_999'), false)
  assert.equal(cleanCmd.includes('sk-1234567890abcdef1234'), false)
  assert.equal(cleanCmd.includes('secret/path'), false)
  assert.equal(cleanCmd.includes('token=123'), false)
  assert.equal(cleanCmd.includes('SECRET_HEREDOC_BODY'), false)
  assert.match(cleanCmd, /https:\/\/hooks\.orca\.sh\/…/)
  assert.match(cleanCmd, /\[REDACTED\]/)

  const tokenText = redactProgressText(
    'ghp_1234567890abcdefghij t-feishu_token_1234567890 wh_abcdef123456 Authorization: Bearer topsecret'
  )
  assert.equal(tokenText.includes('ghp_1234567890abcdefghij'), false)
  assert.equal(tokenText.includes('t-feishu_token_1234567890'), false)
  assert.equal(tokenText.includes('wh_abcdef123456'), false)
  assert.equal(tokenText.includes('topsecret'), false)

  assert.equal(
    shortenPath('/Users/teresa/orca/workspaces/orca-lark-bot/live-progress-timeout-fix/src/live-progress-poller.ts'),
    'src/live-progress-poller.ts'
  )
  assert.equal(shortenPath('/Users/teresa/secret/a/b/c/d/file.ts').includes('teresa'), false)

  const summary = summarizeWorkerToolCall('execute', {
    CommandLine: 'curl -H "Authorization: Bearer secret_token_123" https://open.feishu.cn/open-apis/secret?k=1'
  })
  assert.equal(summary.includes('secret_token_123'), false)
  assert.equal(summary.includes('open-apis/secret'), false)
  assert.match(summary, /`execute`:/)

  // 40 KB reasoning & progress payload still strictly fits MAX_CARD_BYTES (28 KB).
  const huge = '中'.repeat(20_000)
  const card = buildStageCard({
    stage: 'processing',
    botName: 'Tim',
    requestId: 'req_budget_test',
    promptPreview: huge,
    progressHistory: [
      { at: 1, stage: 'S1', text: huge },
      { at: 2, stage: 'S2', text: huge }
    ],
    liveProgress: {
      mainState: 'working',
      mainToolName: 'execute',
      mainToolState: 'running',
      mainToolCount: 12,
      workers: [
        {
          dispatchId: 'ctx_1',
          harnessModel: 'antigravity/gemini-4-neon',
          workspace: 'wt-1',
          title: huge,
          state: 'working',
          latestAction: huge
        }
      ],
      overflowWorkersCount: 2
    }
  })
  assert.ok(jsonByteLength(card) <= MAX_CARD_BYTES, `card bytes ${jsonByteLength(card)} must be <= ${MAX_CARD_BYTES}`)
})

// ============================================================================
// 5. Feishu HTTP 429 & x-ogw-ratelimit-reset backoff + permanent card error disable
// ============================================================================
test('5. Feishu HTTP 429 / x-ogw-ratelimit-reset parsing, Node SDK 429 wrapping, poller backoff & permanent card error', async () => {
  // 5a. FeishuOpenApiClient JSON 429 + x-ogw-ratelimit-reset: 10
  let apiMode: 'json429' | 'text429' = 'json429'
  const apiClient = new FeishuOpenApiClient({
    appId: 'cli_rl',
    appSecret: 'sec_rl',
    domain: 'https://open.feishu.cn',
    fetchImpl: (async (url: string | URL) => {
      if (String(url).includes('tenant_access_token')) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: 't-ok', expire: 7200 }), { status: 200 })
      }
      if (apiMode === 'json429') {
        return new Response(JSON.stringify({ code: 99991400, msg: 'rate limited' }), {
          status: 429,
          headers: { 'x-ogw-ratelimit-reset': '10' }
        })
      }
      return new Response('Too Many Requests', {
        status: 429,
        headers: { 'retry-after': '7' }
      })
    }) as typeof fetch
  })

  await assert.rejects(
    apiClient.request('PATCH', '/open-apis/im/v1/messages/om_1', { content: '{}' }),
    (err: unknown) => {
      assert.ok(err instanceof FeishuOpenApiError)
      assert.equal(err.httpStatus, 429)
      assert.equal(err.feishuCode, 99991400)
      assert.equal(err.isRateLimited, true)
      assert.equal(err.retryAfterMs, 10_000)
      return true
    }
  )

  // Non-JSON 429 body still preserves status & Retry-After header!
  apiMode = 'text429'
  await assert.rejects(
    apiClient.request('PATCH', '/open-apis/im/v1/messages/om_1', { content: '{}' }),
    (err: unknown) => {
      assert.ok(err instanceof FeishuOpenApiError)
      assert.equal(err.httpStatus, 429)
      assert.equal(err.isRateLimited, true)
      assert.equal(err.retryAfterMs, 7_000)
      return true
    }
  )

  // Unix epoch seconds header fallback in parseRetryAfterMs
  assert.equal(parseRetryAfterMs({ 'x-ogw-ratelimit-reset': '1800000012' }, 1_800_000_000_000), 12_000)

  // 5b. FeishuNodeSdkTransport Axios 429 error wrapping
  class Axios429Client {
    request = async () => {
      const err = Object.assign(new Error('Request failed with status code 429'), {
        response: {
          status: 429,
          headers: { 'x-ogw-ratelimit-reset': '8' },
          data: { code: 11232, msg: 'frequency limit' }
        }
      })
      throw err
    }
  }
  const sdkTransport = new FeishuNodeSdkTransport(
    { Client: Axios429Client } as unknown as ConstructorParameters<typeof FeishuNodeSdkTransport>[0],
    { appId: 'cli_sdk', appSecret: 'sec_sdk', domain: 'https://open.feishu.cn' }
  )
  await assert.rejects(sdkTransport.patchCard('om_1', {}), (err: unknown) => {
    assert.ok(err instanceof FeishuOpenApiError)
    assert.equal(err.isRateLimited, true)
    assert.equal(err.feishuCode, 11232)
    assert.equal(err.retryAfterMs, 8_000)
    return true
  })

  // 5c. Poller respects 10s 429 backoff on cosmetic patches, resumes after 10s, and terminal delivery still works!
  const { client, state } = makeMockObsClient()
  const h = makeHarness({ sessionClient: client })
  await h.init()
  try {
    const r = await h.engine.handleIncomingMessage(makeMsg({ messageId: 'om_rl_1' }))
    const reqId = r.requestId!
    const chatId = 'e8763fe8-2d38-433a-b106-9105e0926188'
    state.webhookByReq.set(reqId, { id: 'run_rl', status: 'running', chatSessionId: chatId })
    state.readByChat.set(chatId, {
      ok: true,
      state: 'working',
      entries: [
        { kind: 'message', role: 'user', text: `request_id: ${reqId}` },
        { kind: 'tool', name: 'execute', state: 'running' }
      ]
    })

    const origPatch = h.transport.patchCard.bind(h.transport)
    let patchAttempts = 0
    let throw429 = true
    h.transport.patchCard = async (id, card) => {
      patchAttempts++
      if (throw429) {
        throw new FeishuOpenApiError({
          message: 'rate limited',
          httpStatus: 429,
          feishuCode: 99991400,
          retryAfterMs: 10_000
        })
      }
      return origPatch(id, card)
    }

    // Tick 1: hits 429 -> arms 10s backoff.
    await h.engine.pollLiveProgressOnce()
    assert.equal(patchAttempts, 1)

    // Tick 2 at +5s: suppressed by backoff (0 new patchCard calls)!
    h.advance(5_000)
    state.readByChat.set(chatId, {
      ok: true,
      state: 'working',
      entries: [
        { kind: 'message', role: 'user', text: `request_id: ${reqId}` },
        { kind: 'tool', name: 'read_file', state: 'running' }
      ]
    })
    await h.engine.pollLiveProgressOnce()
    assert.equal(patchAttempts, 1, 'cosmetic patchCard suppressed during 10s 429 backoff')

    // Tick 3 at +10s total: backoff expired -> resumes cosmetic patch!
    throw429 = false
    h.advance(5_000)
    await h.engine.pollLiveProgressOnce()
    assert.equal(patchAttempts, 2, 'cosmetic patchCard resumed after 10s backoff')

    // Permanent card error (230002) disables cosmetic patches while keeping terminal delivery intact.
    h.transport.patchCard = async (id, card) => {
      patchAttempts++
      if (cardJson(card).includes('Status: WORKING')) {
        throw new FeishuOpenApiError({ message: 'recalled', httpStatus: 400, feishuCode: 230002 })
      }
      return origPatch(id, card)
    }
    h.advance(3_000)
    state.readByChat.set(chatId, {
      ok: true,
      state: 'working',
      entries: [
        { kind: 'message', role: 'user', text: `request_id: ${reqId}` },
        { kind: 'tool', name: 'edit_file', state: 'running' }
      ]
    })
    await h.engine.pollLiveProgressOnce()
    const afterPermanentErr = patchAttempts
    h.advance(3_000)
    state.readByChat.set(chatId, {
      ok: true,
      state: 'working',
      entries: [
        { kind: 'message', role: 'user', text: `request_id: ${reqId}` },
        { kind: 'tool', name: 'write_file', state: 'running' }
      ]
    })
    await h.engine.pollLiveProgressOnce()
    assert.equal(patchAttempts, afterPermanentErr, 'no more cosmetic PATCH after permanent card error 230002')

    const completed = await h.engine.handleBotComplete({ requestId: reqId, answer: 'Terminal still delivered!' })
    assert.equal(completed.ok, true)
  } finally {
    h.engine.dispose()
  }
})

// ============================================================================
// 6. Fail-fast startup & execution crash (Class A)
// ============================================================================
test('6. Class A fail-fast: dispatch_failed fails immediately, coalesced run 12 ignored, mid-turn working error ignored', async () => {
  const { client, state } = makeMockObsClient()
  const h = makeHarness({ sessionClient: client })
  await h.init()

  try {
    // 6a. Run 15 shape: webhook dispatch_failed + agent read state=undefined + kind=error + 0 tools
    const rCrash = await h.engine.handleIncomingMessage(makeMsg({ messageId: 'om_crash_15' }))
    const crashChat = '3d9c00a6-d37e-4017-a946-a599f7b6f3dc'
    state.webhookByReq.set(rCrash.requestId!, {
      id: 'run_15',
      runNumber: 15,
      status: 'dispatch_failed',
      chatSessionId: crashChat,
      error: "The bot's turn ended without finishing (failure)."
    })
    state.readByChat.set(crashChat, {
      ok: true,
      state: undefined,
      entries: [
        { kind: 'message', role: 'user', text: `body.request_id: "${rCrash.requestId!}"` },
        { kind: 'error', text: '⚠ failed to construct executor: plan model not specified' }
      ]
    })

    await h.engine.pollLiveProgressOnce()
    const crashRec = h.store.getRequest(rCrash.requestId!)
    assert.equal(crashRec?.outcome, 'failed')
    assert.equal(crashRec?.status, 'posted')
    assert.match(crashRec?.errorMessage ?? '', /未执行任何本地操作，可直接重发重试/)
    assert.match(crashRec?.errorMessage ?? '', /plan model not specified/)

    // 6b. Run 12 coalesced shape: status="completed" with non-null error MUST NOT fail-fast!
    const rCoalesced = await h.engine.handleIncomingMessage(makeMsg({ messageId: 'om_run_12' }))
    const coalescedChat = 'e8763fe8-2d38-433a-b106-9105e0926188'
    state.webhookByReq.set(rCoalesced.requestId!, {
      id: 'run_12',
      runNumber: 12,
      status: 'completed',
      chatSessionId: coalescedChat,
      error: "This run's message was answered together with another message, so its result wasn't posted."
    })
    state.readByChat.set(coalescedChat, {
      ok: true,
      state: 'working',
      entries: [
        { kind: 'message', role: 'user', text: `body.request_id: "${rCoalesced.requestId!}"` },
        { kind: 'tool', name: 'read_file', state: 'running' }
      ]
    })
    await h.engine.pollLiveProgressOnce()
    assert.equal(h.store.getRequest(rCoalesced.requestId!)?.status, 'dispatched')
    assert.equal(h.store.getRequest(rCoalesced.requestId!)?.outcome, undefined)

    // 6c. Mid-turn kind=error while state==="working" MUST NOT fail-fast; fails once state!==working confirmed.
    state.readByChat.set(coalescedChat, {
      ok: true,
      state: 'working',
      entries: [
        { kind: 'message', role: 'user', text: `body.request_id: "${rCoalesced.requestId!}"` },
        { kind: 'tool', name: 'execute', state: 'completed' },
        { kind: 'error', text: 'transient tool error' }
      ]
    })
    await h.engine.pollLiveProgressOnce()
    assert.equal(h.store.getRequest(rCoalesced.requestId!)?.outcome, undefined, 'no fail-fast while state=working')

    // Now session crashes (state=undefined) and agent show returns places=[] -> confirmed fail-fast with toolCount=1!
    state.readByChat.set(coalescedChat, {
      ok: true,
      state: undefined,
      entries: [
        { kind: 'message', role: 'user', text: `body.request_id: "${rCoalesced.requestId!}"` },
        { kind: 'tool', name: 'execute', state: 'completed' },
        { kind: 'error', text: 'fatal executor crash' }
      ]
    })
    state.showByChat.set(coalescedChat, { ok: true, places: [] })
    await h.engine.pollLiveProgressOnce()
    const failedRec = h.store.getRequest(rCoalesced.requestId!)
    assert.equal(failedRec?.outcome, 'failed')
    assert.match(failedRec?.errorMessage ?? '', /已执行 1 次工具/)
    assert.match(failedRec?.errorMessage ?? '', /fatal executor crash/)
  } finally {
    h.engine.dispose()
  }
})

// ============================================================================
// 7. Active keepalive vs zombie stall vs hard cap (Class B)
// ============================================================================
test('7. Class B two-tier timeout: active progress extends keepalive, zombie working stalls at 30s, hard cap stops at 120s', async () => {
  const { client, state } = makeMockObsClient()
  const h = makeHarness({
    sessionClient: client,
    requestTimeoutSec: 30,
    maxRequestDurationMs: 120_000
  })
  await h.init()

  try {
    // 7a. Active worker progress every 20s keeps request alive past 30s and 60s, then hits hard cap at 120s!
    const rLong = await h.engine.handleIncomingMessage(makeMsg({ messageId: 'om_keepalive_1' }))
    const chatLong = '11111111-1111-4111-8111-111111111111'
    const startMs = h.getNow()
    state.webhookByReq.set(rLong.requestId!, { id: 'run_long', status: 'running', chatSessionId: chatLong })
    state.readByChat.set(chatLong, {
      ok: true,
      state: 'working',
      entries: [{ kind: 'message', role: 'user', text: `request_id: ${rLong.requestId!}` }]
    })
    state.activeWorkers = [
      {
        dispatchId: 'ctx_long',
        taskId: 'task_long',
        providerId: 'antigravity',
        model: 'gemini-4-neon',
        stageActivity: 'working',
        livenessObservedAt: startMs,
        evidenceLastObservedAt: startMs
      }
    ]
    state.lineageByTask.set('task_long', {
      dispatchId: 'ctx_long',
      taskId: 'task_long',
      creatorOrcaSessionId: chatLong,
      creatorDispatchId: null,
      depth: 1,
      createdAtMs: startMs,
      dispatchedAtMs: startMs,
      completedAtMs: null
    })

    // Initial tick at t=0
    await h.engine.pollLiveProgressOnce()

    // Advance 20s, 40s, 60s, 80s, 100s with fresh evidenceLastObservedAt each time -> NEVER times out early!
    for (const step of [20_000, 20_000, 20_000, 20_000, 20_000]) {
      h.advance(step)
      state.activeWorkers[0].evidenceLastObservedAt = h.getNow()
      await h.engine.pollLiveProgressOnce()
      const swept = await h.engine.sweepTimeouts()
      assert.deepEqual(swept, [], `must stay alive at t=+${(h.getNow() - startMs) / 1000}s`)
      assert.equal(h.store.getRequest(rLong.requestId!)?.outcome, undefined)
    }

    // At t=+120s (hard cap = 120_000ms), deadlineAt cannot exceed startMs + 120_000 -> hits hard cap!
    h.advance(20_000)
    state.activeWorkers[0].evidenceLastObservedAt = h.getNow()
    await h.engine.pollLiveProgressOnce()
    const hardCapSwept = await h.engine.sweepTimeouts()
    assert.deepEqual(hardCapSwept, [rLong.requestId!])
    const hardCapRec = h.store.getRequest(rLong.requestId!)
    assert.equal(hardCapRec?.outcome, 'timeout')
    assert.match(hardCapRec?.errorMessage ?? '', /最大追踪上限/)
    assert.match(hardCapRec?.errorMessage ?? '', /超时/)

    // 7b. Zombie `state: "working"` with ZERO fingerprint changes MUST NOT extend deadline; stalls at 30s!
    state.activeWorkers = []
    const rZombie = await h.engine.handleIncomingMessage(makeMsg({ messageId: 'om_zombie_1' }))
    const chatZombie = '22222222-2222-4222-8222-222222222222'
    state.webhookByReq.set(rZombie.requestId!, { id: 'run_z', status: 'running', chatSessionId: chatZombie })
    state.readByChat.set(chatZombie, {
      ok: true,
      state: 'working',
      entries: [
        { kind: 'message', role: 'user', text: `request_id: ${rZombie.requestId!}` },
        { kind: 'tool', name: 'execute', state: 'running' }
      ]
    })
    await h.engine.pollLiveProgressOnce()

    // Poll at +15s and +25s with identical unchanged transcript -> deadline must NOT extend!
    h.advance(15_000)
    await h.engine.pollLiveProgressOnce()
    h.advance(10_000)
    await h.engine.pollLiveProgressOnce()
    // At +31s -> stall timeout fires with stall copy!
    h.advance(6_000)
    const zombieSwept = await h.engine.sweepTimeouts()
    assert.deepEqual(zombieSwept, [rZombie.requestId!])
    const zombieRec = h.store.getRequest(rZombie.requestId!)
    assert.equal(zombieRec?.outcome, 'timeout')
    assert.match(zombieRec?.errorMessage ?? '', /连续 30 秒未检测到新进展/)
  } finally {
    h.engine.dispose()
  }
})

// ============================================================================
// 8. Missed `lark_bridge_complete` double safety net (Class C)
// ============================================================================
test('8. Class C missed-complete safety net: follow-up prompt parity, background workers, turn-boundary isolation, NO_REPLY & notify cross-check', async () => {
  // 8a. buildFollowUpPrompt contains exact async-worker rule
  const prompt = buildFollowUpPrompt({
    feishuBotId: 'default',
    requestId: 'req_fu_1',
    conversationKey: 'conv_fu_1',
    chatType: 'group',
    senderRole: 'owner',
    senderName: 'Owner',
    promptForBot: '帮我跑个长任务'
  })
  assert.match(prompt, /遇到需要交给 worker 的异步\/长任务/)
  assert.match(prompt, /lark_bridge_complete\(request_id, '已开工，完成后通知你'\)/)
  assert.match(prompt, /lark_bridge_notify\(conversation_key/)

  const { client, state } = makeMockObsClient()
  const h = makeHarness({ sessionClient: client })
  await h.init()

  try {
    // 8b. Main session done while active attributed worker runs -> stays dispatched in background_workers mode,
    // and respects 20s handoff grace after worker finishes!
    const rBg = await h.engine.handleIncomingMessage(makeMsg({ messageId: 'om_bg_1' }))
    const chatBg = '33333333-3333-4333-8333-333333333333'
    const bgStart = h.getNow()
    state.webhookByReq.set(rBg.requestId!, { id: 'run_bg', status: 'running', chatSessionId: chatBg })
    state.readByChat.set(chatBg, {
      ok: true,
      state: 'done',
      entries: [
        { kind: 'message', role: 'user', text: `request_id: ${rBg.requestId!}` },
        { kind: 'message', role: 'assistant', text: 'NO_REPLY' }
      ]
    })
    state.activeWorkers = [
      { dispatchId: 'ctx_bg_1', taskId: 'task_bg_1', providerId: 'antigravity', model: 'gemini-4-neon', stageActivity: 'working' }
    ]
    state.lineageByTask.set('task_bg_1', {
      dispatchId: 'ctx_bg_1',
      taskId: 'task_bg_1',
      creatorOrcaSessionId: chatBg,
      creatorDispatchId: null,
      depth: 1,
      createdAtMs: bgStart,
      dispatchedAtMs: bgStart,
      completedAtMs: null
    })

    // 3 consecutive ticks while worker is active -> stays dispatched, card header says 后台 Worker 执行中!
    await h.engine.pollLiveProgressOnce()
    h.advance(3_000)
    await h.engine.pollLiveProgressOnce()
    h.advance(3_000)
    await h.engine.pollLiveProgressOnce()
    assert.equal(h.store.getRequest(rBg.requestId!)?.status, 'dispatched')
    const bgCardId = h.store.getRequest(rBg.requestId!)!.progressMessageId!
    const bgCardText = cardJson(h.transport.cardPatches.filter((p) => p.messageId === bgCardId).at(-1)!.card)
    assert.match(bgCardText, /后台 Worker 执行中/)

    // Worker finishes -> enters 20s handoff grace (must NOT close immediately!)
    state.activeWorkers = []
    state.botWorkByBot.set('Tim', [{ dispatchId: 'ctx_bg_1', title: 'Background Job', state: 'completed' }])
    h.advance(3_000)
    await h.engine.pollLiveProgressOnce()
    assert.equal(h.store.getRequest(rBg.requestId!)?.outcome, undefined, 'within 20s handoff grace')
    h.advance(10_000)
    await h.engine.pollLiveProgressOnce()
    assert.equal(h.store.getRequest(rBg.requestId!)?.outcome, undefined, 'still within 20s handoff grace')

    // After 20s grace + 2-tick confirm -> settles completed with worker summary (never leaks NO_REPLY)!
    h.advance(11_000)
    await h.engine.pollLiveProgressOnce()
    h.advance(3_000)
    await h.engine.pollLiveProgressOnce()
    const bgSettled = h.store.getRequest(rBg.requestId!)
    assert.equal(bgSettled?.outcome, 'completed')
    assert.equal(bgSettled?.finalAnswer?.includes('NO_REPLY'), false)
    assert.match(bgSettled?.finalAnswer ?? '', /后台 Worker 已完成/)

    // 8c. Real non-NO_REPLY assistant message in turnEntries settles completed after 2 ticks,
    // strictly ignoring earlier turn's assistant text (and testing --limit 100 fallback when limited=true!).
    const rTurn = await h.engine.handleIncomingMessage(makeMsg({ messageId: 'om_turn_1' }))
    const chatTurn = '44444444-4444-4444-8444-444444444444'
    state.webhookByReq.set(rTurn.requestId!, { id: 'run_t', status: 'running', chatSessionId: chatTurn })
    // Window of limit=15 is truncated (does NOT contain turnStartIdx; only has an old turn!) -> must NOT recycle old turn!
    state.readByChat.set(chatTurn, {
      ok: true,
      state: 'done',
      limited: true,
      entries: [
        { kind: 'message', role: 'user', text: 'request_id: req_OLDER_TURN' },
        { kind: 'message', role: 'assistant', text: 'OLD_TURN_ANSWER_MUST_NEVER_LEAK' }
      ]
    })
    // Before 15s elapsed, no wider read yet and NEVER recycles old turn!
    await h.engine.pollLiveProgressOnce()
    h.advance(3_000)
    await h.engine.pollLiveProgressOnce()
    assert.equal(h.store.getRequest(rTurn.requestId!)?.outcome, undefined)

    // After >15s, wider --limit 100 read finds the exact turn boundary and real reply!
    state.readByChatAndLimit.set(`${chatTurn}:100`, {
      ok: true,
      state: 'done',
      limited: false,
      entries: [
        { kind: 'message', role: 'user', text: 'request_id: req_OLDER_TURN' },
        { kind: 'message', role: 'assistant', text: 'OLD_TURN_ANSWER_MUST_NEVER_LEAK' },
        { kind: 'message', role: 'user', text: `request_id: ${rTurn.requestId!}` },
        { kind: 'message', role: 'assistant', text: 'EXACT_CURRENT_TURN_ANSWER' }
      ]
    })
    h.advance(16_000)
    await h.engine.pollLiveProgressOnce() // tick 1 confirm (via limit=100)
    // Make normal limit=15 also see it for tick 2 confirm
    state.readByChat.set(chatTurn, state.readByChatAndLimit.get(`${chatTurn}:100`)!)
    h.advance(3_000)
    await h.engine.pollLiveProgressOnce() // tick 2 confirm -> settles!
    const turnSettled = h.store.getRequest(rTurn.requestId!)
    assert.equal(turnSettled?.outcome, 'completed')
    assert.equal(turnSettled?.finalAnswer, 'EXACT_CURRENT_TURN_ANSWER')

    // 8d. Literal NO_REPLY + matching lark_bridge_notify in store -> settles referencing notify, NEVER sends NO_REPLY!
    const rNotify = await h.engine.handleIncomingMessage(makeMsg({ messageId: 'om_nr_notify' }))
    const convNotify = h.store.getRequest(rNotify.requestId!)!.conversationKey
    const chatNotify = '55555555-5555-4555-8555-555555555555'
    state.webhookByReq.set(rNotify.requestId!, { id: 'run_n', status: 'running', chatSessionId: chatNotify })
    const notifyRes = await h.engine.handleBotNotify({ conversationKey: convNotify, text: '实际交付内容在推送卡里' })
    assert.equal(notifyRes.ok, true)
    state.readByChat.set(chatNotify, {
      ok: true,
      state: 'done',
      entries: [
        { kind: 'message', role: 'user', text: `request_id: ${rNotify.requestId!}` },
        { kind: 'message', role: 'assistant', text: 'NO_REPLY' }
      ]
    })
    await h.engine.pollLiveProgressOnce()
    h.advance(3_000)
    await h.engine.pollLiveProgressOnce()
    const notifyReqSettled = h.store.getRequest(rNotify.requestId!)
    assert.equal(notifyReqSettled?.outcome, 'completed')
    assert.match(notifyReqSettled?.finalAnswer ?? '', new RegExp(notifyRes.notify_id!))
    assert.equal(notifyReqSettled?.finalAnswer?.includes('NO_REPLY'), false)

    // 8e. Literal NO_REPLY with NO workers and NO notify -> clean closure note (no NO_REPLY, no 600s timeout).
    const rPureNr = await h.engine.handleIncomingMessage(makeMsg({ messageId: 'om_nr_pure', chatId: GROUP_2 }))
    const chatPureNr = '66666666-6666-4666-8666-666666666666'
    state.webhookByReq.set(rPureNr.requestId!, { id: 'run_nr', status: 'running', chatSessionId: chatPureNr })
    state.readByChat.set(chatPureNr, {
      ok: true,
      state: 'done',
      entries: [
        { kind: 'message', role: 'user', text: `request_id: ${rPureNr.requestId!}` },
        { kind: 'message', role: 'assistant', text: 'NO_REPLY' }
      ]
    })
    await h.engine.pollLiveProgressOnce()
    h.advance(3_000)
    await h.engine.pollLiveProgressOnce()
    const pureNrSettled = h.store.getRequest(rPureNr.requestId!)
    assert.equal(pureNrSettled?.outcome, 'completed')
    assert.equal(pureNrSettled?.finalAnswer?.includes('NO_REPLY'), false)
    assert.match(pureNrSettled?.finalAnswer ?? '', /已结束/)
  } finally {
    h.engine.dispose()
  }
})

// ============================================================================
// 9. Late reply in-place PATCH, `patch_only: true`, callback server & CliOrcaSessionClient
// ============================================================================
test('9a. late complete/fail in-place PATCH (default & patch_only: true) + allowlist guard + LocalCallbackServer', async () => {
  const h = makeHarness({ requestTimeoutSec: 30 })
  await h.init()

  const server = new LocalCallbackServer({
    port: 0,
    runtimeFilePath: null,
    handlers: {
      onProgress: (input) => h.engine.handleBotProgress(input),
      onComplete: (input) => h.engine.handleBotComplete(input),
      onFail: (input) => h.engine.handleBotFail(input),
      onNotify: (input) => h.engine.handleBotNotify(input)
    }
  })
  const { callbackUrl, token } = await server.start()

  try {
    // Request 1: default late complete -> patches progress card in place AND posts new message!
    const r1 = await h.engine.handleIncomingMessage(makeMsg({ messageId: 'om_late_default' }))
    const card1Id = h.store.getRequest(r1.requestId!)!.progressMessageId!

    // Request 2: explicit patch_only: true via HTTP /callback/complete -> patches in place with ZERO new messages!
    const r2 = await h.engine.handleIncomingMessage(makeMsg({ messageId: 'om_late_patch_only' }))
    const card2Id = h.store.getRequest(r2.requestId!)!.progressMessageId!

    // Request 3: de-listed group -> patch_only: true MUST still be rejected with forbidden before patching!
    const r3 = await h.engine.handleIncomingMessage(makeMsg({ messageId: 'om_late_delisted', chatId: GROUP_2 }))
    const card3Id = h.store.getRequest(r3.requestId!)!.progressMessageId!

    h.advance(31_000)
    const timedOut = await h.engine.sweepTimeouts()
    assert.equal(timedOut.length, 3)

    // Default late complete on r1
    const repliesBefore1 = h.transport.cardReplies.length
    const patchesBefore1 = h.transport.cardPatches.filter((p) => p.messageId === card1Id).length
    const late1 = await h.engine.handleBotComplete({ requestId: r1.requestId!, answer: '迟到但完整的结果' })
    assert.equal(late1.ok, true)
    assert.equal(late1.delivery, 'new_message')
    assert.equal(late1.patched_progress_card, true)
    assert.equal(h.transport.cardReplies.length, repliesBefore1 + 1)
    assert.equal(h.transport.cardPatches.filter((p) => p.messageId === card1Id).length, patchesBefore1 + 1)
    const patched1Text = cardJson(h.transport.cardPatches.filter((p) => p.messageId === card1Id).at(-1)!.card)
    assert.match(patched1Text, /迟到但完整的结果/)
    assert.match(patched1Text, /Status: DONE/)

    // Explicit patch_only: true via loopback HTTP /callback/complete on r2 -> ZERO new messages!
    const repliesBefore2 = h.transport.cardReplies.length
    const sendsBefore2 = h.transport.cardSends.length
    const httpRes = await fetch(`${callbackUrl}/callback/complete`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        request_id: r2.requestId!,
        answer: '历史卡片原地更新结果',
        patch_only: true
      })
    })
    assert.equal(httpRes.status, 200)
    const late2 = (await httpRes.json()) as { ok: boolean; delivery?: string; patched_progress_card?: boolean }
    assert.equal(late2.ok, true)
    assert.equal(late2.delivery, 'patched')
    assert.equal(late2.patched_progress_card, true)
    assert.equal(h.transport.cardReplies.length, repliesBefore2, 'patch_only must post 0 cardReplies')
    assert.equal(h.transport.cardSends.length, sendsBefore2, 'patch_only must post 0 cardSends')
    const patched2Text = cardJson(h.transport.cardPatches.filter((p) => p.messageId === card2Id).at(-1)!.card)
    assert.match(patched2Text, /历史卡片原地更新结果/)
    assert.match(patched2Text, /原地更新此卡片/)
    const rec2 = h.store.getRequest(r2.requestId!)
    assert.equal(rec2?.status, 'posted')
    assert.equal(rec2?.outcome, 'completed')
    assert.equal(rec2?.deliveredLate, true)
    assert.equal(rec2?.errorMessage, undefined)

    // De-listed group on r3 -> patch_only: true rejected with forbidden and ZERO patches!
    h.setExemptGroups([GROUP]) // remove GROUP_2
    const patchesBefore3 = h.transport.cardPatches.filter((p) => p.messageId === card3Id).length
    const httpRes3 = await fetch(`${callbackUrl}/callback/fail`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        request_id: r3.requestId!,
        error: 'should be blocked',
        patch_only: true
      })
    })
    assert.equal(httpRes3.status, 403)
    const body3 = (await httpRes3.json()) as { ok: boolean; code?: string }
    assert.equal(body3.ok, false)
    assert.equal(body3.code, 'forbidden')
    assert.equal(h.transport.cardPatches.filter((p) => p.messageId === card3Id).length, patchesBefore3)
  } finally {
    await server.stop()
    h.engine.dispose()
  }
})

test('9b. CliOrcaSessionClient observability CLI args, JSON parsing, 15s botWorkCache, source_changed & concurrency=2', async () => {
  let now = 1_796_800_000_000
  const seenArgs: string[][] = []
  let activeProcs = 0
  let maxActiveProcs = 0
  let botWorkListInvocations = 0

  const runCommand = async (_bin: string, args: readonly string[]): Promise<CliCommandResult> => {
    seenArgs.push([...args])
    activeProcs++
    maxActiveProcs = Math.max(maxActiveProcs, activeProcs)
    await new Promise((r) => setTimeout(r, 15))
    try {
      if (args[0] === 'agent' && args[1] === 'read') {
        return {
          ok: true,
          code: 0,
          stderr: '',
          stdout: JSON.stringify({
            ok: true,
            result: {
              orcaSessionId: 'e8763fe8-2d38-433a-b106-9105e0926188',
              state: 'working',
              limited: true,
              entries: [
                { kind: 'message', role: 'user', text: 'hi' },
                { kind: 'tool', name: 'execute', state: 'running' }
              ]
            }
          })
        }
      }
      if (args[0] === 'agent' && args[1] === 'show') {
        return {
          ok: true,
          code: 0,
          stderr: '',
          stdout: JSON.stringify({ ok: true, result: { places: [{ state: 'working', updatedAt: 1234 }] } })
        }
      }
      if (args[0] === 'webhooks' && args[1] === 'list') {
        return {
          ok: true,
          code: 0,
          stderr: '',
          stdout: JSON.stringify({ ok: true, result: { hooks: [{ automationId: 'auto_1' }] } })
        }
      }
      if (args[0] === 'automations' && args[1] === 'runs') {
        return {
          ok: true,
          code: 0,
          stderr: '',
          stdout: JSON.stringify({
            ok: true,
            result: {
              runs: [
                {
                  id: 'run_15',
                  runNumber: 15,
                  status: 'dispatch_failed',
                  chatSessionId: '3d9c00a6-d37e-4017-a946-a599f7b6f3dc',
                  error: 'boom',
                  event: { subject: 'req_xyz', text: 'body.request_id: "req_xyz"' }
                }
              ]
            }
          })
        }
      }
      if (args[0] === 'orchestration' && args[1] === 'worker-list') {
        return {
          ok: true,
          code: 0,
          stderr: '',
          stdout: JSON.stringify({
            ok: true,
            result: {
              workers: [
                {
                  dispatchId: 'ctx_1',
                  taskId: 'task_1',
                  runId: 'run_1',
                  terminalState: 'active',
                  projection: {
                    parent: { taskId: 'task_parent' },
                    provider: { id: 'antigravity', model: 'gemini-4-neon' },
                    workspace: { id: 'uuid::/Users/teresa/orca/workspaces/repo/wt-1' },
                    stage: { activity: 'working', detail: 'input_accepted' },
                    liveness: { observedAt: 1000 },
                    evidence: { lastObservedAt: 2000 },
                    attention: { requiresAction: false, categories: [] }
                  }
                }
              ]
            }
          })
        }
      }
      if (args[0] === 'orchestration' && args[1] === 'dispatch-show') {
        return {
          ok: true,
          code: 0,
          stderr: '',
          stdout: JSON.stringify({
            ok: true,
            result: {
              dispatch: {
                id: 'ctx_1',
                task_id: 'task_1',
                creator_orca_session_id: 'e8763fe8-2d38-433a-b106-9105e0926188',
                creator_dispatch_id: null,
                depth: 1,
                created_at: '2026-12-09 08:05:41',
                progress_note: 'Working on Stage 2',
                progress_updated_at: '2026-12-09T08:05:58.306Z'
              }
            }
          })
        }
      }
      if (args[0] === 'orchestration' && args[1] === 'worker-show') {
        return {
          ok: true,
          code: 0,
          stderr: '',
          stdout: JSON.stringify({ ok: true, result: { taskId: 'task_parent' } })
        }
      }
      if (args[0] === 'bot' && args[1] === 'work' && args[2] === 'list') {
        botWorkListInvocations++
        return {
          ok: true,
          code: 0,
          stderr: '',
          stdout: JSON.stringify({
            ok: true,
            result: {
              items: [
                {
                  dispatchId: 'ctx_1',
                  title: 'Implement live progress',
                  agent: 'antigravity',
                  state: 'working',
                  workspace: 'wt-1',
                  startedAt: 1_796_800_000_000
                }
              ]
            }
          })
        }
      }
      if (args[0] === 'orchestration' && args[1] === 'worker-read') {
        if (args.includes('owr1_stale')) {
          return {
            ok: false,
            code: 1,
            stderr: '',
            stdout: JSON.stringify({ ok: false, error: { code: 'source_changed', message: 'source_changed' } })
          }
        }
        return {
          ok: true,
          code: 0,
          stderr: '',
          stdout: JSON.stringify({
            ok: true,
            result: {
              source: 'transcript',
              waitingOnHuman: false,
              transcript: {
                nextCursor: 'owr1_next',
                messages: [
                  {
                    timestamp: 9999,
                    role: 'assistant',
                    blocks: [{ type: 'tool-call', name: 'read_file', input: { Path: '/tmp/a.ts' }, state: 'completed' }]
                  }
                ]
              }
            }
          })
        }
      }
      return { ok: false, code: 1, stdout: '', stderr: 'unknown' }
    } finally {
      activeProcs--
    }
  }

  const cli = new CliOrcaSessionClient({ cliCommand: 'orca', runCommand, now: () => now })

  // Verify semaphore caps concurrent subprocesses at 2 even when 5 calls fire concurrently!
  const [readRes, showRes, workersRes, lineageRes, parentTaskId] = await Promise.all([
    cli.readSession({ chatSessionId: 'e8763fe8-2d38-433a-b106-9105e0926188', limit: 15 }),
    cli.showSession({ chatSessionId: 'e8763fe8-2d38-433a-b106-9105e0926188' }),
    cli.listActiveWorkers(),
    cli.getDispatchLineage({ taskId: 'task_1' }),
    cli.getWorkerParentTaskId({ dispatchId: 'ctx_parent' })
  ])
  assert.ok(maxActiveProcs <= 2, `MAX_CONCURRENT_CLI=2 violated (got ${maxActiveProcs})`)

  assert.equal(readRes.ok, true)
  assert.equal(readRes.state, 'working')
  assert.equal(readRes.entries.length, 2)

  assert.equal(showRes.ok, true)
  assert.equal(showRes.places[0]?.state, 'working')

  assert.equal(workersRes.ok, true)
  assert.equal(workersRes.workers[0]?.workspace, 'wt-1')
  assert.equal(workersRes.workers[0]?.parentTaskId, 'task_parent')

  assert.equal(lineageRes.ok, true)
  assert.equal(lineageRes.lineage?.creatorOrcaSessionId, 'e8763fe8-2d38-433a-b106-9105e0926188')
  assert.equal(lineageRes.lineage?.createdAtMs, Date.parse('2026-12-09T08:05:41Z'))
  assert.equal(parseOrcaTimestampMs('2026-12-09 08:05:41'), Date.parse('2026-12-09T08:05:41Z'))
  assert.equal(parentTaskId, 'task_parent')

  // getWebhookRunStatus & resolveChatIdFromWebhookRun reuse
  const runStatus = await cli.getWebhookRunStatus({ targetBot: 'Tim', requestId: 'req_xyz' })
  assert.equal(runStatus?.status, 'dispatch_failed')
  assert.equal(runStatus?.chatSessionId, '3d9c00a6-d37e-4017-a946-a599f7b6f3dc')
  const resolvedChat = await cli.resolveChatIdFromWebhookRun({ targetBot: 'Tim', requestId: 'req_xyz' })
  assert.equal(resolvedChat, '3d9c00a6-d37e-4017-a946-a599f7b6f3dc')

  // 15s botWorkCache
  const w1 = await cli.listBotWork({ targetBot: 'Tim' })
  const w2 = await cli.listBotWork({ targetBot: 'Tim' })
  assert.equal(w1.length, 1)
  assert.equal(w2.length, 1)
  assert.equal(botWorkListInvocations, 1)
  now += 16_000
  await cli.listBotWork({ targetBot: 'Tim' })
  assert.equal(botWorkListInvocations, 2)

  // readWorker cursor extraction from transcript.nextCursor + source_changed detection
  const wrOk = await cli.readWorker({ dispatchId: 'ctx_1', limit: 6 })
  assert.equal(wrOk.ok, true)
  assert.equal(wrOk.cursor, 'owr1_next')
  assert.equal(wrOk.messages.length, 1)
  const wrChanged = await cli.readWorker({ dispatchId: 'ctx_1', cursor: 'owr1_stale', limit: 6 })
  assert.equal(wrChanged.ok, false)
  assert.equal(wrChanged.sourceChanged, true)

  // Verify exact CLI arg shapes were used
  assert.ok(seenArgs.some((a) => a.join(' ') === 'orchestration worker-list --terminal-state active --full --json'))
  assert.ok(seenArgs.some((a) => a.join(' ') === 'orchestration dispatch-show --task task_1 --json'))
  assert.ok(seenArgs.some((a) => a.join(' ') === 'bot work list --bot Tim --json'))
})
