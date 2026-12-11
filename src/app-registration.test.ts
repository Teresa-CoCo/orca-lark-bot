import { gunzipSync } from 'node:zlib'
import { assert, test } from 'orca/testing'
import { ALL_EXTENDED_SCOPE_LIST } from './setup-guide'
import { EXTENDED_API_TENANT_SCOPES } from './bot/mcp-tools'
import {
  AppRegistrationClient,
  AppRegistrationError,
  buildGroupMsgScopeUrl,
  buildMinimalAddons,
  buildPrefillUrl,
  GROUP_MSG_TENANT_SCOPE,
  MINIMAL_TENANT_SCOPES,
  type RegistrationStatus
} from './lark/app-registration'

const DEVICE_CODE = 'dev_code_SENSITIVE_9f8e7d'
const USER_CODE = 'WXYZ-1234'

type Scripted = { status?: number; body: unknown } | Error

interface Harness {
  client: AppRegistrationClient
  calls: Array<{ url: string; params: URLSearchParams }>
  sleeps: number[]
  statuses: RegistrationStatus[]
  logs: string[]
  clock: { now: number }
}

/** Mock registration endpoint: `begin` answers once, each `poll` takes the next scripted reply. */
function makeHarness(options: {
  begin?: Scripted
  polls: Scripted[]
  onSleep?: (index: number, signal: AbortSignal) => void
}): Harness {
  const clock = { now: 1_795_666_800_000 }
  const calls: Harness['calls'] = []
  const sleeps: number[] = []
  const logs: string[] = []
  const polls = [...options.polls]
  const begin: Scripted = options.begin ?? {
    body: {
      device_code: DEVICE_CODE,
      user_code: USER_CODE,
      verification_uri: 'https://open.feishu.cn/page/launcher',
      verification_uri_complete: `https://open.feishu.cn/page/launcher?user_code=${USER_CODE}`,
      expire_in: 600,
      interval: 5
    }
  }
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const params = new URLSearchParams(String(init?.body ?? ''))
    calls.push({ url: String(url), params })
    const next = params.get('action') === 'begin' ? begin : polls.shift()
    if (!next) throw new Error('unexpected registration request')
    if (next instanceof Error) throw next
    return new Response(JSON.stringify(next.body), {
      status: next.status ?? 200,
      headers: { 'Content-Type': 'application/json' }
    })
  }) as typeof fetch
  const client = new AppRegistrationClient({
    fetchImpl,
    now: () => clock.now,
    sleep: async (ms, signal) => {
      sleeps.push(ms)
      clock.now += ms
      options.onSleep?.(sleeps.length, signal)
    },
    log: (msg) => logs.push(msg)
  })
  return { client, calls, sleeps, statuses: [], logs, clock }
}

function decodeAddons(encoded: string): unknown {
  return JSON.parse(gunzipSync(Buffer.from(encoded, 'base64url')).toString('utf8'))
}

const pending = (): Scripted => ({ status: 400, body: { error: 'authorization_pending' } })
const success = (brand = 'feishu'): Scripted => ({
  body: {
    client_id: 'cli_created_app',
    client_secret: 'sec_created_SENSITIVE',
    user_info: { open_id: 'ou_creator_1', tenant_brand: brand }
  }
})

test('one-click registration: begin sends the PersonalAgent device flow and a least-privilege, create-only link', async () => {
  const h = makeHarness({ polls: [pending(), success()] })
  const reg = await h.client.begin({
    addons: buildMinimalAddons(),
    appName: '{user} 的 Orca Bot',
    createOnly: true,
    onStatus: (s) => h.statuses.push(s)
  })

  const beginCall = h.calls[0]
  assert.equal(beginCall.url, 'https://accounts.feishu.cn/oauth/v1/app/registration')
  assert.equal(beginCall.params.get('action'), 'begin')
  assert.equal(beginCall.params.get('archetype'), 'PersonalAgent')
  assert.equal(beginCall.params.get('auth_method'), 'client_secret')
  assert.ok(beginCall.params.get('request_user_info')?.includes('open_id'))

  const link = new URL(reg.verificationUrl)
  assert.equal(link.origin, 'https://open.feishu.cn')
  assert.equal(link.searchParams.get('user_code'), USER_CODE)
  assert.equal(link.searchParams.get('createOnly'), 'true')
  assert.equal(link.searchParams.get('name'), '{user} 的 Orca Bot')
  assert.equal(link.searchParams.get('tp'), 'sdk')
  assert.ok(!reg.verificationUrl.includes(DEVICE_CODE), 'device_code never appears in the link')
  // preset:false drops the default agent template; only the bridge's scopes + receive event remain.
  assert.deepEqual(decodeAddons(link.searchParams.get('addons') ?? ''), {
    preset: false,
    scopes: { tenant: [...MINIMAL_TENANT_SCOPES], user: [] },
    events: { items: { tenant: ['im.message.receive_v1'], user: [] } }
  })
  assert.equal(reg.expiresAt, h.clock.now + 600_000)

  const result = await reg.waitForResult()
  assert.deepEqual(result, {
    appId: 'cli_created_app',
    appSecret: 'sec_created_SENSITIVE',
    openId: 'ou_creator_1',
    brand: 'feishu'
  })
  assert.deepEqual(h.sleeps, [5000, 5000])
  assert.equal(h.calls.length, 3)
  for (const call of h.calls.slice(1)) {
    assert.equal(call.params.get('action'), 'poll')
    assert.equal(call.params.get('device_code'), DEVICE_CODE)
  }
  assert.deepEqual(h.statuses, [{ status: 'polling' }])
  assert.equal(h.logs.join('\n').includes(DEVICE_CODE), false)
})

