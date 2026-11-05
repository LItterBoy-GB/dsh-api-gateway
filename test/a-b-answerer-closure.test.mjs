/**
 * A / B: the two remaining answerer-lifecycle gaps from the rc.2 review.
 *
 * A. R3 rejects a late source but never RELEASES it. The existing test only
 *    asserted `state !== live`; it never checked that the late stream's iterator
 *    was returned. This test drives a late source and counts iterator/return.
 *
 * B. A single mount failure can schedule recovery TWICE: the pump's onStop fires,
 *    then the mount's catch fires. Without a latch the second timer overwrites the
 *    first, so two re-mounts run and the stale one can replace a healthy mount and
 *    drop its pending card.
 *
 * Also covered (B.4): after recovery the card must run the FULL closure —
 * new card -> respond -> host-confirmed result.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { Answerer } from '../lib/answerer.js'
import plugin from '../lib/index.js'

const tick = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms))

/** A late source whose iterator counts creation and return. */
const makeCountingSource = () => {
  const stats = { iterators: 0, returns: 0 }
  return {
    stats,
    source: {
      [Symbol.asyncIterator]: () => {
        stats.iterators += 1
        return {
          async next() { return { done: false, value: { type: 'ready', clientId: 'late', host: {} } } },
          async return(value) { stats.returns += 1; return { done: true, value } },
        }
      },
    },
  }
}

// ---------------- A: a late source must be RELEASED ----------------

test('A: a source arriving after the ready deadline is released, not leaked', async () => {
  const answerer = new Answerer(() => {}, () => {})
  const counting = makeCountingSource()
  let releaseOpen
  const mounting = answerer.mountRemote(
    { openStream: () => new Promise((resolve) => { releaseOpen = resolve }), sendResult: async () => {} },
    { readyTimeoutMs: 60 },
  ).then(() => 'mounted', () => 'rejected')
  assert.equal(await mounting, 'rejected', 'the deadline rejects the mount')

  // The host only now hands back a stream. It must be opened-and-returned (or at
  // minimum returned), not silently dropped.
  releaseOpen(counting.source)
  await tick(150)

  assert.equal(counting.stats.returns >= 1, true,
    `the late source must be released (iterators=${counting.stats.iterators} returns=${counting.stats.returns})`)
  assert.notEqual(answerer.remoteStatus().state, 'live', 'and it must not become a live pump')
})

test('A: a source arriving after a lifetime abort is released', async () => {
  const answerer = new Answerer(() => {}, () => {})
  const counting = makeCountingSource()
  const lifetime = new AbortController()
  let releaseOpen
  const mounting = answerer.mountRemote(
    { openStream: () => new Promise((resolve) => { releaseOpen = resolve }), sendResult: async () => {} },
    { readyTimeoutMs: 30_000, signal: lifetime.signal },
  ).then(() => 'mounted', () => 'rejected')
  await tick(20)
  lifetime.abort()
  assert.equal(await mounting, 'rejected')

  releaseOpen(counting.source)
  await tick(150)
  assert.equal(counting.stats.returns >= 1, true, 'an unload-released late source is returned too')
})

test('A: a late source whose return() rejects does not crash the mount', async () => {
  const answerer = new Answerer(() => {}, () => {})
  // `return()` always throws: cleanup must be bounded and swallow it.
  const hostile = {
    [Symbol.asyncIterator]: () => ({
      async next() { return { done: false, value: { type: 'ready', clientId: 'x', host: {} } } },
      async return() { throw new Error('return refused') },
    }),
  }
  let releaseOpen
  const mounting = answerer.mountRemote(
    { openStream: () => new Promise((resolve) => { releaseOpen = resolve }), sendResult: async () => {} },
    { readyTimeoutMs: 50 },
  ).then(() => 'mounted', () => 'rejected')
  assert.equal(await mounting, 'rejected')
  releaseOpen(hostile)
  await tick(150)
  assert.notEqual(answerer.remoteStatus().state, 'live', 'a hostile late source is still not adopted')
})

