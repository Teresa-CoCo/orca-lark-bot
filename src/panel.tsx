// Orca right-sidebar components panel for Lark Bot Bridge.
// 4-tab narrow-sidebar layout (~340-400px) using only native Orca components:
// all state lives in atoms and talks to the plugin worker via plugin.request / plugin.on.
import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  Code,
  CodeView,
  Collapsible,
  EmptyState,
  Heading,
  IconButton,
  Input,
  Link,
  List,
  ListItem,
  plugin,
  read,
  RelativeTime,
  Row,
  Select,
  Separator,
  set,
  shell,
  Spinner,
  Stack,
  Switch,
  Tab,
  Tabs,
  Text,
  type OrcaNode,
  type PanelContext
} from 'orca'
import type { LocalOrcaBotInfo } from './bot/orca-session-client'
import type { BotProfilePatch } from './protocol'
import {
  ALL_EXTENDED_SCOPE_LIST,
  buildAutomationCommand,
  buildBotSetupChecklist,
  buildMcpToolCommand,
  GROUP_MSG_SCOPE,
  MCP_TOOL_QUICK_REFERENCE,
  MINIMAL_SCOPE_LIST
} from './setup-guide'
import {
  DEFAULT_FEISHU_BOT_ID,
  isGroupReplyMode,
  isOwnerMode,
  validateRequestTimeoutSec,
  type AppRegistrationSnapshot,
  type BridgeSnapshot,
  type ConnectionState,
  type FeishuBotRuntimeSnapshot,
  type FeishuChatSummary,
  type OwnerMode,
  type RequestSummary
} from './types'

type PanelTab = 'overview' | 'groups' | 'config' | 'activity'

const snapshotAtom = atom<BridgeSnapshot | null>(null)
const loadingAtom = atom<boolean>(true)
const busyActionAtom = atom<string | null>(null)
const noticeAtom = atom<{ tone: 'success' | 'danger' | 'warning' | 'neutral'; text: string } | null>(null)

const selectedBotIdAtom = atom<string>(DEFAULT_FEISHU_BOT_ID)
const activeTabAtom = atom<PanelTab>('activeTab', 'overview', { persist: 'plugin' })
const activityFilterAtom = atom<'current' | 'all'>('all')

// Create / Delete bot UI state
const showCreateBotAtom = atom<boolean>(false)
const createBotNameAtom = atom<string>('')
const createBotTargetAtom = atom<string>('')
const createBotDomainAtom = atom<string>('https://open.feishu.cn')
const createBotOwnerModeAtom = atom<OwnerMode>('isolated')
const confirmDeleteBotIdAtom = atom<string | null>(null)

// Per-selected-bot draft fields (secrets & webhooks are always password inputs, cleared on submit)
const draftSyncedBotIdAtom = atom<string>('')
const botNameDraftAtom = atom<string>('')
const appIdDraftAtom = atom<string>('')
const targetBotDraftAtom = atom<string>('')
const secretDraftAtom = atom<string>('')
const webhookDraftAtom = atom<string>('')
const wizardWebhookDraftAtom = atom<string>('')
const timeoutDraftAtom = atom<string>('')

// Extra route add form
const routeNameDraftAtom = atom<string>('')
const routeWebhookDraftAtom = atom<string>('')

// Local Orca bots helper
const localOrcaBotsAtom = atom<LocalOrcaBotInfo[]>([])

// Exempt groups manual form & fetched Feishu chats
const groupChatIdDraftAtom = atom<string>('')
const groupNameDraftAtom = atom<string>('')
const fetchedChatsAtom = atom<{
  botId: string
  chats?: FeishuChatSummary[]
  error?: { code: string; message: string; missingScopes?: string[]; applyUrl?: string }
} | null>(null)

/** `finishedAt` of the one-click result the user dismissed, so its callout stays hidden. */
const registrationDismissedAtom = atom<Record<string, number>>({})

const MINIMAL_SCOPE_SUMMARY = MINIMAL_SCOPE_LIST.join('、')
const EXTENDED_SCOPE_SUMMARY = ALL_EXTENDED_SCOPE_LIST.join('、')

/** Synthesizes a single-bot list when rendering older/minimal BridgeSnapshot fixtures. */
function getBotList(snap: BridgeSnapshot): FeishuBotRuntimeSnapshot[] {
  if (snap.bots && snap.bots.length > 0) return snap.bots
  return [
    {
      id: DEFAULT_FEISHU_BOT_ID,
      name: snap.targetBot || '主飞书助手',
      enabled: true,
      appId: snap.appId,
      domain: snap.domain,
      hasAppSecret: snap.hasAppSecret,
      defaultTargetBot: snap.targetBot,
      webhookConfigured: snap.webhookConfigured,
      webhookUrlPreview: snap.webhookUrlPreview,
      routes: snap.routes,
      extraRoutes: snap.routes
        .filter((r) => !r.isDefault)
        .map((r) => ({ id: r.name.toLowerCase(), name: r.name, webhookPreview: r.webhookUrlPreview })),
      exemptGroups: snap.allowedChatIds.map((chatId) => ({ chatId, allowNonOwner: false, addedAt: 0 })),
      allowGroupPrefixWithoutMention: snap.allowGroupPrefixWithoutMention,
      allowGroupThreadWithoutMention: snap.allowGroupThreadWithoutMention !== false,
      groupReplyMode: snap.groupReplyMode,
      ownerMode: 'isolated',
      ownerPairing: snap.ownerPairing,
      connection: snap.connection,
      registration: snap.registration
    }
  ]
}

function getSelectedBot(snap: BridgeSnapshot): FeishuBotRuntimeSnapshot {
  const bots = getBotList(snap)
  const wanted = read(selectedBotIdAtom)
  return bots.find((b) => b.id === wanted) ?? bots[0]
}

function syncDraftsForBot(bot: FeishuBotRuntimeSnapshot, snap: BridgeSnapshot, force = false): void {
  const prevSynced = read(draftSyncedBotIdAtom)
  const switched = prevSynced !== bot.id
  if (force || switched) {
    set(draftSyncedBotIdAtom, bot.id)
    set(botNameDraftAtom, bot.name)
    set(appIdDraftAtom, bot.appId)
    set(targetBotDraftAtom, bot.defaultTargetBot)
    set(secretDraftAtom, '')
    set(webhookDraftAtom, '')
    set(wizardWebhookDraftAtom, '')
    set(routeNameDraftAtom, '')
    set(routeWebhookDraftAtom, '')
    set(confirmDeleteBotIdAtom, null)
  } else {
    if (!read(botNameDraftAtom) && bot.name) set(botNameDraftAtom, bot.name)
    if (!read(appIdDraftAtom) && bot.appId) set(appIdDraftAtom, bot.appId)
    if (!read(targetBotDraftAtom) && bot.defaultTargetBot) set(targetBotDraftAtom, bot.defaultTargetBot)
  }
  if ((force || !read(timeoutDraftAtom)) && snap.requestTimeoutSec) {
    set(timeoutDraftAtom, String(snap.requestTimeoutSec))
  }
}

function applySnapshot(snap: BridgeSnapshot, forceSync = false): void {
  set(snapshotAtom, snap)
  const bots = getBotList(snap)
  const currentId = read(selectedBotIdAtom)
  const resolved = bots.find((b) => b.id === currentId) ?? bots[0]
  if (resolved.id !== currentId) {
    set(selectedBotIdAtom, resolved.id)
  }
  syncDraftsForBot(resolved, snap, forceSync)
}

async function refreshSnapshot(): Promise<void> {
  try {
    const snap = await plugin.request('bridge.getSnapshot')
    applySnapshot(snap)
  } catch (err) {
    set(noticeAtom, {
      tone: 'danger',
      text: `加载桥接状态失败：${err instanceof Error ? err.message : String(err)}`
    })
  } finally {
    set(loadingAtom, false)
  }
}

async function runAction(label: string, fn: () => Promise<void>): Promise<void> {
  if (read(busyActionAtom)) return
  set(busyActionAtom, label)
  set(noticeAtom, null)
  try {
    await fn()
  } catch (err) {
    set(noticeAtom, {
      tone: 'danger',
      text: err instanceof Error ? err.message : String(err)
    })
  } finally {
    set(busyActionAtom, null)
  }
}

function handleSelectBot(botId: string, snap: BridgeSnapshot): void {
  set(selectedBotIdAtom, botId)
  const bots = getBotList(snap)
  const target = bots.find((b) => b.id === botId) ?? bots[0]
  syncDraftsForBot(target, snap, true)
}

