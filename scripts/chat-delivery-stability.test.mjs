import { afterEach, beforeEach, expect, mock, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'

import { computed, ref } from 'vue'

// No real browser, BOSS requests, MQTT sockets, logs or persisted user data.
class FakeClient extends EventEmitter {
  connected = false
  disconnecting = false
  publications = []
  ended = 0

  constructor(options) {
    super()
    this.options = options
  }

  accept() {
    this.connected = true
    this.emit('connect')
  }

  end(_force, _options, callback) {
    this.ended++
    this.connected = false
    this.disconnecting = true
    this.emit('close')
    callback?.()
    return this
  }

  publish(topic, payload, options, callback) {
    this.publications.push({ topic, payload, options, callback })
    return this
  }
}

const clients = []
const credentialRequests = []
mock.module('mqtt', () => ({
  default: {
    connect: (_url, options) => {
      const client = new FakeClient(options)
      clients.push(client)
      return client
    },
  },
}))
mock.module('@/utils', () => ({
  getUuid: () => 'fake-uuid',
  delayWithJitter: async () => {},
  resolveDelayRange: (range, fallback) => range ?? fallback,
}))
mock.module('@/composables/usePipelineCache', () => ({ PipelineCacheManager: class {} }))
const duplicateStorage = new Map()
mock.module('@/message', () => ({
  counter: {
    async getImage() {
      return { success: false }
    },
    async storageGet(key, fallback) {
      return duplicateStorage.get(key) ?? fallback
    },
    async storageSet(key, value) {
      duplicateStorage.set(key, structuredClone(value))
    },
  },
}))
mock.module('@/utils/ai', () => ({ renderTemplate: (text) => text, parseGptJson: () => null }))
mock.module('../src/entrypoints/boss/requests.ts', () => ({
  sameCompanyKey: 'fake-company',
  sameHrKey: 'fake-hr',
}))

const { GeekChatClientManager } = await import('../src/entrypoints/boss/chat/index.ts')
const { useDeliveryWorkflow } = await import('../src/composables/useApplying/index.ts')
const { TaskRegistry } = await import('../src/composables/useApplying/handles.ts')

// Run the real page-context method without mounting Vue or starting the unlisted browser entrypoint.
const contextSource = readFileSync(
  new URL('../src/entrypoints/boss/index.ts', import.meta.url),
  'utf8',
)
const sendMethodStart = contextSource.indexOf('  async sendMessage(')
const sendMethodEnd = contextSource.indexOf('\n  /**', sendMethodStart)
const methodCode = new Bun.Transpiler({ loader: 'ts' }).transformSync(
  `class GreetingContext { ${contextSource.slice(sendMethodStart, sendMethodEnd)} }`,
)
const GreetingContext = new Function(
  'counter',
  'delayWithJitter',
  'resolveDelayRange',
  `${methodCode}; return GreetingContext`,
)(
  { getImage: async () => ({ success: false }) },
  async () => {},
  () => 0,
)

function greetingContext(send) {
  const context = new GreetingContext()
  context.conf = { formData: { autoDelivery: { value: true } } }
  let mid = 0
  context.getMessageStanza = () => ({ clientMid: ++mid })
  context.geek = {
    connect: async () => {},
    send,
    msgBuilder: { createTextMessage: (_stanza, body) => body, encode: (body) => body },
  }
  return context
}

const realGlobals = {
  fetch: globalThis.fetch,
  window: globalThis.window,
  logger: globalThis.logger,
  computed: globalThis.computed,
  setTimeout: globalThis.setTimeout,
  clearTimeout: globalThis.clearTimeout,
}
let timers
let nextTimer
const managers = []

function credential(id) {
  return { ok: true, json: async () => ({ code: 0, zpData: { wt2: 'fake-wt-' + id } }) }
}

beforeEach(() => {
  clients.length = 0
  credentialRequests.length = 0
  duplicateStorage.clear()
  timers = new Map()
  nextTimer = 0
  globalThis.setTimeout = (fn, ms, ...args) => {
    const id = ++nextTimer
    timers.set(id, { ms, run: () => fn(...args) })
    return id
  }
  globalThis.clearTimeout = (id) => timers.delete(id)
  globalThis.fetch = async (_url, { signal } = {}) => {
    credentialRequests.push(signal)
    return credential(credentialRequests.length)
  }
  globalThis.window = { _PAGE: { token: 'fake-token', uid: 17 } }
  globalThis.logger = { info() {}, warn() {}, error() {}, debug() {} }
  globalThis.computed = computed
})

afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.disconnect()
  Object.assign(globalThis, realGlobals)
})

