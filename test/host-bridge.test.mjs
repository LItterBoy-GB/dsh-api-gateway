/**
 * HostBridge: the 0.2.x Peer contract and the strict result confirmation.
 *
 * The gateway compares Peer identity on `$events/result` and refuses anything
 * that is not a live owner Peer with `interactions:'answer'`, so these tests
 * assert the call shape at the boundary (a fake dispatcher) rather than trusting
 * a 200 to mean success.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { HostBridge, HostCallError } from '../lib/host-bridge.js'

/** A dispatcher double that records every shaped request. */
const makeGateway = ({ invokeResult = { ok: true }, streamFrames = [], openEventsFrames = [] } = {}) => {
  const calls = { invoke: [], stream: [], openEvents: [], results: [] }
  const gateway = {
    invoke: async (request) => { calls.invoke.push(request); return invokeResult },
    stream: async (request) => {
      calls.stream.push(request)
      return (async function* () { for (const frame of streamFrames) yield frame })()
    },
    wireStream: {
      // 0.2.x arity: (endpoint, payload, uplink, peer, signal)
      open: async (endpoint, payload, uplink, peer, signal) => {
        calls.openEvents.push({ endpoint, payload, uplink, peer, signal })
        return (async function* () { for (const frame of openEventsFrames) yield frame })()
      },
    },
  }
  return { gateway, calls }
}

const makePeer = () => {
  const controller = new AbortController()
  const peer = {
    id: 'peer-1',
    signal: controller.signal,
    principal: { kind: 'owner' },
    interactions: 'answer',
    disposed: 0,
    dispose: async () => { peer.disposed += 1; controller.abort(new Error('disposed')) },
  }
  return peer
}

const makeServices = ({ gateway, peer, resultBody, resultStatus = 200 } = {}) => {
  const created = []
  const resultCalls = []
  const connection = {
    createPeer: () => { if (peer === undefined) throw new Error('no peer'); created.push(peer); return peer },
    createSharedFetchHandler: () => ({
      fetch: async (request, suppliedPeer) => {
        resultCalls.push({ request, peer: suppliedPeer })
        const body = typeof resultBody === 'function' ? resultBody() : resultBody
        return new Response(body ?? '{"type":"server-response","result":{"ok":true}}', { status: resultStatus })
      },
    }),
  }
  // `connection` in HostBridgeOptions is the shared Fetch carrier (what
  // index.ts passes after createSharedFetchHandler('/api')); peerFactory is the
  // connection service that mints Peers.
  const shared = connection.createSharedFetchHandler('/api')
  return {
    created,
    resultCalls,
    services: () => ({ gateway, connection: shared, peerFactory: connection }),
  }
}

test('invoke attaches the owner Peer when the host exposes createPeer', async () => {
  const { gateway, calls } = makeGateway()
  const peer = makePeer()
  const { services, created } = makeServices({ gateway, peer })
  const bridge = new HostBridge({ services, resultUrl: 'http://ohdsh-internal/api/$events/result' })

  await bridge.invoke({ namespace: 'session', method: 'list', args: { _request: {} } })
  assert.equal(calls.invoke.length, 1)
  assert.equal(calls.invoke[0].peer, peer, 'the peer must be the created object, not a copy')
  assert.deepEqual(calls.invoke[0].args, { _request: {} })

  await bridge.invoke({ namespace: 'session', method: 'list', args: {} })
  assert.equal(created.length, 1, 'one Peer per bridge lifetime, reused')
  await bridge.dispose()
})

test('invoke stays peer-less on hosts without createPeer (0.1.x corridor)', async () => {
  const { gateway, calls } = makeGateway()
  const services = () => ({ gateway, connection: undefined, peerFactory: undefined })
  const bridge = new HostBridge({ services, resultUrl: 'http://ohdsh-internal/api/$events/result' })
  await bridge.invoke({ namespace: 'session', method: 'list', args: {} })
  assert.equal(calls.invoke[0].peer, undefined, 'the proven legacy shape carries no peer key value')
  assert.equal('peer' in calls.invoke[0], false, 'and no peer key at all')
})

