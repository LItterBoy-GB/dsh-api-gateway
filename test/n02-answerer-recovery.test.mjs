/**
 * S1 N02: the remote answerer must not claim to be live before it is.
 *
 * The review found three gaps:
 *   1. `mountRemote()` returns as soon as the stream OPEN resolves, so the caller
 *      marks itself "remote" before the host's `ready` frame ever arrives;
 *   2. a pump that dies (stream ends, malformed first frame, transport error) only
 *      logs — nothing tells anyone the answerer is dead;
 *   3. there is no controlled recovery: once dead, question cards stop working
 *      while `/health` still says `remote`.
 *
 * These tests assert the required behaviour.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Answerer } from '../lib/answerer.js'

const tick = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms))

/** A carrier whose source is driven by the test (push frames, end the stream). */
const makeCarrier = ({ openDelayMs = 0 } = {}) => {
  const queue = []
  let waiter = null
  let closed = false
  const results = []
  const source = {
    async *[Symbol.asyncIterator]() {
      for (;;) {
        while (queue.length > 0) yield queue.shift()
        if (closed) return
        await new Promise((resolve) => { waiter = resolve })
      }
    },
  }
  let opens = 0
  return {
    results,
    opens: () => opens,
    carrier: {
      openStream: async () => {
        opens += 1
        if (openDelayMs > 0) await new Promise((r) => setTimeout(r, openDelayMs))
        return source
      },
      sendResult: async (args) => { results.push(args) },
    },
    push: (value) => { queue.push(value); if (waiter !== null) { waiter(); waiter = null } },
    end: () => { closed = true; if (waiter !== null) { waiter(); waiter = null } },
  }
}

/** Mount and feed `ready`, the way a real host does: the handshake needs both. */
const mountReady = async (answerer, harness, options) => {
  const mounting = answerer.mountRemote(harness.carrier, options)
  // Let the pump start before the frame arrives, then deliver the handshake.
  await tick(10)
  harness.push({ type: 'ready', clientId: options?.clientId ?? 'c1', host: {} })
  return mounting
}

test('N02: mountRemote resolves only after the ready frame arrives', async () => {
  const harness = makeCarrier()
  const answerer = new Answerer(() => {}, () => {})
  let mounted = false
  const mounting = answerer.mountRemote(harness.carrier).then(() => { mounted = true })
  await tick(40)
  assert.equal(mounted, false, 'the answerer is not live before the host says ready')
  harness.push({ type: 'ready', clientId: 'client-1', host: { home: '/h' } })
  await mounting
  assert.equal(mounted, true, 'ready completes the mount')
})

test('N02: a mount that never becomes ready is bounded and reports failure', async () => {
  const harness = makeCarrier()
  const answerer = new Answerer(() => {}, () => {})
  const outcome = await Promise.race([
    answerer.mountRemote(harness.carrier, { readyTimeoutMs: 120 }).then(() => 'mounted', (e) => 'rejected:' + String(e?.message ?? e)),
    new Promise((resolve) => setTimeout(() => resolve('hung'), 2000)),
  ])
  assert.notEqual(outcome, 'hung', 'a silent host must not hang the mount')
  assert.match(String(outcome), /rejected/, 'no ready means no live answerer')
})

test('N02: a stream that ends after ready is reported as not live', async () => {
  const harness = makeCarrier()
  const answerer = new Answerer(() => {}, () => {})
  await mountReady(answerer, harness)
  await tick(30)
  assert.equal(answerer.remoteStatus().state, 'live')
  harness.end()
  await tick(90)
  const status = answerer.remoteStatus()
  assert.notEqual(status.state, 'live', 'a dead pump must not keep reporting live')
  assert.ok(status.reason, 'the status carries why it stopped')
})

test('N02: a malformed first frame fails the mount instead of mounting silently', async () => {
  const harness = makeCarrier()
  const answerer = new Answerer(() => {}, () => {})
  const mounting = answerer.mountRemote(harness.carrier, { readyTimeoutMs: 400 })
  await tick(10)
  harness.push({ type: 'waterfall', event: 'user-questions/request', eventId: 'e', agentId: 's', request: {} })
  const outcome = await mounting.then(() => 'mounted', (e) => 'rejected:' + String(e?.message ?? e))
  assert.match(String(outcome), /rejected/, 'a stream that skips ready is not usable')
})

test('N02: the status transitions carry the failure reason', async () => {
  const harness = makeCarrier()
  const answerer = new Answerer(() => {}, () => {})
  const mounting = answerer.mountRemote(harness.carrier)
  await tick(20)
  assert.equal(answerer.remoteStatus().state, 'connecting', 'the stream is open but not ready yet')
  harness.push({ type: 'ready', clientId: 'c1', host: {} })
  await mounting
  await tick(20)
  assert.equal(answerer.remoteStatus().state, 'live')
  harness.end()
  await tick(90)
  assert.equal(answerer.remoteStatus().state, 'stopped')
})

test('N02: recovery after a dead pump reaches live again and can answer a new question', async () => {
  // Two carriers: the first dies, the second must be usable. Recovery goes through
  // a fresh mount rather than rebuilding the whole service.
  const first = makeCarrier()
  const second = makeCarrier()
  const broadcast = []
  const live = new Answerer((json) => broadcast.push(JSON.parse(json)), () => {})
  await mountReady(live, first, { clientId: 'old-client' })
  await tick(30)
  assert.equal(live.remoteStatus().state, 'live')
  first.end()
  await tick(90)
  assert.notEqual(live.remoteStatus().state, 'live')

  await mountReady(live, second, { clientId: 'new-client', generation: 2 })
  await tick(30)
  assert.equal(live.remoteStatus().state, 'live', 'a fresh mount restores live')

  // A question from the NEW generation must produce a card and be answerable.
  second.push({
    type: 'waterfall', event: 'user-questions/request', eventId: 'ev-new', agentId: 's1',
    request: { questions: [{ id: 'q1', question: 'still alive?', options: [{ label: 'yes' }] }] },
  })
  await tick(60)
  const card = broadcast.find((f) => f.method === 'question/requested')
  assert.ok(card, 'the recovered answerer still surfaces cards')
  live.settle({ rpcId: card.rpcId, result: { ok: true, value: { answer: { answers: [{ id: 'q1', selected: ['yes'] }] } } } })
  await tick(90)
  assert.deepEqual(second.results[0], {
    clientId: 'new-client',
    eventId: 'ev-new',
    outcome: { kind: 'result', value: { answers: [{ id: 'q1', selected: ['yes'] }] } },
  }, 'the result is claimed with the CURRENT clientId, not the dead one')
  assert.equal(first.results.length, 0, 'the dead generation is never used')
})
