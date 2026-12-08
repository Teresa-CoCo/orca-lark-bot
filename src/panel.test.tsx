import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panel from './panel'
import { buildMcpToolCommand } from './setup-guide'
import { DEFAULT_FEISHU_BOT_ID, type BridgeSnapshot, type FeishuBotRuntimeSnapshot } from './types'

let view: TestPanel | undefined
afterEach(async () => {
  if (view) {
    await view.unmount()
    view = undefined
  }
})

function makeBot(overrides: Partial<FeishuBotRuntimeSnapshot> = {}): FeishuBotRuntimeSnapshot {
  return {
    id: DEFAULT_FEISHU_BOT_ID,
    name: '主飞书助手',
    enabled: true,
    appId: 'cli_demo_app',
    domain: 'https://open.feishu.cn',
    hasAppSecret: false,
    defaultTargetBot: 'MyBot',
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
    extraRoutes: [{ id: 'rt_coder', name: 'Coder', webhookPreview: 'https://hooks.orca.test/…' }],
    exemptGroups: [{ chatId: 'oc_team_1', name: '测试群', allowNonOwner: false, addedAt: 1_795_666_800_000 }],
    allowGroupPrefixWithoutMention: false,
    groupReplyMode: 'in-place',
    ownerMode: 'isolated',
    ownerPairing: {},
    connection: {
      state: 'offline',
      since: 1_795_666_800_000,
      transportKind: 'direct',
      callbackUrl: 'http://127.0.0.1:41937'
    },
    registration: { state: 'idle' },
    extendedScopesUrl: 'https://open.feishu.cn/page/launcher?clientID=cli_demo_app&addons=ext',
    ...overrides
  }
}

function makeSnapshot(overrides: Partial<BridgeSnapshot> = {}, botOverrides: Partial<FeishuBotRuntimeSnapshot> = {}): BridgeSnapshot {
  const primary = makeBot({
    ...(overrides.appId !== undefined ? { appId: overrides.appId } : {}),
    ...(overrides.hasAppSecret !== undefined ? { hasAppSecret: overrides.hasAppSecret } : {}),
    ...(overrides.targetBot !== undefined ? { defaultTargetBot: overrides.targetBot } : {}),
    ...(overrides.webhookConfigured !== undefined ? { webhookConfigured: overrides.webhookConfigured } : {}),
    ...(overrides.webhookUrlPreview !== undefined ? { webhookUrlPreview: overrides.webhookUrlPreview } : {}),
    ...(overrides.routes !== undefined ? { routes: overrides.routes } : {}),
    ...(overrides.connection !== undefined ? { connection: overrides.connection } : {}),
    ...(overrides.ownerPairing !== undefined ? { ownerPairing: overrides.ownerPairing } : {}),
    ...(overrides.registration !== undefined ? { registration: overrides.registration } : {}),
    ...(overrides.allowGroupPrefixWithoutMention !== undefined
      ? { allowGroupPrefixWithoutMention: overrides.allowGroupPrefixWithoutMention }
      : {}),
    ...(overrides.groupReplyMode !== undefined ? { groupReplyMode: overrides.groupReplyMode } : {}),
    ...botOverrides
  })
  return {
    connection: primary.connection,
    targetBot: primary.defaultTargetBot,
    appId: primary.appId,
    domain: primary.domain,
    hasAppSecret: primary.hasAppSecret,
    webhookConfigured: primary.webhookConfigured,
    webhookUrlPreview: primary.webhookUrlPreview,
    routes: primary.routes,
    allowedChatIds: primary.exemptGroups.map((g) => g.chatId),
    requestTimeoutSec: 600,
    allowGroupPrefixWithoutMention: primary.allowGroupPrefixWithoutMention,
    groupReplyMode: primary.groupReplyMode,
    ownerPairing: primary.ownerPairing,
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
    registration: primary.registration,
    setup: {
      pluginDir: '/Users/dev/Library/Application Support/Orca/plugins/lark-bot-bridge',
      mcpBridgePath: '/Users/dev/Library/Application Support/Orca/plugins/lark-bot-bridge/scripts/mcp-bridge.mjs',
      pluginDirSource: 'module'
    },
    bots: overrides.bots ?? [primary],
    sessionReuseEnabled: overrides.sessionReuseEnabled ?? true,
    ...overrides
  }
}

function codeViews(target: TestPanel): string[] {
  return target.findAll({ type: 'CodeView' }).map((el) => String(el.props.code))
}

