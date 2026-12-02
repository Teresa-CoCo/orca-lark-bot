import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import type { BotDispatchPayload, BotDispatcher } from './bot/webhook-dispatcher'
import type { AppRegistrationClientOptions } from './lark/app-registration'
import type { LarkIncomingMessage } from './lark/types'
import { MockLarkTransport } from './mock-transport'
import { currentModuleUrl, pluginDirFromModuleUrl, resolvePluginDir } from './plugin-dir'
import { STORAGE_KEYS } from './store'
import * as main from './worker'
import { getActiveBridgeController, SECRET_APP_SECRET, setWorkerTestOverrides } from './worker'
import { maskFeishuId } from './types'

const DEVICE_CODE = 'dev_code_SENSITIVE_4a5b6c'
const USER_CODE = 'QRST-5678'
const NEW_SECRET = 'sec_created_SENSITIVE_777'
const NOW = 1_795_666_800_000

const TEST_PLUGIN_DIR = {
  pluginDir: '/Users/dev/Library/Application Support/Orca/plugins/lark-bot-bridge',
  mcpBridgePath: '/Users/dev/Library/Application Support/Orca/plugins/lark-bot-bridge/scripts/mcp-bridge.mjs',
  pluginDirSource: 'module' as const
}

type PollReply = { status?: number; body: unknown }

/**
 * Mock accounts endpoint. `gate: true` makes every poll wait (until the flow is cancelled), so
 * tests can observe the "waiting" state; otherwise sleeps are instant.
 */
function mockRegistration(polls: PollReply[], options: { gate?: boolean } = {}): {
  client: AppRegistrationClientOptions
  calls: string[]
} {
  const queue = [...polls]
  const calls: string[] = []
  let clock = NOW
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const params = new URLSearchParams(String(init?.body ?? ''))
    calls.push(`${String(url)}#${params.get('action')}`)
    if (params.get('action') === 'begin') {
      return new Response(
        JSON.stringify({
          device_code: DEVICE_CODE,
          user_code: USER_CODE,
          verification_uri_complete: `https://open.feishu.cn/page/launcher?user_code=${USER_CODE}`,
          expire_in: 600,
          interval: 5
        }),
        { status: 200 }
      )
    }
    const next = queue.shift()
    if (!next) throw new Error('no scripted poll reply')
    return new Response(JSON.stringify(next.body), { status: next.status ?? 200 })
  }) as typeof fetch
  return {
    calls,
    client: {
      fetchImpl,
      now: () => clock,
      sleep: (ms, signal) =>
        options.gate
          ? new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
          : Promise.resolve().then(() => {
              clock += ms
            })
    }
  }
}

function created(openId: string | undefined, brand = 'feishu'): PollReply {
  return {
    body: {
      client_id: 'cli_created_app',
      client_secret: NEW_SECRET,
      user_info: openId ? { open_id: openId, tenant_brand: brand } : { tenant_brand: brand }
    }
  }
}

function dm(overrides: Partial<LarkIncomingMessage>): LarkIncomingMessage {
  return {
    messageId: `om_${Math.random().toString(36).slice(2)}`,
    chatId: 'oc_dm_creator',
    chatType: 'p2p',
    senderOpenId: 'ou_creator',
    senderType: 'user',
    senderName: 'Creator',
    messageType: 'text',
    rawContent: JSON.stringify({ text: 'hello' }),
    text: 'hello',
    mentions: [],
    createTimeMs: NOW,
    ...overrides
  }
}

function setupOverrides(client: AppRegistrationClientOptions): {
  transports: Array<{ appId: string; domain: string; secret: string; transport: MockLarkTransport }>
  dispatched: BotDispatchPayload[]
} {
  const transports: Array<{ appId: string; domain: string; secret: string; transport: MockLarkTransport }> = []
  const dispatched: BotDispatchPayload[] = []
  const dispatcher: BotDispatcher = {
    async dispatch(payload) {
      dispatched.push(payload)
      return { accepted: true, statusCode: 200, attempts: 1 }
    }
  }
  setWorkerTestOverrides({
    createTransport: async (settings, appSecret) => {
      const transport = new MockLarkTransport({ botOpenId: 'ou_bot_created' })
      transports.push({ appId: settings.appId, domain: settings.domain, secret: appSecret, transport })
      return transport
    },
    createDispatcher: () => dispatcher,
    startCallbackServer: false,
    registrationClient: client,
    pluginDir: TEST_PLUGIN_DIR,
    now: () => NOW
  })
  return { transports, dispatched }
}

afterEach(async () => {
  await main.deactivate()
  setWorkerTestOverrides(null)
})