async function handleCreateBot(): Promise<void> {
  const name = read(createBotNameAtom).trim()
  if (!name) {
    set(noticeAtom, { tone: 'warning', text: '请填写新飞书机器人的展示名。' })
    return
  }
  await runAction('createBot', async () => {
    const res = await plugin.request('bridge.createBot', {
      name,
      defaultTargetBot: read(createBotTargetAtom).trim() || 'MyBot',
      domain: read(createBotDomainAtom),
      ownerMode: read(createBotOwnerModeAtom)
    })
    set(showCreateBotAtom, false)
    set(createBotNameAtom, '')
    set(createBotTargetAtom, '')
    set(selectedBotIdAtom, res.botId)
    applySnapshot(res.snapshot, true)
    set(activeTabAtom, 'overview')
    set(noticeAtom, { tone: 'success', text: `已新建飞书机器人「${name}」，可一键创建或填入凭证。` })
  })
}

async function handleDeleteBot(botId: string): Promise<void> {
  await runAction('deleteBot', async () => {
    const snap = await plugin.request('bridge.deleteBot', { botId })
    set(confirmDeleteBotIdAtom, null)
    applySnapshot(snap, true)
    set(noticeAtom, { tone: 'neutral', text: '已删除该飞书机器人实例并清除其密钥。' })
  })
}

async function handleSaveSecret(botId: string): Promise<void> {
  const secret = read(secretDraftAtom).trim()
  if (!secret) {
    set(noticeAtom, { tone: 'warning', text: '请先输入 Feishu App Secret。' })
    return
  }
  await runAction('saveSecret', async () => {
    const res = await plugin.request('bridge.saveBotSecret', { botId, appSecret: secret })
    set(secretDraftAtom, '')
    applySnapshot(res.snapshot)
    set(noticeAtom, {
      tone: 'success',
      text: 'App Secret 已加密写入 Orca secrets:own，凭证就绪后将自动连接。'
    })
  })
}

async function handleClearSecret(botId: string): Promise<void> {
  await runAction('clearSecret', async () => {
    const res = await plugin.request('bridge.clearBotSecret', { botId })
    set(secretDraftAtom, '')
    applySnapshot(res.snapshot)
    set(noticeAtom, { tone: 'neutral', text: '已清除 App Secret 并断开长连接。' })
  })
}

async function handleSaveBotWebhook(botId: string, source: 'config' | 'wizard'): Promise<void> {
  const draftAtom = source === 'wizard' ? wizardWebhookDraftAtom : webhookDraftAtom
  const webhookUrl = read(draftAtom).trim()
  if (!/^https?:\/\/\S+$/i.test(webhookUrl)) {
    set(noticeAtom, { tone: 'warning', text: '请粘贴 Orca 自动化卡片上 Copy URL 得到的 https:// 地址。' })
    return
  }
  await runAction('saveWebhook', async () => {
    const snap = await plugin.request('bridge.saveBotWebhook', { botId, webhookUrl })
    set(draftAtom, '')
    applySnapshot(snap)
    set(noticeAtom, { tone: 'success', text: 'Webhook URL 已加密存入 Orca secrets:own（面板仅显示脱敏预览）。' })
  })
}

async function handleClearBotWebhook(botId: string): Promise<void> {
  await runAction('clearWebhook', async () => {
    const snap = await plugin.request('bridge.clearBotWebhook', { botId })
    set(webhookDraftAtom, '')
    applySnapshot(snap)
    set(noticeAtom, { tone: 'neutral', text: '已清除默认 Webhook URL。' })
  })
}

async function handleSaveBotProfile(botId: string): Promise<void> {
  await runAction('updateBot', async () => {
    const snap = await plugin.request('bridge.updateBot', {
      botId,
      patch: {
        name: read(botNameDraftAtom).trim() || undefined,
        appId: read(appIdDraftAtom).trim(),
        defaultTargetBot: read(targetBotDraftAtom).trim() || 'MyBot'
      }
    })
    applySnapshot(snap)
    set(noticeAtom, { tone: 'success', text: '机器人基础配置已保存，凭证就绪后将自动连接。' })
  })
}

async function handlePatchBotImmediate(
  botId: string,
  patch: BotProfilePatch,
  okText: string
): Promise<void> {
  await runAction('updateBotImmediate', async () => {
    const snap = await plugin.request('bridge.updateBot', { botId, patch })
    applySnapshot(snap)
    set(noticeAtom, { tone: 'success', text: okText })
  })
}

async function handleUpsertRoute(botId: string): Promise<void> {
  const name = read(routeNameDraftAtom).trim()
  const webhookUrl = read(routeWebhookDraftAtom).trim()
  if (!name) {
    set(noticeAtom, { tone: 'warning', text: '请填写要路由的目标 Orca Bot 名称。' })
    return
  }
  if (!/^https?:\/\/\S+$/i.test(webhookUrl)) {
    set(noticeAtom, { tone: 'warning', text: '请粘贴有效的 https:// Webhook URL。' })
    return
  }
  await runAction('upsertRoute', async () => {
    const snap = await plugin.request('bridge.upsertBotRoute', { botId, name, webhookUrl })
    set(routeNameDraftAtom, '')
    set(routeWebhookDraftAtom, '')
    applySnapshot(snap)
    set(noticeAtom, { tone: 'success', text: `路由 /${name} 已加密保存到 secrets:own。` })
  })
}

async function handleDeleteRoute(botId: string, routeId: string, routeName: string): Promise<void> {
  await runAction('deleteRoute', async () => {
    const snap = await plugin.request('bridge.deleteBotRoute', { botId, routeId })
    applySnapshot(snap)
    set(noticeAtom, { tone: 'neutral', text: `已移除路由 /${routeName} 并删除其 Webhook 密钥。` })
  })
}

async function handleSaveGlobalTimeout(): Promise<void> {
  const raw = read(timeoutDraftAtom).trim()
  const checked = validateRequestTimeoutSec(raw)
  if (!checked.ok) {
    set(noticeAtom, { tone: 'warning', text: '请求超时需为 5–3600 之间的整数秒（默认 600 秒 = 10 分钟）。' })
    return
  }
  await runAction('saveTimeout', async () => {
    const snap = await plugin.request('bridge.updateGlobalSettings', { requestTimeoutSec: checked.value })
    applySnapshot(snap)
    set(timeoutDraftAtom, String(snap.requestTimeoutSec))
    set(noticeAtom, { tone: 'success', text: `全局请求超时已更新为 ${snap.requestTimeoutSec} 秒。` })
  })
}

async function handleToggleSessionReuse(enabled: boolean): Promise<void> {
  await runAction('toggleSessionReuse', async () => {
    const snap = await plugin.request('bridge.updateGlobalSettings', { sessionReuseEnabled: enabled })
    applySnapshot(snap)
    set(noticeAtom, {
      tone: 'success',
      text: enabled ? '已开启：同一飞书话题内的续聊将原地复用 Orca Bot 会话。' : '已关闭：每次消息将通过 Webhook 触发新运行。'
    })
  })
}

async function handleListLocalBots(): Promise<void> {
  await runAction('listLocalBots', async () => {
    const res = await plugin.request('bridge.listLocalOrcaBots')
    set(localOrcaBotsAtom, res.bots)
    if (res.bots.length === 0) {
      set(noticeAtom, { tone: 'neutral', text: '未检测到本机 Orca Bot 列表，请直接手动输入 Bot 名称。' })
    }
  })
}

async function handleFetchFeishuChats(botId: string): Promise<void> {
  await runAction('fetchChats', async () => {
    const res = await plugin.request('bridge.fetchFeishuChats', { botId })
    if (res.ok) {
      set(fetchedChatsAtom, { botId, chats: res.chats })
      if (res.chats.length === 0) {
        set(noticeAtom, { tone: 'neutral', text: '该飞书机器人目前未加入任何群聊。' })
      }
    } else {
      set(fetchedChatsAtom, {
        botId,
        error: {
          code: res.code,
          message: res.message,
          missingScopes: res.missingScopes,
          applyUrl: res.applyUrl
        }
      })
    }
  })
}