function manager() {
  const chat = new GeekChatClientManager()
  managers.push(chat)
  return chat
}

async function until(predicate) {
  for (let i = 0; i < 30 && !predicate(); i++) await Promise.resolve()
  expect(predicate()).toBe(true)
}

async function runTimer(ms) {
  const entry = [...timers].find(([, timer]) => timer.ms === ms)
  expect(entry).toBeDefined()
  const [id, timer] = entry
  timers.delete(id)
  timer.run()
  await Promise.resolve()
}

async function open(chat) {
  const count = clients.length
  const connection = chat.connect()
  await until(() => clients.length === count + 1)
  clients.at(-1).accept()
  await connection
  return clients.at(-1)
}

function observe(promise) {
  const result = { state: 'pending' }
  promise.then(
    () => (result.state = 'resolved'),
    (error) => {
      result.state = 'rejected'
      result.error = error
    },
  )
  return result
}

function receipt(chat, client, clientMid, serverMid, type = 5, topic = 'chat') {
  const protocol = chat.msgBuilder.ChatProtocol
  const body = protocol
    .encode(
      protocol.fromObject({
        type,
        messageSync: [{ clientMid: String(clientMid), serverMid: String(serverMid) }],
      }),
    )
    .finish()
  client.emit('message', topic, body)
}

test('concurrent connections wait for CONNACK and fresh credentials are used after disconnect', async () => {
  const chat = manager()
  const first = chat.connect()
  const second = chat.connect()
  const result = observe(first)
  await until(() => clients.length > 0)
  expect(clients.length).toBe(1)
  expect(credentialRequests).toHaveLength(1)
  expect(result.state).toBe('pending')
  clients[0].accept()
  await Promise.all([first, second])
  const client = clients[0]
  expect(client.options.reconnectPeriod).toBe(0)
  expect(client.options.queueQoSZero).toBe(false)
  client.emit('error', new Error('expired credentials'))
  await runTimer(1000)
  await until(() => clients.length === 2)
  clients[1].accept()
  await chat.connect()
  expect(clients[1].options.password).toBe('fake-wt-2')
  expect(client.ended).toBe(1)
  expect(clients[1].publications).toHaveLength(0)
  client.emit('close')
  client.emit('error', new Error('stale event'))
  expect(timers.size).toBe(0)
  expect(clients[1].connected).toBe(true)
})

test('connection timeout closes the half-open socket and disconnect cancels the retry', async () => {
  const chat = manager()
  const connecting = chat.connect()
  const result = observe(connecting)
  await until(() => clients.length === 1)
  await runTimer(15000)
  await until(() => result.state === 'rejected')
  expect(clients[0].ended).toBe(1)
  await chat.disconnect()
  expect(timers.size).toBe(0)
  await expect(chat.connect()).rejects.toThrow()
  expect(credentialRequests).toHaveLength(1)
  clients[0].accept() // late CONNACK cannot resurrect the old manager
  expect(timers.size).toBe(0)
})

test('disconnect aborts pending credentials and a late HTTP response never opens a socket', async () => {
  let deliverResponse
  const chat = manager()
  globalThis.fetch = (_url, { signal } = {}) => {
    credentialRequests.push(signal)
    return new Promise((resolve) => (deliverResponse = resolve))
  }
  const connecting = chat.connect()
  const observed = observe(connecting)
  await until(() => credentialRequests.length === 1)
  await chat.disconnect()
  expect(credentialRequests[0].aborted).toBe(true)
  expect(timers.size).toBe(0)
  deliverResponse(credential(1))
  await until(() => observed.state === 'rejected')
  expect(clients).toHaveLength(0)
  expect(timers.size).toBe(0)
})