test('stream and openEvents carry the same Peer object as invoke', async () => {
  const { gateway, calls } = makeGateway()
  const peer = makePeer()
  const { services } = makeServices({ gateway, peer })
  const bridge = new HostBridge({ services, resultUrl: 'http://ohdsh-internal/api/$events/result' })

  await bridge.invoke({ namespace: 'session', method: 'list', args: {} })
  await bridge.stream({ namespace: 'session', method: 'follow', args: {} })
  const controller = new AbortController()
  await bridge.openEvents('$events', { args: {} }, controller.signal)

  assert.equal(calls.stream[0].peer, peer)
  assert.equal(calls.openEvents[0].peer, peer, '$events must present the same identity as result delivery')
  assert.equal(calls.openEvents[0].uplink, undefined, 'a downlink-only stream passes no uplink')
  assert.equal(calls.openEvents[0].signal, controller.signal, 'the caller signal is preserved')
})

test('openEvents keeps the 3-argument shape on a host whose open is not duplex', async () => {
  const seen = []
  const gateway = {
    wireStream: {
      async open(...args) { seen.push(args); return (async function* () {})() },
    },
  }
  // A legacy open whose declared arity is 3, with no createPeer on the host.
  const legacyOpen = async (endpoint, payload, signal) => (async function* () {})()
  gateway.wireStream.open = async function (endpoint, payload, signal) { seen.push([endpoint, payload, signal]); return (async function* () {})() }
  assert.equal(legacyOpen.length, 3)
  const services = () => ({ gateway, connection: undefined, peerFactory: undefined })
  const bridge = new HostBridge({ services, resultUrl: 'http://ohdsh-internal/api/$events/result' })
  const controller = new AbortController()
  await bridge.openEvents('$events', { args: {} }, controller.signal)
  assert.deepEqual(seen[0], ['$events', { args: {} }, controller.signal])
})

test('peer creation failure is reported as peer-unavailable, not a silent downgrade', async () => {
  const { gateway } = makeGateway()
  const connection = {
    createPeer: () => { throw new Error('connection scope disposed') },
    createSharedFetchHandler: () => ({ fetch: async () => new Response('{}') }),
  }
  const logs = []
  const bridge = new HostBridge({
    services: () => ({ gateway, connection, peerFactory: connection }),
    resultUrl: 'http://ohdsh-internal/api/$events/result',
    log: (line) => logs.push(line),
  })
  await assert.rejects(
    () => bridge.invoke({ namespace: 'session', method: 'list', args: {} }),
    (error) => error instanceof HostCallError && error.failure === 'peer-unavailable',
  )
  assert.match(bridge.peerError(), /connection scope disposed/)
})

test('a disposed peer is never reused for the next call', async () => {
  const { gateway, calls } = makeGateway()
  const peer = makePeer()
  const { services, created } = makeServices({ gateway, peer })
  const bridge = new HostBridge({ services, resultUrl: 'http://ohdsh-internal/api/$events/result' })
  await bridge.invoke({ namespace: 'session', method: 'list', args: {} })
  await peer.dispose() // the host disposed it underneath us
  await bridge.invoke({ namespace: 'session', method: 'list', args: {} })
  assert.equal(created.length, 2, 'an aborted peer is replaced rather than reused')
  assert.equal(calls.invoke[1].peer, peer)
})

test('dispose aborts the peer and refuses later calls', async () => {
  const { gateway } = makeGateway()
  const peer = makePeer()
  const { services } = makeServices({ gateway, peer })
  const bridge = new HostBridge({ services, resultUrl: 'http://ohdsh-internal/api/$events/result' })
  await bridge.invoke({ namespace: 'session', method: 'list', args: {} })
  await bridge.dispose()
  assert.equal(peer.disposed, 1)
  await assert.rejects(
    () => bridge.invoke({ namespace: 'session', method: 'list', args: {} }),
    (error) => error.failure === 'peer-disposed',
  )
  await bridge.dispose() // idempotent
  assert.equal(peer.disposed, 1)
})