async function handleAddExemptGroup(botId: string, chatId: string, name?: string): Promise<void> {
  const cleanId = chatId.trim()
  if (!cleanId) {
    set(noticeAtom, { tone: 'warning', text: '请填写群 chat_id（例如 oc_xxxx）。' })
    return
  }
  await runAction('addExemptGroup', async () => {
    const snap = await plugin.request('bridge.upsertExemptGroup', {
      botId,
      chatId: cleanId,
      ...(name?.trim() ? { name: name.trim() } : {})
    })
    set(groupChatIdDraftAtom, '')
    set(groupNameDraftAtom, '')
    applySnapshot(snap)
    set(noticeAtom, { tone: 'success', text: `已将 ${name?.trim() || cleanId} 加入豁免群组。` })
  })
}

async function handleToggleGroupNonOwner(botId: string, chatId: string, allowNonOwner: boolean): Promise<void> {
  await runAction('toggleGroupNonOwner', async () => {
    const snap = await plugin.request('bridge.upsertExemptGroup', { botId, chatId, allowNonOwner })
    applySnapshot(snap)
    set(noticeAtom, {
      tone: allowNonOwner ? 'warning' : 'success',
      text: allowNonOwner
        ? '已开启：该豁免群内其他成员可 @机器人 触发及在已有话题续聊（回复始终留在群内，且禁止管理豁免群或发送本机文件）。'
        : '已关闭：该豁免群恢复仅 Owner 可触发（非 Owner 未 @ 消息完全静默）。'
    })
  })
}

async function handleRemoveExemptGroup(botId: string, chatId: string): Promise<void> {
  await runAction('removeExemptGroup', async () => {
    const snap = await plugin.request('bridge.removeExemptGroup', { botId, chatId })
    applySnapshot(snap)
    set(noticeAtom, { tone: 'neutral', text: `已从豁免群组移除 ${chatId}。` })
  })
}

async function handleStartRegistration(botId: string, replaceExisting: boolean): Promise<void> {
  await runAction('startRegistration', async () => {
    const registration = await plugin.request('bridge.startAppRegistration', { botId, replaceExisting })
    const snap = read(snapshotAtom)
    if (snap) {
      const bots = getBotList(snap).map((b) => (b.id === botId ? { ...b, registration } : b))
      set(snapshotAtom, {
        ...snap,
        ...(botId === DEFAULT_FEISHU_BOT_ID ? { registration } : {}),
        bots
      })
    }
  })
}

async function handleCancelRegistration(botId: string): Promise<void> {
  await runAction('cancelRegistration', async () => {
    const registration = await plugin.request('bridge.cancelAppRegistration', { botId })
    const snap = read(snapshotAtom)
    if (snap) {
      const bots = getBotList(snap).map((b) => (b.id === botId ? { ...b, registration } : b))
      set(snapshotAtom, {
        ...snap,
        ...(botId === DEFAULT_FEISHU_BOT_ID ? { registration } : {}),
        bots
      })
    }
  })
}

function handleDismissRegistration(botId: string, finishedAt: number | undefined): void {
  if (!finishedAt) return
  set(registrationDismissedAtom, { ...read(registrationDismissedAtom), [botId]: finishedAt })
}

async function handleOpenExternal(url: string): Promise<void> {
  try {
    const res = await shell.openExternal(url)
    if (!res.opened) {
      set(noticeAtom, { tone: 'warning', text: '没有打开浏览器，请复制下方链接手动打开。' })
    }
  } catch (err) {
    set(noticeAtom, {
      tone: 'warning',
      text: `无法打开浏览器（${err instanceof Error ? err.message : String(err)}），请复制下方链接手动打开。`
    })
  }
}

async function handleGeneratePairingCode(botId: string): Promise<void> {
  await runAction('generateCode', async () => {
    const res = await plugin.request('bridge.generatePairingCode', { botId })
    set(noticeAtom, {
      tone: 'success',
      text: `配对码已生成：${res.code}（10 分钟内有效），请私聊该机器人发送 /pair ${res.code}。`
    })
    await refreshSnapshot()
  })
}

async function handleRevokePairing(botId: string): Promise<void> {
  await runAction('revokePairing', async () => {
    await plugin.request('bridge.revokePairing', { botId })
    set(noticeAtom, { tone: 'warning', text: '已核销当前机器人的 Owner 绑定与待配对码。' })
    await refreshSnapshot()
  })
}

async function handleReconnect(botId: string): Promise<void> {
  await runAction('reconnect', async () => {
    const res = await plugin.request('bridge.reconnect', { botId })
    if (res.ok) {
      set(noticeAtom, { tone: 'success', text: `飞书长连接状态：${res.state}` })
    } else {
      set(noticeAtom, { tone: 'danger', text: res.error ?? '重连失败' })
    }
    await refreshSnapshot()
  })
}

async function handleDisconnect(botId: string): Promise<void> {
  await runAction('disconnect', async () => {
    await plugin.request('bridge.disconnect', { botId })
    set(noticeAtom, { tone: 'neutral', text: '已主动断开该飞书机器人的长连接。' })
    await refreshSnapshot()
  })
}

function connectionTone(
  state: ConnectionState
): 'neutral' | 'accent' | 'success' | 'warning' | 'danger' {
  switch (state) {
    case 'connected':
      return 'success'
    case 'connecting':
      return 'warning'
    case 'error':
      return 'danger'
    default:
      return 'neutral'
  }
}

function connectionLabel(state: ConnectionState): string {
  switch (state) {
    case 'connected':
      return 'Online'
    case 'connecting':
      return 'Connecting'
    case 'error':
      return 'Error'
    case 'offline':
      return 'Offline'
    case 'unconfigured':
      return 'Setup Required'
  }
}

function aggregateStatus(bots: readonly FeishuBotRuntimeSnapshot[]): {
  label: string
  tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
} {
  if (bots.length <= 1) {
    const state = bots[0]?.connection.state ?? 'unconfigured'
    return { label: connectionLabel(state), tone: connectionTone(state) }
  }
  const enabled = bots.filter((b) => b.enabled)
  const online = enabled.filter((b) => b.connection.state === 'connected').length
  const errored = enabled.filter((b) => b.connection.state === 'error').length
  const configured = enabled.filter((b) => b.appId && b.hasAppSecret).length
  if (configured === 0) return { label: 'Setup Required', tone: 'neutral' }
  if (online === enabled.length && enabled.length > 0) return { label: `${online}/${enabled.length} Online`, tone: 'success' }
  if (online > 0) return { label: `${online}/${enabled.length} Online`, tone: 'warning' }
  if (errored > 0) return { label: `${errored} Error`, tone: 'danger' }
  return { label: `0/${enabled.length} Online`, tone: 'neutral' }
}

function statusDot(bot: FeishuBotRuntimeSnapshot): string {
  if (!bot.enabled) return '○'
  if (bot.connection.state === 'connected') return '●'
  if (bot.connection.state === 'error') return '▲'
  if (bot.connection.state === 'connecting') return '◐'
  return '○'
}

function requestTone(req: RequestSummary): 'neutral' | 'accent' | 'success' | 'warning' | 'danger' {
  if (req.outcome === 'completed') return 'success'
  if (req.outcome === 'timeout') return 'warning'
  if (req.outcome === 'failed' || req.status === 'failed') return 'danger'
  if (req.status === 'dispatched') return 'accent'
  return 'neutral'
}

function requestLabel(req: RequestSummary): string {
  if (req.kind === 'notify') {
    return req.outcome === 'failed' ? 'Failed' : 'Sent'
  }
  if (req.status === 'posted' && req.outcome) {
    return req.outcome === 'completed' ? 'Completed' : req.outcome === 'timeout' ? 'Timeout' : 'Failed'
  }
  return req.status
}

function registrationResultVisible(botId: string, reg: AppRegistrationSnapshot): boolean {
  const dismissedAt = read(registrationDismissedAtom)[botId] ?? null
  return (
    (reg.state === 'succeeded' || reg.state === 'failed' || reg.state === 'cancelled') &&
    (reg.finishedAt ?? null) !== dismissedAt
  )
}

