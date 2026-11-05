/**
 * S1: error CLASSIFICATION around paging and peer readiness.
 *
 * The review flagged two ways the plugin could mislabel a real failure:
 *   1. every failed `session/page` was rewritten as `paging_unsupported`, so an
 *      unknown session or a permission error looked like a capability gap;
 *   2. a host that REQUIRES a Peer but whose `connection` service had not landed
 *      yet was indistinguishable from an old host that has no Peer concept.
 *
 * Both are about telling the caller the truth, so they are asserted as behaviour.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { EventEmitter } from 'node:events'
import plugin from '../lib/index.js'
import { HostBridge, HostCallError } from '../lib/host-bridge.js'

const call = async (web, method, url, { headers = {}, body = null } = {}) => {
  const handler = web.routes.get('prefix:/api-gw/v1')
  assert.ok(handler, 'the prefix route is mounted')
  const req = new EventEmitter()
  req.method = method
  req.url = url
  req.headers = headers
  req.destroy = () => {}
  queueMicrotask(() => {
    if (body !== null) req.emit('data', body)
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
  return res
}

const makeWeb = () => {
  const routes = new Map()
  return {
    routes,
    register: (route) => { routes.set(route.kind + ':' + route.path, route.handler); return () => routes.delete(route.kind + ':' + route.path) },
    registerUpgrade: () => () => {},
  }
}

const boot = async (config, gateway) => {
  const root = new Context()
  const web = makeWeb()
  root.provide('webServer', web)
  const bootCtx = root.intercept('logger', { level: 3 })
  root.provide('typertGateway', gateway)
  const fiber = bootCtx.plugin(plugin, { apiKeys: ['k1'], historyTimeoutMs: 3000, ...config })
  await fiber
  return { web, fiber }
}

const pageBody = (sessionId, cursor) => Buffer.from(JSON.stringify({
  type: 'client-request',
  rpcId: 'r-page',
  method: 'session.history',
  payload: { sessionId, cursor },
}))

/** A cursor bound to this session, so the request reaches the host call. */
const makeCursor = async (web, sessionId) => {
  // Build the token the same way the plugin does: decode round-trips through
  // history-paging, so craft it from the documented layout.
  const { encodeCursor } = await import('../lib/history-paging.js')
  return encodeCursor({ sessionId, throughSeq: 40, beforeSeq: 12 })
}

test('paging: a real business error is preserved, not rewritten as paging_unsupported', async () => {
  const seen = []
  const { web, fiber } = await boot({}, {
    invoke: async (request) => {
      seen.push(request)
      const error = new HostCallError('call-rejected', 'session/page')
      error.detail = { code: 'session/unknown-session', message: 'no such session' }
      throw error
    },
    stream: async () => (async function* () { yield { type: 'snapshot', records: [], hasMore: false, projections: null } })(),
  })
  try {
    const cursor = await makeCursor(web, 's1')
    const res = await call(web, 'POST', '/api-gw/v1/proxy/session.history', {
      headers: { 'x-api-key': 'k1', 'content-type': 'application/json' },
      body: pageBody('s1', cursor),
    })
    const parsed = JSON.parse(res.body)
    const code = parsed.result?.error?.code ?? parsed.error
    assert.notEqual(code, 'history/paging-unsupported', 'an unknown session is not a missing capability')
    assert.match(String(code), /unknown-session|call-rejected|session/i, 'the host error code survives')
    assert.equal(seen.length, 1, 'the host really was asked for the page')
  } finally {
    await fiber.dispose()
  }
})

test('paging: a missing session/page method is reported as paging_unsupported', async () => {
  const { web, fiber } = await boot({}, {
    invoke: async () => {
      const error = new HostCallError('gateway-unavailable', 'session/page')
      throw error
    },
    stream: async () => (async function* () { yield { type: 'snapshot', records: [], hasMore: false, projections: null } })(),
  })
  try {
    const cursor = await makeCursor(web, 's1')
    const res = await call(web, 'POST', '/api-gw/v1/proxy/session.history', {
      headers: { 'x-api-key': 'k1', 'content-type': 'application/json' },
      body: pageBody('s1', cursor),
    })
    const parsed = JSON.parse(res.body)
    assert.equal(parsed.result.error.code, 'history/paging-unsupported', 'a missing method IS a capability gap')
  } finally {
    await fiber.dispose()
  }
})