test('one-click registration: slow_down widens the poll interval by 5s each time', async () => {
  const h = makeHarness({
    polls: [{ status: 400, body: { error: 'slow_down' } }, { status: 400, body: { error: 'slow_down' } }, pending(), success()]
  })
  const reg = await h.client.begin({ onStatus: (s) => h.statuses.push(s) })
  const result = await reg.waitForResult()
  assert.equal(result.appId, 'cli_created_app')
  assert.deepEqual(h.sleeps, [5000, 10000, 15000, 15000])
  assert.deepEqual(h.statuses.slice(0, 2), [
    { status: 'slow_down', intervalMs: 10000 },
    { status: 'slow_down', intervalMs: 15000 }
  ])
})

test('one-click registration: expiry (server expired_token or local deadline) and denial reject with typed codes', async () => {
  const expiredByServer = makeHarness({ polls: [pending(), { status: 400, body: { error: 'expired_token' } }] })
  await assert.rejects((await expiredByServer.client.begin()).waitForResult(), (err: unknown) => {
    return err instanceof AppRegistrationError && err.code === 'expired'
  })

  // Local deadline: a 60s link polled every 30s expires without another request.
  const expiredByClock = makeHarness({
    begin: { body: { device_code: DEVICE_CODE, user_code: USER_CODE, expire_in: 60, interval: 30 } },
    polls: [pending()]
  })
  const reg = await expiredByClock.client.begin()
  // No verification_uri_complete: the link is built from user_code on the Feishu open domain.
  assert.ok(reg.verificationUrl.startsWith(`https://open.feishu.cn/page/launcher?user_code=${USER_CODE}`))
  await assert.rejects(reg.waitForResult(), (err: unknown) => err instanceof AppRegistrationError && err.code === 'expired')
  assert.equal(expiredByClock.calls.length, 2, 'begin + one poll, then the local deadline wins')

  const denied = makeHarness({
    polls: [pending(), { status: 400, body: { error: 'access_denied', error_description: `user denied ${DEVICE_CODE}` } }]
  })
  await assert.rejects((await denied.client.begin()).waitForResult(), (err: unknown) => {
    return (
      err instanceof AppRegistrationError &&
      err.code === 'access_denied' &&
      !err.message.includes(DEVICE_CODE) &&
      err.message.includes('[redacted]')
    )
  })
})

test('one-click registration: cancelling aborts polling and a pre-aborted begin never calls the endpoint', async () => {
  const ctrl = new AbortController()
  const h = makeHarness({
    polls: [pending(), pending(), success()],
    onSleep: (index) => {
      if (index === 2) ctrl.abort()
    }
  })
  const reg = await h.client.begin({ signal: ctrl.signal })
  await assert.rejects(reg.waitForResult(), (err: unknown) => err instanceof AppRegistrationError && err.code === 'cancelled')
  assert.equal(h.calls.length, 2, 'no poll after cancellation')

  const aborted = new AbortController()
  aborted.abort()
  const h2 = makeHarness({ polls: [] })
  await assert.rejects(h2.client.begin({ signal: aborted.signal }), (err: unknown) => {
    return err instanceof AppRegistrationError && err.code === 'cancelled'
  })
  assert.equal(h2.calls.length, 0)
})