test('a hung credential request times out and may recover using a different credential', async () => {
  const chat = manager()
  const fetchFixture = globalThis.fetch
  globalThis.fetch = (_url, { signal } = {}) => {
    credentialRequests.push(signal)
    return new Promise(() => {})
  }
  const observed = observe(chat.connect())
  await runTimer(15000)
  await until(() => observed.state === 'rejected')
  expect(credentialRequests[0].aborted).toBe(true)
  expect(clients).toHaveLength(0)
  globalThis.fetch = fetchFixture
  await runTimer(1000)
  await until(() => clients.length === 1)
  clients[0].accept()
  await chat.connect()
  expect(clients[0].options.password).toBe('fake-wt-2')
})

test('credential refusal is retried without creating a socket with invalid credentials', async () => {
  const chat = manager()
  const fetchFixture = globalThis.fetch
  globalThis.fetch = async (_url, { signal } = {}) => {
    credentialRequests.push(signal)
    return { ok: true, json: async () => ({ code: 1, message: 'fake-sensitive-response' }) }
  }
  const observed = observe(chat.connect())
  await until(() => observed.state === 'rejected')
  expect(observed.error.message).not.toInclude('fake-sensitive-response')
  expect(clients).toHaveLength(0)
  globalThis.fetch = fetchFixture
  await runTimer(1000)
  await until(() => clients.length === 1)
  clients[0].accept()
  await chat.connect()
  expect(clients[0].options.password).toBe('fake-wt-2')
})

test('disconnect during handshake cancels the timeout and ignores the old socket', async () => {
  const chat = manager()
  const observed = observe(chat.connect())
  await until(() => clients.length === 1)
  await chat.disconnect()
  expect(timers.size).toBe(0)
  await until(() => observed.state === 'rejected')
  clients[0].accept()
  clients[0].emit('error', new Error('late error'))
  expect(clients[0].ended).toBe(1)
  expect(timers.size).toBe(0)
})

test('text and image only succeed on their own business ack, never on PUBACK', async () => {
  const chat = manager()
  const client = await open(chat)
  const builder = chat.msgBuilder
  const stanza = (clientMid) => ({ uid: 123, clientMid, encryptUid: 'fake-recipient' })
  const textMid = 1700000000001
  const imageMid = textMid + 1
  const text = builder.createTextMessage(stanza(textMid), { text: 'fixture' })
  const image = builder.createImageMessage(stanza(imageMid), {
    content: { iid: 0, url: 'fixture', width: 1, height: 1 },
  })
  const sendingText = chat.send(builder.encode(text), textMid)
  const resultText = observe(sendingText)
  const first = client.publications[0]
  expect(first.options).toEqual({ qos: 1, retain: false })
  first.callback()
  receipt(chat, client, imageMid, 20)
  receipt(chat, client, textMid, 0)
  receipt(chat, client, textMid, -1)
  receipt(chat, client, textMid, 20, 4)
  receipt(chat, client, textMid, 20, 5, 'unrelated')
  client.emit('message', 'chat', new Uint8Array([255]))
  await Promise.resolve()
  expect(resultText.state).toBe('pending')
  receipt(chat, client, textMid, '9223372036854775807')
  await sendingText

  const sendingImage = chat.send(builder.encode(image), imageMid)
  const resultImage = observe(sendingImage)
  client.publications[1].callback()
  receipt(chat, client, textMid, 20)
  await Promise.resolve()
  expect(resultImage.state).toBe('pending')
  receipt(chat, client, imageMid, 21)
  await sendingImage
  expect(client.publications).toHaveLength(2)
  expect(client.listenerCount('message')).toBe(0)
})

