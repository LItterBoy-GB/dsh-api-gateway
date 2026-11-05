/**
 * B.4: after an AUTOMATIC recovery, a card completes the full closure INCLUDING
 * host confirmation.
 *
 * The earlier version of this test could pass while delivery FAILED: its fake
 * shared Fetch returned `{}`, which HostBridge classifies as `result-rejected`
 * (only `type:'server-response'` with `result.ok === true` counts), and the test
 * never asserted the delivery counters. `accepted:true` + `pending === 0` +
 * `live` are all true even when the answer never reached the host.
 *
 * This version:
 *   - answers the fetch with a real `server-response` envelope echoing the rpcId;
 *   - records the request and the peer it was delivered with;
 *   - asserts `answererResultDelivered` 0 -> 1 and `answererResultFailures` === 0;
 *   - asserts the claim used client-2, the right eventId, the chosen answers, and
 *     the SAME owner Peer;
 *   - has a separate REJECTION branch (HTTP 200 but `result.ok:false`) that must
 *     report a failure and must NOT report the card as answered.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { EventEmitter } from 'node:events'
import plugin from '../lib/index.js'

const tick = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms))

/** Drive the plugin's own HTTP routes. */
const call = async (web, method, url, { headers = {}, body = null } = {}) => {
  const handler = web.routes.get('prefix:/api-gw/v1')
  assert.ok(handler, 'the prefix route is mounted')
  const req = new EventEmitter()
  req.method = method
  req.url = url
  req.headers = headers
  req.destroy = () => {}
  queueMicrotask(() => {
    if (body !== null) req.emit('data', Buffer.from(body))
    req.emit('end')
  })
  const res = new EventEmitter()
  res.headers = {}
  res.statusCode = 200
  res.headersSent = false
  res.body = null
  res.ended = false
  res.setHeader = () => {}
  res.writeHead = (code) => { res.statusCode = code; res.headersSent = true }
  res.end = (chunk) => { res.body = chunk; res.ended = true }
  res.destroy = () => {}
  await handler(req, res)
  return { status: res.statusCode, body: res.body, parsed: res.body === null ? null : JSON.parse(res.body) }
}

/**
 * Boot the plugin with a controllable host.
 *
 * @param resultMode - `ok` answers `$events/result` with a valid server-response;
 *   `reject` answers HTTP 200 with `result.ok:false` (the shape that must NOT count
 *   as a confirmed delivery).
 */