test('sendEventResult confirms on a server-response envelope with ok:true', async () => {
  const { gateway } = makeGateway()
  const peer = makePeer()
  const { services, resultCalls } = makeServices({ gateway, peer })
  const bridge = new HostBridge({ services, resultUrl: 'http://ohdsh-internal/api/$events/result' })
  const controller = new AbortController()
  await bridge.sendEventResult({ clientId: 'c1', eventId: 'e1', outcome: { kind: 'result', value: { answers: [] } } }, controller.signal)
  assert.equal(resultCalls.length, 1)
  assert.equal(resultCalls[0].peer, peer, 'the peer is the SECOND fetch argument')
  assert.match(resultCalls[0].request.url, /^http:\/\/ohdsh-internal\/api\/\$events\/result$/)
  assert.equal(resultCalls[0].request.url, 'http://ohdsh-internal/api/$events/result', 'an absolute URL is required by the handler')
})

test('an HTTP 200 carrying result.ok:false is a rejection, not success', async () => {
  const { gateway } = makeGateway()
  const peer = makePeer()
  const { services } = makeServices({
    gateway,
    peer,
    resultBody: JSON.stringify({ type: 'server-response', rpcId: 'r', result: { ok: false, error: { code: 'gateway/interactions-forbidden', message: 'denied' } } }),
  })
  const bridge = new HostBridge({ services, resultUrl: 'http://ohdsh-internal/api/$events/result' })
  await assert.rejects(
    () => bridge.sendEventResult({ clientId: 'c', eventId: 'e', outcome: { kind: 'next' } }, new AbortController().signal),
    (error) => error.failure === 'result-rejected' && error.detail.code === 'gateway/interactions-forbidden',
  )
})

test('a 403 from the gateway is classified separately from a business rejection', async () => {
  const { gateway } = makeGateway()
  const peer = makePeer()
  const { services } = makeServices({ gateway, peer, resultStatus: 403, resultBody: 'forbidden' })
  const bridge = new HostBridge({ services, resultUrl: 'http://ohdsh-internal/api/$events/result' })
  await assert.rejects(
    () => bridge.sendEventResult({ clientId: 'c', eventId: 'e', outcome: { kind: 'next' } }, new AbortController().signal),
    (error) => error.failure === 'result-rejected' && error.detail.status === 403,
  )
})

test('a malformed result body is rejected instead of being treated as confirmed', async () => {
  const { gateway } = makeGateway()
  const peer = makePeer()
  const { services } = makeServices({ gateway, peer, resultBody: 'not json' })
  const bridge = new HostBridge({ services, resultUrl: 'http://ohdsh-internal/api/$events/result' })
  await assert.rejects(
    () => bridge.sendEventResult({ clientId: 'c', eventId: 'e', outcome: { kind: 'next' } }, new AbortController().signal),
    (error) => error.failure === 'result-rejected' && /not JSON/.test(error.message),
  )
})

test('a missing gateway is gateway-unavailable, keeping error identity', async () => {
  const bridge = new HostBridge({ services: () => ({ gateway: undefined, connection: undefined, peerFactory: undefined }), resultUrl: 'http://ohdsh-internal/api/$events/result' })
  await assert.rejects(
    () => bridge.invoke({ namespace: 'session', method: 'list', args: {} }),
    (error) => error.failure === 'gateway-unavailable',
  )
})

test('business errors keep their host code so callers can report them', async () => {
  const gateway = {
    invoke: async () => { const error = new Error('session "x" not found'); error.code = 'session/not-found'; throw error },
  }
  const peer = makePeer()
  const { services } = makeServices({ gateway, peer })
  const bridge = new HostBridge({ services, resultUrl: 'http://ohdsh-internal/api/$events/result' })
  await assert.rejects(
    () => bridge.invoke({ namespace: 'session', method: 'list', args: {} }),
    (error) => error.failure === 'call-rejected' && error.detail.code === 'session/not-found',
  )
})
