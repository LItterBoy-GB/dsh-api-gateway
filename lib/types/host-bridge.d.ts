/** One in-process Remote request, exactly as the host descriptor names its args. */
export interface InvokeRemoteRequest {
    readonly namespace: string;
    readonly method: string;
    readonly args: Readonly<Record<string, unknown>>;
    readonly signal?: AbortSignal;
}
/**
 * The host's forwarded-event gateway surface (`typertGateway.wireStream`).
 * `open` gained the duplex `(endpoint, payload, uplink, peer, signal)` shape on
 * 0.2.0; the older `(endpoint, payload, signal)` shots the signal into the
 * uplink slot, which is why the arity check is kept next to the capability check
 * rather than standing alone.
 */
interface WireStreamSurface {
    open?: (endpoint: string, payload: unknown, ...rest: unknown[]) => Promise<AsyncIterable<unknown>>;
}
/** The in-process Remote dispatcher (`ctx.typertGateway`). */
export interface GatewaySurface {
    invoke?: (request: InvokeRemoteRequest) => Promise<unknown>;
    stream?: (request: InvokeRemoteRequest) => Promise<AsyncIterable<unknown>>;
    wireStream?: WireStreamSurface;
}
/** A peer this plugin owns. Only the fields the gateway actually reads are typed. */
export interface OwnedPeer {
    readonly id: string;
    readonly signal: AbortSignal;
    readonly principal: {
        readonly kind: string;
    };
    readonly interactions?: string;
    dispose: () => Promise<void>;
}
/** The host connection service able to mint in-process Peers. */
interface PeerFactory {
    createPeer?: (options: {
        principal: {
            kind: 'owner';
        };
        interactions: 'answer';
    }) => OwnedPeer;
}
/** The shared-channel Fetch carrier used to deliver `$events/result`. */
interface SharedFetch {
    fetch?: (request: Request, peer?: OwnedPeer) => Promise<Response>;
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
export type HostCallFailure = 'gateway-unavailable' | 'peer-unavailable' | 'peer-disposed' | 'call-rejected' | 'result-rejected' | 'transport';
export declare class HostCallError extends Error {
    readonly failure: HostCallFailure;
    readonly detail?: {
        status?: number;
        code?: string;
        body?: string;
    } | undefined;
    constructor(failure: HostCallFailure, message: string, detail?: {
        status?: number;
        code?: string;
        body?: string;
    } | undefined);
}
/** Options for one plugin-lifetime bridge. */
export interface HostBridgeOptions {
    /** Resolve the composed host services; must not throw for absent services. */
    services: () => {
        gateway: GatewaySurface | undefined;
        connection: PeerFactory | SharedFetch | undefined;
        peerFactory: PeerFactory | undefined;
    };
    /** Absolute URL the `$events/result` RPC is posted to. */
    resultUrl: string;
    /** Diagnostic sink (never receives credentials or question text). */
    log?: (line: string) => void;
}
/**
 * Owns the Peer and funnels every host operation through it.
 *
 * A bridge is created per plugin apply. `dispose()` aborts outstanding work and
 * releases the Peer; it is idempotent and awaited by the plugin teardown.
 */
export declare class HostBridge {
    #private;
    private readonly options;
    constructor(options: HostBridgeOptions);
    /** Whether the host needs a Peer at all (0.2.x) or accepts peer-less calls. */
    requiresPeer(): boolean;
    /** Whether this bridge currently holds a usable Peer. */
    hasPeer(): boolean;
    /** Diagnostic: why peer creation failed, when it did. */
    peerError(): string | null;
    /**
     * The owner Peer, created once and reused.
     * @throws HostCallError `peer-disposed` after teardown, `peer-unavailable` when
     *   the host needs a Peer but never exposed `createPeer`.
     */
    peer(): OwnedPeer | null;
    /** One unary Remote call with the peer attached when the host requires it. */
    invoke(request: InvokeRemoteRequest): Promise<unknown>;
    /** Open one Remote stream with the peer attached when the host requires it. */
    stream(request: InvokeRemoteRequest): Promise<AsyncIterable<unknown>>;
    /**
     * Open the `$events` wire stream.
     * @param endpoint - gateway stream endpoint (`$events`).
     * @param payload - `{args:{}}` per the gateway protocol.
     * @param signal - generation cancellation.
     */
    openEvents(endpoint: string, payload: unknown, signal: AbortSignal): Promise<AsyncIterable<unknown>>;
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
    sendEventResult(args: unknown, signal: AbortSignal): Promise<void>;
    /**
     * Release the Peer and refuse further calls.
     * Idempotent; a failing dispose is reported, never thrown at teardown.
     */
    dispose(): Promise<void>;
}
export {};
