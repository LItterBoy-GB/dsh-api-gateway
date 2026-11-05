/**
 * ohdsh-api-facade — 0.1.2 mux 桥（每会话 follow 流 → 老 mux 帧广播）。
 *
 * 0.1.2 无全量事件广播：直播流 = 每会话一条 `session/follow` 流
 * （快照帧 + SessionEventEntry 增量）。本模块维护「会话 → 活跃流」注册表，
 * 把增量事件与快照投影翻译成老 mux 帧形（server-request 信封）广播给
 * 所有已连接的下行 WS 客户端（mirror 0.1.1 全量广播语义，manager 本地按
 * sessionId 过滤）。
 *
 * 生命周期纪律（B2）：每条流都有 controller + iterator + pump + generation，
 * close/dispose 真正取消并 await 收尾；开流未完成时卸载 → 迟到成功的流立即
 * 收尾且不入册；旧代的 finally 不能删除同 sessionId 的新注册项。
 */
/** Upper bound on stream cleanup: an uncooperative iterator must not stall unload. */
export declare const STREAM_CLEANUP_TIMEOUT_MS = 2000;
export interface StreamFrame {
    type?: unknown;
    event?: unknown;
    projections?: unknown;
    /** 0.2.x opt-in live members: {type:'assistant-stream', frame} (dsh-facts §18.13). */
    frame?: unknown;
}
export interface SessionStreamer {
    stream(request: {
        namespace: string;
        method: string;
        args: Record<string, unknown>;
        signal?: AbortSignal;
    }): Promise<AsyncIterable<unknown>>;
}
export interface MuxBroadcaster {
    send(json: string): void;
}
/**
 * 宿主线门控：follow 请求的 `assistantStream:true` 标志与随之而来的
 * `{type:'assistant-stream'}` 流成员，在 0.2.x 线上经源码+实测双验证
 * （dsh-api-session-controller types/history.js:179、index.js:1539；
 * dsh-facts §18.13）。0.1.x 宿主对该标志的 schema 容忍度未验证，0.1.7 线
 * 未验证——门控保守：仅 0.2 及以上开启；协议号回退（'0.0.1'）与无法解析
 * 的版本一律视为不支持，保持该线上已验证的原请求形状。
 */
export declare const hostSupportsAssistantStream: (version: string) => boolean;
/**
 * 一个 opt-in 直播成员帧（0.2.x `{type:'assistant-stream', frame}` 的 frame）→
 * 冻结的 0.1.x 持久事件形 `{type:'assistant/chunk', seq, data:{chunk}}`，装进老
 * session/event 信封——manager 的 eventPayload case 'assistant/chunk'（chunkJson
 * 词汇 text-delta/reasoning-delta/tool-call-delta/usage/finish）两代宿主同源
 * （dsh-llm lib 实证），直通即可复活打字机。start/end 尝试生命周期帧无老 wire
 * 对应 → null（不广播）。
 */
export declare const buildChunkFrame: (sessionId: string, frame: unknown, seq: number) => string | null;
/** 老 mux 帧：server-request 信封 + session/event payload。 */
export declare const buildEventFrame: (sessionId: string, event: unknown) => string;
/**
 * 快照投影 → 逐 key 的 session/projection 帧（老契约：一次一个 key）。
 * `values` 的每个顶层键一帧；manager 的 extractProjectionUsage/Title 按 key 认领。
 * seq 取投影水位 asOfSeq（老契约帧形带 seq）。
 */
