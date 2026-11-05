import type { Context } from '@deepseek-ai/cordis';
/**
 * 进程内远程事件流的 carrier（index.ts 用 typertGateway.wireStream 与
 * 宿主 connection.rpc 装配——与浏览器 ClientRemoteEvents 同一套 wire 词汇）。
 *
 * 端点与载荷 = 0.1.2 网关协议常量（packages/api/gateway/src/stream-protocol.ts）：
 * - 流：`$events`，payload `{ args: {} }`；首帧 ready{ clientId, host }；
 *   其后 waterfall{ event, eventId, agentId, request } / cancel{ eventId } / emit。
 * - 认领：RPC `$events/result`，args = { clientId, eventId, outcome }，
 *   outcome ∈ {kind:'result',value?} | {kind:'next'} | {kind:'rejected',error}。
 * 常量按协议钉死在本地（facade 保持与 dsh 仓库解耦的既有风格）。
 */
export interface RemoteEventCarrier {
    openStream: (endpoint: string, payload: unknown, signal: AbortSignal) => Promise<AsyncIterable<unknown>>;
    sendResult: (args: unknown, signal: AbortSignal) => Promise<unknown>;
    /** 每收到一帧回调（诊断计数用；kind=帧类型，event=瀑布事件名）。 */
    onFrame?: (kind: string, event?: string) => void;
}
/** manager 不回应的最长期限（超时让位给链上其它应答器，如浏览器 UI）。 */
export declare const ANSWER_TIMEOUT_MS: number;
/**
 * How long the `$events` handshake may take before the mount is declared failed.
 * Without this the caller waits forever on a host that accepts the stream and
 * never sends `ready`.
 */
export declare const READY_TIMEOUT_MS = 15000;
/** Lifecycle of the remote answerer, as reported by `remoteStatus()`. */
export interface RemoteStatus {
    /** `connecting` = stream open, no ready yet; `live` = pumping cards. */
    state: 'connecting' | 'live' | 'stopped' | 'unavailable';
    /** Mount counter; lets a stale pump be told apart from the current one. */
    generation: number;
    /** Why it stopped (or why it could not start); null while healthy. */
    reason: string | null;
}
/** Options for `mountRemote`. */
export interface MountRemoteOptions {
    /** Handshake deadline in ms (default `READY_TIMEOUT_MS`); also bounds the open. */
    readyTimeoutMs?: number;
    /** Explicit mount generation; defaults to the next one. */
    generation?: number;
    /**
     * Plugin/connection lifetime. Aborting it aborts the OPEN as well as the
     * handshake, so an unload never waits on a host that left `openStream` pending.
     */
    signal?: AbortSignal;
}
export declare class Answerer {
    private readonly broadcast;
    private readonly log;
    private readonly pending;
    /**
     * 卡片链(2026-09-17):挂起项的原广播载荷——manager 的恢复通道
     * (`GET {prefix}/answerer/pending`) 按需取回;断线窗口/manager 重启后,
     * 卡片帧只广播过一次,没有这份载荷就永远恢复不了。
     */
    private readonly pendingBroadcasts;
    private disposers;
    /**
     * Delivery accounting. `resultDelivered` counts outcomes the host confirmed;
     * `resultFailures` counts ones it did not. A confirmation frame (`answered` /
     * `rejected`) is only broadcast for the former.
     */
    readonly stats: {
        resultDelivered: number;
        resultFailures: number;
    };
    /** Last delivery failure, for /health diagnostics (never question content). */
    lastResultError: string | null;
    /** Mount counter for the remote answerer; only the newest may report status. */
    private generation;
    /** Remote answerer lifecycle, surfaced by `remoteStatus()` and `/health`. */
    private status;
    /** Supervisor hook invoked when THIS generation's pump stops (enables re-mount). */
    private onRemoteStopped;
    constructor(broadcast: (json: string) => void, log: (line: string) => void);
    /** 挂起项的恢复载荷清单(诊断/恢复端点用;rpcId 与 payload 原样)。 */
    pendingList(): Array<{
        rpcId: string;
        method: 'question/requested' | 'approval/requested';
        payload: Record<string, unknown>;
    }>;
    /** 挂载两个 waterfall 监听器；返回卸载器（fiber 销毁时调用）。 */
    mount(ctx: Context): () => void;
    private awaitAnswer;
    /**
     * Open the `$events` stream and pump frames: waterfall frames are translated to
     * the old mux shape and broadcast, and the manager's respond claims them through
     * `$events/result`.
     *
     * A mount only SUCCEEDS once the host's `ready` frame arrives. Returning as soon
     * as the stream object exists is what let the caller mark itself remote while the
     * host had not registered this client yet — cards then never arrived, with
     * `/health` still claiming `remote`.
     *
     * @param carrier - stream opener plus result delivery.
     * @param options - `readyTimeoutMs` bounds the handshake; `generation` labels this
     *   mount so a stale pump cannot rewrite a newer status.
     * @returns unmount function (aborts the stream, rejects every pending card).
     * @throws when the open fails, when `ready` misses the deadline, or when the first
     *   frame is not `ready`.
     */
    mountRemote(carrier: RemoteEventCarrier, options?: MountRemoteOptions): Promise<() => void>;
    /**
     * Register the supervisor's stop handler.
     *
     * Called once by the plugin; the handler receives the generation that stopped so
     * it can decide whether a re-mount is still wanted.
     */
    setRemoteStopHandler(handler: ((generation: number, reason: string) => void) | null): void;
    /** Resolve `promise` or reject as soon as `signal` aborts, without leaking a listener. */
    private raceAbort;
    /**
     * Release a stream that arrived after its mount already gave up.
     *
     * The mount is gone, so this only closes the stream: it must never start a pump,
     * touch the shared status, or reject another generation's cards. Both the
     * iterator acquisition and `return()` are bounded, and every failure is swallowed
     * so cleanup can never replace the error that caused the abandonment.
     *
     * @param source - the late stream from the abandoned open.
     * @param timeoutMs - budget for `return()`; a hostile stream must not hold the loop.
     */
    private cleanupLateSource;
    /** Current remote-answerer state, for `/health` and recovery decisions. */
    remoteStatus(): RemoteStatus;
    /** Whether a live `$events` pump is answering cards right now. */
    isRemoteLive(): boolean;
    private pumpRemote;
    private handleRemoteWaterfall;
    /**
     * Deliver one outcome to the host.
     * @returns true when the host CONFIRMED it; false when delivery failed (the
     *   failure is logged and counted, and the caller must not broadcast success).
     */
    private sendRemoteResult;
    private broadcastResolved;
    /**
     * manager 的 respond 到达：解析 client-response 信封，回填挂起项。
     * not-ok + code 'cancelled'（manager declineQuestion）按老契约算已认领，
     * 但以 ManagerDeclined 拒绝挂起项，让监听器走 ASK_CANCELLED 路径。
     */
    settle(envelope: {
        rpcId?: unknown;
        result?: {
            ok?: unknown;
            value?: unknown;
            error?: {
                code?: unknown;
                message?: unknown;
            };
        };
    }): {
        found: boolean;
    };
    pendingCount(): number;
    /** 挂起项的 respond rpcId 清单（诊断/探针用）。 */
    pendingIds(): string[];
}
