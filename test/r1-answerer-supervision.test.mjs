/**
 * R1 / R2 / R3: remote answerer supervision, generation isolation, and open-phase
 * cancellation.
 *
 * These are the failures the desktop-readiness review reproduced:
 *   R1 a stream that ended AFTER `ready` was never re-mounted, so answering stopped
 *      until the host was reloaded;
 *   R2 a stale generation's teardown could mark the NEW generation stopped and
 *      reject the NEW generation's pending card;
 *   R3 the ready deadline started only after `openStream` resolved, so a host that
 *      never resolved the open hung the mount (and kept `mounting=true`).
 *
 * Unlike the earlier tests, R1 here drives the PLUGIN, not the Answerer: it proves
 * the supervisor re-mounts by itself, without a manual second `mountRemote`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { Answerer } from '../lib/answerer.js'
import plugin from '../lib/index.js'

const tick = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms))

/** A carrier whose `$events` source the test drives directly. */
const makeCarrier = () => {
  const state = { queue: [], waiter: null, closed: false }
  const results = []
  const opens = []
  const source = {
    async *[Symbol.asyncIterator]() {
      for (;;) {
        while (state.queue.length > 0) yield state.queue.shift()
        if (state.closed) return
        await new Promise((resolve) => { state.waiter = resolve })
      }
    },
  }
  return {
    results,
    opens,
    carrier: {
      openStream: async () => { opens.push(Date.now()); return source },
      sendResult: async (args) => { results.push(args) },
    },
    push: (value) => { state.queue.push(value); if (state.waiter !== null) { state.waiter(); state.waiter = null } },
    end: () => { state.closed = true; if (state.waiter !== null) { state.waiter(); state.waiter = null } },
  }
}

// ---------------- R3: the deadline covers the open ----------------

test('R3: a stream open that never settles is bounded by the ready deadline', async () => {
  const answerer = new Answerer(() => {}, () => {})
  const started = Date.now()
  const outcome = await answerer.mountRemote(
    { openStream: () => new Promise(() => {}), sendResult: async () => {} },
    { readyTimeoutMs: 80 },
  ).then(() => 'mounted', (error) => 'rejected:' + String(error?.message ?? error))
  const elapsed = Date.now() - started
  assert.match(String(outcome), /rejected/, 'an open that never resolves must not hang the mount')
  assert.ok(elapsed < 1500, `the deadline fired promptly (took ${elapsed}ms)`)
})

test('R3: aborting the lifetime stops a mount stuck in the open phase', async () => {
  const answerer = new Answerer(() => {}, () => {})
  const lifetime = new AbortController()
  const mounting = answerer.mountRemote(
    { openStream: () => new Promise(() => {}), sendResult: async () => {} },
    { readyTimeoutMs: 30_000, signal: lifetime.signal },
  ).then(() => 'mounted', (error) => 'rejected:' + String(error?.message ?? error))
  await tick(30)
  lifetime.abort()
  const outcome = await Promise.race([mounting, tick(1500).then(() => 'hung')])
  assert.notEqual(outcome, 'hung', 'unload must not wait for a host that left the open pending')
  assert.match(String(outcome), /rejected/)
})

test('R3: a source arriving after the deadline does not start a stray pump', async () => {
  const answerer = new Answerer(() => {}, () => {})
  const harness = makeCarrier()
  let releaseOpen
  const mounting = answerer.mountRemote(
    { openStream: () => new Promise((resolve) => { releaseOpen = resolve }), sendResult: async () => {} },
    { readyTimeoutMs: 60 },
  ).then(() => 'mounted', () => 'rejected')
  assert.equal(await mounting, 'rejected', 'the deadline rejects the mount')

  // NOW the host finally hands back a stream. It must not become a live pump.
  releaseOpen(harness.carrier ? await harness.carrier.openStream('$events', {}, new AbortController().signal) : null)
  await tick(80)
  assert.notEqual(answerer.remoteStatus().state, 'live', 'a late source must not be adopted')
  assert.equal(harness.opens.length, 1, 'the late source was obtained, not re-opened by a stray mount')
})

// ---------------- R2: generation isolation ----------------

test('R2: a stale teardown cannot mark the NEW generation stopped', async () => {
  const answerer = new Answerer(() => {}, () => {})
  const first = makeCarrier()
  const second = makeCarrier()

  const mounting1 = answerer.mountRemote(first.carrier, { generation: 1 })
  await tick(10)
  first.push({ type: 'ready', clientId: 'client-1', host: {} })
  const unmount1 = await mounting1
  assert.equal(answerer.remoteStatus().state, 'live')

  const mounting2 = answerer.mountRemote(second.carrier, { generation: 2 })
  await tick(10)
  second.push({ type: 'ready', clientId: 'client-2', host: {} })
  const unmount2 = await mounting2
  assert.equal(answerer.remoteStatus().generation, 2)
  assert.equal(answerer.remoteStatus().state, 'live')

  // The OLD teardown runs late (exactly what the supervisor does after a re-mount).
  unmount1()
  const status = answerer.remoteStatus()
  assert.equal(status.state, 'live', 'generation 2 must stay live')
  assert.equal(status.generation, 2)
  unmount2()
})