export declare const buildProjectionFrames: (sessionId: string, projections: unknown) => string[];
/** 单条 live 投影增量 → 老 session/projection 帧（control 流逐条投递）。 */
export declare const buildProjectionFrame: (sessionId: string, key: string, value: unknown, seq: number) => string;
/** 会话 follow 流注册表：幂等 ensure、事件泵、广播、关闭。 */
export declare class FollowRegistry {
    private readonly streamer;
    private readonly broadcast;
    private readonly log;
    private readonly assistantStream;
    private readonly cleanupTimeoutMs;
    private readonly entries;
    /** Sessions whose open is in flight; keeps ensure() idempotent under concurrency. */
    private readonly pending;
    /** Sessions whose in-flight open was cancelled before its stream arrived. */
    private readonly pendingCloses;
    private generation;
    private disposed;
    /** Diagnostic accessors for lifecycle assertions (tests and /health). */
    readonly stats: {
        opened: number;
        closed: number;
        lateOpens: number;
        cleanupsTimedOut: number;
    };
    /**
     * @param streamer - host stream opener (one follow per session).
     * @param broadcast - sink for translated frames.
     * @param log - diagnostic sink.
     * @param assistantStream - opt-in live typing: when the host supports it, follow
     *   requests carry `assistantStream:true` and the pump translates
     *   `{type:'assistant-stream'}` back to the old `assistant/chunk` wire shape.
     *   `false` (default) means the verified request shape adds not one byte.
     * @param cleanupTimeoutMs - bounded budget for releasing a stalled iterator.
     *
     * Documented here rather than per-parameter: a JSDoc attached to a constructor
     * parameter is inlined into the emitted signature with a trailing space, which
     * makes `git show --check` fail on a generated artifact.
     */
    constructor(streamer: SessionStreamer, broadcast: (json: string) => void, log: (line: string) => void, assistantStream?: boolean, cleanupTimeoutMs?: number);
    /** 打开该会话的 follow 流并启动泵（幂等：含开流中的会话，防并发双开）。 */
    ensure(sessionId: string): void;
    private start;
    /** Close a stream that arrived after its registration was cancelled. */
    private releaseLateStream;
    private pump;
    /**
     * End one session's stream: abort its controller, release the iterator, and
     * wait for the pump to settle (bounded).
     *
     * An open that is still in flight has no iterator yet, so it cannot be aborted
     * directly. It is remembered as "stopped" (`pendingCloses`) and the arriving
     * stream is released by `start()` instead of being registered.
     * @returns whether a live registration or an in-flight open was found.
     */
    close(sessionId: string): Promise<boolean>;
    /** Cancel every stream and refuse later registration (plugin unload). */
    dispose(): Promise<void>;
    known(): string[];
    /** Sessions whose stream open is still in flight. */
    pendingOpens(): string[];
}
/**
 * 宿主级 `session/control` 流桥（0.1.2-rc.1 源码实证，session-controller
 * control.ts）：live projections **不在** follow 流里（其联合只有 snapshot |
 * SessionEventEntry），而在 host-wide control 流——首帧 baseline
 * （全部会话的 {asOfSeq, values}）+ `{type:'projection', sessionId, key,
 * value, seq}` 增量（sessionProjections.onChanged 驱动）。翻译成老 mux 的
 * 逐 key session/projection 帧广播。
 *
 * queue/jobs 帧不翻译：老契约里 manager 的 mux 分发显式忽略它们，无消费者。
 * 流终止（宿主失败）3 秒后重开，mirror manager mux 的重连语义。
 * dispose 取消正在阻塞的 next 并禁止重连；每次连接代数隔离，旧代不能清理新代。
 */
export declare class ControlBridge {
    private readonly streamer;
    private readonly broadcast;
    private readonly log;
    private readonly retryMs;
    private readonly cleanupTimeoutMs;
    private disposed;
    private running;
    private timer;
    private controller;
    private generation;
    private loopDone;
    /** Diagnostic counters for lifecycle assertions. */
    readonly stats: {
        opens: number;
        closes: number;
        timedOut: number;
        aborted: number;
    };
    constructor(streamer: SessionStreamer, broadcast: (json: string) => void, log: (line: string) => void, retryMs?: number, cleanupTimeoutMs?: number);
    /** 开流并泵帧；幂等，dispose 后不再重连。 */
    start(): void;
    private loop;
    /** Bounded iterator cleanup shared by the normal and the late-stream paths. */
    private release;
    /** Cancel the in-flight stream and the retry timer; further starts are refused. */
    dispose(): Promise<void>;
    /** Whether a control stream is currently open (diagnostics / tests). */
    isRunning(): boolean;
}