for (const kind of [
  'timeout',
  'close',
  'offline',
  'error',
  'publish callback error',
  'publish throw',
  'explicit disconnect',
]) {
  test('pending send fails without retry: ' + kind, async () => {
    const chat = manager()
    const client = await open(chat)
    const mid = 1700000000001
    const payload = chat.msgBuilder.encode(
      chat.msgBuilder.createTextMessage(
        { uid: 123, clientMid: mid, encryptUid: 'fake' },
        { text: 'fixture' },
      ),
    )
    if (kind === 'publish throw') {
      client.publish = () => {
        throw new Error('fake transport failure')
      }
    }
    const sending = chat.send(payload, mid)
    const result = observe(sending)
    if (kind === 'timeout') {
      client.publications[0].callback()
      await runTimer(15000)
    } else if (kind === 'close' || kind === 'offline') {
      client.emit(kind)
    } else if (kind === 'error') {
      client.emit('error', new Error('fake transport failure'))
    } else if (kind === 'publish callback error') {
      client.publications[0].callback(new Error('fake transport failure'))
    } else if (kind === 'explicit disconnect') {
      await chat.disconnect()
    }
    await until(() => result.state === 'rejected')
    expect(client.listenerCount('message')).toBe(0)
    expect(client.ended).toBe(1)
    if (kind !== 'explicit disconnect') {
      await runTimer(1000)
      await until(() => clients.length === 2)
      clients[1].accept()
      await chat.connect()
      expect(clients[1].publications).toHaveLength(0)
    } else {
      expect(timers.size).toBe(0)
    }
  })
}

function task(id, fn, after = [], label) {
  return { id, label, task: () => fn, before: [], after, deps: [] }
}

async function fakeWorkflow(followup, afterHook, count = 2, deliveryFn, resumeImage) {
  const jobs = Array.from({ length: count }, (_, i) => ({
    key: 'fixture-' + i,
    jobName: 'fixture',
  }))
  const events = []
  const calls = []
  const dedup = new Set()
  const registry = new TaskRegistry()
  const helper = {
    uid: 'fake-user',
    jobList: ref(jobs),
    jobResultMaps: new Map(),
    jobMaps: new Map(),
    currentJob: ref(null),
    logs: { info() {} },
    conf: {
      formData: {
        batchPause: { enable: false },
        deliveryLimit: { value: 100 },
        sameCompanyFilter: { value: true },
        sameHrFilter: { value: true },
        customGreeting: { enable: true, value: 'fixture' },
        greetingVariable: { value: false },
        greetingFallback: { enable: false },
        autoDelivery: { value: true },
        resumeImage: { enable: Boolean(resumeImage) },
      },
    },
    statistics: {
      todayData: { success: 0, tasks: {} },
      async recordEvent(name, key) {
        if (events.some((event) => event[0] === name && event[1] === key)) return false
        events.push([name, key])
        if (name === 'publish_success') this.todayData.success++
        return true
      },
    },
    loadMoreJob: async () => false,
    notifications: [],
    notification(message) {
      this.notifications.push(message)
    },
    stop() {
      workflow.stop()
    },
    sendMessage(data) {
      return followup({ helper }, data)
    },
    sendResumeImage: resumeImage,
  }
  const workflow = await useDeliveryWorkflow(
    [
      task(
        '岗位投递',
        async (ctx, data) => {
          calls.push(data.jobData.key)
          if (deliveryFn) return deliveryFn(ctx, data)
          data.state.delivery = { jobPublished: true }
          return { delivered: true, status: 'success', msg: '投递成功' }
        },
        [
          async (ctx, data) => {
            expect(ctx.helper.jobResultMaps.get(data.jobData.key).status).toBe('success')
            await registry.recordSuccessfulDelivery(ctx, {
              brandId: 'brand-' + data.jobData.key,
              bossId: 'boss-' + data.jobData.key,
            })
            dedup.add(data.jobData.key)
            if (afterHook) await afterHook(ctx, data)
          },
        ],
      ),
      registry.customGreeting(),
    ],
    helper,
  )
  const raw = new Map(jobs.map((job) => [job.key, {}]))
  return { workflow, helper, events, calls, dedup, raw }
}

