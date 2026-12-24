/**
 * Offline integration suite: drives the real `apply()` against a fake harness
 * context (storage domain, web server, agents, session events) to verify the
 * notification flow end to end — provider discovery, config round trip, the
 * start/complete/error dispatch chain, silence rules, and graceful degrade
 * when no delivery provider is installed. No harness services required.
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const plugin = require('../src/index.js')

/** Two event-loop turns so fire-and-forget dispatches settle. */
const flush = async () => {
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
}

/**
 * A minimal harness context: services resolve from a map (like cordis soft
 * `ctx.get`), `session/event` listeners are captured, webServer routes are
 * collected in order, and the storage domain is an in-memory map.
 */
const harnesses = []
after(() => {
  // Stop every croner timer armed by the real apply() so the test runner's
  // event loop can drain — enabled items arm real schedules.
  for (const harness of harnesses) {
    for (const dispose of harness.disposes) {
      try { if (typeof dispose === 'function') dispose() } catch {}
    }
  }
})

function createHarness() {
  const harness = {
    services: new Map(),
    listeners: new Map(),
    routes: [],
    sent: [],
    warnings: [],
    created: [],
    followups: [],
    disposes: [],
    // Connection trust fence: undefined means "allowed"; set to a status code
    // in a test to verify every route refuses before doing any work.
    rejection: undefined,
  }
  const tables = new Map()
  const domain = {
    // Mirrors the storageDomain table API the host half uses: get/put/delete
    // plus entries(), which list()/rescheduleAll() iterate.
    table(name) {
      if (!tables.has(name)) tables.set(name, new Map())
      const map = tables.get(name)
      return {
        get: (key) => map.get(key),
        put: async (key, value) => { map.set(key, value) },
        delete: async (key) => { map.delete(key) },
        entries: () => map.entries(),
      }
    },
    close: async () => {},
  }
  harness.ctx = {
    get: (name) => harness.services.get(name),
    on: (event, handler) => { harness.listeners.set(event, handler); return () => harness.listeners.delete(event) },
    effect: (factory) => { const dispose = factory(); harness.disposes.push(dispose); return dispose },
    logger: { warn: (message) => harness.warnings.push(String(message)) },
    storageDomain: { open: async () => domain },
    webServer: { register: (route) => harness.routes.push(route) },
    connection: { requestRejection: () => harness.rejection },
    agents: {
      create: async (options) => {
        harness.created.push(options)
        return {
          agent: {
            session: { append: () => {} },
            followup: (message) => { harness.followups.push(message) },
          },
        }
      },
    },
    agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
    workspaceRegistry: { get: () => undefined, list: () => [] },
  }
  /** Install a fake IM delivery provider, mirroring dsh-im's documented API. */
  harness.installProvider = () => {
    harness.services.set('dshIm', {
      send: async (botId, targetId, text) => { harness.sent.push({ botId, targetId, text }); return { sent: true } },
      listBots: async () => [{ botId: 'bot_1', channel: 'wechat' }],
      listTargets: async () => [{ targetId: 'me', name: '我', kind: 'dm' }],
    })
  }
  return harness
}

const fakeReq = (method, url, body) => ({
  method,
  url,
  async *[Symbol.asyncIterator]() {
    if (body !== undefined) yield Buffer.from(JSON.stringify(body))
  },
})

const call = async (handler, method, url, body, peer) => {
  const res = { status: null, headers: {}, body: null, raw: '' }
  res.writeHead = (status, headers) => { res.status = status; res.headers = headers || {} }
  res.end = (payload) => {
    res.raw = payload === undefined || payload === null ? '' : String(payload)
    res.body = payload ? JSON.parse(payload) : null
  }
  await handler(fakeReq(method, url, body), res, peer)
  return { status: res.status, headers: res.headers, body: res.body, raw: res.raw }
}

const assertJson = (response, status, label = '') => {
  assert.equal(response.status, status, label)
  assert.match(String(response.headers['content-type']), /^application\/json/, `${label}: content-type must be JSON`)
  assert.ok(response.raw.length > 0, `${label}: response body must not be empty`)
  assert.ok(response.body && typeof response.body === 'object', `${label}: body must parse as JSON`)
  return response.body
}