test('one-click registration: a Lark tenant switches polling to accounts.larksuite.com once and reports brand lark', async () => {
  const h = makeHarness({
    polls: [{ status: 400, body: { error: 'authorization_pending', user_info: { tenant_brand: 'lark' } } }, success('lark')]
  })
  const reg = await h.client.begin({ onStatus: (s) => h.statuses.push(s) })
  const result = await reg.waitForResult()
  assert.equal(result.brand, 'lark')
  assert.equal(h.calls[1].url, 'https://accounts.feishu.cn/oauth/v1/app/registration')
  assert.equal(h.calls[2].url, 'https://accounts.larksuite.com/oauth/v1/app/registration')
  assert.deepEqual(h.sleeps, [5000], 'the switched domain is polled immediately')
  assert.deepEqual(h.statuses, [{ status: 'domain_switched', brand: 'lark' }])
})

test('one-click registration: transient network errors are retried, but three in a row fail with a redacted network error', async () => {
  const recovering = makeHarness({ polls: [new Error('ECONNRESET'), pending(), success()] })
  const ok = await (await recovering.client.begin()).waitForResult()
  assert.equal(ok.appId, 'cli_created_app')

  const failing = makeHarness({
    polls: [new Error(`socket hang up ${DEVICE_CODE}`), new Error('ECONNRESET'), new Error('ETIMEDOUT')]
  })
  await assert.rejects((await failing.client.begin()).waitForResult(), (err: unknown) => {
    return err instanceof AppRegistrationError && err.code === 'network' && !err.message.includes(DEVICE_CODE)
  })
  assert.equal(failing.logs.join('\n').includes(DEVICE_CODE), false)

  const badBegin = makeHarness({ begin: { status: 400, body: { error: 'invalid_request', error_description: 'bad archetype' } }, polls: [] })
  await assert.rejects(badBegin.client.begin(), (err: unknown) => {
    return err instanceof AppRegistrationError && err.code === 'server_error' && err.message.includes('bad archetype')
  })
})

test('prefill link targets the created app and carries only the scope/event sections', () => {
  const url = new URL(buildPrefillUrl('https://open.larksuite.com', 'cli_created_app'))
  assert.equal(url.origin, 'https://open.larksuite.com')
  assert.equal(url.pathname, '/page/launcher')
  assert.equal(url.searchParams.get('clientID'), 'cli_created_app')
  assert.deepEqual(decodeAddons(url.searchParams.get('addons') ?? ''), {
    scopes: { tenant: [...MINIMAL_TENANT_SCOPES], user: [] },
    events: { items: { tenant: ['im.message.receive_v1'], user: [] } }
  })
})

test('MINIMAL_TENANT_SCOPES stays 5 items, buildGroupMsgScopeUrl carries im:message.group_msg, and extendedScopesUrl merges all 11 scopes', () => {
  assert.equal(MINIMAL_TENANT_SCOPES.length, 5)
  assert.equal(MINIMAL_TENANT_SCOPES.includes(GROUP_MSG_TENANT_SCOPE), false)

  const groupMsgUrl = new URL(buildGroupMsgScopeUrl('https://open.feishu.cn', 'cli_app_grp'))
  assert.equal(groupMsgUrl.pathname, '/page/launcher')
  assert.equal(groupMsgUrl.searchParams.get('clientID'), 'cli_app_grp')
  assert.deepEqual(decodeAddons(groupMsgUrl.searchParams.get('addons') ?? ''), {
    scopes: { tenant: [GROUP_MSG_TENANT_SCOPE], user: [] }
  })

  const allExtended = [...EXTENDED_API_TENANT_SCOPES, GROUP_MSG_TENANT_SCOPE]
  assert.equal(allExtended.length, 11)
  assert.deepEqual(ALL_EXTENDED_SCOPE_LIST, allExtended)
  assert.ok(allExtended.includes('im:message:readonly'))
  assert.ok(allExtended.includes('im:resource'))
  assert.ok(allExtended.includes('contact:contact.base:readonly'))
  assert.ok(allExtended.includes('contact:department.base:readonly'))
  assert.ok(allExtended.includes('im:message.group_msg'))

  const extUrl = new URL(
    buildPrefillUrl('https://open.feishu.cn', 'cli_app_grp', {
      scopes: { tenant: allExtended, user: [] }
    })
  )
  assert.deepEqual(decodeAddons(extUrl.searchParams.get('addons') ?? ''), {
    scopes: { tenant: allExtended, user: [] }
  })
})
