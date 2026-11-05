/**
 * ohdsh-api-facade — host call boundary (0.2.x Peer plumbing).
 *
 * Why this module exists: DSH 0.2.x made every Typert dispatch require a live
 * "Peer" — the gateway runs `assertPeerLive(request.peer, …)` and reads
 * `peer.signal`, and forwarded Remote events additionally demand
 * `interactions: 'answer'` plus owner identity on `$events/result`. Passing
 * `{namespace, method, args, signal}` alone fails with
 * "Cannot read properties of undefined (reading 'signal')" on every call.
 *
 * So all host traffic goes through here instead of scattering peer creation over
 * call sites:
 *   - one owner Peer per plugin lifetime, shared by unary calls, follow/control
 *     streams, the `$events` wire stream and its result delivery — the gateway
 *     compares Peer identity (`client.peer !== peer`) for `$events/result`;
 *   - older hosts that expose no `createPeer` keep receiving the proven
 *     peer-less request shape (0.1.x corridor), decided by capability, not by
 *     version guessing or function arity;
 *   - the peer is created on demand and disposed with the plugin, so it never
 *     outlives the composition row that asked for it.
 *
 * Errors are classified (`HostCallError`) so callers can tell "host refused the
 * call", "peer unavailable" and "transport failed" apart instead of reporting a
 * single opaque failure.
 */
import type { Context } from '@deepseek-ai/cordis'

/** One in-process Remote request, exactly as the host descriptor names its args. */
export interface InvokeRemoteRequest {
  readonly namespace: string
  readonly method: string
  readonly args: Readonly<Record<string, unknown>>
  readonly signal?: AbortSignal
}

/**
 * The host's forwarded-event gateway surface (`typertGateway.wireStream`).
 * `open` gained the duplex `(endpoint, payload, uplink, peer, signal)` shape on
 * 0.2.0; the older `(endpoint, payload, signal)` shots the signal into the
 * uplink slot, which is why the arity check is kept next to the capability check
 * rather than standing alone.
 */
interface WireStreamSurface {
  open?: (endpoint: string, payload: unknown, ...rest: unknown[]) => Promise<AsyncIterable<unknown>>
}

/** The in-process Remote dispatcher (`ctx.typertGateway`). */
export interface GatewaySurface {
  invoke?: (request: InvokeRemoteRequest) => Promise<unknown>
  stream?: (request: InvokeRemoteRequest) => Promise<AsyncIterable<unknown>>
  wireStream?: WireStreamSurface
}

/** A peer this plugin owns. Only the fields the gateway actually reads are typed. */
export interface OwnedPeer {
  readonly id: string
  readonly signal: AbortSignal
  readonly principal: { readonly kind: string }
  readonly interactions?: string
  dispose: () => Promise<void>
}

/** The host connection service able to mint in-process Peers. */
interface PeerFactory {
  createPeer?: (options: { principal: { kind: 'owner' }; interactions: 'answer' }) => OwnedPeer
}

/** The shared-channel Fetch carrier used to deliver `$events/result`. */
interface SharedFetch {
  fetch?: (request: Request, peer?: OwnedPeer) => Promise<Response>
}


/**
 * Why a host call failed.
 *
 * Documented here rather than with per-member JSDoc: `tsc` emits a union written
 * with inline member comments as `export type X = ` followed by the comments,
 * which leaves trailing whitespace in the generated declaration and makes
 * `git show --check` fail on a build artifact.
 *
 * - `gateway-unavailable`: the host tree does not expose the gateway at all.
 * - `peer-unavailable`: the host requires a peer and none could be created.
 * - `peer-disposed`: the peer existed and was disposed (unload / lost connection).
 * - `call-rejected`: the host refused the call (`result.ok:false` or a thrown
 *   business error).
 * - `result-rejected`: `$events/result` was refused by the gateway own policy.
 * - `transport`: the call could not be delivered at all.
 */
export type HostCallFailure =
  | 'gateway-unavailable'
  | 'peer-unavailable'
  | 'peer-disposed'
  | 'call-rejected'
  | 'result-rejected'
  | 'transport'

export class HostCallError extends Error {
  constructor(
    readonly failure: HostCallFailure,
    message: string,
    readonly detail?: { status?: number; code?: string; body?: string },
  ) {
    super(message)
    this.name = 'HostCallError'
  }
}