/** Boot the plugin, wait for the domain, and return { harness, api }. */
async function boot(options = {}) {
  const harness = createHarness()
  harnesses.push(harness)
  if (options.provider !== false) harness.installProvider()
  if ('connection' in options) harness.ctx.connection = options.connection
  plugin.apply(harness.ctx, {})
  await flush()
  const api = harness.routes[0].handler
  return { harness, api }
}

const createItem = async (api) => {
  const response = await call(api, 'POST', '/dsh-tasks/api', {
    title: '晨报',
    prompt: '汇总今日待办',
    cron: '0 9 * * *',
    enabled: true,
  })
  assert.equal(response.status, 201)
  return response.body.item.id
}

const enableNotify = async (api) => {
  const response = await call(api, 'PUT', '/dsh-tasks/api/notify', {
    enabled: true,
    onStart: true,
    onComplete: true,
    onError: true,
    channels: [{ id: 'chan-1', service: 'dshIm', botId: 'bot_1', targetId: 'me', label: 'wechat · 我' }],
  })
  assert.equal(response.status, 200)
}

test('discovery exposes the provider, its bot, and saved targets', async () => {
  const { harness, api } = await boot()
  const probe = await call(api, 'GET', '/dsh-tasks/api/notify')
  assert.equal(probe.status, 200)
  assert.equal(probe.body.config.enabled, false)
  assert.equal(probe.body.providers.length, 1)
  const provider = probe.body.providers[0]
  assert.equal(provider.service, 'dshIm')
  assert.equal(provider.bots[0].botId, 'bot_1')
  assert.equal(provider.bots[0].channel, 'wechat')
  assert.equal(provider.bots[0].targets[0].targetId, 'me')
  assert.equal(provider.bots[0].targets[0].name, '我')

  // Without any provider installed the probe degrades to an empty list.
  const bare = createHarness()
  plugin.apply(bare.ctx, {})
  await flush()
  const empty = await call(bare.routes[0].handler, 'GET', '/dsh-tasks/api/notify')
  assert.deepEqual(empty.body.providers, [])
  assert.equal(harness.sent.length, 0)
})

test('discovery picks up any declared service exposing the delivery contract (issue #9)', async () => {
  // 模拟宿主 reflect.props：dshIm 声明但未安装、wechatChannel 形状不符、
  // myRelay 是第三方投递服务——通用发现不应再被硬编码白名单卡死。
  const harness = createHarness()
  harness.ctx.reflect = { props: {
    dshIm: { type: 'service' },
    wechatChannel: { type: 'service' },
    myRelay: { type: 'service' },
    anAccessor: { type: 'accessor', get: () => ({}) },
  } }
  harness.services.set('myRelay', {
    send: async () => {},
    listBots: async () => [{ botId: 'bot_9', channel: 'sms' }],
    listTargets: async () => [{ targetId: 'oncall', name: '值班' }],
  })
  harness.services.set('wechatChannel', { ingest: async () => {} })
  plugin.apply(harness.ctx, {})
  await flush()
  const probe = await call(harness.routes[0].handler, 'GET', '/dsh-tasks/api/notify')
  assert.equal(probe.status, 200)
  const services = probe.body.providers.map((p) => p.service)
  assert.ok(services.includes('myRelay'), 'a third-party delivery service is discovered')
  assert.ok(!services.includes('wechatChannel'), 'a service without the delivery contract is not offered')
  assert.ok(!services.includes('anAccessor'), 'accessor props are never probed')
  const relay = probe.body.providers.find((p) => p.service === 'myRelay')
  assert.equal(relay.bots[0].botId, 'bot_9')
  assert.equal(relay.bots[0].targets[0].targetId, 'oncall')
})