test('confirmed delivery persists before the after hook, and an unconfirmed greeting stops the batch without losing count or dedup', async () => {
  const { workflow, helper, events, calls, dedup, raw } = await fakeWorkflow(async () => {
    throw new Error('等待业务回执超时，请勿直接重复发送')
  })
  await workflow.executeAll(raw)
  expect(calls).toEqual(['fixture-0'])
  expect([...dedup]).toEqual(['fixture-0'])
  expect(duplicateStorage.get('fake-company')).toEqual({ 'fake-user': ['brand-fixture-0'] })
  expect(duplicateStorage.get('fake-hr')).toEqual({ 'fake-user': ['boss-fixture-0'] })
  expect(helper.statistics.todayData.success).toBe(1)
  expect(events.filter(([name]) => name === 'publish_success')).toHaveLength(1)
  expect(events.filter(([name]) => name === 'greeting_success')).toHaveLength(0)
  const result = helper.jobResultMaps.get('fixture-0')
  expect(result.status).toBe('success')
  expect(result.delivered).toBe(true)
  expect(result.reason).toInclude('业务回执超时')
  expect(result.msg).toInclude('投递成功')
  expect(helper.notifications.at(-1)).toInclude('业务回执超时')
  workflow.reset()
  expect(helper.jobResultMaps.get('fixture-0').status).toBe('success')
})

test('confirmed greeting plus failed image keeps delivery and greeting statistics, with explicit follow-up warning', async () => {
  const { workflow, helper, events, calls, raw } = await fakeWorkflow(
    async (_ctx, data) => {
      data.state.delivery.greetingSent = true
    },
    undefined,
    2,
    undefined,
    async () => ({ sent: false, stop: true, reason: '图片业务回执超时' }),
  )
  await workflow.executeAll(raw)
  expect(calls).toEqual(['fixture-0'])
  expect(helper.statistics.todayData.success).toBe(1)
  expect(events.filter(([name]) => name === 'greeting_success')).toHaveLength(1)
  expect(helper.jobResultMaps.get('fixture-0')).toMatchObject({
    status: 'success',
    delivered: true,
    isSkip: false,
    reason: '自定义招呼语已发送；图片业务回执超时',
  })
  expect(helper.jobResultMaps.get('fixture-0').msg).toInclude('后续')
})

for (const failure of ['second text unconfirmed', 'missing advanced image']) {
  test('partial advanced greeting retains confirmation and blocks replay: ' + failure, async () => {
    let sends = 0
    const context = greetingContext(async () => {
      if (++sends === 2) throw new Error('second message result unknown')
    })
    const greeting = [
      { type: 'text', content: 'first' },
      failure === 'missing advanced image'
        ? { type: 'image', image: 'missing-fixture' }
        : { type: 'text', content: 'second' },
    ]
    const { workflow, helper, events, calls, raw } = await fakeWorkflow(async (_ctx, data) => {
      data.rawData.boss = { data: { securityId: 'fixture-security' } }
      await context.sendMessage(data, greeting)
    })
    await workflow.executeAll(raw)
    expect(calls).toEqual(['fixture-0'])
    expect(events.filter(([name]) => name === 'greeting_success')).toHaveLength(1)
    expect(helper.statistics.todayData.success).toBe(1)
    const data = helper.jobMaps.get('fixture-0')
    expect(data.state.delivery).toMatchObject({ greetingStarted: true, greetingConfirmed: true })
    expect(data.state.delivery.greetingSent).not.toBe(true)
    const sentBeforeRetry = sends
    await expect(context.sendMessage(data, greeting)).rejects.toThrow('人工核对')
    expect(sends).toBe(sentBeforeRetry)
    expect(helper.jobResultMaps.get('fixture-0').msg).toInclude('后续处理失败')
  })
}