function renderRegistrationResult(
  botId: string,
  reg: AppRegistrationSnapshot,
  configured: boolean,
  busy: string | null
): OrcaNode {
  if (reg.state === 'succeeded') {
    return (
      <Callout tone="success" icon="check" title="飞书机器人已创建">
        <Stack gap="xs">
          <Text size="sm">
            App ID <Code>{reg.appId ?? ''}</Code>（{reg.brand === 'lark' ? 'Lark' : '飞书'}）已写入当前实例，App Secret
            已存入 Orca secrets:own，正在自动连接长连接。
          </Text>
          <Text size="sm">
            {reg.ownerPrebound
              ? '已记下创建者的飞书账号：你第一次私聊机器人时，只有账号核对一致才会自动认主，其他账号不会被认主。'
              : '没有拿到创建者账号，请用下方「生成配对码」，在私聊中发送 /pair <配对码> 认主。'}
          </Text>
          <Text size="xs" muted>
            如果机器人收不到消息：在开发者后台确认「事件与回调」的订阅方式是「长连接」且已添加 im.message.receive_v1，或打开
            {reg.followUpUrl ? <Link href={reg.followUpUrl}>补配置链接</Link> : '补配置链接'}
            一次补齐权限和事件；部分企业还需要管理员审核发布。
            {reg.consoleUrl ? <Link href={reg.consoleUrl}>打开开发者后台</Link> : null}
          </Text>
          <Row gap="xs">
            <Button size="sm" variant="outline" onPress={() => handleDismissRegistration(botId, reg.finishedAt)}>
              知道了
            </Button>
          </Row>
        </Stack>
      </Callout>
    )
  }
  return (
    <Callout
      tone={reg.state === 'cancelled' ? 'neutral' : 'danger'}
      icon={reg.state === 'cancelled' ? 'info' : 'error'}
      title={reg.state === 'cancelled' ? '已取消一键创建' : '一键创建没有完成'}
    >
      <Stack gap="xs">
        <Text size="sm">{reg.error ?? '一键创建没有完成。'}</Text>
        {reg.consoleUrl ? (
          <Text size="xs" muted>
            <Link href={reg.consoleUrl}>打开开发者后台</Link>
          </Text>
        ) : null}
        <Row gap="xs">
          <Button
            size="sm"
            disabled={busy !== null}
            onPress={() => void handleStartRegistration(botId, configured)}
          >
            重新一键创建
          </Button>
          <Button size="sm" variant="outline" onPress={() => handleDismissRegistration(botId, reg.finishedAt)}>
            知道了
          </Button>
        </Row>
      </Stack>
    </Callout>
  )
}

function renderOneClickCard(bot: FeishuBotRuntimeSnapshot, busy: string | null): OrcaNode {
  const reg = bot.registration
  const configured = Boolean(bot.appId && bot.hasAppSecret)
  const waiting = reg.state === 'waiting' && Boolean(reg.verificationUrl)
  return (
    <Card
      title="一键创建飞书机器人"
      description={`为「${bot.name}」自动建应用、开机器人、申请最小权限并连接`}
    >
      <Stack gap="sm">
        {waiting && reg.verificationUrl ? (
          <Callout tone="accent" icon="bot" title="等待在飞书中确认">
            <Stack gap="xs">
              <Text size="sm">
                在浏览器（已登录飞书）或飞书里打开确认页，核对应用名称和权限后点创建：
              </Text>
              <Row gap="xs" wrap>
                <Button size="sm" icon="open-external" onPress={() => void handleOpenExternal(reg.verificationUrl!)}>
                  在浏览器打开
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy !== null}
                  onPress={() => void handleCancelRegistration(bot.id)}
                >
                  取消
                </Button>
              </Row>
              <CodeView code={reg.verificationUrl} label="飞书确认链接" wrap />
              {reg.expiresAt ? (
                <Text size="xs" muted>
                  链接 <RelativeTime at={reg.expiresAt} /> 失效，只能用一次；确认后这里会自动更新。
                </Text>
              ) : null}
              <Spinner label="等待飞书确认" labelHidden />
            </Stack>
          </Callout>
        ) : null}
        {registrationResultVisible(bot.id, reg) ? renderRegistrationResult(bot.id, reg, configured, busy) : null}
        {!waiting ? (
          <Stack gap="xs">
            <Text size="xs" muted>
              只申请最小权限：{MINIMAL_SCOPE_SUMMARY}；事件 im.message.receive_v1（长连接接收）。
            </Text>
            {configured ? (
              <Stack gap="xs">
                <Text size="xs" muted>
                  当前已配置 App ID <Code>{bot.appId}</Code>。改用一键新建会替换本实例凭证并重置 Owner 认主。
                </Text>
                <Row gap="xs">
                  <Button
                    size="sm"
                    variant="outline"
                    tone="warning"
                    disabled={busy !== null}
                    onPress={() => void handleStartRegistration(bot.id, true)}
                  >
                    一键新建并替换当前应用
                  </Button>
                </Row>
              </Stack>
            ) : (
              <Row gap="xs">
                <Button
                  size="sm"
                  variant="solid"
                  icon="rocket"
                  disabled={busy !== null}
                  onPress={() => void handleStartRegistration(bot.id, false)}
                >
                  一键创建飞书机器人
                </Button>
              </Row>
            )}
          </Stack>
        ) : null}
      </Stack>
    </Card>
  )
}

function renderSetupWizard(
  bot: FeishuBotRuntimeSnapshot,
  snap: BridgeSnapshot,
  busy: string | null
): OrcaNode {
  const steps = buildBotSetupChecklist(bot, snap.setup)
  const remaining = steps.filter((step) => !step.done).length
  const mcpDone = steps.some((step) => step.id === 'mcp' && step.done)
  const webhookDone = bot.webhookConfigured
  const setupInfo = snap.setup
  return (
    <Card
      title="接入向导"
      description={remaining === 0 ? '全部完成，可以在飞书里聊了' : `还差 ${remaining} 项：插件做不了的两步给出了现成命令`}
    >
      <Collapsible title={remaining === 0 ? '查看接入检查清单与命令' : `展开检查清单（剩余 ${remaining} 项）`} defaultOpen={remaining > 0}>
        <Stack gap="sm">
          <List label="接入检查清单">
            {steps.map((step) => (
              <ListItem
                key={step.id}
                icon={step.done ? 'check' : 'warning'}
                title={step.label}
                description={step.hint}
              >
                <Badge tone={step.done ? 'success' : 'warning'}>{step.done ? '完成' : '待完成'}</Badge>
              </ListItem>
            ))}
          </List>
          <Collapsible
            title={`第 2 步：给 Bot 挂 MCP 工具（含 ${MCP_TOOL_QUICK_REFERENCE.length} 个回调与飞书 API 工具）`}
            defaultOpen={!mcpDone}
          >
            <Stack gap="xs">
              <Text size="xs" muted>
                在终端执行（插件目录和 Bot 名已填好；从旧版升级后请重新执行一次以启用动态 {MCP_TOOL_QUICK_REFERENCE.length} 工具）：
              </Text>
              <CodeView
                code={buildMcpToolCommand(setupInfo.mcpBridgePath, bot.defaultTargetBot)}
                language="bash"
                label="挂载 MCP 工具命令"
                wrap
              />
              {setupInfo.pluginDir ? (
                <Text size="xs" muted>
                  插件目录：<Code>{setupInfo.pluginDir}</Code>
                </Text>
              ) : (
                <Callout tone="warning" icon="warning" title="没能确认插件安装目录">
                  <Text size="xs">
                    命令里用了占位符 &lt;PLUGIN_DIR&gt;，请换成插件的安装目录（里面有 scripts/mcp-bridge.mjs 和 orca-plugin.json）。
                  </Text>
                </Callout>
              )}
            </Stack>
          </Collapsible>
          <Collapsible title="第 3 步：创建 webhook 自动化并粘贴 URL（一次性）" defaultOpen={!webhookDone}>
            <Stack gap="xs">
              <Text size="xs" muted>
                在终端执行，给 {bot.defaultTargetBot} 建一条 webhook.call 自动化：
              </Text>
              <CodeView code={buildAutomationCommand(bot.defaultTargetBot)} language="bash" label="创建自动化命令" wrap />
              <Text size="xs" muted>
                然后在 Orca 里打开这条自动化的卡片，点 Copy URL，粘贴到这里（将加密存入 secrets:own）。
              </Text>
              <Input
                label="粘贴 Webhook URL"
                type="password"
                placeholder={webhookDone ? `已配置（${bot.webhookUrlPreview}），粘贴新地址可替换` : 'https://…'}
                value={read(wizardWebhookDraftAtom)}
                onChange={(val) => set(wizardWebhookDraftAtom, val)}
                onSubmit={() => void handleSaveBotWebhook(bot.id, 'wizard')}
              />
              <Row gap="xs">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy !== null}
                  onPress={() => void handleSaveBotWebhook(bot.id, 'wizard')}
                >
                  保存 Webhook URL
                </Button>
              </Row>
            </Stack>
          </Collapsible>
        </Stack>
      </Collapsible>
    </Card>
  )
}