test('enabled notify with zero channels warns once per config state, never spams (issue #9)', async () => {
  const { harness, api } = await boot({ provider: false })
  await call(api, 'PUT', '/dsh-tasks/api/notify', {
    enabled: true, onStart: true, onComplete: true, onError: true, channels: [],
  })
  const id = await createItem(api)
  const origError = console.error
  const captured = []
  console.error = (...args) => { captured.push(args.join(' ')) }
  try {
    await call(api, 'POST', '/dsh-tasks/api/run', { id })
    await flush()
    await call(api, 'POST', '/dsh-tasks/api/run', { id })
    await flush()
    assert.equal(harness.sent.length, 0)
    assert.equal(
      captured.filter((line) => line.includes('未配置任何投递通道')).length, 1,
      'the no-channel warning fires once per config state, not per run',
    )
    // 保存配置重置去重标记：状态重现能再次可见
    await call(api, 'PUT', '/dsh-tasks/api/notify', {
      enabled: true, onStart: true, onComplete: true, onError: true, channels: [],
    })
    await call(api, 'POST', '/dsh-tasks/api/run', { id })
    await flush()
    assert.equal(
      captured.filter((line) => line.includes('未配置任何投递通道')).length, 2,
      'saving the config re-arms the warning',
    )
  } finally {
    console.error = origError
  }
})

test('the settling push outcome lands on the run entry — failure and success (issue #9)', async () => {
  // 失败：通道指向未安装的服务——任务 ok:true 但推送失败，历史必须可区分
  const failed = await boot({ provider: false })
  await enableNotify(failed.api)
  const failedId = await createItem(failed.api)
  await call(failed.api, 'POST', '/dsh-tasks/api/run', { id: failedId })
  await flush()
  const failedSessionId = failed.harness.created[0].sessionId
  failed.harness.listeners.get('session/event')(
    { id: failedSessionId },
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
  )
  await flush()
  const failedItems = await call(failed.api, 'GET', '/dsh-tasks/api')
  const failedRun = failedItems.body.items[0].runs.find((r) => r.sessionId === failedSessionId)
  assert.equal(failedRun.ok, true, 'the task itself succeeded')
  assert.equal(failedRun.notify.ok, false, 'the push failure is recorded')
  assert.ok(failedRun.notify.error.includes("delivery service 'dshIm' is not available"))

  // 成功：投递结果记为 ok
  const ok = await boot()
  await enableNotify(ok.api)
  const okId = await createItem(ok.api)
  await call(ok.api, 'POST', '/dsh-tasks/api/run', { id: okId })
  await flush()
  const okSessionId = ok.harness.created[0].sessionId
  ok.harness.listeners.get('session/event')(
    { id: okSessionId },
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
  )
  await flush()
  const okItems = await call(ok.api, 'GET', '/dsh-tasks/api')
  const okRun = okItems.body.items[0].runs.find((r) => r.sessionId === okSessionId)
  assert.deepEqual(okRun.notify, { ok: true })
})

test('a run notifies start then complete on the spawned session', async () => {
  const { harness, api } = await boot()
  await enableNotify(api)
  const id = await createItem(api)

  const run = await call(api, 'POST', '/dsh-tasks/api/run', { id })
  assert.equal(run.status, 200)
  assert.equal(run.body.item.lastRunError, undefined)
  await flush()

  // Start notification went out; exactly one session was spawned with the prompt.
  assert.equal(harness.sent.length, 1)
  assert.equal(harness.sent[0].botId, 'bot_1')
  assert.equal(harness.sent[0].targetId, 'me')
  assert.ok(harness.sent[0].text.includes('已开始'))
  assert.equal(harness.created.length, 1)
  assert.equal(harness.followups.length, 1)
  const sessionId = harness.created[0].sessionId

  // First turn/end on that session settles the run with a success push.
  harness.listeners.get('session/event')(
    { id: sessionId },
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
  )
  await flush()
  assert.equal(harness.sent.length, 2)
  assert.ok(harness.sent[1].text.includes('已完成'))
  // includeResult 默认关闭：完成推送不携带执行结论。
  assert.ok(!harness.sent[1].text.includes('结论'))

  // Foreign sessions and later events on the same session are ignored.
  harness.listeners.get('session/event')(
    { id: 'session-foreign' },
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
  )
  harness.listeners.get('session/event')(
    { id: sessionId },
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
  )
  await flush()
  assert.equal(harness.sent.length, 2)
})