const bootPlugin = async ({ resultMode = 'ok' } = {}) => {
  const root = new Context()
  const routes = new Map()
  const web = {
    routes,
    register: (route) => { routes.set(route.kind + ':' + route.path, route.handler); return () => routes.delete(route.kind + ':' + route.path) },
    registerUpgrade: () => () => {},
  }
  root.provide('webServer', web)
  const bootCtx = root.intercept('logger', { level: 3 })

  const streams = []
  /** Every `$events/result` delivery the plugin attempted: body + peer identity. */
  const resultCalls = []
  const peer = { signal: new AbortController().signal, dispose: () => {}, tag: 'owner-peer' }

  root.provide('connection', {
    createPeer: () => peer,
    createSharedFetchHandler: () => ({
      fetch: async (request, receivedPeer) => {
        const body = typeof request.text === 'function' ? await request.text() : String(request)
        let parsed = null
        try { parsed = JSON.parse(body) } catch { /* non-JSON */ }
        resultCalls.push({ body: parsed, peer: receivedPeer, url: String(request.url) })
        if (resultMode === 'reject') {
          // HTTP 200 but a business refusal: HostBridge must treat this as failure.
          return new Response(JSON.stringify({
            type: 'server-response',
            rpcId: parsed?.rpcId ?? 'unknown',
            result: { ok: false, error: { code: 'gateway/denied', message: 'host refused the result' } },
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        // A real confirmation: echo the rpcId so identity round-trips.
        return new Response(JSON.stringify({
          type: 'server-response',
          rpcId: parsed?.rpcId ?? 'unknown',
          result: { ok: true, value: { accepted: true } },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      },
    }),
  })

  root.provide('typertGateway', {
    invoke: async () => ({}),
    stream: async () => (async function* () { yield { type: 'snapshot', cursor: 1, records: [], hasMore: false, projections: null }; await new Promise(() => {}) })(),
    wireStream: {
      open: async () => {
        const state = { queue: [], waiter: null, closed: false }
        const source = {
          [Symbol.asyncIterator]: () => ({
            async next() {
              for (;;) {
                if (state.queue.length > 0) return { done: false, value: state.queue.shift() }
                if (state.closed) return { done: true, value: undefined }
                await new Promise((resolve) => { state.waiter = resolve })
              }
            },
            async return(value) { return { done: true, value } },
          }),
        }
        const handle = {
          source,
          push: (value) => { state.queue.push(value); if (state.waiter !== null) { state.waiter(); state.waiter = null } },
          end: () => { state.closed = true; if (state.waiter !== null) { state.waiter(); state.waiter = null } },
        }
        streams.push(handle)
        return source
      },
    },
  })

  const fiber = bootCtx.plugin(plugin, { apiKeys: ['k1'], proxyTarget: 'http://127.0.0.1:1/api' })
  await fiber
  return { root, fiber, web, streams, resultCalls, peer }
}

/** Mount, then kill the live stream and wait for the supervisor's own recovery. */
const reachRecoveredLiveState = async (ctx) => {
  const { streams, web } = ctx
  const firstDeadline = Date.now() + 5000
  while (streams.length === 0 && Date.now() < firstDeadline) await tick(20)
  assert.ok(streams.length >= 1, 'first mount opened a stream')
  streams[0].push({ type: 'ready', clientId: 'client-1', host: {} })
  await tick(120)

  streams[0].end()
  const secondDeadline = Date.now() + 7000
  while (streams.length < 2 && Date.now() < secondDeadline) await tick(40)
  assert.ok(streams.length >= 2, 'the supervisor re-mounted by itself')

  streams[1].push({ type: 'ready', clientId: 'client-2', host: {} })
  await tick(150)
  const health = await call(web, 'GET', '/api-gw/v1/health')
  assert.equal(health.parsed?.answererLive, true, 'recovered answerer is live')
  assert.equal(health.parsed?.answererResultDelivered, 0, 'no delivery has happened yet')
}

/** Ask a question on the recovered generation and return the card. */
const raiseQuestion = async (ctx, { sessionId = 'session-recovered', eventId = 'ev-after-recovery' } = {}) => {
  const { streams, web } = ctx
  streams[1].push({
    type: 'waterfall', event: 'user-questions/request', eventId, agentId: sessionId,
    request: { questions: [{ id: 'q1', question: 'after recovery?', options: [{ label: 'yes' }, { label: 'no' }] }] },
  })
  await tick(150)
  const pending = await call(web, 'GET', '/api-gw/v1/answerer/pending', { headers: { 'x-api-key': 'k1' } })
  assert.equal(pending.status, 200)
  const entries = pending.parsed?.pending ?? []
  assert.equal(entries.length, 1, 'the recovered generation surfaced exactly one card')
  return entries[0]
}

test('B.4 success: after automatic recovery a card is confirmed by the host', async () => {
  const ctx = await bootPlugin({ resultMode: 'ok' })
  const { fiber, web, resultCalls, peer } = ctx
  try {
    await reachRecoveredLiveState(ctx)
    const card = await raiseQuestion(ctx)
    assert.equal(card.payload?.sessionId, 'session-recovered')

    const answered = await call(web, 'POST', '/api-gw/v1/respond', {
      headers: { 'x-api-key': 'k1', 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-response',
        rpcId: card.rpcId,
        result: {
          ok: true,
          value: { sessionId: 'session-recovered', answer: { answers: [{ id: 'q1', selected: ['yes'] }] } },
        },
      }),
    })
    assert.equal(answered.parsed?.accepted, true, 'the recovered answerer accepts the response')
    await tick(200)

    // ---- the actual proof: the host was asked, and it confirmed ----
    assert.equal(resultCalls.length, 1, 'exactly one $events/result delivery was attempted')
    const delivery = resultCalls[0]
    // The body is a client-request envelope; the claim lives under `payload.args`.
    assert.equal(delivery.body?.type, 'client-request', 'delivered as a client-request envelope')
    assert.equal(delivery.body?.method, '$events/result', 'to the result method')
    const args = delivery.body?.payload?.args
    assert.equal(args?.clientId, 'client-2', 'the claim uses the RECOVERED clientId')
    assert.equal(args?.eventId, 'ev-after-recovery', 'the claim names the right event')
    assert.deepEqual(args?.outcome, {
      kind: 'result',
      value: { answers: [{ id: 'q1', selected: ['yes'] }] },
    }, 'the claim carries the chosen answers')
    assert.equal(delivery.peer, peer, 'the result rides the SAME owner Peer the gateway compares')
    assert.match(delivery.url, /\$events\/result/, 'it is delivered to the result endpoint')

    const health = await call(web, 'GET', '/api-gw/v1/health')
    assert.equal(health.parsed?.answererResultDelivered, 1, 'the host confirmed exactly one delivery')
    assert.equal(health.parsed?.answererResultFailures, 0, 'and nothing failed')
    assert.equal(health.parsed?.answererLastResultError, null, 'no stale delivery error')

    const after = await call(web, 'GET', '/api-gw/v1/answerer/pending', { headers: { 'x-api-key': 'k1' } })
    assert.equal((after.parsed?.pending ?? []).length, 0, 'the card left the pending set')
  } finally {
    await fiber.dispose()
  }
})

test('B.4 rejection: HTTP 200 with result.ok:false is a FAILURE, never a confirmation', async () => {
  const ctx = await bootPlugin({ resultMode: 'reject' })
  const { fiber, web, resultCalls } = ctx
  try {
    await reachRecoveredLiveState(ctx)
    const card = await raiseQuestion(ctx, { eventId: 'ev-rejected' })

    const answered = await call(web, 'POST', '/api-gw/v1/respond', {
      headers: { 'x-api-key': 'k1', 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-response',
        rpcId: card.rpcId,
        result: {
          ok: true,
          value: { sessionId: 'session-recovered', answer: { answers: [{ id: 'q1', selected: ['no'] }] } },
        },
      }),
    })
    assert.equal(answered.parsed?.accepted, true, 'the local receipt is still accepted')
    await tick(200)

    assert.equal(resultCalls.length, 1, 'one delivery was attempted')
    const health = await call(web, 'GET', '/api-gw/v1/health')
    assert.equal(health.parsed?.answererResultDelivered, 0,
      'a business refusal must NOT increment delivered')
    assert.equal(health.parsed?.answererResultFailures, 1,
      'it must increment failures instead')
    assert.ok(health.parsed?.answererLastResultError, 'the failure reason is recorded')
    assert.match(String(health.parsed.answererLastResultError), /denied|rejected|ok/i,
      'the recorded error reflects the host refusal')
  } finally {
    await fiber.dispose()
  }
})