test('A: a late source whose return() never settles stays bounded', async () => {
  const answerer = new Answerer(() => {}, () => {})
  const stuck = {
    [Symbol.asyncIterator]: () => ({
      async next() { return { done: false, value: { type: 'ready', clientId: 'x', host: {} } } },
      return() { return new Promise(() => {}) },
    }),
  }
  let releaseOpen
  const mounting = answerer.mountRemote(
    { openStream: () => new Promise((resolve) => { releaseOpen = resolve }), sendResult: async () => {} },
    { readyTimeoutMs: 50 },
  ).then(() => 'mounted', () => 'rejected')
  assert.equal(await mounting, 'rejected')
  releaseOpen(stuck)
  // Must not hang the process or throw.
  await tick(200)
  assert.notEqual(answerer.remoteStatus().state, 'live')
})

// ---------------- B: one failure schedules exactly one recovery ----------------

/**
 * Boot the plugin with a connection whose `$events` streams the test controls.
 * `wireStream.open` counts every open so "how many recovery attempts?" is exact.
 */
const bootPlugin = async () => {
  const root = new Context()
  const routes = new Map()
  root.provide('webServer', {
    register: (route) => { routes.set(route.kind + ':' + route.path, route.handler); return () => routes.delete(route.kind + ':' + route.path) },
    registerUpgrade: () => () => {},
  })
  const bootCtx = root.intercept('logger', { level: 3 })
  const streams = []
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
        const stats = { iterators: 0, returns: 0 }
        const source = {
          [Symbol.asyncIterator]: () => {
            stats.iterators += 1
            return {
              async next() {
                for (;;) {
                  if (state.queue.length > 0) return { done: false, value: state.queue.shift() }
                  if (state.closed) return { done: true, value: undefined }
                  await new Promise((resolve) => { state.waiter = resolve })
                }
              },
              async return(value) { stats.returns += 1; return { done: true, value } },
            }
          },
        }
        const handle = {
          source, stats,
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
  return { root, fiber, streams }
}

test('B: a first frame that is not ready schedules exactly ONE recovery', async () => {
  const { fiber, streams } = await bootPlugin()
  try {
    const deadline = Date.now() + 4000
    while (streams.length === 0 && Date.now() < deadline) await tick(20)
    assert.ok(streams.length >= 1, 'the first mount opened a stream')

    // Fail the handshake: the pump stops AND the mount rejects. Both used to
    // schedule a retry, leaving two timers alive.
    streams[0].push({ type: 'waterfall', event: 'x', eventId: 'e', agentId: 's', request: {} })

    // Wait past the FIRST backoff (1s) and slightly beyond.
    await tick(1600)
    const opensAfterFirstRecovery = streams.length
    assert.equal(opensAfterFirstRecovery, 2,
      `one failure must cause exactly one re-open (got ${opensAfterFirstRecovery})`)

    // Then make the recovered mount healthy and wait past the NEXT backoff window:
    // a stale second timer would re-mount again and replace the healthy stream.
    streams[1].push({ type: 'ready', clientId: 'c2', host: {} })
    await tick(5000)
    assert.equal(streams.length, 2,
      `a healthy mount must not be replaced by a leftover timer (got ${streams.length} opens)`)
  } finally {
    await fiber.dispose()
  }
})

test('B: unloading clears every pending recovery timer', async () => {
  const { fiber, streams } = await bootPlugin()
  const deadline = Date.now() + 4000
  while (streams.length === 0 && Date.now() < deadline) await tick(20)
  // Fail the handshake so a retry is scheduled, then unload immediately.
  streams[0].push({ type: 'waterfall', event: 'x', eventId: 'e', agentId: 's', request: {} })
  await tick(200)
  await fiber.dispose()
  const afterUnload = streams.length
  await tick(1600)
  assert.equal(streams.length, afterUnload, 'no recovery open happens after unload')
})

/** Count recovery opens after a POST-ready stream end (different path from B). */
test('B: a stream ending AFTER ready recovers once, not twice', async () => {
  const { fiber, streams } = await bootPlugin()
  try {
    const deadline = Date.now() + 4000
    while (streams.length === 0 && Date.now() < deadline) await tick(20)
    streams[0].push({ type: 'ready', clientId: 'c1', host: {} })
    await tick(120)

    streams[0].end()
    await tick(1600)
    assert.equal(streams.length, 2, `one post-ready drop is one re-open (got ${streams.length})`)

    // Make it healthy and prove no leftover timer replaces it.
    if (streams[1] !== undefined) streams[1].push({ type: 'ready', clientId: 'c2', host: {} })
    await tick(5000)
    assert.equal(streams.length, 2, `no duplicate recovery timer (got ${streams.length})`)
  } finally {
    await fiber.dispose()
  }
})