/** Options for one plugin-lifetime bridge. */
export interface HostBridgeOptions {
  /** Resolve the composed host services; must not throw for absent services. */
  services: () => { gateway: GatewaySurface | undefined; connection: PeerFactory | SharedFetch | undefined; peerFactory: PeerFactory | undefined }
  /** Absolute URL the `$events/result` RPC is posted to. */
  resultUrl: string
  /** Diagnostic sink (never receives credentials or question text). */
  log?: (line: string) => void
}

/**
 * Owns the Peer and funnels every host operation through it.
 *
 * A bridge is created per plugin apply. `dispose()` aborts outstanding work and
 * releases the Peer; it is idempotent and awaited by the plugin teardown.
 */
export class HostBridge {
  #peer: OwnedPeer | null = null
  #peerFailure: string | null = null
  #disposed = false

  constructor(private readonly options: HostBridgeOptions) {}

  /** Whether the host needs a Peer at all (0.2.x) or accepts peer-less calls. */
  requiresPeer(): boolean {
    return this.options.services().peerFactory?.createPeer !== undefined
  }

  /** Whether this bridge currently holds a usable Peer. */
  hasPeer(): boolean {
    return this.#peer !== null && !this.#peer.signal.aborted
  }

  /** Diagnostic: why peer creation failed, when it did. */
  peerError(): string | null {
    return this.#peerFailure
  }