test('overview, config secret save, activity badges (Notify/Late/Reused), and live worker snapshot push', async () => {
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
        state = makeSnapshot({ ownerPairing: { pendingCode } })
        return { code: pendingCode.code, expiresAt: pendingCode.expiresAt }
      },
      'bridge.saveBotSecret': ({ appSecret }) => {
        savedSecret = appSecret
        state = makeSnapshot({ hasAppSecret: true })
        return { ok: true as const, hasAppSecret: true, snapshot: state }
      },
      'bridge.revokePairing': () => {
        state = makeSnapshot({ ownerPairing: {} })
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

  // Generate 6-digit pairing code on Overview tab.
  await view.press({ text: '生成配对码' })
  assert.ok(view.find({ text: '654321' }))

  // Switch to Config tab and save App Secret -> clears draft input, never leaks plaintext secret.
  await view.select({ type: 'Tabs' }, 'config')
  assert.ok(view.find({ text: 'Missing' }))
  await view.type({ label: 'Feishu App Secret' }, 'sec_live_xyz_secret')
  await view.press({ text: '保存 Secret' })
  assert.equal(savedSecret, 'sec_live_xyz_secret')
  assert.equal(view.valueOf({ label: 'Feishu App Secret' }), '')
  assert.ok(view.find({ text: 'Saved in Keyring' }))
  assert.equal(JSON.stringify(view.tree()).includes('sec_live_xyz_secret'), false)

  // Worker pushes live snapshot with completed, notify, late, and reused requests.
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
        ownerOpenId: 'ou_…fied',
        ownerDmChatId: 'oc_…dm_1',
        pairedAt: 1_795_666_850_000
      },
      recentRequests: [
        {
          requestId: 'ntf_ui_1',
          kind: 'notify',
          messageId: 'om_ui_1',
          chatId: 'oc_…dm_1',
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
          chatId: 'oc_team_1',
          chatType: 'group',
          threadId: 'omt_1',
          conversationKey: 'conv_k2',
          targetBot: 'MyBot',
          senderRole: 'member',
          status: 'posted',
          outcome: 'completed',
          promptSummary: '整理发布清单',
          answerPreview: '已整理完成',
          deliveredLate: true,
          sessionReused: true,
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
  await view.select({ type: 'Tabs' }, 'activity')
  assert.ok(view.find({ type: 'ListItem', text: /整理发布清单/ }))
  assert.ok(view.find({ type: 'ListItem', text: /发布清单异步核对完成/ }))
  assert.ok(view.find({ text: 'Notify' }))
  assert.ok(view.find({ text: 'Sent' }))
  assert.ok(view.find({ text: 'Late' }))
  assert.ok(view.find({ text: 'Reused' }))
  assert.ok(view.find({ text: 'Member' }))
  assert.ok(view.find({ text: /主动推送 1 条/ }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('multi-bot lifecycle: create, switch, add/delete encrypted route, toggle session reuse, and delete bot', async () => {
  const bot1 = makeBot({ id: DEFAULT_FEISHU_BOT_ID, name: '主飞书助手', defaultTargetBot: 'Tim', hasAppSecret: true })
  let bots: FeishuBotRuntimeSnapshot[] = [bot1]
  let sessionReuseEnabled = true
  let timeoutSec = 600
  const routeCalls: unknown[] = []
  const deletedBotIds: string[] = []

  const snapshot = () => makeSnapshot({ bots, sessionReuseEnabled, requestTimeoutSec: timeoutSec })

  const host = mockHost({
    requests: {
      'bridge.getSnapshot': () => snapshot(),
      'bridge.createBot': ({ name, defaultTargetBot, domain, ownerMode }) => {
        const bot2 = makeBot({
          id: 'fb_susan01',
          name,
          defaultTargetBot: defaultTargetBot || 'Susan',
          domain: domain || 'https://open.feishu.cn',
          ownerMode: ownerMode || 'isolated',
          appId: '',
          hasAppSecret: false,
          webhookConfigured: false,
          webhookUrlPreview: '',
          extraRoutes: [],
          exemptGroups: []
        })
        bots = [...bots, bot2]
        return { botId: bot2.id, snapshot: snapshot() }
      },
      'bridge.upsertBotRoute': ({ botId, name, webhookUrl }) => {
        routeCalls.push({ botId, name, webhookUrl })
        bots = bots.map((b) =>
          b.id === botId
            ? {
                ...b,
                extraRoutes: [...b.extraRoutes, { id: 'rt_rev', name, webhookPreview: 'https://hooks.orca.test/…' }]
              }
            : b
        )
        return snapshot()
      },
      'bridge.deleteBotRoute': ({ botId, routeId }) => {
        bots = bots.map((b) =>
          b.id === botId ? { ...b, extraRoutes: b.extraRoutes.filter((r) => r.id !== routeId) } : b
        )
        return snapshot()
      },
      'bridge.updateGlobalSettings': (patch) => {
        if (patch.requestTimeoutSec !== undefined) timeoutSec = patch.requestTimeoutSec
        if (patch.sessionReuseEnabled !== undefined) sessionReuseEnabled = patch.sessionReuseEnabled
        return snapshot()
      },
      'bridge.deleteBot': ({ botId }) => {
        deletedBotIds.push(botId)
        bots = bots.filter((b) => b.id !== botId)
        return snapshot()
      }
    }
  })

  view = await mount(panel, { host })

  // 1. Create a second Feishu bot.
  await view.press({ text: '+ 新增飞书 Bot' })
  await view.type({ label: '新飞书 Bot 展示名' }, 'Susan 助手')
  await view.type({ label: '绑定的默认 Orca Bot' }, 'Susan')
  await view.press({ text: '创建实例' })
  assert.ok(view.find({ text: /共 2 个实例/ }))

  // 2. Switch to Config tab, add an encrypted route, assert webhook URL never appears in tree!
  await view.select({ type: 'Tabs' }, 'config')
  const secretRouteHook = 'https://hooks.orca.test/v1/wh/super_secret_reviewer_token'
  await view.type({ label: '路由 Orca Bot 名' }, 'Reviewer')
  await view.type({ label: '路由 Webhook URL' }, secretRouteHook)
  await view.press({ text: '保存路由' })
  assert.equal(routeCalls.length, 1)
  assert.equal(view.valueOf({ label: '路由 Webhook URL' }), '')
  assert.equal(JSON.stringify(view.tree()).includes('super_secret_reviewer_token'), false)
  assert.ok(view.find({ type: 'ListItem', label: '/Reviewer' }))

  // Delete that route.
  await view.press({ label: '删除路由 Reviewer' })
  assert.equal(view.find({ type: 'ListItem', label: '/Reviewer' }), null)

  // Validate timeout out-of-range vs valid + toggle session reuse.
  await view.type({ label: 'Request Timeout (s)' }, '4000', { replace: true })
  await view.press({ text: '保存超时' })
  assert.ok(view.find({ text: /5–3600/ }))
  await view.type({ label: 'Request Timeout (s)' }, '900', { replace: true })
  await view.press({ text: '保存超时' })
  assert.equal(timeoutSec, 900)
  await view.toggle({ label: '话题内复用 Orca Bot 会话' })
  assert.equal(sessionReuseEnabled, false)

  // 3. Delete the second bot with two-step confirmation.
  await view.press({ text: '删除此 Bot' })
  await view.press({ text: '确认删除' })
  assert.deepEqual(deletedBotIds, ['fb_susan01'])
  assert.ok(view.find({ text: /共 1 个实例/ }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('groups tab: fetch joined chats, handle 99991672 permission fallback + manual add, toggle allowNonOwner, and group settings', async () => {
  let state = makeSnapshot({}, { exemptGroups: [] })
  let fetchMode: 'denied' | 'ok' = 'denied'
  const botPatches: unknown[] = []

  const host = mockHost({
    requests: {
      'bridge.getSnapshot': () => state,
      'bridge.fetchFeishuChats': () => {
        if (fetchMode === 'denied') {
          return {
            ok: false as const,
            code: 'permission_denied' as const,
            feishuCode: 99991672,
            missingScopes: ['im:chat:readonly'],
            applyUrl: 'https://open.feishu.cn/page/launcher?clientID=cli_demo_app&addons=perm',
            message: '缺少 im:chat:readonly 权限'
          }
        }
        return {
          ok: true as const,
          chats: [{ chatId: 'oc_fetched_ops', name: '运维值班群' }]
        }
      },
      'bridge.upsertExemptGroup': ({ chatId, name, allowNonOwner }) => {
        const prev = state.bots![0].exemptGroups
        const idx = prev.findIndex((g) => g.chatId === chatId)
        const nextGroups = [...prev]
        const entry = {
          chatId,
          name: name ?? prev[idx]?.name,
          allowNonOwner: allowNonOwner ?? prev[idx]?.allowNonOwner ?? false,
          addedAt: 1
        }
        if (idx >= 0) nextGroups[idx] = entry
        else nextGroups.push(entry)
        state = makeSnapshot({}, { exemptGroups: nextGroups })
        return state
      },
      'bridge.removeExemptGroup': ({ chatId }) => {
        const nextGroups = state.bots![0].exemptGroups.filter((g) => g.chatId !== chatId)
        state = makeSnapshot({}, { exemptGroups: nextGroups })
        return state
      },
      'bridge.updateBot': ({ patch }) => {
        botPatches.push(patch)
        state = makeSnapshot(
          {
            allowGroupPrefixWithoutMention: patch.allowGroupPrefixWithoutMention ?? state.allowGroupPrefixWithoutMention,
            groupReplyMode: patch.groupReplyMode ?? state.groupReplyMode
          },
          { exemptGroups: state.bots![0].exemptGroups }
        )
        return state
      }
    }
  })

  view = await mount(panel, { host })
  await view.select({ type: 'Tabs' }, 'groups')

  // 1. Fetch fails with 99991672 -> shows missing scope warning + direct link, and manual add still works!
  await view.press({ text: '拉取机器人已加入群列表' })
  assert.ok(view.find({ text: /im:chat:readonly/ }))
  assert.ok(view.find({ type: 'Link', text: '一键补齐群列表权限' }))

  await view.type({ label: '群 chat_id (oc_...)' }, 'oc_manual_1')
  await view.type({ label: '群名称/备注（可选）' }, '手动添加群')
  await view.press({ text: '添加豁免群' })
  assert.ok(view.find({ type: 'ListItem', label: '手动添加群' }))

  // 2. Fetch succeeds -> click 加入豁免 to add fetched group.
  fetchMode = 'ok'
  await view.press({ text: '拉取机器人已加入群列表' })
  assert.ok(view.find({ type: 'ListItem', label: '运维值班群' }))
  await view.press({ text: '加入豁免' })
  assert.ok(view.find({ text: '已豁免' }))

  // 3. Toggle allowNonOwner on a group and remove the other.
  const switches = view.findAll({ type: 'Switch', label: '允许群内其他成员 @触发' })
  assert.equal(switches.length, 2)
  await view.toggle(switches[0])
  assert.ok(view.find({ text: /负载标注 Group Member/ }))

  await view.press({ label: '移除豁免群 运维值班群' })
  assert.equal(view.findAll({ type: 'Switch', label: '允许群内其他成员 @触发' }).length, 1)

  // 4. Group trigger switch and reply-mode select save immediately.
  await view.toggle({ label: 'Owner 免 @机器人 直接 /<BotName> 触发' })
  assert.deepEqual(botPatches.at(-1), { allowGroupPrefixWithoutMention: true })
  await view.select({ label: '群聊回复方式' }, 'owner-dm')
  assert.deepEqual(botPatches.at(-1), { groupReplyMode: 'owner-dm' })

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

const LINK = 'https://open.feishu.cn/page/launcher?user_code=ABCD-EFGH&from=sdk&tp=sdk&createOnly=true'

test('one-click creation and setup wizard on overview tab work end-to-end without leaking webhook URL', async () => {
  let state = makeSnapshot({
    appId: '',
    hasAppSecret: false,
    webhookConfigured: false,
    webhookUrlPreview: '',
    routes: [],
    connection: { state: 'unconfigured', since: 1_795_666_800_000, transportKind: 'none' }
  })
  const starts: unknown[] = []
  const savedHooks: unknown[] = []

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
        state = makeSnapshot({ ...state, registration })
        return registration
      },
      'bridge.cancelAppRegistration': () => {
        const registration = {
          state: 'cancelled' as const,
          errorCode: 'cancelled',
          error: '已取消一键创建，插件配置没有任何改动。',
          finishedAt: 1_795_666_900_000
        }
        state = makeSnapshot({ ...state, registration })
        return registration
      },
      'bridge.saveBotWebhook': ({ botId, webhookUrl }) => {
        savedHooks.push({ botId, webhookUrl })
        state = makeSnapshot({ ...state, webhookConfigured: true, webhookUrlPreview: 'https://hooks.orca.test/…' })
        return state
      }
    },
    results: { 'shell.openExternal': { opened: true } }
  })

  view = await mount(panel, { host })
  assert.ok(view.find({ text: /im:message\.p2p_msg:readonly/ }))

  // Start one-click creation, open link, cancel.
  await view.press({ text: '一键创建飞书机器人' })
  assert.deepEqual(starts, [{ botId: DEFAULT_FEISHU_BOT_ID, replaceExisting: false }])
  assert.ok(codeViews(view).includes(LINK))
  await view.press({ text: '在浏览器打开' })
  assert.deepEqual(host.callsOf('shell.openExternal'), [{ url: LINK }])
  await view.press({ text: '取消' })
  assert.ok(view.find({ text: /已取消一键创建/ }))

  // Setup wizard commands & password webhook paste.
  const commands = codeViews(view)
  assert.ok(
    commands.includes(
      `orca bot tools add "node '/Users/dev/Library/Application Support/Orca/plugins/lark-bot-bridge/scripts/mcp-bridge.mjs'" --name lark-bridge --bot MyBot`
    )
  )
  const hook = 'https://hooks.orca.test/webhook/secret-wizard-key-123'
  await view.type({ label: '粘贴 Webhook URL' }, hook)
  await view.press({ text: '保存 Webhook URL' })
  assert.deepEqual(savedHooks, [{ botId: DEFAULT_FEISHU_BOT_ID, webhookUrl: hook }])
  assert.equal(view.valueOf({ label: '粘贴 Webhook URL' }), '')
  assert.equal(JSON.stringify(view.tree()).includes('secret-wizard-key-123'), false)

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})

test('setup commands quote paths with spaces and quotes so both the shell and Orca split them correctly', () => {
  assert.equal(
    buildMcpToolCommand("/tmp/it's here/scripts/mcp-bridge.mjs", 'MyBot'),
    `orca bot tools add "node '/tmp/it'\\\\''s here/scripts/mcp-bridge.mjs'" --name lark-bridge --bot MyBot`
  )
  assert.equal(
    buildMcpToolCommand('/opt/$HOME/x/scripts/mcp-bridge.mjs', '豆芽'),
    `orca bot tools add "node '/opt/\\$HOME/x/scripts/mcp-bridge.mjs'" --name lark-bridge --bot '豆芽'`
  )
})

test('panel renders thread auto-reply Switch, both one-click scope links, and 19 MCP tools without errors', async () => {
  const botPatches: unknown[] = []
  let state = makeSnapshot(
    {},
    {
      allowGroupThreadWithoutMention: true,
      groupMsgScopeUrl: 'https://open.feishu.cn/page/launcher?clientID=cli_demo&addons=grp',
      extendedScopesUrl: 'https://open.feishu.cn/page/launcher?clientID=cli_demo&addons=ext10'
    }
  )

  const host = mockHost({
    requests: {
      'bridge.getSnapshot': () => state,
      'bridge.updateBot': ({ patch }) => {
        botPatches.push(patch)
        state = makeSnapshot(
          {},
          {
            allowGroupThreadWithoutMention:
              patch.allowGroupThreadWithoutMention ?? state.bots![0].allowGroupThreadWithoutMention,
            groupMsgScopeUrl: state.bots![0].groupMsgScopeUrl,
            extendedScopesUrl: state.bots![0].extendedScopesUrl
          }
        )
        return state
      }
    }
  })

  view = await mount(panel, { host })

  // Groups tab: new Switch + im:message.group_msg one-click link.
  await view.select({ type: 'Tabs' }, 'groups')
  assert.ok(view.find({ type: 'Switch', label: '豁免群话题内免 @ 自动续聊' }))
  assert.ok(view.find({ type: 'Link', text: '一键补开 im:message.group_msg 权限' }))
  await view.toggle({ label: '豁免群话题内免 @ 自动续聊' })
  assert.deepEqual(botPatches.at(-1), { allowGroupThreadWithoutMention: false })

  // Config tab: 10-scope link + standalone group_msg link + 19 MCP tools.
  await view.select({ type: 'Tabs' }, 'config')
  assert.ok(view.find({ type: 'Link', text: '一键补齐全部 10 项飞书扩展权限' }))
  assert.ok(view.find({ type: 'Link', text: '仅补开群消息权限（im:message.group_msg）' }))
  assert.ok(view.find({ text: /全部 19 个 MCP 工具速览/ }))
  assert.ok(view.find({ text: /通讯录权限范围/ }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
})