test('an unconfirmed first greeting blocks replay without recording a greeting success', async () => {
  let sends = 0
  const context = greetingContext(async () => {
    sends++
    throw new Error('first message result unknown')
  })
  const data = { jobData: { key: 'fixture' }, rawData: {}, state: {} }
  await expect(context.sendMessage(data, 'first')).rejects.toThrow('result unknown')
  expect(data.state.delivery.greetingConfirmed).not.toBe(true)
  await expect(context.sendMessage(data, 'first')).rejects.toThrow('人工核对')
  expect(sends).toBe(1)
})

test('a fully confirmed advanced greeting remains complete and is never replayed', async () => {
  let sends = 0
  const context = greetingContext(async () => {
    sends++
  })
  const data = { jobData: { key: 'fixture' }, rawData: {}, state: {} }
  const greeting = [
    { type: 'text', content: 'first' },
    { type: 'text', content: 'second' },
  ]
  await context.sendMessage(data, greeting)
  expect(data.state.delivery).toMatchObject({ greetingSent: true, greetingConfirmed: true })
  await context.sendMessage(data, greeting)
  expect(sends).toBe(2)
})

test('successful delivery is counted before a dedup hook fails, but batch stops for manual reconciliation', async () => {
  const { workflow, helper, calls, raw } = await fakeWorkflow(
    async () => {
      throw new Error('must not greet')
    },
    async () => {
      throw new Error('dedup persistence failure')
    },
  )
  await workflow.executeAll(raw)
  expect(calls).toEqual(['fixture-0'])
  expect(helper.statistics.todayData.success).toBe(1)
  expect(helper.jobResultMaps.get('fixture-0')).toMatchObject({
    status: 'success',
    delivered: true,
  })
  expect(helper.jobResultMaps.get('fixture-0').reason).toInclude('dedup persistence failure')
})

test('delivery failure does not count, register dedup, or run the greeting', async () => {
  const { workflow, helper, calls, dedup, raw } = await fakeWorkflow(
    async () => {
      throw new Error('must not greet')
    },
    undefined,
    1,
    async () => {
      throw new Error('操作过于频繁')
    },
  )
  await workflow.executeAll(raw)
  expect(calls).toEqual(['fixture-0'])
  expect(dedup.size).toBe(0)
  expect(helper.statistics.todayData.success).toBe(0)
  expect(helper.jobResultMaps.get('fixture-0').status).toBe('error')
})

test('all confirmed sends finish with a success message and a single counted delivery', async () => {
  const { workflow, helper, events, calls, raw } = await fakeWorkflow(
    async (_ctx, data) => {
      data.state.delivery.greetingSent = true
    },
    undefined,
    1,
    undefined,
    async (data) => {
      data.state.delivery.resumeImageSent = true
      return { sent: true }
    },
  )
  await workflow.executeAll(raw)
  expect(calls).toEqual(['fixture-0'])
  expect(helper.statistics.todayData.success).toBe(1)
  expect(events.filter(([name]) => name === 'greeting_success')).toHaveLength(1)
  expect(helper.jobResultMaps.get('fixture-0').status).toBe('success')
  expect(helper.jobResultMaps.get('fixture-0').msg).toInclude('招呼已发送')
  expect(helper.jobResultMaps.get('fixture-0').msg).toInclude('图片简历已发送')
  expect(helper.jobResultMaps.get('fixture-0').msg).not.toInclude('未发送')
  await workflow.executeAll(raw)
  expect(calls).toEqual(['fixture-0'])
})

test('stopping during a confirmed delivery still records dedup, without follow-up sends', async () => {
  const { workflow, helper, calls, dedup, raw } = await fakeWorkflow(
    async () => {
      throw new Error('must not greet')
    },
    undefined,
    2,
    async (ctx, data) => {
      data.state.delivery = { jobPublished: true }
      ctx.helper.stop()
      return { delivered: true, status: 'success' }
    },
  )
  await workflow.executeAll(raw)
  expect(calls).toEqual(['fixture-0'])
  expect([...dedup]).toEqual(['fixture-0'])
  expect(helper.statistics.todayData.success).toBe(1)
  expect(helper.jobResultMaps.get('fixture-0').msg).toInclude('后续处理已停止')
})