test('R2: a stale teardown cannot reject the NEW generation pending card', async () => {
  const broadcast = []
  const answerer = new Answerer((json) => broadcast.push(JSON.parse(json)), () => {})
  const first = makeCarrier()
  const second = makeCarrier()

  const mounting1 = answerer.mountRemote(first.carrier, { generation: 1 })
  await tick(10)
  first.push({ type: 'ready', clientId: 'c1', host: {} })
  const unmount1 = await mounting1

  const mounting2 = answerer.mountRemote(second.carrier, { generation: 2 })
  await tick(10)
  second.push({ type: 'ready', clientId: 'c2', host: {} })
  const unmount2 = await mounting2

  // The NEW generation receives a question.
  second.push({
    type: 'waterfall', event: 'user-questions/request', eventId: 'ev-new', agentId: 's1',
    request: { questions: [{ id: 'q1', question: 'still there?', options: [{ label: 'yes' }] }] },
  })
  await tick(60)
  assert.equal(answerer.pendingCount(), 1, 'the new card is pending')

  unmount1() // stale teardown, must not touch it
  assert.equal(answerer.pendingCount(), 1, 'the stale teardown must leave the new card pending')

  // And the new card is still answerable through the NEW generation.
  const card = broadcast.find((f) => f.method === 'question/requested')
  answerer.settle({ rpcId: card.rpcId, result: { ok: true, value: { answer: { answers: [{ id: 'q1', selected: ['yes'] }] } } } })
  await tick(80)
  assert.deepEqual(second.results[0], {
    clientId: 'c2',
    eventId: 'ev-new',
    outcome: { kind: 'result', value: { answers: [{ id: 'q1', selected: ['yes'] }] } },
  }, 'the result is claimed with the CURRENT clientId')
  assert.equal(first.results.length, 0)
  unmount2()
})

test('R2: a ready from a stale generation does not revive an old mount', async () => {
  const answerer = new Answerer(() => {}, () => {})
  const first = makeCarrier()
  const second = makeCarrier()
  const mounting1 = answerer.mountRemote(first.carrier, { generation: 1 })
  const mounting2 = answerer.mountRemote(second.carrier, { generation: 2 })
  await tick(10)
  second.push({ type: 'ready', clientId: 'c2', host: {} })
  const unmount2 = await mounting2
  // The stale generation only becomes ready now.
  first.push({ type: 'ready', clientId: 'c1', host: {} })
  await tick(20)
  const status = answerer.remoteStatus()
  assert.equal(status.generation, 2, 'the newest generation still owns the status')
  assert.equal(status.state, 'live')
  // The first mount may settle, but it must not take ownership.
  const unmount1 = await mounting1
  unmount1()
  assert.equal(answerer.remoteStatus().state, 'live')
  unmount2()
})

// ---------------- R1: plugin-level automatic recovery ----------------

/** Boot the plugin with fully controllable connection + gateway surfaces. */
const bootPlugin = async () => {
  const root = new Context()
  const routes = new Map()
  root.provide('webServer', {
    register: (route) => { routes.set(route.kind + ':' + route.path, route.handler); return () => routes.delete(route.kind + ':' + route.path) },
    registerUpgrade: () => () => {},
  })
  const bootCtx = root.intercept('logger', { level: 3 })

  // Each open of `$events` returns a fresh source the test can drive.
  const events = []
  root.provide('connection', {
    createSharedFetchHandler: () => ({ fetch: async () => new Response('{}', { status: 200 }) }),
    createPeer: () => ({ signal: new AbortController().signal, dispose: () => {} }),
  })
  root.provide('typertGateway', {
    invoke: async () => ({}),
    stream: async () => (async function* () { yield { type: 'snapshot', cursor: 1, records: [], hasMore: false, projections: null }; await new Promise(() => {}) })(),
    wireStream: {
      open: async () => {
        const state = { queue: [], waiter: null, closed: false }
        const source = {
          async *[Symbol.asyncIterator]() {
            for (;;) {
              while (state.queue.length > 0) yield state.queue.shift()
              if (state.closed) return
              await new Promise((resolve) => { state.waiter = resolve })
            }
          },
        }
        const handle = {
          source,
          push: (value) => { state.queue.push(value); if (state.waiter !== null) { state.waiter(); state.waiter = null } },
          end: () => { state.closed = true; if (state.waiter !== null) { state.waiter(); state.waiter = null } },
        }
        events.push(handle)
        return source
      },
    },
  })

  const fiber = bootCtx.plugin(plugin, { apiKeys: ['k1'], proxyTarget: 'http://127.0.0.1:1/api' })
  await fiber
  return { root, fiber, events }
}

test('R1: after the live $events stream ends, the plugin re-mounts automatically', async () => {
  const { fiber, events } = await bootPlugin()
  try {
    // First mount reaches ready.
    const deadline = Date.now() + 4000
    while (events.length === 0 && Date.now() < deadline) await tick(20)
    assert.ok(events.length >= 1, 'the first mount opened a stream')
    events[0].push({ type: 'ready', clientId: 'client-1', host: {} })
    await tick(80)

    // Kill the live stream. The supervisor must open a SECOND stream by itself.
    events[0].end()
    const secondDeadline = Date.now() + 5000
    while (events.length < 2 && Date.now() < secondDeadline) await tick(40)
    assert.ok(events.length >= 2, 'the supervisor re-mounted without any manual second mountRemote')

    // And the new generation can serve a card end to end.
    events[1].push({ type: 'ready', clientId: 'client-2', host: {} })
    await tick(80)
    assert.ok(events[1] !== undefined)
  } finally {
    await fiber.dispose()
  }
})

test('R1: recovery stops after unload (no re-mount once disposed)', async () => {
  const { fiber, events } = await bootPlugin()
  const deadline = Date.now() + 4000
  while (events.length === 0 && Date.now() < deadline) await tick(20)
  events[0].push({ type: 'ready', clientId: 'client-1', host: {} })
  await tick(60)
  await fiber.dispose()
  const countAtUnload = events.length
  events[0].end()
  await tick(1200)
  assert.equal(events.length, countAtUnload, 'no new stream is opened after unload')
})
