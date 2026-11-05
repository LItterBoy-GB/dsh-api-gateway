/**
 * B2 lifecycle tests: every stream path must end deterministically.
 *
 * The review plan rejected "counter only" assertions, so these tests assert that
 * cancellation actually unblocks a pending `next()` (or is bounded when the
 * iterator refuses to cooperate), and that late opens are released rather than
 * registered.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readHistory } from '../lib/adapter.js'
import { ControlBridge, FollowRegistry } from '../lib/streams.js'
import { makeTrackedStream, makeStreamer, settlesWithin } from '../scripts/validation/lib/tracked-stream.mjs'

const snapshot = (extra = {}) => ({
  type: 'snapshot',
  cursor: 'c1',
  hasMore: false,
  records: [{ type: 'event', event: { type: 'turn/start', seq: 1, data: { turn: 1 } } }],
  projections: null,
  ...extra,
})

const tick = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms))

// ---------- readHistory: short-lived stream must always be released ----------

test('readHistory releases the iterator when the snapshot arrives', async () => {
  const { stream, stats } = makeTrackedStream({ frames: [snapshot()] })
  const value = await readHistory({ stream: async () => stream }, 's1')
  assert.equal(value.events.length, 1)
  assert.equal(stats.deliveries, 1)
  assert.equal(stats.returns, 1, 'the iterator is returned, not abandoned')
})

test('readHistory aborts a first frame that never arrives', async () => {
  const { stream, stats } = makeTrackedStream({ mode: 'before-first-frame' })
  const controller = new AbortController()
  // Cancellation must REJECT the read (never resolve as an empty history) and
  // must release the blocked stream. Both halves are asserted.
  const pending = readHistory({ stream: async () => stream }, 's1', { signal: controller.signal })
  const observed = pending.then(
    () => ({ settled: 'resolved' }),
    (error) => ({ settled: 'rejected', message: String(error?.message ?? error) }),
  )
  await tick(20)
  controller.abort()
  const outcome = await settlesWithin(observed, 2000)
  assert.equal(outcome.timedOut, false, 'cancellation must settle the read instead of hanging')
  assert.equal(outcome.value.settled, 'rejected', 'an aborted read is a failure, not an empty snapshot')
  // The finally block runs after the rejection settles.
  await tick(30)
  assert.equal(stats.returns, 1, 'the blocked stream is released after cancellation')
})

test('readHistory releases the stream when the first frame is malformed', async () => {
  const { stream, stats } = makeTrackedStream({ frames: [{ type: 'event', event: { type: 'turn/start', seq: 1 } }] })
  await assert.rejects(() => readHistory({ stream: async () => stream }, 's1'), /expected snapshot/)
  assert.equal(stats.returns, 1)
})

test('readHistory releases the stream when it closes with no frame at all', async () => {
  const { stream, stats } = makeTrackedStream({ frames: [], mode: 'end' })
  await assert.rejects(() => readHistory({ stream: async () => stream }, 's1'), /without a snapshot frame/)
  assert.equal(stats.returns, 1)
})

test('readHistory survives an iterator whose return() never settles (bounded cleanup)', async () => {
  const { stream, stats } = makeTrackedStream({ frames: [snapshot()], mode: 'uncooperative' })
  const started = Date.now()
  const value = await readHistory({ stream: async () => stream }, 's1', { cleanupTimeoutMs: 120 })
  const elapsed = Date.now() - started
  assert.equal(value.events.length, 1, 'the snapshot is still returned')
  assert.ok(elapsed < 1500, `cleanup must be bounded, took ${elapsed}ms`)
  assert.equal(stats.returns, 1, 'return was attempted exactly once')
})

test('readHistory passes its own signal and never cancels the session', async () => {
  const { stream } = makeTrackedStream({ frames: [snapshot()] })
  const seen = []
  await readHistory({ stream: async (request) => { seen.push(request); return stream } }, 's1')
  assert.ok(seen[0].signal instanceof AbortSignal, 'the follow open is cancellable')
  assert.equal(seen[0].method, 'follow', 'a history read only ever opens follow, never cancel')
})

test('readHistory reports hasMore rather than hiding truncation', async () => {
  const { stream } = makeTrackedStream({ frames: [snapshot({ hasMore: true })] })
  const value = await readHistory({ stream: async () => stream }, 's1')
  assert.equal(value.hasMore, true)
})

test('readHistory refuses to start when the caller already aborted', async () => {
  const controller = new AbortController()
  controller.abort()
  let opened = 0
  await assert.rejects(
    () => readHistory({ stream: async () => { opened += 1; return makeTrackedStream({ frames: [snapshot()] }).stream } }, 's1', { signal: controller.signal }),
    /aborted/,
  )
  assert.equal(opened, 0, 'no stream is opened for an already-cancelled read')
})

// ---------- FollowRegistry: open-time and close-time cancellation ----------

test('FollowRegistry.close releases the stream and unblocks a pending next', async () => {
  const { stream, stats } = makeTrackedStream({ frames: [snapshot()], mode: 'after-first-frame' })
  const registry = new FollowRegistry(makeStreamer([{ stream }]), () => {}, () => {}, false, 200)
  registry.ensure('s1')
  await tick(50)
  assert.deepEqual(registry.known(), ['s1'])
  const closed = await registry.close('s1')
  assert.equal(closed, true)
  assert.deepEqual(registry.known(), [])
  assert.equal(stats.returns, 1)
})

test('FollowRegistry.dispose releases every session and refuses new ones', async () => {
  const a = makeTrackedStream({ frames: [snapshot()], mode: 'after-first-frame' })
  const b = makeTrackedStream({ frames: [snapshot()], mode: 'after-first-frame' })
  const streamer = makeStreamer([{ stream: a.stream }, { stream: b.stream }])
  const registry = new FollowRegistry(streamer, () => {}, () => {}, false, 200)
  registry.ensure('s1')
  registry.ensure('s2')
  await tick(50)
  assert.equal(registry.known().length, 2)
  await registry.dispose()
  assert.deepEqual(registry.known(), [])
  assert.equal(a.stats.returns, 1)
  assert.equal(b.stats.returns, 1)
  registry.ensure('s3')
  await tick(30)
  assert.equal(streamer.calls.length, 2, 'a disposed registry opens nothing new')
})

test('a stream that arrives after disposal is released, not registered', async () => {
  const { stream, stats } = makeTrackedStream({ frames: [snapshot()] })
  let releaseOpen
  const streamer = {
    calls: [],
    stream: async (request) => {
      streamer.calls.push(request)
      await new Promise((resolve) => { releaseOpen = resolve })
      return stream
    },
  }
  const registry = new FollowRegistry(streamer, () => {}, () => {}, false, 200)
  registry.ensure('s1')
  await tick(20)
  assert.deepEqual(registry.pendingOpens(), ['s1'], 'the open is in flight')
  await registry.dispose()
  releaseOpen() // the host finally answers
  await tick(80)
  assert.equal(stats.returns, 1, 'the late stream is cleaned up')
  assert.deepEqual(registry.known(), [], 'and never registered')
  assert.equal(registry.stats.lateOpens, 1)
})

test('a stale pump cannot evict a newer registration for the same session', async () => {
  const first = makeTrackedStream({ frames: [snapshot()], mode: 'after-first-frame' })
  const second = makeTrackedStream({ frames: [snapshot()], mode: 'after-first-frame' })
  const streams = [{ stream: first.stream }, { stream: second.stream }]
  const streamer = makeStreamer(streams)
  const registry = new FollowRegistry(streamer, () => {}, () => {}, false, 200)
  registry.ensure('s1')
  await tick(50)
  // Force a second registration by closing the map entry without ending the pump.
  await registry.close('s1')
  registry.ensure('s1')
  await tick(80)
  assert.deepEqual(registry.known(), ['s1'], 'the new registration survives the old pump finishing')
  await registry.dispose()
})

test('close() during an in-flight open marks it so the late stream is dropped', async () => {
  const { stream, stats } = makeTrackedStream({ frames: [snapshot()] })
  let releaseOpen
  const streamer = { calls: [], stream: async (request) => { streamer.calls.push(request); await new Promise((r) => { releaseOpen = r }); return stream } }
  const registry = new FollowRegistry(streamer, () => {}, () => {}, false, 200)
  registry.ensure('s1')
  await tick(20)
  const closed = await registry.close('s1')
  assert.equal(closed, true, 'close reports that an open was pending')
  releaseOpen()
  await tick(80)
  assert.equal(stats.returns, 1)
  assert.deepEqual(registry.known(), [])
})

test('an uncooperative follow iterator does not hang dispose', async () => {
  const { stream } = makeTrackedStream({ frames: [snapshot()], mode: 'uncooperative' })
  const registry = new FollowRegistry(makeStreamer([{ stream }]), () => {}, () => {}, false, 120)
  registry.ensure('s1')
  await tick(50)
  const started = Date.now()
  await registry.dispose()
  assert.ok(Date.now() - started < 1500, 'dispose is bounded')
  assert.ok(registry.stats.cleanupsTimedOut >= 1, 'the timeout is recorded, not hidden')
})

// ---------- ControlBridge ----------

test('ControlBridge.dispose aborts a blocked stream and stops reconnecting', async () => {
  const opened = []
  const bridge = new ControlBridge(
    {
      stream: async (request) => {
        opened.push(request)
        const tracked = makeTrackedStream({ frames: [{ type: 'baseline', value: { projections: {} } }], mode: 'after-first-frame' })
        return tracked.stream
      },
    },
    () => {},
    () => {},
    20,
    120,
  )
  bridge.start()
  await tick(50)
  assert.equal(bridge.isRunning(), true)
  const opensBefore = opened.length
  await bridge.dispose()
  assert.equal(bridge.isRunning(), false, 'dispose ends the pump')
  await tick(120)
  assert.equal(opened.length, opensBefore, 'no reconnect after dispose')
  assert.ok(opened[0].signal instanceof AbortSignal, 'the control open is cancellable')
  assert.ok(bridge.stats.aborted >= 1)
})

test('ControlBridge reconnects after the host ends the stream, with a fresh generation', async () => {
  let iteration = 0
  const bridge = new ControlBridge(
    {
      stream: async () => {
        iteration += 1
        const mine = iteration
        return (async function* () {
          yield { type: 'baseline', value: { projections: {} } }
          if (mine === 1) return // end the first generation immediately
          await new Promise(() => {}) // the second stays open until dispose aborts it
        })()
      },
    },
    () => {},
    () => {},
    10,
    100,
  )
  bridge.start()
  await tick(120)
  assert.ok(iteration >= 2, 'the control stream reopens after the host ends it')
  await bridge.dispose()
  const settled = iteration
  await tick(120)
  assert.equal(iteration, settled, 'and stops reconnecting once disposed')
})

test('ControlBridge.start is idempotent while a stream is running', async () => {
  let opens = 0
  const bridge = new ControlBridge(
    { stream: async () => { opens += 1; const t = makeTrackedStream({ frames: [{ type: 'baseline', value: { projections: {} } }], mode: 'after-first-frame' }); return t.stream } },
    () => {}, () => {}, 10, 100,
  )
  bridge.start()
  await tick(30)
  bridge.start()
  await tick(30)
  assert.equal(opens, 1, 'a running bridge does not open a second control stream')
  await bridge.dispose()
})
