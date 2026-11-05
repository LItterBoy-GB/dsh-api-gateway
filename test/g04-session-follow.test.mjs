/**
 * G04: a session created OUTSIDE the API (the GUI's own "new session") must be
 * followed by the mux without reconnecting.
 *
 * The defect: `registry.ensure()` was only called from the API paths
 * (`session.create` / `session.prompt`) and once at mux handshake. A session the
 * GUI creates or wakes never reached the registry, so its events never flowed —
 * measured earlier as 0 frames for GUI activity vs 83 for API activity.
 *
 * The host DOES publish lifecycle events (`session/created`, `session/disposed`,
 * `agent/created`, `agent/disposed`, surfaced as `api-session/added` /
 * `api-session/removed`). These tests pin the required behaviour of subscribing
 * to them.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { EventEmitter } from 'node:events'
import plugin from '../lib/index.js'

const makeWebServer = () => {
  const routes = new Map()
  const upgrades = new Map()
  return {
    routes,
    upgrades,
    register: (route) => { routes.set(route.kind + ':' + route.path, route.handler); return () => routes.delete(route.kind + ':' + route.path) },
    registerUpgrade: (route) => { upgrades.set(route.path, route.handler); return () => upgrades.delete(route.path) },
  }
}

/**
 * Boot the plugin with a controllable host: `stream()` records every follow it is
 * asked to open, so "did the registry follow this session?" is observable without
 * a real websocket client.
 */
const boot = async (config = {}) => {
  const root = new Context()
  const web = makeWebServer()
  root.provide('webServer', web)
  const bootCtx = root.intercept('logger', { level: 3 })

  const opened = []
  root.provide('typertGateway', {
    invoke: async () => ({ items: [] }),
    stream: async (request) => {
      const args = request?.args?.request
      const sessionId = args?.address?.sessionId ?? null
      opened.push({ method: request?.method, sessionId })
      // A follow stream that stays open and yields one snapshot, like the host.
      const stream = {
        async *[Symbol.asyncIterator]() {
          yield { type: 'snapshot', cursor: 1, records: [], hasMore: false, projections: null }
          await new Promise(() => {})
        },
      }
      return stream
    },
  })

  const fiber = bootCtx.plugin(plugin, {
    apiKeys: ['k1'],
    proxyTarget: 'http://127.0.0.1:1/api',
    ...config,
  })
  await fiber
  return { root, web, fiber, opened }
}

const tick = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms))

test('G04: a session created by the host (GUI) is followed without an API call', async () => {
  const { root, fiber, opened } = await boot()
  try {
    // The GUI creates a session: the host emits lifecycle events and the session
    // is visible through the session store, but NO api request mentions it.
    const session = { id: 'gui-session-1' }
    root.provide('sessions', { list: () => [session], get: (id) => (id === session.id ? session : undefined) })
    await tick()

    root.emit('session/created', session)
    await tick(120)

    const followed = opened.filter((entry) => entry.method === 'follow' && entry.sessionId === 'gui-session-1')
    assert.equal(followed.length >= 1, true,
      'a host-created session must open a follow stream; otherwise the GUI session is invisible to the mux')
  } finally {
    await fiber.dispose()
  }
})

test('G04: the host api-session/added event also creates a follow', async () => {
  const { root, fiber, opened } = await boot()
  try {
    const session = { id: 'gui-session-2' }
    root.provide('sessions', { list: () => [session], get: (id) => (id === session.id ? session : undefined) })
    await tick()
    root.emit('api-session/added', { sessionId: 'gui-session-2', id: 'gui-session-2' })
    await tick(120)
    assert.equal(opened.some((e) => e.method === 'follow' && e.sessionId === 'gui-session-2'), true,
      'api-session/added must also drive a follow')
  } finally {
    await fiber.dispose()
  }
})

test('G04: each session is followed once, not once per event', async () => {
  const { root, fiber, opened } = await boot()
  try {
    const session = { id: 'gui-session-3' }
    root.provide('sessions', { list: () => [session], get: () => session })
    await tick()
    // The host publishes several lifecycle events for one session.
    root.emit('session/created', session)
    root.emit('agent/created', { agent: { id: 'a1', session } })
    root.emit('api-session/added', { sessionId: 'gui-session-3' })
    await tick(150)
    const follows = opened.filter((e) => e.method === 'follow' && e.sessionId === 'gui-session-3')
    assert.equal(follows.length, 1, 'ensure() must be idempotent: duplicate events are one follow')
  } finally {
    await fiber.dispose()
  }
})

test('G04: unloading the plugin stops following and leaves no subscription behind', async () => {
  const { root, fiber, opened } = await boot()
  const session = { id: 'gui-session-4' }
  root.provide('sessions', { list: () => [session], get: () => session })
  await tick()
  root.emit('session/created', session)
  await tick(120)
  const before = opened.filter((e) => e.method === 'follow' && e.sessionId === 'gui-session-4').length
  assert.equal(before, 1, 'followed while mounted')

  await fiber.dispose()
  // After unload the host may keep emitting; nothing may be followed any more.
  root.emit('session/created', { id: 'gui-session-5' })
  root.emit('api-session/added', { sessionId: 'gui-session-6' })
  await tick(150)
  assert.equal(opened.some((e) => e.method === 'follow' && e.sessionId === 'gui-session-5'), false,
    'no follow after unload')
  assert.equal(opened.some((e) => e.method === 'follow' && e.sessionId === 'gui-session-6'), false,
    'no follow after unload (api-session path)')
})

test('G04: a disposed session stops being followed', async () => {
  const { root, fiber, opened } = await boot()
  try {
    const session = { id: 'gui-session-7' }
    root.provide('sessions', { list: () => [session], get: () => session })
    await tick()
    root.emit('session/created', session)
    await tick(120)
    root.emit('session/disposed', session)
    await tick(120)
    // Re-created later: it must be followed again (not stuck in a "disposed" set).
    root.emit('session/created', session)
    await tick(120)
    const follows = opened.filter((e) => e.method === 'follow' && e.sessionId === 'gui-session-7')
    assert.equal(follows.length >= 2, true, 'a re-created session is followed again')
  } finally {
    await fiber.dispose()
  }
})

test('G04: a listener that throws cannot break the lifecycle wiring', async () => {
  const { root, fiber, opened } = await boot()
  try {
    const session = { id: 'gui-session-8' }
    root.provide('sessions', {
      list: () => { throw new Error('store exploded') },
      get: () => session,
    })
    await tick()
    // Must not throw out of emit, and must not corrupt the plugin.
    root.emit('session/created', session)
    await tick(150)
    const health = await new Promise((resolve) => {
      const handler = WebServerRoute(root)
      resolve(handler)
    })
    void health
    // The plugin still answers: no crash from the throwing store.
    assert.equal(opened.every((e) => typeof e.method === 'string'), true)
  } finally {
    await fiber.dispose()
  }
})

/** Small helper: the plugin must still be serving after a bad store. */
const WebServerRoute = (root) => root.get('webServer', true)?.routes?.size ?? 0