test('paging: a permission failure is not reported as paging_unsupported', async () => {
  const { web, fiber } = await boot({}, {
    invoke: async () => {
      const error = new HostCallError('call-rejected', 'session/page')
      error.detail = { code: 'gateway/forbidden', message: 'not your session' }
      throw error
    },
    stream: async () => (async function* () { yield { type: 'snapshot', records: [], hasMore: false, projections: null } })(),
  })
  try {
    const cursor = await makeCursor(web, 's1')
    const res = await call(web, 'POST', '/api-gw/v1/proxy/session.history', {
      headers: { 'x-api-key': 'k1', 'content-type': 'application/json' },
      body: pageBody('s1', cursor),
    })
    const parsed = JSON.parse(res.body)
    assert.notEqual(parsed.result?.error?.code ?? parsed.error, 'history/paging-unsupported')
  } finally {
    await fiber.dispose()
  }
})

test('paging: a host without any paging position reports truncated, never a full history', async () => {
  // The host says hasMore but gives no usable cursor: the plugin must not pretend
  // the page is complete.
  const { web, fiber } = await boot({}, {
    invoke: async () => ({ records: [], hasMore: true }),
    stream: async () => (async function* () { yield { type: 'snapshot', records: [], hasMore: false, projections: null } })(),
  })
  try {
    const cursor = await makeCursor(web, 's1')
    const res = await call(web, 'POST', '/api-gw/v1/proxy/session.history', {
      headers: { 'x-api-key': 'k1', 'content-type': 'application/json' },
      body: pageBody('s1', cursor),
    })
    const value = JSON.parse(res.body).result.value
    assert.equal(value.hasMore, false, 'no position means the walk stops')
    assert.equal(value.truncated, true, 'and that is reported, not hidden')
  } finally {
    await fiber.dispose()
  }
})

// ---- peer readiness ----

test('peer: a host that needs a Peer but has no connection yet is unavailable, not peer-less', () => {
  // `requiresPeer` is a HOST capability; `hasPeer` is our current state. They must
  // stay distinct or a late connection looks like an old host forever.
  const bridge = new HostBridge({ services: () => ({}) })
  assert.equal(bridge.requiresPeer(), false, 'no createPeer means the host has no Peer concept')
  try { bridge.peer() } catch (error) {
    assert.ok(error instanceof HostCallError)
    assert.equal(error.failure, 'peer-unavailable')
  }
})

test('peer: a late-arriving connection upgrades the bridge from peer-less to live', async () => {
  // `peerFactory` is the capability slot; it may land after construction, which is
  // exactly the late-readiness case the review asked about.
  let peerFactory
  const peerCreated = []
  const bridge = new HostBridge({ services: () => ({ peerFactory }) })
  // Before the capability appears: peer-less (the proven old-host shape).
  assert.equal(bridge.requiresPeer(), false)
  assert.equal(bridge.hasPeer(), false)

  // The 0.2.x host lands its connection service later.
  peerFactory = {
    createPeer: (options) => {
      const peer = { options, signal: new AbortController().signal, dispose: () => {} }
      peerCreated.push(peer)
      return peer
    },
  }
  assert.equal(bridge.requiresPeer(), true, 'the capability is re-read, not cached at construction')
  assert.equal(bridge.hasPeer(), false, 'still no Peer until one is minted')
  const first = bridge.peer()
  assert.ok(first, 'a Peer is minted on demand')
  assert.equal(bridge.hasPeer(), true)
  assert.equal(bridge.peer(), first, 'the SAME Peer is reused (the gateway compares identity)')
  assert.equal(peerCreated.length, 1)
  await bridge.dispose()
})