test('one-click creation writes App ID/domain to settings and the secret only to secrets, reconnects, and auto-pairs only the matching creator', async () => {
  const reg = mockRegistration([{ status: 400, body: { error: 'authorization_pending' } }, created('ou_creator')])
  const { transports, dispatched } = setupOverrides(reg.client)
  const host = mockHost({
    settings: {
      appId: '',
      domain: 'https://open.feishu.cn',
      targetBot: 'MyBot',
      webhookUrl: 'https://hooks.orca.test/webhook/mybot',
      autoConnect: true
    }
  })
  const worker = await mountWorker(main, { host })
  const ctrl = getActiveBridgeController()
  assert.ok(ctrl)

  const started = await worker.request('bridge.startAppRegistration', {})
  assert.equal(started.state, 'waiting')
  assert.ok(started.verificationUrl?.startsWith(`https://open.feishu.cn/page/launcher?user_code=${USER_CODE}`))
  assert.ok(started.expiresAt && started.expiresAt > NOW)

  await ctrl.waitForRegistration()
  await ctrl.waitForReconnect()

  // Same persistence as the manual save: settings for App ID/domain, secrets:own for the secret.
  const data = host.data()
  assert.equal(data.settings.appId, 'cli_created_app')
  assert.equal(data.settings.domain, 'https://open.feishu.cn')
  assert.equal(data.secrets[SECRET_APP_SECRET], NEW_SECRET)
  assert.equal(JSON.stringify(data.settings).includes(NEW_SECRET), false)
  assert.equal(JSON.stringify(data.storage).includes(NEW_SECRET), false)

  // Exactly one reconnect, with the matching App ID / Secret pair.
  assert.equal(transports.length, 1)
  assert.equal(transports[0].appId, 'cli_created_app')
  assert.equal(transports[0].secret, NEW_SECRET)

  const snap = await worker.request('bridge.getSnapshot')
  assert.equal(snap.connection.state, 'connected')
  assert.equal(snap.registration.state, 'succeeded')
  assert.equal(snap.registration.appId, 'cli_created_app')
  assert.equal(snap.registration.ownerPrebound, true)
  assert.ok(snap.registration.followUpUrl?.includes('clientID=cli_created_app'))
  assert.equal(snap.registration.verificationUrl, undefined)
  // Pre-bound is NOT paired.
  assert.equal(snap.ownerPairing.ownerOpenId, undefined)
  assert.equal(snap.ownerPairing.expectedOwnerOpenId, maskFeishuId('ou_creator'))

  // Nothing sensitive in pushed snapshots or logs.
  const everything = JSON.stringify({ posts: worker.posts, logs: worker.logs, snap })
  for (const sensitive of [NEW_SECRET, DEVICE_CODE]) {
    assert.equal(everything.includes(sensitive), false, `${sensitive} leaked`)
  }
  assert.equal(worker.logs.join('\n').includes(USER_CODE), false, 'user_code only lives in the link')

  const transport = transports[0].transport
  // A different account DMs first: stays unpaired, gets the /pair instructions, Bot not woken.
  await transport.simulateIncoming(dm({ messageId: 'om_stranger_1', chatId: 'oc_dm_stranger', senderOpenId: 'ou_stranger' }))
  let owner = (await worker.request('bridge.getSnapshot')).ownerPairing
  assert.equal(owner.ownerOpenId, undefined)
  assert.equal(owner.expectedOwnerOpenId, maskFeishuId('ou_creator'))
  assert.equal(owner.expectedOwnerMismatchAt, NOW)
  assert.match(transport.textReplies.at(-1)?.text ?? '', /\/pair/)
  assert.equal(dispatched.length, 0)

  // The creator's first DM completes pairing (without waking the Bot).
  await transport.simulateIncoming(dm({ messageId: 'om_creator_1', text: '你好' }))
  owner = (await worker.request('bridge.getSnapshot')).ownerPairing
  assert.equal(owner.ownerOpenId, maskFeishuId('ou_creator'))
  assert.equal(owner.ownerDmChatId, maskFeishuId('oc_dm_creator'))
  assert.equal(owner.expectedOwnerOpenId, undefined)
  assert.match(transport.textReplies.at(-1)?.text ?? '', /自动完成 Owner 认主/)
  assert.equal(dispatched.length, 0)

  // From now on the creator is the Owner; the stranger is still refused.
  await transport.simulateIncoming(dm({ messageId: 'om_creator_2', text: '帮我看下构建' }))
  assert.equal(dispatched.length, 1)
  assert.equal(dispatched[0].text, '帮我看下构建')
  await transport.simulateIncoming(dm({ messageId: 'om_stranger_2', chatId: 'oc_dm_stranger', senderOpenId: 'ou_stranger' }))
  assert.equal(dispatched.length, 1)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('a pre-bound open_id that never matches leaves the bot unpaired until a /pair code is used', async () => {
  const reg = mockRegistration([created('ou_creator_other_namespace')])
  const { transports, dispatched } = setupOverrides(reg.client)
  const host = mockHost({ settings: { appId: '', targetBot: 'MyBot', webhookUrl: 'https://hooks.orca.test/w', autoConnect: true } })
  const worker = await mountWorker(main, { host })
  const ctrl = getActiveBridgeController()
  assert.ok(ctrl)

  await worker.request('bridge.startAppRegistration', {})
  await ctrl.waitForRegistration()
  await ctrl.waitForReconnect()
  const transport = transports[0].transport

  await transport.simulateIncoming(dm({ messageId: 'om_a', senderOpenId: 'ou_creator' }))
  assert.equal((await worker.request('bridge.getSnapshot')).ownerPairing.ownerOpenId, undefined)
  assert.equal(dispatched.length, 0)

  const { code } = await worker.request('bridge.generatePairingCode')
  await transport.simulateIncoming(dm({ messageId: 'om_b', senderOpenId: 'ou_creator', text: `/pair ${code}` }))
  const owner = (await worker.request('bridge.getSnapshot')).ownerPairing
  assert.equal(owner.ownerOpenId, maskFeishuId('ou_creator'))
  assert.equal(owner.expectedOwnerOpenId, undefined)
  assert.equal(owner.expectedOwnerMismatchAt, undefined)
  await worker.deactivate()
})

test('replacing configured credentials needs explicit consent, then resets the old Owner and reconnects with the new app', async () => {
  const reg = mockRegistration([created('ou_creator')])
  const { transports } = setupOverrides(reg.client)
  const host = mockHost({
    settings: { appId: 'cli_old_app', domain: 'https://open.feishu.cn', targetBot: 'MyBot', webhookUrl: '', autoConnect: true },
    secrets: { [SECRET_APP_SECRET]: 'sec_old' },
    storage: {
      [STORAGE_KEYS.owner]: { ownerOpenId: 'ou_old_owner', ownerDmChatId: 'oc_old_dm', pairedAt: NOW - 1000 }
    }
  })
  const worker = await mountWorker(main, { host })
  const ctrl = getActiveBridgeController()
  assert.ok(ctrl)
  assert.equal(transports.length, 1, 'connected with the old app on start')

  await assert.rejects(worker.request('bridge.startAppRegistration', {}), /替换/)
  assert.equal(reg.calls.length, 0, 'refused before contacting Feishu')

  const started = await worker.request('bridge.startAppRegistration', { replaceExisting: true })
  assert.equal(started.state, 'waiting')
  await ctrl.waitForRegistration()
  await ctrl.waitForReconnect()

  assert.equal(transports.length, 2)
  assert.equal(transports[1].appId, 'cli_created_app')
  assert.equal(transports[1].secret, NEW_SECRET)
  const owner = (await worker.request('bridge.getSnapshot')).ownerPairing
  assert.equal(owner.ownerOpenId, undefined, 'the old app Owner cannot carry over to a new app')
  assert.equal(owner.expectedOwnerOpenId, maskFeishuId('ou_creator'))
  assert.equal(owner.expectedOwnerAppId, 'cli_created_app')
  await worker.deactivate()
})

test('a Lark tenant result stores the Lark Open API domain and reconnects there', async () => {
  const reg = mockRegistration([
    { status: 400, body: { error: 'authorization_pending', user_info: { tenant_brand: 'lark' } } },
    created('ou_creator', 'lark')
  ])
  const { transports } = setupOverrides(reg.client)
  const host = mockHost({ settings: { appId: '', targetBot: 'MyBot', webhookUrl: '', autoConnect: true } })
  const worker = await mountWorker(main, { host })
  const ctrl = getActiveBridgeController()
  assert.ok(ctrl)
  await worker.request('bridge.startAppRegistration', {})
  await ctrl.waitForRegistration()
  await ctrl.waitForReconnect()

  assert.ok(reg.calls.some((c) => c.startsWith('https://accounts.larksuite.com/')))
  assert.equal(host.data().settings.domain, 'https://open.larksuite.com')
  assert.equal(transports[0].domain, 'https://open.larksuite.com')
  const snap = await worker.request('bridge.getSnapshot')
  assert.equal(snap.registration.brand, 'lark')
  assert.ok(snap.registration.followUpUrl?.startsWith('https://open.larksuite.com/page/launcher?'))
  await worker.deactivate()
})

test('denied, expired and cancelled creations leave settings and secrets untouched', async () => {
  for (const [error, code] of [
    ['access_denied', 'access_denied'],
    ['expired_token', 'expired']
  ] as const) {
    const reg = mockRegistration([{ status: 400, body: { error } }])
    const { transports } = setupOverrides(reg.client)
    const host = mockHost({ settings: { appId: '', targetBot: 'MyBot', webhookUrl: '', autoConnect: true } })
    const worker = await mountWorker(main, { host })
    const ctrl = getActiveBridgeController()
    assert.ok(ctrl)
    await worker.request('bridge.startAppRegistration', {})
    await ctrl.waitForRegistration()
    const snap = await worker.request('bridge.getSnapshot')
    assert.equal(snap.registration.state, 'failed')
    assert.equal(snap.registration.errorCode, code)
    assert.equal(host.data().settings.appId, '')
    assert.deepEqual(host.data().secrets, {})
    assert.equal(transports.length, 0)
    await worker.deactivate()
    setWorkerTestOverrides(null)
  }

  // Cancel while waiting: the poll loop stops and nothing is written.
  const reg = mockRegistration([], { gate: true })
  setupOverrides(reg.client)
  const host = mockHost({ settings: { appId: '', targetBot: 'MyBot', webhookUrl: '', autoConnect: true } })
  const worker = await mountWorker(main, { host })
  const ctrl = getActiveBridgeController()
  assert.ok(ctrl)
  const waiting = await worker.request('bridge.startAppRegistration', {})
  assert.equal(waiting.state, 'waiting')
  // A second start while waiting returns the same link instead of a new flow.
  const again = await worker.request('bridge.startAppRegistration', {})
  assert.equal(again.verificationUrl, waiting.verificationUrl)
  assert.equal(reg.calls.filter((c) => c.endsWith('#begin')).length, 1)

  const cancelled = await worker.request('bridge.cancelAppRegistration')
  assert.equal(cancelled.state, 'cancelled')
  await ctrl.waitForRegistration()
  assert.equal((await worker.request('bridge.getSnapshot')).registration.state, 'cancelled')
  assert.equal(host.data().settings.appId, '')
  assert.deepEqual(host.data().secrets, {})
  assert.equal(reg.calls.some((c) => c.endsWith('#poll')), false)
  await worker.deactivate()
})

test('setup wizard facts: verified plugin folder from the module URL and MCP bridge liveness via authenticated hello', async () => {
  // Detection under the same TS module loader Orca uses for workers.
  const detected = await resolvePluginDir({ moduleUrl: currentModuleUrl(), cwd: '/nonexistent-dir' })
  assert.equal(detected.pluginDirSource, 'module')
  assert.ok(detected.pluginDir)
  assert.equal(detected.mcpBridgePath, join(detected.pluginDir!, 'scripts', 'mcp-bridge.mjs'))
  assert.equal(pluginDirFromModuleUrl(currentModuleUrl()), detected.pluginDir)
  // A non-file URL falls back to cwd, and an unrelated folder is never accepted.
  const viaCwd = await resolvePluginDir({ moduleUrl: 'data:text/javascript,0', cwd: detected.pluginDir! })
  assert.equal(viaCwd.pluginDirSource, 'cwd')
  const none = await resolvePluginDir({ moduleUrl: 'data:text/javascript,0', cwd: tmpdir() })
  assert.deepEqual(none, { pluginDir: null, mcpBridgePath: null, pluginDirSource: 'unresolved' })

  const runtimeFilePath = join(tmpdir(), `orca-lark-oneclick-test-${process.pid}-${Date.now()}.json`)
  setWorkerTestOverrides({
    startCallbackServer: true,
    runtimeFilePath,
    pluginDir: TEST_PLUGIN_DIR,
    now: () => NOW
  })
  const host = mockHost({ settings: { appId: '', targetBot: 'MyBot', webhookUrl: '', autoConnect: false } })
  const worker = await mountWorker(main, { host })
  const ctrl = getActiveBridgeController()
  assert.ok(ctrl)
  const server = ctrl.getCallbackServer()
  assert.ok(server)

  let snap = await worker.request('bridge.getSnapshot')
  assert.equal(snap.setup.pluginDir, TEST_PLUGIN_DIR.pluginDir)
  assert.equal(snap.setup.mcpLastSeenAt, undefined)

  const unauthorized = await fetch(`${server.getCallbackUrl()}/callback/hello`, {
    method: 'POST',
    headers: { Authorization: 'Bearer wrong', 'Content-Type': 'application/json' },
    body: '{}'
  })
  assert.equal(unauthorized.status, 401)
  assert.equal((await worker.request('bridge.getSnapshot')).setup.mcpLastSeenAt, undefined)

  const hello = await fetch(`${server.getCallbackUrl()}/callback/hello`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${server.getToken()}`, 'Content-Type': 'application/json' },
    body: '{}'
  })
  assert.equal(hello.status, 200)
  snap = await worker.request('bridge.getSnapshot')
  assert.equal(snap.setup.mcpLastSeenAt, NOW)
  assert.deepEqual(host.data().storage[STORAGE_KEYS.setup], { mcpLastSeenAt: NOW })
  await worker.deactivate()
})