function renderOverviewTab(
  bot: FeishuBotRuntimeSnapshot,
  bots: readonly FeishuBotRuntimeSnapshot[],
  snap: BridgeSnapshot,
  busy: string | null
): OrcaNode {
  const conn = bot.connection
  const owner = bot.ownerPairing
  const pendingCode = owner.pendingCode
  const expectedOwner = !owner.ownerOpenId ? owner.expectedOwnerOpenId : undefined
  const configured = Boolean(bot.appId && bot.hasAppSecret)
  const oneClickOnTop =
    !configured || bot.registration.state === 'waiting' || registrationResultVisible(bot.id, bot.registration)

  return (
    <Stack gap="md">
      {oneClickOnTop ? renderOneClickCard(bot, busy) : null}

      {renderSetupWizard(bot, snap, busy)}

      <Card title="连接与目标 Bot" description="独立飞书长连接 + /<BotName> 路由与话题会话复用">
        <Stack gap="sm">
          <Row justify="between" align="center">
            <Text size="sm" muted>
              连接状态
            </Text>
            <Badge tone={connectionTone(conn.state)}>{connectionLabel(conn.state)}</Badge>
          </Row>
          <Switch
            label="启用此飞书机器人"
            checked={bot.enabled}
            disabled={busy !== null}
            onChange={(checked) =>
              void handlePatchBotImmediate(
                bot.id,
                { enabled: checked },
                checked ? `已启用「${bot.name}」，正在自动重连。` : `已禁用「${bot.name}」并断开长连接。`
              )
            }
          />
          <Row justify="between" align="center">
            <Text size="sm" muted>
              默认 Orca Bot
            </Text>
            <Badge tone="accent">{bot.defaultTargetBot}</Badge>
          </Row>
          <Row justify="between" align="center">
            <Text size="sm" muted>
              Webhook 通道
            </Text>
            <Badge tone={bot.webhookConfigured ? 'success' : 'warning'}>
              {bot.webhookConfigured ? 'Saved in Keyring' : 'Not Set'}
            </Badge>
          </Row>
          <Row justify="between" align="center" wrap>
            <Text size="sm" muted>
              已配置路由 ({bot.routes.length})
            </Text>
            <Row gap="xs" wrap>
              {bot.routes.map((route) => (
                <Badge key={route.name} tone={route.webhookConfigured ? 'success' : 'warning'}>
                  {`/${route.name}`}
                </Badge>
              ))}
            </Row>
          </Row>
          <Row justify="between" align="center">
            <Text size="sm" muted>
              传输 / 回调服务
            </Text>
            <Text size="xs" muted>
              {conn.transportKind} · {conn.callbackUrl ? 'Loopback Ready' : 'Idle'}
            </Text>
          </Row>
          {conn.lastEventAt ? (
            <Row justify="between" align="center">
              <Text size="sm" muted>
                最近入站事件
              </Text>
              <RelativeTime at={conn.lastEventAt} muted />
            </Row>
          ) : null}
          {conn.error ? (
            <Callout tone="danger" icon="error" title="连接异常">
              <Text size="xs">{conn.error}</Text>
            </Callout>
          ) : null}
          <Row gap="xs">
            <Button size="sm" icon="refresh" disabled={busy !== null || !bot.enabled} onPress={() => void handleReconnect(bot.id)}>
              Reconnect
            </Button>
            <Button
              size="sm"
              variant="outline"
              icon="stop"
              disabled={busy !== null || conn.state === 'offline' || conn.state === 'unconfigured'}
              onPress={() => void handleDisconnect(bot.id)}
            >
              Disconnect
            </Button>
          </Row>
        </Stack>
      </Card>

      <Card title="Owner 认主配对" description="未配对前不会唤醒本机 Bot；支持多 Bot 共享同租户 Owner">
        <Stack gap="sm">
          <Row justify="between" align="center">
            <Text size="sm" muted>
              Owner 绑定状态
            </Text>
            <Badge tone={owner.ownerOpenId ? 'success' : expectedOwner ? 'accent' : 'warning'}>
              {owner.ownerOpenId ? 'Paired' : expectedOwner ? 'Awaiting First DM' : 'Unpaired'}
            </Badge>
          </Row>
          {bots.length > 1 || bot.ownerMode === 'shared' ? (
            <Stack gap="xs">
              <Select
                label="Owner 认主策略"
                value={bot.ownerMode}
                disabled={busy !== null}
                options={[
                  { value: 'isolated', label: '仅本 Bot 独立认主（默认）' },
                  { value: 'shared', label: '同租户共享 Owner（按 union_id）' }
                ]}
                onChange={(val) => {
                  if (!isOwnerMode(val) || val === bot.ownerMode) return
                  void handlePatchBotImmediate(
                    bot.id,
                    { ownerMode: val },
                    val === 'shared'
                      ? '已切换为同租户共享 Owner：已认主账号首次私聊或 @ 本机器人将按 union_id 自动识别。'
                      : '已切换为独立认主模式。'
                  )
                }}
              />
              {bot.ownerMode === 'shared' ? (
                <Text size="xs" muted>
                  {snap.sharedOwner?.ownerUnionId
                    ? `已记录同租户共享 union_id（已脱敏）：${snap.sharedOwner.ownerUnionId}`
                    : '尚未记录任何 Bot 的 union_id，请先完成任一 Bot 的 /pair 配对。'}
                </Text>
              ) : null}
            </Stack>
          ) : null}
          {expectedOwner ? (
            <Text size="xs" muted>
              一键创建者 open_id：<Code>{expectedOwner}</Code>。只有该账号第一次私聊机器人时才会自动认主。
            </Text>
          ) : null}
          {expectedOwner && owner.expectedOwnerMismatchAt ? (
            <Callout tone="warning" icon="warning" title="私聊账号与一键创建者不一致">
              <Text size="xs">
                <RelativeTime at={owner.expectedOwnerMismatchAt} /> 有其他飞书账号私聊了机器人，已保持未认主。如需绑定该账号，请点「生成配对码」发送 /pair。
              </Text>
            </Callout>
          ) : null}
          {owner.ownerOpenId ? (
            <Stack gap="xs">
              <Text size="xs" muted>
                Owner open_id（已脱敏）: <Code>{owner.ownerOpenId}</Code>
              </Text>
              {owner.pairedAt ? (
                <Text size="xs" muted>
                  配对时间：<RelativeTime at={owner.pairedAt} muted />
                </Text>
              ) : null}
            </Stack>
          ) : null}
          {pendingCode ? (
            <Callout tone="accent" icon="bot" title="当前 6 位配对码">
              <Stack gap="xs">
                <Text size="sm" weight="semibold">
                  <Code>{pendingCode.code}</Code>
                </Text>
                <Text size="xs" muted>
                  私聊机器人发送 <Code>{`/pair ${pendingCode.code}`}</Code>（剩余尝试{' '}
                  {pendingCode.maxAttempts - pendingCode.attempts} 次，过期时间{' '}
                  <RelativeTime at={pendingCode.expiresAt} />）
                </Text>
              </Stack>
            </Callout>
          ) : null}
          <Row gap="xs">
            <Button
              size="sm"
              variant="solid"
              disabled={busy !== null}
              onPress={() => void handleGeneratePairingCode(bot.id)}
            >
              生成配对码
            </Button>
            <Button
              size="sm"
              variant="outline"
              tone="danger"
              disabled={busy !== null || (!owner.ownerOpenId && !pendingCode && !expectedOwner)}
              onPress={() => void handleRevokePairing(bot.id)}
            >
              核销配对
            </Button>
          </Row>
        </Stack>
      </Card>

      {!oneClickOnTop ? renderOneClickCard(bot, busy) : null}
    </Stack>
  )
}