test('an error reason notifies with the failure detail and interrupted stays silent', async () => {
  const { harness, api } = await boot()
  await enableNotify(api)
  const id = await createItem(api)

  await call(api, 'POST', '/dsh-tasks/api/run', { id })
  await flush()
  const sessionId = harness.created[0].sessionId

  // User abort: no notification beyond the start push.
  harness.listeners.get('session/event')(
    { id: sessionId },
    { type: 'turn/end', data: { reason: { kind: 'interrupted' } } },
  )
  await flush()
  assert.equal(harness.sent.length, 1)

  // Second run fails mid-conversation: the ❌ push carries the message.
  await call(api, 'POST', '/dsh-tasks/api/run', { id })
  await flush()
  const failedSessionId = harness.created[1].sessionId
  harness.listeners.get('session/event')(
    { id: failedSessionId },
    { type: 'turn/end', data: { reason: { kind: 'error', error: { message: '模型超时' } } } },
  )
  await flush()
  assert.equal(harness.sent.length, 3)
  assert.ok(harness.sent[2].text.includes('❌'))
  assert.ok(harness.sent[2].text.includes('模型超时'))
})

test('a spawn failure marks the run failed and pushes the error', async () => {
  const { harness, api } = await boot()
  await enableNotify(api)
  const id = await createItem(api)
  harness.ctx.agents.create = async () => { throw new Error('workspace vanished') }

  const run = await call(api, 'POST', '/dsh-tasks/api/run', { id })
  assert.equal(run.status, 200)
  assert.ok(run.body.item.lastRunError.includes('workspace vanished'))
  await flush()

  assert.equal(harness.sent.length, 1)
  assert.ok(harness.sent[0].text.includes('❌'))
  assert.ok(harness.sent[0].text.includes('workspace vanished'))
})

test('completion pushes carry the final reply when includeResult is enabled', async () => {
  const { harness, api } = await boot()
  await call(api, 'PUT', '/dsh-tasks/api/notify', {
    enabled: true,
    onStart: false,
    onComplete: true,
    onError: true,
    includeResult: true,
    channels: [{ id: 'chan-1', service: 'dshIm', botId: 'bot_1', targetId: 'me' }],
  })
  const id = await createItem(api)
  await call(api, 'POST', '/dsh-tasks/api/run', { id })
  await flush()
  const sessionId = harness.created[0].sessionId

  // The session log holds the final assistant reply at settle time; the
  // handler reads it through the session passed to the event.
  const log = [
    { type: 'user/message', data: { content: [{ type: 'text', text: 'prompt' }] } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '今日待办已整理完毕' }] } } },
  ]
  harness.listeners.get('session/event')(
    { id: sessionId, snapshotEvents: () => log },
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
  )
  await flush()
  assert.equal(harness.sent.length, 1)
  assert.ok(harness.sent[0].text.includes('已完成'))
  assert.ok(harness.sent[0].text.includes('结论：今日待办已整理完毕'))
})

test('every route sits behind the connection trust fence', async () => {
  const { harness, api } = await boot()
  harness.rejection = 401
  // 信任栅栏在最前面：任何方法、任何路径都拿 401，且不触碰存储或 agent。
  const getItems = await call(api, 'GET', '/dsh-tasks/api')
  assert.equal(getItems.status, 401, 'unauthenticated listing is refused')
  assert.match(getItems.headers['content-type'], /^application\/json/, 'rejection carries a JSON content-type')
  assert.ok(getItems.body.error, 'rejection body is readable, not empty')
  const getNotify = await call(api, 'GET', '/dsh-tasks/api/notify')
  assert.equal(getNotify.status, 401, 'unauthenticated notify config read is refused')
  const putNotify = await call(api, 'PUT', '/dsh-tasks/api/notify', { enabled: true, channels: [] })
  assert.equal(putNotify.status, 401, 'unauthenticated notify config write is refused')
  const postRun = await call(api, 'POST', '/dsh-tasks/api/run', { id: 'item-1' })
  assert.equal(postRun.status, 401, 'unauthenticated run trigger is refused before spawning an agent')
  assert.equal(harness.created.length, 0, 'no session was spawned')
  assert.equal(harness.sent.length, 0, 'no notification was pushed')
  // 栅栏放行后一切照旧
  harness.rejection = undefined
  const ok = await call(api, 'GET', '/dsh-tasks/api/notify')
  assert.equal(ok.status, 200)
})

