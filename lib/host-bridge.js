export class HostCallError extends Error {
    failure;
    detail;
    constructor(failure, message, detail) {
        super(message);
        this.failure = failure;
        this.detail = detail;
        this.name = 'HostCallError';
    }
}
/**
 * Owns the Peer and funnels every host operation through it.
 *
 * A bridge is created per plugin apply. `dispose()` aborts outstanding work and
 * releases the Peer; it is idempotent and awaited by the plugin teardown.
 */
export class HostBridge {
    options;
    #peer = null;
    #peerFailure = null;
    #disposed = false;
    constructor(options) {
        this.options = options;
    }
    /** Whether the host needs a Peer at all (0.2.x) or accepts peer-less calls. */
    requiresPeer() {
        return this.options.services().peerFactory?.createPeer !== undefined;
    }
    /** Whether this bridge currently holds a usable Peer. */
    hasPeer() {
        return this.#peer !== null && !this.#peer.signal.aborted;
    }
    /** Diagnostic: why peer creation failed, when it did. */
    peerError() {
        return this.#peerFailure;
    }
    /**
     * The owner Peer, created once and reused.
     * @throws HostCallError `peer-disposed` after teardown, `peer-unavailable` when
     *   the host needs a Peer but never exposed `createPeer`.
     */
    peer() {
        if (this.#disposed)
            throw new HostCallError('peer-disposed', 'the plugin host bridge has been disposed');
        if (this.#peer !== null && !this.#peer.signal.aborted)
            return this.#peer;
        const factory = this.options.services().peerFactory;
        if (factory?.createPeer === undefined) {
            // Older host: peer-less dispatch is the proven shape, not a degradation.
            return null;
        }
        try {
            const created = factory.createPeer({ principal: { kind: 'owner' }, interactions: 'answer' });
            this.#peer = created;
            this.#peerFailure = null;
            return created;
        }
        catch (error) {
            this.#peerFailure = String(error?.message ?? error);
            throw new HostCallError('peer-unavailable', `host peer creation failed: ${this.#peerFailure}`);
        }
    }
    /** One unary Remote call with the peer attached when the host requires it. */
    async invoke(request) {
        const gateway = this.#gateway();
        if (gateway.invoke === undefined) {
            throw new HostCallError('gateway-unavailable', 'host typertGateway.invoke is not available');
        }
        const peer = this.peer();
        const shaped = peer === null ? request : { ...request, peer };
        try {
            return await gateway.invoke(shaped);
        }
        catch (error) {
            throw this.#classify(error, 'invoke');
        }
    }
    /** Open one Remote stream with the peer attached when the host requires it. */
    async stream(request) {
        const gateway = this.#gateway();
        if (gateway.stream === undefined) {
            throw new HostCallError('gateway-unavailable', 'host typertGateway.stream is not available');
        }
        const peer = this.peer();
        const shaped = peer === null ? request : { ...request, peer };
        try {
            return await gateway.stream(shaped);
        }
        catch (error) {
            throw this.#classify(error, 'stream');
        }
    }
    /**
     * Open the `$events` wire stream.
     * @param endpoint - gateway stream endpoint (`$events`).
     * @param payload - `{args:{}}` per the gateway protocol.
     * @param signal - generation cancellation.
     */
    async openEvents(endpoint, payload, signal) {
        const gateway = this.#gateway();
        const open = gateway.wireStream?.open;
        if (open === undefined) {
            throw new HostCallError('gateway-unavailable', 'host typertGateway.wireStream.open is not available');
        }
        const peer = this.peer();
        try {
            // Two verified signatures: 0.1.x `(endpoint, payload, signal)` and 0.2.x
            // `(endpoint, payload, uplink, peer, signal)`. $events is downlink-only, so
            // the uplink slot stays undefined.
            return peer === null
                ? await open(endpoint, payload, signal)
                : await open(endpoint, payload, undefined, peer, signal);
        }
        catch (error) {
            throw this.#classify(error, 'openEvents');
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
    async sendEventResult(args, signal) {
        const shared = this.#sharedFetch();
        if (shared.fetch === undefined) {
            throw new HostCallError('gateway-unavailable', 'host connection shared fetch handler is not available');
        }
        const peer = this.peer();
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
        });
        let response;
        try {
            // The handler signature is (request, peer) — the peer is the SECOND
            // argument, and it rejects a non-owner before the route runs.
            response = await shared.fetch(request, peer ?? undefined);
        }
        catch (error) {
            throw this.#classify(error, 'sendEventResult');
        }
        const body = await response.text();
        if (!response.ok) {
            throw new HostCallError('result-rejected', `$events/result: HTTP ${response.status}`, {
                status: response.status,
                body: body.slice(0, 400),
            });
        }
        let parsed = null;
        try {
            parsed = JSON.parse(body);
        }
        catch {
            throw new HostCallError('result-rejected', '$events/result: response is not JSON', { body: body.slice(0, 400) });
        }
        const envelope = parsed;
        if (envelope?.type !== 'server-response' || envelope.result?.ok !== true) {
            const code = typeof envelope?.result?.error?.code === 'string' ? envelope.result.error.code : undefined;
            const message = typeof envelope?.result?.error?.message === 'string' ? envelope.result.error.message : 'unknown rejection';
            throw new HostCallError('result-rejected', `$events/result rejected: ${message}`, { status: response.status, code });
        }
    }
    /**
     * Release the Peer and refuse further calls.
     * Idempotent; a failing dispose is reported, never thrown at teardown.
     */
    async dispose() {
        if (this.#disposed)
            return;
        this.#disposed = true;
        const peer = this.#peer;
        this.#peer = null;
        if (peer === null)
            return;
        try {
            await peer.dispose();
        }
        catch (error) {
            this.options.log?.(`[ohdsh-api-facade] peer dispose failed: ${String(error?.message ?? error)}`);
        }
    }
    #gateway() {
        const gateway = this.options.services().gateway;
        if (gateway === undefined) {
            throw new HostCallError('gateway-unavailable', 'host typertGateway is not available');
        }
        return gateway;
    }
    #sharedFetch() {
        const shared = this.options.services().connection;
        if (shared === undefined || shared.fetch === undefined) {
            throw new HostCallError('gateway-unavailable', 'host connection shared fetch handler is not available');
        }
        return shared;
    }
    /** Keep business error identity, wrap only transport-level surprises. */
    #classify(error, phase) {
        if (error instanceof HostCallError)
            return error;
        const code = error?.code;
        const message = String(error?.message ?? error);
        if (typeof code === 'string') {
            return new HostCallError('call-rejected', `${phase}: ${message}`, { code });
        }
        if (error?.name === 'AbortError' || /aborted/i.test(message)) {
            return new HostCallError('transport', `${phase}: cancelled`);
        }
        return new HostCallError('transport', `${phase}: ${message}`);
    }
}