function renderGroupsTab(bot: FeishuBotRuntimeSnapshot, busy: string | null): OrcaNode {
  const fetched = read(fetchedChatsAtom)
  const fetchedForBot = fetched && fetched.botId === bot.id ? fetched : null
  const exemptIds = new Set(bot.exemptGroups.map((g) => g.chatId))
  const autoReplyThreads = bot.allowGroupThreadWithoutMention !== false

  return (
    <Stack gap="md">
      <Card
        title="话题内免 @ 自动续聊"
        description="在豁免群已开启的 Bot 话题中直接回复，无需每次重新 @机器人"
      >
        <Stack gap="sm">
          <Switch
            label="豁免群话题内免 @ 自动续聊"
            checked={autoReplyThreads}
            disabled={busy !== null}
            onChange={(checked) =>
              void handlePatchBotImmediate(
                bot.id,
                { allowGroupThreadWithoutMention: checked },
                checked
                  ? '已开启：豁免群内已有话题支持免 @ 自动续聊（多 Bot 自动仲裁防抢答，显式 @他人/@所有人 自动退让）。'
                  : '已关闭：豁免群内话题续聊需重新 @机器人。'
              )
            }
          />
          <Callout tone="neutral" icon="info" title={`依赖权限：${GROUP_MSG_SCOPE}`}>
            <Stack gap="xs">
              <Text size="xs" muted>
                免 @ 续聊、Owner 免 @ 前缀触发与群内引用上下文均需开通 <Code>{GROUP_MSG_SCOPE}</Code> 并发布版本；同群多 Bot 自动按被回复卡片与最新活跃归属仲裁，不会抢答。
              </Text>
              {bot.groupMsgScopeUrl ? (
                <Link href={bot.groupMsgScopeUrl}>一键补开 im:message.group_msg 权限</Link>
              ) : null}
            </Stack>
          </Callout>
        </Stack>
      </Card>

      <Card
        title="豁免群组（白名单）"
        description={`豁免群内直接 @机器人 即可触发 ${bot.defaultTargetBot}，无需 /${bot.defaultTargetBot} 前缀`}
      >
        <Stack gap="sm">
          <Row gap="xs" wrap>
            <Button
              size="sm"
              icon="search"
              variant="outline"
              disabled={busy !== null}
              onPress={() => void handleFetchFeishuChats(bot.id)}
            >
              拉取机器人已加入群列表
            </Button>
          </Row>

          {fetchedForBot?.error ? (
            <Callout tone="warning" icon="warning" title="无法拉取群列表（仍可手动添加）">
              <Stack gap="xs">
                <Text size="xs">{fetchedForBot.error.message}</Text>
                {fetchedForBot.error.missingScopes && fetchedForBot.error.missingScopes.length > 0 ? (
                  <Text size="xs" muted>
                    缺少权限：<Code>{fetchedForBot.error.missingScopes.join(', ')}</Code>
                  </Text>
                ) : null}
                {fetchedForBot.error.applyUrl ? (
                  <Link href={fetchedForBot.error.applyUrl}>一键补齐群列表权限</Link>
                ) : null}
              </Stack>
            </Callout>
          ) : null}

          {fetchedForBot?.chats && fetchedForBot.chats.length > 0 ? (
            <List label="机器人已加入群聊">
              {fetchedForBot.chats.map((chat) => {
                const added = exemptIds.has(chat.chatId)
                return (
                  <ListItem key={chat.chatId} icon="agent" title={chat.name} description={chat.chatId}>
                    {added ? (
                      <Badge tone="success">已豁免</Badge>
                    ) : (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busy !== null}
                        onPress={() => void handleAddExemptGroup(bot.id, chat.chatId, chat.name)}
                      >
                        加入豁免
                      </Button>
                    )}
                  </ListItem>
                )
              })}
            </List>
          ) : null}

          <Separator />

          <Input
            label="群 chat_id (oc_...)"
            placeholder="oc_xxxxxxxxxxxxxxxx"
            value={read(groupChatIdDraftAtom)}
            onChange={(val) => set(groupChatIdDraftAtom, val)}
          />
          <Input
            label="群名称/备注（可选）"
            placeholder="例如：研发讨论群"
            value={read(groupNameDraftAtom)}
            onChange={(val) => set(groupNameDraftAtom, val)}
            onSubmit={() => void handleAddExemptGroup(bot.id, read(groupChatIdDraftAtom), read(groupNameDraftAtom))}
          />
          <Row gap="xs">
            <Button
              size="sm"
              icon="add"
              disabled={busy !== null}
              onPress={() => void handleAddExemptGroup(bot.id, read(groupChatIdDraftAtom), read(groupNameDraftAtom))}
            >
              添加豁免群
            </Button>
          </Row>

          <Separator />

          {bot.exemptGroups.length === 0 ? (
            <EmptyState
              icon="agent"
              title="尚未添加豁免群组"
              description="添加后，群内直接 @机器人 即可触发默认 Orca Bot；未加入白名单的群消息将保持完全静默。"
            />
          ) : (
            <List label="已豁免群组">
              {bot.exemptGroups.map((group) => (
                <ListItem
                  key={group.chatId}
                  icon="agent"
                  title={group.name || group.chatId}
                  description={group.name ? group.chatId : undefined}
                >
                  <Stack gap="xs">
                    <Row justify="between" align="center" gap="xs">
                      <Switch
                        label="允许群内其他成员 @触发"
                        checked={group.allowNonOwner === true}
                        disabled={busy !== null}
                        onChange={(checked) => void handleToggleGroupNonOwner(bot.id, group.chatId, checked)}
                      />
                      <IconButton
                        icon="delete"
                        label={`移除豁免群 ${group.name || group.chatId}`}
                        variant="ghost"
                        tone="danger"
                        size="sm"
                        disabled={busy !== null}
                        onPress={() => void handleRemoveExemptGroup(bot.id, group.chatId)}
                      />
                    </Row>
                    {group.allowNonOwner ? (
                      <Text size="xs" tone="warning">
                        非 Owner 成员可 @机器人 触发（开启话题免 @ 后也可在已有话题续聊），负载标注 Group Member，回复始终留在群内，且禁止修改豁免群或发送本机文件。
                      </Text>
                    ) : null}
                  </Stack>
                </ListItem>
              ))}
            </List>
          )}
        </Stack>
      </Card>

      <Card title="群聊触发与回复" description="仅对本实例的豁免群组生效；私聊行为不受影响">
        <Stack gap="sm">
          <Text size="xs" muted>
            豁免群内 <Code>{`@机器人 <需求>`}</Code> 直接命中默认 Bot（{bot.defaultTargetBot}）；带{' '}
            <Code>{'/<BotName>'}</Code> 可覆盖路由；话题内续聊未指定时继承该话题原 Bot。
          </Text>
          <Switch
            label="Owner 免 @机器人 直接 /<BotName> 触发"
            checked={bot.allowGroupPrefixWithoutMention}
            disabled={busy !== null}
            onChange={(checked) =>
              void handlePatchBotImmediate(
                bot.id,
                { allowGroupPrefixWithoutMention: checked },
                checked ? '已开启：豁免群内 Owner 可直接发送 /<BotName> 触发。' : '已关闭：豁免群需 @机器人 触发。'
              )
            }
          />
          <Text size="xs" muted>
            需飞书敏感权限 <Code>im:message.group_msg</Code>（接收群内全部消息）；非 Owner 未 @ 的消息一律静默忽略。
          </Text>
          <Select
            label="群聊回复方式"
            value={bot.groupReplyMode}
            disabled={busy !== null}
            options={[
              { value: 'in-place', label: '群内话题回复（默认）' },
              { value: 'owner-dm', label: '私密回复到 Owner 私聊' }
            ]}
            onChange={(value) => {
              if (!isGroupReplyMode(value) || value === bot.groupReplyMode) return
              void handlePatchBotImmediate(
                bot.id,
                { groupReplyMode: value },
                value === 'owner-dm' ? 'Owner 在群内的请求将私信回复给 Owner（群成员请求仍留在群内）。' : '群聊请求将在群话题内回复。'
              )
            }}
          />
          <Text size="xs" muted>
            群聊「引用消息」上下文同样依赖 <Code>im:message.group_msg</Code>；私聊引用与合并转发不受影响。
          </Text>
        </Stack>
      </Card>
    </Stack>
  )
}