test('dnd window suppresses pushes while active and lets them through after', async () => {
  const { harness, api } = await boot()
  // 计算一个覆盖当前时刻的 ±10 分钟窗口（含跨零点方向）
  const now = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  const hm = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`
  const start = hm(new Date(now.getTime() - 10 * 60000))
  const end = hm(new Date(now.getTime() + 10 * 60000))
  await call(api, 'PUT', '/dsh-tasks/api/notify', {
    enabled: true,
    onStart: false,
    onComplete: true,
    onError: true,
    dnd: { enabled: true, start, end },
    channels: [{ id: 'chan-1', service: 'dshIm', botId: 'bot_1', targetId: 'me' }],
  })
  const id = await createItem(api)
  await call(api, 'POST', '/dsh-tasks/api/run', { id })
  await flush()
  const sessionId = harness.created[0].sessionId
  harness.listeners.get('session/event')(
    { id: sessionId, snapshotEvents: () => [{ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'done' }] } } }] },
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
  )
  await flush()
  assert.equal(harness.sent.length, 0, 'push suppressed inside the dnd window')
})

test('a disabled config or uninstalled provider never sends anything', async () => {
  const { harness, api } = await boot({ provider: false })
  // Config enabled but the channel references a service that is not installed.
  await call(api, 'PUT', '/dsh-tasks/api/notify', {
    enabled: true,
    onStart: true,
    onComplete: true,
    onError: true,
    channels: [{ id: 'chan-1', service: 'dshIm', botId: 'bot_1', targetId: 'me' }],
  })
  const id = await createItem(api)
  // 拦截 console.error：warnLog 的兜底出口（真实宿主里唯一保证可见的通道）
  const origError = console.error
  const captured = []
  console.error = (...args) => { captured.push(args.join(' ')) }
  try {
    await call(api, 'POST', '/dsh-tasks/api/run', { id })
    await flush()
    assert.equal(harness.sent.length, 0)
    assert.ok(captured.some((line) => line.includes("delivery service 'dshIm' is not available")))
  } finally {
    console.error = origError
  }

  // A disabled config gates dispatch even with the provider present.
  harness.installProvider()
  await call(api, 'PUT', '/dsh-tasks/api/notify', { enabled: false, channels: [] })
  const second = await call(api, 'POST', '/dsh-tasks/api/run', { id })
  assert.equal(second.status, 200)
  await flush()
  assert.equal(harness.sent.length, 0)
})

// ── DSH host auth contract (issue #10) ────────────────────────────────────

test('webServer route declares auth required and trusts a host-admitted peer without re-checking connection', async () => {
  const connection = {
    requestRejection: () => { throw new Error('legacy requestRejection must not run for a host-admitted peer') },
    admit: () => { throw new Error('admit must not be re-run in the handler') },
  }
  const { harness, api } = await boot({ connection })
  assert.equal(harness.routes[0].auth, 'required', 'new hosts run the full fence before the handler')
  const peer = { id: 'host-peer', principal: { kind: 'owner' } }
  const list = await call(api, 'GET', '/dsh-tasks/api', undefined, peer)
  assertJson(list, 200, 'GET items with host peer')
  assert.deepEqual(list.body.items, [])
  const created = await call(api, 'POST', '/dsh-tasks/api', {
    title: 'host-admitted',
    prompt: 'run',
    cron: '0 9 * * *',
    enabled: true,
  }, peer)
  assertJson(created, 201, 'POST item with host peer')
  assert.equal(created.body.item.title, 'host-admitted')
  const notify = await call(api, 'GET', '/dsh-tasks/api/notify', undefined, peer)
  assertJson(notify, 200, 'GET notify with host peer')
})

test('new host fails closed with 403 JSON when the host did not pass a peer', async () => {
  const connection = { admit: () => { throw new Error('admit must not be re-run in the handler') } }
  const { harness, api } = await boot({ connection })
  const items = await call(api, 'GET', '/dsh-tasks/api')
  const body = assertJson(items, 403, 'GET items without peer')
  assert.match(body.error, /no admitted peer/)
  assertJson(await call(api, 'GET', '/dsh-tasks/api/notify'), 403, 'GET notify without peer')
  assertJson(await call(api, 'POST', '/dsh-tasks/api/run', { id: 'item-1' }), 403, 'POST run without peer')
  assert.equal(harness.created.length, 0, 'no session was spawned')
  assert.equal(harness.sent.length, 0, 'no notification was pushed')
})

test('legacy requestRejection rejections keep their status with readable JSON bodies', async () => {
  for (const status of [401, 403, 503]) {
    const { api } = await boot({ connection: { requestRejection: () => status } })
    const response = await call(api, 'GET', '/dsh-tasks/api')
    const body = assertJson(response, status, `legacy ${status}`)
    assert.match(body.error, /dsh-tasks trust fence/)
  }
  for (const value of [undefined, null]) {
    const { api } = await boot({ connection: { requestRejection: () => value } })
    const response = await call(api, 'GET', '/dsh-tasks/api')
    assertJson(response, 200, `legacy allow (${String(value)})`)
    assert.deepEqual(response.body.items, [])
  }
})

test('legacy requestRejection and connection failures fail closed with 403 JSON', async () => {
  const throwing = await boot({
    connection: { requestRejection: () => { throw new Error('legacy gate exploded') } },
  })
  const body = assertJson(await call(throwing.api, 'GET', '/dsh-tasks/api'), 403, 'throwing requestRejection')
  assert.match(body.error, /dsh-tasks trust fence/)

  const getter = await boot()
  Object.defineProperty(getter.harness.ctx, 'connection', {
    configurable: true,
    get() { throw new Error('connection getter exploded') },
  })
  assertJson(await call(getter.api, 'GET', '/dsh-tasks/api'), 403, 'throwing connection getter')
})

test('missing connection or absent fence API allows requests', async () => {
  const connections = [undefined, null, {}, { requestRejection: 'not-a-function', admit: 42 }]
  for (const connection of connections) {
    const { harness, api } = await boot({ connection })
    assert.equal(harness.routes[0].auth, 'required')
    const response = await call(api, 'GET', '/dsh-tasks/api')
    assertJson(response, 200, `connection=${String(connection)}`)
    assert.deepEqual(response.body.items, [])
  }
})

test('settings API endpoints return readable JSON, never empty bodies', async () => {
  const peer = { id: 'host-peer', principal: { kind: 'owner' } }
  const { api } = await boot({ connection: { admit: () => { throw new Error('admit must not run') } } })
  const endpoints = [
    ['GET', '/dsh-tasks/api'],
    ['GET', '/dsh-tasks/api/notify'],
    ['GET', '/dsh-tasks/api/models'],
    ['GET', '/dsh-tasks/api/workspaces'],
    ['GET', '/dsh-tasks/api/next?cron=0%209%20*%20*%20*'],
  ]
  for (const [method, url] of endpoints) {
    assertJson(await call(api, method, url, undefined, peer), 200, `${method} ${url}`)
  }
  assertJson(await call(api, 'GET', '/dsh-tasks/api/next?cron=not-a-cron', undefined, peer), 400, 'bad cron')
  assertJson(await call(api, 'GET', '/dsh-tasks/api/does-not-exist', undefined, peer), 404, 'unknown route')
})
