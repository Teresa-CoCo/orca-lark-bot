import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panel from './panel'
import { buildMcpToolCommand } from './setup-guide'
import type { BridgeSnapshot } from './types'

let view: TestPanel | undefined
afterEach(async () => {
  if (view) {
    await view.unmount()
    view = undefined
  }
})

function makeSnapshot(overrides: Partial<BridgeSnapshot> = {}): BridgeSnapshot {
  return {
    connection: {
      state: 'offline',
      since: 1_795_666_800_000,
      transportKind: 'direct',
      callbackUrl: 'http://127.0.0.1:41937'
    },
    targetBot: 'MyBot',
    appId: 'cli_demo_app',
    domain: 'https://open.feishu.cn',
    hasAppSecret: false,
    webhookConfigured: true,
    webhookUrlPreview: 'https://hooks.orca.test/…',
    routes: [
      {
        name: 'MyBot',
        webhookConfigured: true,
        webhookUrlPreview: 'https://hooks.orca.test/…',
        isDefault: true
      },
      {
        name: 'Coder',
        webhookConfigured: true,
        webhookUrlPreview: 'https://hooks.orca.test/…',
        isDefault: false
      }
    ],
    allowedChatIds: ['oc_team_1'],
    requestTimeoutSec: 600,
    allowGroupPrefixWithoutMention: false,
    groupReplyMode: 'in-place',
    ownerPairing: {},
    recentRequests: [],
    stats: {
      totalRequests: 0,
      inFlight: 0,
      completed: 0,
      failedOrTimeout: 0,
      notifications: 0,
      dedupedMessages: 0,
      bindingsCount: 0
    },
    registration: { state: 'idle' },
    setup: {
      pluginDir: '/Users/dev/Library/Application Support/Orca/plugins/lark-bot-bridge',
      mcpBridgePath: '/Users/dev/Library/Application Support/Orca/plugins/lark-bot-bridge/scripts/mcp-bridge.mjs',
      pluginDirSource: 'module'
    },
    ...overrides
  }
}

