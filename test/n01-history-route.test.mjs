/**
 * S1 N01: the HISTORY ROUTE must be bounded, not just the readHistory helper.
 *
 * The review found that `readHistory` accepted `signal` but the route never
 * passed one, so a stalled host stream pinned the request forever. These tests go
 * through the real HTTP route handler (same fake web server the other proxy tests
 * use) and assert:
 *   - an open that never resolves is bounded by the route deadline;
 *   - a stalled first frame is bounded;
 *   - a LATE stream (arriving after the deadline) is released, not leaked;
 *   - the read never calls session/cancel and never disturbs other observers;
 *   - a normal response is not mistaken for a cancellation.
 *
 * Written to FAIL before the fix so the defect stays on record.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { createServer } from 'node:http'
import { EventEmitter } from 'node:events'
import plugin from '../lib/index.js'
import { encodeCursor } from '../lib/history-paging.js'
import { makeTrackedStream } from '../scripts/validation/lib/tracked-stream.mjs'

const startUpstream = () => new Promise((resolve) => {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ type: 'server-response', rpcId: 'echo', result: { ok: true, value: {} } }))
  })
  server.listen(0, '127.0.0.1', () => {
    resolve({ url: 'http://127.0.0.1:' + server.address().port + '/api', close: () => new Promise((r) => server.close(() => r())) })
  })
})

const makeWebServer = () => {
  const routes = new Map()
  const upgrades = new Map()
  return {
    routes, upgrades,
    register: (route) => { routes.set(route.kind + ':' + route.path, route.handler); return () => routes.delete(route.kind + ':' + route.path) },
    registerUpgrade: (route) => { upgrades.set(route.path, route.handler); return () => upgrades.delete(route.path) },
  }
}

const fakeReq = (method, url, headers = {}, bodyBuf = null) => {
  const req = new EventEmitter()
  req.method = method
  req.url = url
  req.headers = headers
  req.destroy = () => {}
  queueMicrotask(() => {
    if (bodyBuf !== null) req.emit('data', bodyBuf)
    req.emit('end')
  })
  return req
}

const fakeRes = () => {
  const res = new EventEmitter()
  res.headers = {}
  res.statusCode = 200
  res.headersSent = false
  res.body = null
  res.ended = false
  res.setHeader = (k, v) => { res.headers[String(k).toLowerCase()] = v }
  res.writeHead = (code, hdrs) => { res.statusCode = code; res.headersSent = true; if (hdrs) Object.assign(res.headers, hdrs) }
  res.end = (chunk) => { res.body = chunk; res.ended = true }
  res.destroy = () => {}
  return res
}

const call = async (web, method, url, { headers = {}, body = null } = {}) => {
  const handler = web.routes.get('prefix:/api-gw/v1')
  assert.ok(handler, 'the prefix route is mounted')
  const req = fakeReq(method, url, headers, body)
  const res = fakeRes()
  await handler(req, res)
  return res
}

const boot = async (config, streamImpl, { historyTimeoutMs, invokeImpl } = {}) => {
  const root = new Context()
  const web = makeWebServer()
  root.provide('webServer', web)
  const bootCtx = root.intercept('logger', { level: 3 })
  const streams = []
  root.provide('typertGateway', {
    invoke: invokeImpl ?? (async () => ({ items: [] })),
    stream: async (request) => {
      streams.push(request)
      return streamImpl(request, streams.length)
    },
  })
  const fiber = bootCtx.plugin(plugin, {
    apiKeys: ['k1'],
    ...(historyTimeoutMs === undefined ? {} : { historyTimeoutMs }),
    proxyTarget: 'http://127.0.0.1:1/api',
    ...config,
  })
  await fiber
  return { web, fiber, streams }
}

const historyBody = (sessionId = 's1') => Buffer.from(JSON.stringify({
  type: 'client-request', rpcId: 'r1', method: 'session.history', payload: { sessionId },
}))
const historyCall = (web) => call(web, 'POST', '/api-gw/v1/proxy/session.history', {
  headers: { 'x-api-key': 'k1', 'content-type': 'application/json' }, body: historyBody(),
})

test('history paging falls back to session/events on 0.4 while retaining the pinned window', async () => {
  const calls = []
  const cursor = encodeCursor({ sessionId: 's1', throughSeq: 9, beforeSeq: 6 })
  const { web, fiber } = await boot({}, async () => { throw new Error('unexpected stream') }, {
    invokeImpl: async (request) => {
      calls.push(request)
      if (request.method === 'page') throw new Error('typert gateway: session/page: no active Remote method exports this endpoint')
      assert.equal(request.method, 'events')
      return { records: [{ type: 'event', event: { type: 'user/message', seq: 4, data: {} } }], hasMore: true }
    },
  })
  try {
    const body = Buffer.from(JSON.stringify({ type: 'client-request', rpcId: 'r1', method: 'session.history', payload: { sessionId: 's1', cursor, limit: 2 } }))
    const res = await call(web, 'POST', '/api-gw/v1/proxy/session.history', { headers: { 'x-api-key': 'k1' }, body })
    const result = JSON.parse(res.body).result
    assert.equal(result.ok, true)
    assert.equal(result.value.events[0].event.seq, 4)
    assert.equal(result.value.throughSeq, 9)
    assert.ok(result.value.nextCursor)
    assert.deepEqual(calls.map(({ method }) => method), ['page', 'events'])
    assert.deepEqual(calls[1].args, { request: { address: { kind: 'session', sessionId: 's1' }, throughSeq: 9, beforeSeq: 6, maxMessages: 2 } })
    assert.equal(calls[0].signal, calls[1].signal)
  } finally { await fiber.dispose() }
})

test('history paging preserves a legacy page and does not retry business errors', async () => {
  for (const shouldFail of [false, true]) {
    const calls = []
    const cursor = encodeCursor({ sessionId: 's1', throughSeq: 9, beforeSeq: 6 })
    const { web, fiber } = await boot({}, async () => { throw new Error('unexpected stream') }, {
      invokeImpl: async (request) => {
        calls.push(request.method)
        if (shouldFail) throw Object.assign(new Error('permission denied'), { code: 'session/forbidden' })
        return { records: [{ type: 'event', event: { type: 'user/message', seq: 4, data: {} } }], hasMore: false }
      },
    })
    try {
      const body = Buffer.from(JSON.stringify({ type: 'client-request', rpcId: 'r1', method: 'session.history', payload: { sessionId: 's1', cursor } }))
      const res = await call(web, 'POST', '/api-gw/v1/proxy/session.history', { headers: { 'x-api-key': 'k1' }, body })
      const result = JSON.parse(res.body).result
      assert.equal(result.ok, !shouldFail)
      if (shouldFail) assert.equal(result.error.code, 'session/forbidden')
      assert.deepEqual(calls, ['page'])
    } finally { await fiber.dispose() }
  }
})

/** Resolve with the response, or report that it never settled. */
const settleWithin = async (promise, ms) => {
  let timer
  try {
    return await Promise.race([
      promise.then((value) => ({ settled: true, value })),
      new Promise((resolve) => { timer = setTimeout(() => resolve({ settled: false }), ms) }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

test('N01: a history open that never resolves is bounded by the route deadline', async () => {
  const captured = {}
  const { web, fiber } = await boot({ historyTimeoutMs: 120 }, () => new Promise(() => {}))
  try {
    const outcome = await settleWithin(historyCall(web), 3000)
    assert.equal(outcome.settled, true, 'the HTTP request must not hang on a stalled stream open')
    captured.body = outcome.settled ? outcome.value.body : null
    const parsed = JSON.parse(captured.body)
    assert.equal(parsed.type, 'server-response')
    assert.equal(parsed.result.ok, false, 'a deadline is a failure, not an empty history')
    assert.match(String(parsed.result.error.code), /timeout|deadline|aborted/i)
  } finally {
    await fiber.dispose()
  }
})

test('N01: a stalled first frame is bounded and the iterator is released', async () => {
  const tracked = makeTrackedStream({ mode: 'before-first-frame' })
  const { web, fiber } = await boot({ historyTimeoutMs: 120 }, () => tracked.stream)
  try {
    const outcome = await settleWithin(historyCall(web), 3000)
    assert.equal(outcome.settled, true, 'a host that never sends the snapshot must not pin the request')
    const parsed = JSON.parse(outcome.value.body)
    assert.equal(parsed.result.ok, false)
    assert.ok(tracked.stats.returns >= 1, 'the stalled iterator is returned')
  } finally {
    await fiber.dispose()
  }
})

test('N01: a stream arriving after the deadline is released, not leaked', async () => {
  const tracked = makeTrackedStream({ frames: [{ type: 'snapshot', records: [], hasMore: false, projections: null }] })
  let releaseOpen
  const { web, fiber } = await boot({ historyTimeoutMs: 100 }, () => new Promise((resolve) => { releaseOpen = resolve }))
  try {
    const outcome = await settleWithin(historyCall(web), 3000)
    assert.equal(outcome.settled, true, 'the request is bounded even before the open resolves')
    releaseOpen(tracked.stream) // the host answers late
    await new Promise((r) => setTimeout(r, 120))
    assert.ok(tracked.stats.returns >= 1, 'the late stream must be closed, not abandoned')
  } finally {
    await fiber.dispose()
  }
})

test('N01: a history read never issues session/cancel', async () => {
  const tracked = makeTrackedStream({ frames: [{ type: 'snapshot', records: [], hasMore: false, projections: null }] })
  const seen = []
  // The plugin also runs a host-wide `session/control` projection stream for its
  // whole lifetime, so filter to the session-scoped follows this read opens.
  const { web, fiber } = await boot({ historyTimeoutMs: 500 }, (request) => { seen.push(request); return tracked.stream })
  try {
    const res = await historyCall(web)
    assert.equal(res.statusCode, 200)
    const follows = seen.filter((r) => r.method === 'follow')
    assert.equal(follows.length, 1, 'exactly one snapshot stream is opened')
    assert.equal(seen.some((r) => r.method === 'cancel'), false, 'reading history must never cancel the turn')
    assert.equal(seen.filter((r) => r.method === 'control').length, 1, 'the background control stream is unrelated')
  } finally {
    await fiber.dispose()
  }
})

test('N01: a normal response is not mistaken for a cancellation', async () => {
  const tracked = makeTrackedStream({ frames: [{ type: 'snapshot', records: [{ type: 'event', event: { type: 'turn/start', seq: 1, data: { turn: 1 } } }], hasMore: false, projections: null }] })
  const { web, fiber } = await boot({ historyTimeoutMs: 2000 }, () => tracked.stream)
  try {
    const res = await historyCall(web)
    const parsed = JSON.parse(res.body)
    assert.equal(parsed.result.ok, true, 'a completed read succeeds')
    assert.equal(parsed.result.value.events.length, 1)
    assert.equal(parsed.result.value.truncated, undefined, 'no truncation is invented')
  } finally {
    await fiber.dispose()
  }
})

test('N01: the follow open carries a signal so the host stream is cancellable', async () => {
  const tracked = makeTrackedStream({ frames: [{ type: 'snapshot', records: [], hasMore: false, projections: null }] })
  const seen = []
  const { web, fiber } = await boot({ historyTimeoutMs: 2000 }, (request) => { seen.push(request); return tracked.stream })
  try {
    await historyCall(web)
    assert.ok(seen[0].signal instanceof AbortSignal, 'the route must pass a cancellation signal to the host open')
  } finally {
    await fiber.dispose()
  }
})