function renderConfigTab(
  bot: FeishuBotRuntimeSnapshot,
  snap: BridgeSnapshot,
  busy: string | null
): OrcaNode {
  const localBots = read(localOrcaBotsAtom)
  const sessionReuse = snap.sessionReuseEnabled !== false

  return (
    <Stack gap="md">
      <Card title="飞书凭证与默认绑定" description="App Secret 与全部 Webhook URL 均加密存于 Orca secrets:own">
        <Stack gap="sm">
          <Input
            label="展示名"
            placeholder="例如：主飞书助手"
            value={read(botNameDraftAtom)}
            onChange={(val) => set(botNameDraftAtom, val)}
          />
          <Select
            label="飞书域名"
            value={bot.domain}
            disabled={busy !== null}
            options={[
              { value: 'https://open.feishu.cn', label: 'Feishu (open.feishu.cn)' },
              { value: 'https://open.larksuite.com', label: 'Lark (open.larksuite.com)' }
            ]}
            onChange={(val) => {
              if (val === bot.domain) return
              void handlePatchBotImmediate(bot.id, { domain: val }, `已切换 Open API 域名为 ${val}`)
            }}
          />
          <Input
            label="Feishu App ID"
            placeholder="cli_xxxxxxxxxxxx"
            value={read(appIdDraftAtom)}
            onChange={(val) => set(appIdDraftAtom, val)}
          />
          <Input
            label="默认 Orca Bot"
            placeholder="MyBot"
            value={read(targetBotDraftAtom)}
            onChange={(val) => set(targetBotDraftAtom, val)}
          />
          <Row gap="xs" wrap>
            <Button size="sm" variant="outline" disabled={busy !== null} onPress={() => void handleSaveBotProfile(bot.id)}>
              保存基础配置
            </Button>
            <Button size="sm" variant="ghost" icon="search" disabled={busy !== null} onPress={() => void handleListLocalBots()}>
              识别本机 Bot 列表
            </Button>
          </Row>
          {localBots.length > 0 ? (
            <Row gap="xs" wrap>
              {localBots.map((item) => (
                <Button
                  key={item.name}
                  size="xs"
                  variant="outline"
                  onPress={() => set(targetBotDraftAtom, item.name)}
                >
                  {item.name}
                </Button>
              ))}
            </Row>
          ) : null}

          <Separator />

          <Row justify="between" align="center">
            <Text size="sm" muted>
              App Secret
            </Text>
            <Badge tone={bot.hasAppSecret ? 'success' : 'warning'}>
              {bot.hasAppSecret ? 'Saved in Keyring' : 'Missing'}
            </Badge>
          </Row>
          <Input
            label="Feishu App Secret"
            type="password"
            placeholder="输入自建应用 App Secret（保存后自动清空输入框）"
            value={read(secretDraftAtom)}
            onChange={(val) => set(secretDraftAtom, val)}
            onSubmit={() => void handleSaveSecret(bot.id)}
          />
          <Row gap="xs">
            <Button size="sm" disabled={busy !== null} onPress={() => void handleSaveSecret(bot.id)}>
              保存 Secret
            </Button>
            <Button
              size="sm"
              variant="ghost"
              tone="danger"
              disabled={busy !== null || !bot.hasAppSecret}
              onPress={() => void handleClearSecret(bot.id)}
            >
              清除 Secret
            </Button>
          </Row>

          <Separator />

          <Row justify="between" align="center">
            <Text size="sm" muted>
              默认 Webhook URL
            </Text>
            <Badge tone={bot.webhookConfigured ? 'success' : 'warning'}>
              {bot.webhookConfigured ? bot.webhookUrlPreview || 'Saved' : 'Not Set'}
            </Badge>
          </Row>
          <Input
            label="Orca Bot Webhook URL"
            type="password"
            placeholder={
              bot.webhookConfigured
                ? `已加密保存（${bot.webhookUrlPreview}），粘贴新地址可替换`
                : '粘贴 Bot 自动化卡片 Copy URL'
            }
            value={read(webhookDraftAtom)}
            onChange={(val) => set(webhookDraftAtom, val)}
            onSubmit={() => void handleSaveBotWebhook(bot.id, 'config')}
          />
          <Row gap="xs">
            <Button size="sm" variant="outline" disabled={busy !== null} onPress={() => void handleSaveBotWebhook(bot.id, 'config')}>
              保存 Webhook
            </Button>
            <Button
              size="sm"
              variant="ghost"
              tone="danger"
              disabled={busy !== null || !bot.webhookConfigured}
              onPress={() => void handleClearBotWebhook(bot.id)}
            >
              清除 Webhook
            </Button>
          </Row>
        </Stack>
      </Card>

      <Card title="附加 /<BotName> 路由" description="所有路由 Webhook URL 加密保存在 secrets:own，不落盘明文">
        <Stack gap="sm">
          {bot.extraRoutes.length === 0 ? (
            <Text size="xs" muted>
              暂无附加路由。添加后可在私聊或豁免群内通过 <Code>{'/<BotName> <需求>'}</Code> 显式指定目标 Orca Bot。
            </Text>
          ) : (
            <List label="附加 Bot 路由">
              {bot.extraRoutes.map((route) => (
                <ListItem
                  key={route.id}
                  icon="link"
                  title={`/${route.name}`}
                  description={route.webhookPreview || 'Saved in Keyring'}
                >
                  <IconButton
                    icon="delete"
                    label={`删除路由 ${route.name}`}
                    variant="ghost"
                    tone="danger"
                    size="sm"
                    disabled={busy !== null}
                    onPress={() => void handleDeleteRoute(bot.id, route.id, route.name)}
                  />
                </ListItem>
              ))}
            </List>
          )}
          <Input
            label="路由 Orca Bot 名"
            placeholder="例如：Coder"
            value={read(routeNameDraftAtom)}
            onChange={(val) => set(routeNameDraftAtom, val)}
          />
          <Input
            label="路由 Webhook URL"
            type="password"
            placeholder="https://…（保存后立即清空输入框）"
            value={read(routeWebhookDraftAtom)}
            onChange={(val) => set(routeWebhookDraftAtom, val)}
            onSubmit={() => void handleUpsertRoute(bot.id)}
          />
          <Row gap="xs">
            <Button size="sm" variant="outline" icon="add" disabled={busy !== null} onPress={() => void handleUpsertRoute(bot.id)}>
              保存路由
            </Button>
          </Row>
        </Stack>
      </Card>

      <Card title="高级与飞书 API 权限" description="全局超时、双向话题会话复用与扩展 OpenAPI 工具">
        <Stack gap="sm">
          <Switch
            label="话题内复用 Orca Bot 会话"
            checked={sessionReuse}
            disabled={busy !== null}
            onChange={(checked) => void handleToggleSessionReuse(checked)}
          />
          <Text size="xs" muted>
            开启后，同一飞书话题/引用内的后续消息通过本地 <Code>orca agent send</Code> 原地续聊，不再反复新建会话；原会话关闭时自动重建。
          </Text>
          <Separator />
          <Input
            label="Request Timeout (s)"
            placeholder="600"
            value={read(timeoutDraftAtom)}
            onChange={(val) => set(timeoutDraftAtom, val)}
            onSubmit={() => void handleSaveGlobalTimeout()}
          />
          <Row gap="xs">
            <Button size="sm" variant="outline" disabled={busy !== null} onPress={() => void handleSaveGlobalTimeout()}>
              保存超时
            </Button>
          </Row>
          <Separator />
          <Stack gap="xs">
            <Text size="xs" muted>
              全量扩展权限（{ALL_EXTENDED_SCOPE_LIST.length} 项：群聊 / 消息附件读取 / 文件上传 / 通讯录查人 / 群消息）：{EXTENDED_SCOPE_SUMMARY}
            </Text>
            {bot.extendedScopesUrl ? (
              <Stack gap="xs">
                <Link href={bot.extendedScopesUrl}>
                  {`一键补齐全部 ${ALL_EXTENDED_SCOPE_LIST.length} 项飞书扩展权限`}
                </Link>
                {bot.groupMsgScopeUrl ? (
                  <Link href={bot.groupMsgScopeUrl}>仅补开群消息权限（im:message.group_msg）</Link>
                ) : null}
              </Stack>
            ) : (
              <Text size="xs" muted>
                配置 App ID 后可生成直达飞书开放平台的一键补权限链接。
              </Text>
            )}
            <Text size="xs" muted>
              通讯录查人同时受飞书后台「权限管理 → 通讯录权限范围」限制；若仅授权部分部门，插件会自动降级按已授权范围查询。
            </Text>
          </Stack>
          <Collapsible title={`全部 ${MCP_TOOL_QUICK_REFERENCE.length} 个 MCP 工具速览`} defaultOpen={false}>
            <List label="MCP 工具速览">
              {MCP_TOOL_QUICK_REFERENCE.map((tool) => (
                <ListItem key={tool.name} icon="wrench" title={tool.name} description={tool.summary} />
              ))}
            </List>
          </Collapsible>
        </Stack>
      </Card>
    </Stack>
  )
}