  /**
   * The owner Peer, created once and reused.
   * @throws HostCallError `peer-disposed` after teardown, `peer-unavailable` when
   *   the host needs a Peer but never exposed `createPeer`.
   */
  peer(): OwnedPeer | null {
    if (this.#disposed) throw new HostCallError('peer-disposed', 'the plugin host bridge has been disposed')
    if (this.#peer !== null && !this.#peer.signal.aborted) return this.#peer
    const factory = this.options.services().peerFactory
    if (factory?.createPeer === undefined) {
      // Older host: peer-less dispatch is the proven shape, not a degradation.
      return null
    }
    try {
      const created = factory.createPeer({ principal: { kind: 'owner' }, interactions: 'answer' })
      this.#peer = created
      this.#peerFailure = null
      return created
    } catch (error) {
      this.#peerFailure = String((error as Error)?.message ?? error)
      throw new HostCallError('peer-unavailable', `host peer creation failed: ${this.#peerFailure}`)
    }
  }

  /** One unary Remote call with the peer attached when the host requires it. */
  async invoke(request: InvokeRemoteRequest): Promise<unknown> {
    const gateway = this.#gateway()
    if (gateway.invoke === undefined) {
      throw new HostCallError('gateway-unavailable', 'host typertGateway.invoke is not available')
    }
    const peer = this.peer()
    const shaped = peer === null ? request : { ...request, peer }
    try {
      return await gateway.invoke(shaped as InvokeRemoteRequest)
    } catch (error) {
      throw this.#classify(error, 'invoke')
    }
  }

  /** Open one Remote stream with the peer attached when the host requires it. */
  async stream(request: InvokeRemoteRequest): Promise<AsyncIterable<unknown>> {
    const gateway = this.#gateway()
    if (gateway.stream === undefined) {
      throw new HostCallError('gateway-unavailable', 'host typertGateway.stream is not available')
    }
    const peer = this.peer()
    const shaped = peer === null ? request : { ...request, peer }
    try {
      return await gateway.stream(shaped as InvokeRemoteRequest)
    } catch (error) {
      throw this.#classify(error, 'stream')
    }
  }

  /**
   * Open the `$events` wire stream.
   * @param endpoint - gateway stream endpoint (`$events`).
   * @param payload - `{args:{}}` per the gateway protocol.
   * @param signal - generation cancellation.
   */
  async openEvents(endpoint: string, payload: unknown, signal: AbortSignal): Promise<AsyncIterable<unknown>> {
    const gateway = this.#gateway()
    const open = gateway.wireStream?.open
    if (open === undefined) {
      throw new HostCallError('gateway-unavailable', 'host typertGateway.wireStream.open is not available')
    }
    const peer = this.peer()
    try {
      // Two verified signatures: 0.1.x `(endpoint, payload, signal)` and 0.2.x
      // `(endpoint, payload, uplink, peer, signal)`. $events is downlink-only, so
      // the uplink slot stays undefined.
      return peer === null
        ? await open(endpoint, payload, signal)
        : await open(endpoint, payload, undefined, peer, signal)
    } catch (error) {
      throw this.#classify(error, 'openEvents')
    }
  }

  /**
   * Deliver one `$events/result` outcome.
   *
   * Deliberately strict: a 2xx HTTP response is not success. The gateway can
   * answer 403 (`interactions-forbidden`, wrong/foreign Peer) or return
   * `result.ok:false` inside HTTP 200, and both mean the answer did NOT reach the
   * waiting turn. Only a `server-response` envelope with `result.ok === true`
   * counts, so the caller can refuse to broadcast a false "answered".
   *
   * @param args - `{clientId, eventId, outcome}` per the gateway protocol.
   * @param signal - generation cancellation.
   */
  async sendEventResult(args: unknown, signal: AbortSignal): Promise<void> {
    const shared = this.#sharedFetch()
    if (shared.fetch === undefined) {
      throw new HostCallError('gateway-unavailable', 'host connection shared fetch handler is not available')
    }
    const peer = this.peer()
    const request = new Request(this.options.resultUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        rpcId: `apigw-result-${Math.random().toString(16).slice(2, 10)}`,
        method: '$events/result',
        payload: { args },
      }),
      signal,
    })
    let response: Response
    try {
      // The handler signature is (request, peer) — the peer is the SECOND
      // argument, and it rejects a non-owner before the route runs.
      response = await shared.fetch(request, peer ?? undefined)
    } catch (error) {
      throw this.#classify(error, 'sendEventResult')
    }
    const body = await response.text()
    if (!response.ok) {
      throw new HostCallError('result-rejected', `$events/result: HTTP ${response.status}`, {
        status: response.status,
        body: body.slice(0, 400),
      })
    }
    let parsed: { type?: unknown; result?: { ok?: unknown; error?: { code?: unknown; message?: unknown } } } | null = null
    try {
      parsed = JSON.parse(body) as typeof parsed
    } catch {
      throw new HostCallError('result-rejected', '$events/result: response is not JSON', { body: body.slice(0, 400) })
    }
    const envelope = parsed as { type?: unknown; result?: { ok?: unknown; error?: { code?: unknown; message?: unknown } } } | null
    if (envelope?.type !== 'server-response' || envelope.result?.ok !== true) {
      const code = typeof envelope?.result?.error?.code === 'string' ? envelope.result.error.code : undefined
      const message = typeof envelope?.result?.error?.message === 'string' ? envelope.result.error.message : 'unknown rejection'
      throw new HostCallError('result-rejected', `$events/result rejected: ${message}`, { status: response.status, code })
    }
  }

  /**
   * Release the Peer and refuse further calls.
   * Idempotent; a failing dispose is reported, never thrown at teardown.
   */
  async dispose(): Promise<void> {
    if (this.#disposed) return
    this.#disposed = true
    const peer = this.#peer
    this.#peer = null
    if (peer === null) return
    try {
      await peer.dispose()
    } catch (error) {
      this.options.log?.(`[ohdsh-api-facade] peer dispose failed: ${String((error as Error)?.message ?? error)}`)
    }
  }

  #gateway(): GatewaySurface {
    const gateway = this.options.services().gateway
    if (gateway === undefined) {
      throw new HostCallError('gateway-unavailable', 'host typertGateway is not available')
    }
    return gateway
  }

  #sharedFetch(): SharedFetch {
    const shared = this.options.services().connection
    if (shared === undefined || (shared as SharedFetch).fetch === undefined) {
      throw new HostCallError('gateway-unavailable', 'host connection shared fetch handler is not available')
    }
    return shared as SharedFetch
  }

  /** Keep business error identity, wrap only transport-level surprises. */
  #classify(error: unknown, phase: string): HostCallError {
    if (error instanceof HostCallError) return error
    const code = (error as { code?: unknown })?.code
    const message = String((error as Error)?.message ?? error)
    if (typeof code === 'string') {
      return new HostCallError('call-rejected', `${phase}: ${message}`, { code })
    }
    if ((error as Error)?.name === 'AbortError' || /aborted/i.test(message)) {
      return new HostCallError('transport', `${phase}: cancelled`)
    }
    return new HostCallError('transport', `${phase}: ${message}`)
  }
}