test('renders bridge status, generates pairing code, saves secret safely, and updates on worker snapshot push', async () => {
  let state = makeSnapshot()
  let savedSecret = ''

  const host = mockHost({
    requests: {
      'bridge.getSnapshot': () => state,
      'bridge.generatePairingCode': () => {
        const pendingCode = {
          code: '654321',
          createdAt: 1_795_666_800_000,
          expiresAt: 1_795_667_400_000,
          attempts: 0,
          maxAttempts: 5
        }
        state = { ...state, ownerPairing: { pendingCode } }
        return { code: pendingCode.code, expiresAt: pendingCode.expiresAt }
      },
      'bridge.saveSecret': ({ appSecret }) => {
        savedSecret = appSecret
        state = { ...state, hasAppSecret: true }
        return { ok: true as const, hasAppSecret: true }
      },
      'bridge.revokePairing': () => {
        state = { ...state, ownerPairing: {} }
        return { ok: true as const }
      }
    }
  })

  view = await mount(panel, { host })
  assert.ok(view.find({ text: 'Lark Bot' }))
  assert.ok(view.find({ text: 'MyBot' }))
  assert.ok(view.find({ text: '/MyBot' }))
  assert.ok(view.find({ text: '/Coder' }))
  assert.ok(view.find({ text: 'Unpaired' }))
  assert.ok(view.find({ text: 'Missing' }))
  assert.equal(JSON.stringify(view.tree()).includes('secret_token'), false)

  // Generate 6-digit pairing code.
  await view.press({ text: '生成配对码' })
  assert.ok(view.find({ text: '654321' }))

  // Save App Secret -> input clears after saving and badge turns to Saved in Keyring.
  await view.type({ label: 'Feishu App Secret' }, 'sec_live_xyz')
  await view.press({ text: '保存 Secret' })
  assert.equal(savedSecret, 'sec_live_xyz')
  assert.equal(view.valueOf({ label: 'Feishu App Secret' }), '')
  assert.ok(view.find({ text: 'Saved in Keyring' }))

  // Worker pushes a live snapshot update (e.g. online + completed request).
  await view.post(
    'bridge.snapshot',
    makeSnapshot({
      hasAppSecret: true,
      connection: {
        state: 'connected',
        since: 1_795_666_900_000,
        lastEventAt: 1_795_666_950_000,
        transportKind: 'direct',
        callbackUrl: 'http://127.0.0.1:41937'
      },
      ownerPairing: {
        ownerOpenId: 'ou_owner_verified',
        ownerDmChatId: 'oc_dm_1',
        pairedAt: 1_795_666_850_000
      },
      recentRequests: [
        {
          requestId: 'ntf_ui_1',
          kind: 'notify',
          messageId: 'om_ui_1',
          chatId: 'oc_dm_1',
          chatType: 'p2p',
          conversationKey: 'conv_k1',
          targetBot: 'MyBot',
          status: 'posted',
          outcome: 'completed',
          promptSummary: '发布清单异步核对完成',
          createdAt: 1_795_666_990_000,
          updatedAt: 1_795_666_990_000
        },
        {
          requestId: 'req_ui_1',
          kind: 'request',
          messageId: 'om_ui_1',
          chatId: 'oc_dm_1',
          chatType: 'p2p',
          conversationKey: 'conv_k1',
          targetBot: 'MyBot',
          status: 'posted',
          outcome: 'completed',
          promptSummary: '整理发布清单',
          answerPreview: '已整理完成',
          deliveredLate: true,
          createdAt: 1_795_666_920_000,
          updatedAt: 1_795_666_950_000
        }
      ],
      stats: {
        totalRequests: 1,
        inFlight: 0,
        completed: 1,
        failedOrTimeout: 0,
        notifications: 1,
        dedupedMessages: 1,
        bindingsCount: 1
      }
    })
  )

  assert.ok(view.find({ text: 'Online' }))
  assert.ok(view.find({ text: 'Paired' }))
  assert.ok(view.find({ type: 'ListItem', text: /整理发布清单/ }))
  // Proactive lark_bridge_notify pushes and late-delivered results are visible in the request flow.
  assert.ok(view.find({ type: 'ListItem', text: /发布清单异步核对完成/ }))
  assert.ok(view.find({ text: 'Notify' }))
  assert.ok(view.find({ text: 'Sent' }))
  assert.ok(view.find({ text: 'Late' }))
  assert.ok(view.find({ text: /主动推送 1 条/ }))
  assert.equal(JSON.stringify(view.tree()).includes('oc_dm_1'), false, 'panel never renders chat_id')

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('shows the 600s default request timeout and saves a validated timeout via bridge.updateSettings', async () => {
  let state = makeSnapshot()
  const patches: unknown[] = []

  const host = mockHost({
    requests: {
      'bridge.getSnapshot': () => state,
      'bridge.updateSettings': (patch) => {
        patches.push(patch)
        if (typeof patch.requestTimeoutSec === 'number') {
          state = { ...state, requestTimeoutSec: patch.requestTimeoutSec }
        }
        return state
      }
    }
  })

  view = await mount(panel, { host })
  assert.equal(view.valueOf({ label: 'Request Timeout (s)' }), '600')

  // Out-of-range value is rejected in the panel and never sent to the worker.
  await view.type({ label: 'Request Timeout (s)' }, '4000', { replace: true })
  await view.press({ text: '保存基础配置' })
  assert.equal(patches.length, 0)
  assert.ok(view.find({ text: /5–3600/ }))

  // Valid value is sent as an integer and reflected back from the worker snapshot.
  await view.type({ label: 'Request Timeout (s)' }, '900', { replace: true })
  await view.press({ text: '保存基础配置' })
  assert.equal(patches.length, 1)
  assert.equal((patches[0] as { requestTimeoutSec?: number }).requestTimeoutSec, 900)
  assert.equal(view.valueOf({ label: 'Request Timeout (s)' }), '900')

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('group trigger switch and reply-mode select save immediately via bridge.updateSettings', async () => {
  let state = makeSnapshot()
  const patches: unknown[] = []

  const host = mockHost({
    requests: {
      'bridge.getSnapshot': () => state,
      'bridge.updateSettings': (patch) => {
        patches.push(patch)
        state = { ...state, ...patch } as typeof state
        return state
      }
    }
  })

  view = await mount(panel, { host })
  assert.equal(view.valueOf({ label: '群聊回复方式' }), 'in-place')
  assert.ok(view.find({ text: 'im:message.group_msg' }))
  assert.ok(view.find({ text: /群聊「引用消息」上下文同样依赖/ }), 'group quote scope dependency is documented in the panel')

  await view.toggle({ label: 'Owner 免 @机器人 直接 /<BotName> 触发' })
  assert.deepEqual(patches.at(-1), { allowGroupPrefixWithoutMention: true })
  assert.ok(view.find({ text: /Owner 可省略 @机器人/ }))

  await view.select({ label: '群聊回复方式' }, 'owner-dm')
  assert.deepEqual(patches.at(-1), { groupReplyMode: 'owner-dm' })
  assert.equal(view.valueOf({ label: '群聊回复方式' }), 'owner-dm')

  await view.post(
    'bridge.snapshot',
    makeSnapshot({
      recentRequests: [
        {
          requestId: 'req_grp',
          kind: 'request',
          messageId: 'om_grp',
          chatId: 'oc_team_1',
          chatType: 'group',
          conversationKey: 'k',
          targetBot: 'MyBot',
          status: 'dispatched',
          repliedToOwnerDm: true,
          promptSummary: '群里私密任务',
          createdAt: 1_795_666_920_000,
          updatedAt: 1_795_666_950_000
        }
      ]
    })
  )
  assert.ok(view.find({ text: 'Group → DM' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

const LINK = 'https://open.feishu.cn/page/launcher?user_code=ABCD-EFGH&from=sdk&tp=sdk&createOnly=true'

function codeViews(target: TestPanel): string[] {
  return target.findAll({ type: 'CodeView' }).map((el) => String(el.props.code))
}

test('one-click creation: start, waiting link with countdown, open in browser, cancel, and success/failure callouts', async () => {
  let state = makeSnapshot({
    appId: '',
    hasAppSecret: false,
    webhookConfigured: false,
    connection: { state: 'unconfigured', since: 1_795_666_800_000, transportKind: 'none' }
  })
  const starts: unknown[] = []
  const host = mockHost({
    requests: {
      'bridge.getSnapshot': () => state,
      'bridge.startAppRegistration': (input) => {
        starts.push(input)
        const registration = {
          state: 'waiting' as const,
          verificationUrl: LINK,
          startedAt: 1_795_666_800_000,
          expiresAt: 1_795_667_400_000
        }
        state = { ...state, registration }
        return registration
      },
      'bridge.cancelAppRegistration': () => {
        const registration = {
          state: 'cancelled' as const,
          errorCode: 'cancelled',
          error: '已取消一键创建，插件配置没有任何改动。',
          finishedAt: 1_795_666_900_000
        }
        state = { ...state, registration }
        return registration
      }
    },
    results: { 'shell.openExternal': { opened: true } }
  })

  view = await mount(panel, { host })
  // Least-privilege scope list is spelled out before anything is created.
  assert.ok(view.find({ text: /im:message\.p2p_msg:readonly/ }))
  await view.press({ text: '一键创建飞书机器人' })
  assert.deepEqual(starts, [{ replaceExisting: false }])

  // Waiting: the link (copyable), a live countdown, open-in-browser and cancel.
  assert.ok(codeViews(view).includes(LINK))
  assert.ok(view.find({ type: 'RelativeTime' }))
  assert.equal(view.find({ text: '一键创建飞书机器人' }), null, 'no second start while waiting')
  await view.press({ text: '在浏览器打开' })
  assert.deepEqual(host.callsOf('shell.openExternal'), [{ url: LINK }])

  await view.press({ text: '取消' })
  assert.ok(view.find({ text: /已取消一键创建/ }))
  assert.equal(codeViews(view).includes(LINK), false)

  // Worker pushes success: credentials saved, creator only *expected* as Owner, fix-up links shown.
  await view.post(
    'bridge.snapshot',
    makeSnapshot({
      appId: 'cli_created_app',
      hasAppSecret: true,
      registration: {
        state: 'succeeded',
        appId: 'cli_created_app',
        brand: 'feishu',
        ownerPrebound: true,
        followUpUrl: 'https://open.feishu.cn/page/launcher?clientID=cli_created_app&addons=H4sI',
        consoleUrl: 'https://open.feishu.cn/app/cli_created_app',
        finishedAt: 1_795_666_950_000
      },
      ownerPairing: { expectedOwnerOpenId: 'ou_creator', expectedOwnerAppId: 'cli_created_app', expectedOwnerSetAt: 1_795_666_950_000 }
    })
  )
  assert.ok(view.find({ text: /只有账号核对一致才会自动认主/ }))
  assert.ok(view.find({ text: 'Awaiting First DM' }))
  assert.ok(view.find({ type: 'Link', text: '补配置链接' }))
  assert.ok(view.find({ type: 'Link', text: '打开开发者后台' }))
  await view.press({ text: '知道了' })
  assert.equal(view.find({ text: /只有账号核对一致才会自动认主/ }), null)

  // A failure shows the reason and a retry.
  await view.post(
    'bridge.snapshot',
    makeSnapshot({
      appId: '',
      registration: {
        state: 'failed',
        errorCode: 'access_denied',
        error: '你在飞书确认页拒绝了创建应用，插件配置没有任何改动。',
        finishedAt: 1_795_667_000_000
      }
    })
  )
  assert.ok(view.find({ text: /拒绝了创建应用/ }))
  assert.ok(view.find({ text: '重新一键创建' }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('one-click creation with credentials configured asks to replace explicitly; owner card warns about a non-matching first DM', async () => {
  const starts: unknown[] = []
  const state = makeSnapshot({
    appId: 'cli_existing',
    hasAppSecret: true,
    ownerPairing: {
      expectedOwnerOpenId: 'ou_creator',
      expectedOwnerAppId: 'cli_existing',
      expectedOwnerSetAt: 1_795_666_800_000,
      expectedOwnerMismatchAt: 1_795_666_850_000
    }
  })
  const host = mockHost({
    requests: {
      'bridge.getSnapshot': () => state,
      'bridge.startAppRegistration': (input) => {
        starts.push(input)
        return { state: 'idle' as const }
      },
      'bridge.revokePairing': () => ({ ok: true as const })
    }
  })
  view = await mount(panel, { host })
  assert.equal(view.find({ text: '一键创建飞书机器人' }), null)
  await view.press({ text: '一键新建并替换当前应用' })
  assert.deepEqual(starts, [{ replaceExisting: true }])

  assert.ok(view.find({ text: 'Awaiting First DM' }))
  assert.ok(view.find({ text: /有其他飞书账号私聊了机器人，已保持未认主/ }))
  assert.equal(view.find({ text: '核销配对' })?.disabled, false)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('setup wizard: checklist, ready-to-paste commands with the real plugin path, placeholder fallback, and webhook paste', async () => {
  let state = makeSnapshot({ webhookConfigured: false, webhookUrlPreview: '', routes: [] })
  const patches: unknown[] = []
  const host = mockHost({
    requests: {
      'bridge.getSnapshot': () => state,
      'bridge.updateSettings': (patch) => {
        patches.push(patch)
        state = { ...state, webhookConfigured: true, webhookUrlPreview: 'https://hooks.orca.test/…' }
        return state
      }
    }
  })
  view = await mount(panel, { host })

  for (const label of ['飞书凭证', '长连接', 'MCP 工具', 'Webhook URL', '已认主']) {
    const item = view.find({ type: 'ListItem', label })
    assert.ok(item, `${label} listed`)
    assert.match(item.text, /待完成/)
  }
  assert.ok(view.find({ text: /还差 5 项/ }))

  const commands = codeViews(view)
  assert.ok(
    commands.includes(
      `orca bot tools add "node '/Users/dev/Library/Application Support/Orca/plugins/lark-bot-bridge/scripts/mcp-bridge.mjs'" --name lark-bridge --bot MyBot`
    ),
    commands.join('\n---\n')
  )
  const automation = commands.find((c) => c.startsWith('orca automations create'))
  assert.ok(automation)
  assert.match(automation, /--bot MyBot/)
  assert.match(automation, /--on "webhook\.call subject-from=body\.request_id pick=body\.request_id,body\.conversation_key/)
  assert.match(automation, /lark_bridge_notify\(conversation_key/)
  // Optional per-group automation: fixed Orca chat, merged by conversation_key.
  const groupAutomation = commands.find((c) => c.includes("--runs-in 'chat:<CHAT_ID>'"))
  assert.ok(groupAutomation, commands.join('\n---\n'))
  assert.match(groupAutomation, /--bot MyBot/)
  assert.match(groupAutomation, /--on "webhook\.call subject-from=body\.conversation_key pick=/)
  assert.ok(view.find({ text: /合并依据推荐/ }))

  // Not a URL: refused in the panel.
  await view.type({ label: '粘贴 Webhook URL' }, 'not-a-url')
  await view.press({ text: '保存 Webhook URL' })
  assert.equal(patches.length, 0)

  const hook = 'https://hooks.orca.test/webhook/secret-key-123'
  await view.type({ label: '粘贴 Webhook URL' }, hook, { replace: true })
  await view.press({ text: '保存 Webhook URL' })
  assert.deepEqual(patches, [{ webhookUrl: hook }])
  assert.equal(view.valueOf({ label: '粘贴 Webhook URL' }), '')
  assert.equal(JSON.stringify(view.tree()).includes('secret-key-123'), false, 'only the masked preview is rendered')
  assert.match(view.find({ type: 'ListItem', label: 'Webhook URL' })?.text ?? '', /完成/)

  // Plugin folder not verifiable at runtime: placeholder + explanation, never a guessed path.
  await view.post(
    'bridge.snapshot',
    makeSnapshot({
      targetBot: 'My Bot',
      setup: { pluginDir: null, mcpBridgePath: null, pluginDirSource: 'unresolved', mcpLastSeenAt: 1_795_666_900_000 }
    })
  )
  assert.ok(
    codeViews(view).includes(
      `orca bot tools add "node '<PLUGIN_DIR>/scripts/mcp-bridge.mjs'" --name lark-bridge --bot 'My Bot'`
    )
  )
  assert.ok(view.find({ text: /命令里用了占位符/ }))
  assert.match(view.find({ type: 'ListItem', label: 'MCP 工具' })?.text ?? '', /完成/)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('setup commands quote paths with spaces and quotes so both the shell and Orca split them correctly', () => {
  assert.equal(
    buildMcpToolCommand("/tmp/it's here/scripts/mcp-bridge.mjs", 'MyBot'),
    // Inside bash double quotes the doubled backslash collapses to one, so Orca receives the
    // single-quoted path with the usual '\\'' escape and splits it back to /tmp/it's here/....
    `orca bot tools add "node '/tmp/it'\\\\''s here/scripts/mcp-bridge.mjs'" --name lark-bridge --bot MyBot`
  )
  assert.equal(
    buildMcpToolCommand('/opt/$HOME/x/scripts/mcp-bridge.mjs', '豆芽'),
    `orca bot tools add "node '/opt/\\$HOME/x/scripts/mcp-bridge.mjs'" --name lark-bridge --bot '豆芽'`
  )
})

test('group items: allowlisted groups with routing, discovered group -> 加入白名单, item threads, capability badges and scope helper', async () => {
  let state = makeSnapshot({
    hasAppSecret: true,
    allowedChatIds: ['oc_team_1', 'oc_team_2'],
    allowedGroups: [
      { chatId: 'oc_team_1', name: '发布群', ownWebhook: false },
      { chatId: 'oc_team_2', ownWebhook: true, webhookUrlPreview: 'https://hooks.orca.test/…' }
    ],
    discoveredGroups: [
      { chatId: 'oc_found_1', name: '试一下', firstSeenAt: 1_795_666_700_000, lastSeenAt: 1_795_666_790_000, mentions: 2, ownerMentioned: true }
    ],
    threads: [
      {
        conversationKey: 'conv_thread_1',
        chatName: '发布群',
        targetBot: 'MyBot',
        title: '修复 flaky 测试',
        status: 'needs_you',
        pendingAction: 'done',
        createdAt: 1_795_666_700_000,
        updatedAt: 1_795_666_790_000
      }
    ],
    signals: { cardActionSeenAt: 1_795_666_780_000 },
    stats: {
      totalRequests: 0,
      inFlight: 0,
      completed: 0,
      failedOrTimeout: 0,
      notifications: 0,
      dedupedMessages: 0,
      bindingsCount: 0,
      threadsCount: 1
    }
  })
  const allowed: string[] = []
  const host = mockHost({
    requests: {
      'bridge.getSnapshot': () => state,
      'bridge.allowDiscoveredGroup': ({ chatId }) => {
        allowed.push(chatId)
        state = {
          ...state,
          allowedChatIds: [...state.allowedChatIds, chatId],
          allowedGroups: [...(state.allowedGroups ?? []), { chatId, name: '试一下', ownWebhook: false }],
          discoveredGroups: []
        }
        return state
      },
      'bridge.getScopeHelper': () => ({
        url: 'https://open.feishu.cn/page/launcher?clientID=cli_demo_app&addons=H4sI',
        consoleUrl: 'https://open.feishu.cn/app/cli_demo_app',
        scopes: ['im:message.group_msg', 'im:chat:readonly'],
        callbacks: ['card.action.trigger'],
        manualSteps: ['开通权限', '回调配置：使用长连接接收回调', '发布版本', 'Reconnect']
      })
    }
  })
  view = await mount(panel, { host })

  assert.ok(view.find({ type: 'ListItem', text: /发布群/ }))
  assert.ok(view.find({ text: '默认 webhook' }))
  assert.ok(view.find({ text: /独立 webhook https:\/\/hooks\.orca\.test/ }))
  assert.ok(view.find({ text: '试一下' }))
  assert.ok(view.find({ text: 'Owner @过' }))
  assert.ok(view.find({ type: 'ListItem', text: /修复 flaky 测试/ }))
  assert.ok(view.find({ text: '需要你' }))
  assert.ok(view.find({ text: '等 Bot 处理：完成' }))
  assert.ok(view.find({ text: '未检测到' }), 'stickiness scope not seen yet')
  assert.ok(view.find({ text: '收到过' }), 'card callbacks seen')

  await view.press({ text: '加入白名单' })
  assert.deepEqual(allowed, ['oc_found_1'])
  assert.equal(view.find({ text: 'Owner @过' }), null)
  assert.ok(view.find({ text: /已把 oc_found_1 加入群白名单/ }))

  await view.press({ text: '生成补配置链接' })
  assert.ok(view.find({ text: /im:message\.group_msg、im:chat:readonly/ }))
  assert.ok(view.find({ type: 'ListItem', text: /使用长连接接收回调/ }))
  assert.equal(JSON.stringify(view.tree()).includes('hooks.orca.test/secret'), false)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})