function renderActivityTab(
  bot: FeishuBotRuntimeSnapshot,
  bots: readonly FeishuBotRuntimeSnapshot[],
  snap: BridgeSnapshot
): OrcaNode {
  const filter = read(activityFilterAtom)
  const filtered =
    bots.length > 1 && filter === 'current'
      ? snap.recentRequests.filter((r) => (r.feishuBotId ?? DEFAULT_FEISHU_BOT_ID) === bot.id)
      : snap.recentRequests

  return (
    <Card
      title="最近飞书请求"
      description={`共 ${snap.stats.totalRequests} 条 · 进行中 ${snap.stats.inFlight} · 主动推送 ${snap.stats.notifications} 条 · 已去重 ${snap.stats.dedupedMessages} 条`}
    >
      <Stack gap="sm">
        {bots.length > 1 ? (
          <Select
            label="请求流筛选"
            value={filter}
            options={[
              { value: 'all', label: `全部飞书 Bot (${snap.recentRequests.length})` },
              { value: 'current', label: `仅当前 Bot：${bot.name}` }
            ]}
            onChange={(val) => {
              if (val === 'all' || val === 'current') set(activityFilterAtom, val)
            }}
          />
        ) : null}

        {filtered.length === 0 ? (
          <EmptyState
            icon="activity"
            title="暂无飞书请求"
            description="完成配对并连上飞书长连接后，来自私聊或豁免群的请求（以及 Bot 通过 lark_bridge_notify 主动推送的消息）会显示在这里。"
          />
        ) : (
          <List label="Recent Feishu requests">
            {filtered.slice(0, 20).map((req) => (
              <ListItem
                key={req.requestId}
                icon={req.chatType === 'p2p' ? 'bot' : 'agent'}
                title={req.promptSummary}
                description={req.deliveryError ?? req.errorMessage ?? req.answerPreview ?? req.requestId}
              >
                <Row gap="xs" align="center" justify="between">
                  <Row gap="xs" align="center" wrap>
                    <Badge tone={requestTone(req)}>{requestLabel(req)}</Badge>
                    {req.kind === 'notify' ? <Badge tone="accent">Notify</Badge> : null}
                    {req.deliveredLate ? <Badge tone="warning">Late</Badge> : null}
                    {req.sessionReused ? <Badge tone="success">Reused</Badge> : null}
                    {req.senderRole === 'member' ? <Badge tone="warning">Member</Badge> : null}
                    {bots.length > 1 && req.feishuBotName ? (
                      <Badge tone="neutral">{req.feishuBotName}</Badge>
                    ) : null}
                    <Badge tone="accent">{req.targetBot}</Badge>
                    <Badge tone="neutral">
                      {req.chatType === 'p2p'
                        ? req.threadId
                          ? 'DM Thread'
                          : 'DM'
                        : req.repliedToOwnerDm
                          ? 'Group → DM'
                          : req.threadId
                            ? 'Group Thread'
                            : 'Group'}
                    </Badge>
                  </Row>
                  <RelativeTime at={req.createdAt} muted />
                </Row>
              </ListItem>
            ))}
          </List>
        )}
      </Stack>
    </Card>
  )
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('bridge.snapshot', (snap) => {
      set(loadingAtom, false)
      applySnapshot(snap)
    })
  )
  void refreshSnapshot()
}

export default function LarkBotPanel() {
  const loading = read(loadingAtom)
  const snap = read(snapshotAtom)
  const busy = read(busyActionAtom)
  const notice = read(noticeAtom)

  if (loading && !snap) {
    return (
      <Stack gap="md" align="center">
        <Spinner label="Loading Lark Bot Bridge status" />
        <Text muted size="sm">
          正在连接插件 Worker…
        </Text>
      </Stack>
    )
  }

  if (!snap) {
    return (
      <EmptyState
        icon="warning"
        title="无法获取桥接状态"
        description={notice?.text ?? '请稍后重试或重新加载插件。'}
      >
        <Button icon="refresh" onPress={() => void refreshSnapshot()}>
          重试
        </Button>
      </EmptyState>
    )
  }

  const bots = getBotList(snap)
  const bot = getSelectedBot(snap)
  const agg = aggregateStatus(bots)
  const showCreate = read(showCreateBotAtom)
  const confirmDelete = read(confirmDeleteBotIdAtom) === bot.id
  const currentTab = read(activeTabAtom)

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading level={2}>Lark Bot</Heading>
        <Badge tone={agg.tone}>{agg.label}</Badge>
      </Row>

      {notice ? (
        <Callout tone={notice.tone} icon={notice.tone === 'danger' ? 'error' : 'info'}>
          <Text size="sm">{notice.text}</Text>
        </Callout>
      ) : null}

      <Card title="飞书机器人实例" description={`共 ${bots.length} 个实例 · 当前编辑「${bot.name}」`}>
        <Stack gap="sm">
          <Select
            label="当前飞书机器人"
            labelHidden
            value={bot.id}
            disabled={busy !== null}
            options={bots.map((item) => ({
              value: item.id,
              label: `${statusDot(item)} ${item.name} → ${item.defaultTargetBot}`
            }))}
            onChange={(val) => handleSelectBot(val, snap)}
          />
          <Row gap="xs" wrap>
            <Button
              size="sm"
              variant="outline"
              icon="add"
              disabled={busy !== null}
              onPress={() => set(showCreateBotAtom, !showCreate)}
            >
              {showCreate ? '收起新建' : '+ 新增飞书 Bot'}
            </Button>
            {bots.length > 1 && !confirmDelete ? (
              <Button
                size="sm"
                variant="ghost"
                tone="danger"
                icon="delete"
                disabled={busy !== null}
                onPress={() => set(confirmDeleteBotIdAtom, bot.id)}
              >
                删除此 Bot
              </Button>
            ) : null}
          </Row>

          {confirmDelete ? (
            <Callout tone="danger" icon="warning" title={`确认删除「${bot.name}」？`}>
              <Stack gap="xs">
                <Text size="xs">将断开其飞书长连接并清除该实例在 secrets:own 中保存的全部密钥与 Webhook。</Text>
                <Row gap="xs">
                  <Button size="sm" tone="danger" disabled={busy !== null} onPress={() => void handleDeleteBot(bot.id)}>
                    确认删除
                  </Button>
                  <Button size="sm" variant="outline" onPress={() => set(confirmDeleteBotIdAtom, null)}>
                    取消
                  </Button>
                </Row>
              </Stack>
            </Callout>
          ) : null}

          {showCreate ? (
            <Stack gap="xs">
              <Separator />
              <Input
                label="新飞书 Bot 展示名"
                placeholder="例如：Susan 飞书助手"
                value={read(createBotNameAtom)}
                onChange={(val) => set(createBotNameAtom, val)}
              />
              <Input
                label="绑定的默认 Orca Bot"
                placeholder="例如：Susan"
                value={read(createBotTargetAtom)}
                onChange={(val) => set(createBotTargetAtom, val)}
              />
              <Select
                label="飞书域名（新建）"
                value={read(createBotDomainAtom)}
                options={[
                  { value: 'https://open.feishu.cn', label: 'Feishu (open.feishu.cn)' },
                  { value: 'https://open.larksuite.com', label: 'Lark (open.larksuite.com)' }
                ]}
                onChange={(val) => set(createBotDomainAtom, val)}
              />
              <Select
                label="Owner 认主策略（新建）"
                value={read(createBotOwnerModeAtom)}
                options={[
                  { value: 'isolated', label: '仅本 Bot 独立认主（默认）' },
                  { value: 'shared', label: '同租户共享 Owner（按 union_id）' }
                ]}
                onChange={(val) => {
                  if (isOwnerMode(val)) set(createBotOwnerModeAtom, val)
                }}
              />
              <Row gap="xs">
                <Button size="sm" variant="solid" disabled={busy !== null} onPress={() => void handleCreateBot()}>
                  创建实例
                </Button>
                <Button size="sm" variant="outline" onPress={() => set(showCreateBotAtom, false)}>
                  取消
                </Button>
              </Row>
            </Stack>
          ) : null}
        </Stack>
      </Card>

      <Tabs
        label="Lark Bot 导航"
        value={currentTab}
        onChange={(val) => {
          if (val === 'overview' || val === 'groups' || val === 'config' || val === 'activity') {
            set(activeTabAtom, val)
          }
        }}
      >
        <Tab value="overview" label="概览">
          {renderOverviewTab(bot, bots, snap, busy)}
        </Tab>
        <Tab value="groups" label={`豁免群(${bot.exemptGroups.length})`}>
          {renderGroupsTab(bot, busy)}
        </Tab>
        <Tab value="config" label="配置">
          {renderConfigTab(bot, snap, busy)}
        </Tab>
        <Tab value="activity" label={`请求(${snap.recentRequests.length})`}>
          {renderActivityTab(bot, bots, snap)}
        </Tab>
      </Tabs>
    </Stack>
  )
}
