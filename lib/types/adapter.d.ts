/**
 * ohdsh-api-facade — 0.1.2 适配层（进程内 typertGateway 直调）。
 *
 * 0.1.2 起网关不再回环 HTTP 转发（/api 带两层鉴权、dotted 端点 404），
 * 改为直调宿主内置的 `typertGateway`（@deepseek-ai/dsh-api-gateway 提供的
 * 进程内 Remote 分发器）：白名单方法 → invoke → 同一套严格 descriptor
 * 校验与业务实现。对外信封（client-request / server-response）不变。
 */
export interface GatewayInvoker {
    invoke(request: InvokeRemoteRequest): Promise<unknown>;
    stream?(request: InvokeRemoteRequest): Promise<AsyncIterable<unknown>>;
}
/** 提供 stream 面的宿主分发器（typertGateway 的 stream 子集）。 */
export interface GatewayStreamer {
    stream(request: InvokeRemoteRequest): Promise<AsyncIterable<unknown>>;
}
/** 进程内 Remote 请求（字段名必须与 descriptor 精确一致）。 */
export interface InvokeRemoteRequest {
    readonly namespace: string;
    readonly method: string;
    readonly args: Readonly<Record<string, unknown>>;
    readonly signal?: AbortSignal;
}
/** 白名单方法 → 0.1.2 Remote 坐标。Phase 2 起逐个补齐其余白名单方法。 */
export declare const REMOTE_METHODS: Readonly<Record<string, {
    readonly namespace: string;
    readonly method: string;
}>>;
/**
 * Which anchor produced the host version, so a caller can tell "we really know"
 * from "we gave up". A version string alone cannot express that distinction, and
 * silently reporting a protocol constant as the host version is how a
 * capability gate gets closed for the wrong reason.
 */
/**
 * Where a host version came from.
 *
 * Documented here rather than with per-member JSDoc: `tsc` emits a union that
 * carries inline member comments as a broken declaration (`export type X = `
 * followed by the comments), which leaves trailing whitespace in a generated
 * artifact and makes `git diff --check` fail on `lib/types/*.d.ts`.
 *
 * - `dsh-package`: `@deepseek-ai/dsh` package.json found above this module.
 * - `dsh-base-package`: `@deepseek-ai/dsh-base` package.json found above it.
 * - `unknown`: nothing readable, so `version` is the protocol fallback and NOT
 *   a host version. Capability gates must not treat it as a real version.
 */
export type HostVersionSource = 'dsh-package' | 'dsh-base-package' | 'unknown';
/** One host-version probe result. */
export interface HostVersionProbe {
    /** Version string; `'0.0.1'` when `source === 'unknown'`. */
    readonly version: string;
    readonly source: HostVersionSource;
    /** Whether `version` may be used for capability decisions. */
    readonly known: boolean;
    /** Where the answer came from (a path or a reason), for diagnostics. */
    readonly detail: string;
}
/** Protocol fallback when no host version can be read. */
export declare const UNKNOWN_HOST_VERSION = "0.0.1";
/**
 * Read the host tree's DSH version, recording WHERE it came from.
 *
 * Anchors, in order, walking up from this module (the facade and DSH live in the
 * same profile tree):
 * 1. `@deepseek-ai/dsh` — present as a transitive dependency on 0.1.5 and older;
 * 2. `@deepseek-ai/dsh-base` — a direct profile dependency on every line, pinned
 *    to the same version as the runtime (0.2.0 moved the CLI package out of the
 *    profile tree, so `dsh` alone regressed to the protocol fallback).
 *
 * Node's resolution is also asked (`createRequire.resolve`) before the blind
 * directory walk, which covers hoisted/pnpm layouts where the package sits in a
 * store rather than next to the plugin.
 *
 * When nothing is readable the result says `source: 'unknown'` instead of
 * pretending `'0.0.1'` is the host's version.
 */
export declare const probeHostDshVersion: () => HostVersionProbe;
/**
 * Version string for display. Kept for callers that only want the string, but
 * use {@link probeHostDshVersion} whenever a decision depends on it.
 */
export declare const readHostDshVersion: () => string;
/** The probe result for this process (computed once, like the version it carries). */
export declare const HOST_VERSION: HostVersionProbe;
/**
 * 0.1.2 无 host.describe Remote；网关合成它。version 返回宿主树的真实 DSH
 * 版本（读不到时是协议号，并由 HOST_VERSION.known 明确标记），manager 的
 * 探活与状态页据此展示节点版本，兼容性告警仍以 manager 侧 COMPAT 校验为准。
 */
export declare const HOST_DESCRIBE: Readonly<{
    version: string;
}>;
/** 已迁移（含合成）的方法才能直调。 */
export declare const isMigrated: (method: string) => boolean;
/**
 * manager 的旧 payload → 0.1.2 的命名 args（wire 字段名由 descriptor 决定）。
 * `session.list` 的 Host 签名是 `list(_request: SessionListRequest, signal)`：
 * 参数名就是 `_request`，且 `cursor?: string` 可选项不能带 null（strict codec）。
 */
export declare const argsFor: (method: string, payload: unknown) => Record<string, unknown>;
/**
 * 0.1.2 `session/modelCatalog` 返回值 → 老契约 `SessionModels`
 * （两端口径都来自 dsh 类型实证：0.1.1 dsh-host-apiproxy sessions.d.ts 的
 * SessionModels vs 0.1.2 session-controller types.ts 的 ModelCatalog）：
 * - `current` ← `default`（老契约的「会话下一步模型选择」）
 * - `routable` ← `routableProviders` 包含 `default.provider`（老契约语义 =
 *   当前 provider 是否有 adapter 在服务）
 * - `groups` / `failures` 字段形状两端一致，原样透传。
 */
export declare const translateModelCatalog: (catalog: unknown) => unknown;
/** 一次直调：返回业务 value；抛错时由调用方翻译成 server-response 错误信封。 */
export declare const invokeRemote: (invoker: GatewayInvoker, method: string, payload: unknown, signal?: AbortSignal) => Promise<unknown>;
/**
 * `session.history` 的 0.1.2 翻译：0.1.2 无同名 Remote，历史经
 * `session/follow` 流（先出 snapshot 帧再出增量）。网关只取首帧快照，
 * 记录翻译回老契约形状：
 * - SessionWireEvent（{type,seq,time,data,ignorable?}）**原样透传**——
 *   manager 的 eventPayload 已按 data/seq 信封解析（不得平铺）
 * - `{type:'chunks', ...}` 打包的流式增量 → **丢弃**（message 帧已带全文，
 *   与 manager compactHistory 的既有语义一致）
 * - 词汇映射：`agent/inbox/spliced` → 老词汇 `user/message`（仅 user 角色的
 *   inserted 消息；0.1.2 把用户消息放进 inbox 事件，manager 不认 spliced）
 * - projections 原样透传（values.title 对齐）
 */
/** Bound on the iterator cleanup: an uncooperative `return()` must not stall a response. */
export declare const HISTORY_CLEANUP_TIMEOUT_MS = 2000;
/** Options carrying the caller's deadline and lifetime into one history read. */
export interface ReadHistoryOptions {
    /** Client/lifetime cancellation; aborts the stream open and the first-frame wait. */
    signal?: AbortSignal;
    /** Bounded wait for a cleanup that never settles. */
    cleanupTimeoutMs?: number;
    /**
     * Logical-message window for the snapshot (`maxMessages` on `session/follow`).
     * Passing it makes the FIRST page respect `limit` exactly like later pages, so a
     * caller can page a small history instead of only a truncated one.
     */
    maxMessages?: number;
}
/** One durable record as the host spells it inside a snapshot or a page. */
export interface HistoryRecord {
    type?: unknown;
    event?: {
        type?: unknown;
        seq?: unknown;
        data?: unknown;
    };
}
/**
 * Translate host records (snapshot or `session/page`) into the frozen wire shape.
 *
 * Shared by the first page (follow snapshot) and every older page so both paths
 * can never disagree about dropping `chunks`, mapping `agent/inbox/spliced`, or
 * passing SessionWireEvents through untouched.
 *
 * Spliced translation is deduplicated against native events BY IDENTITY ONLY.
 *
 * Why not by text: 0.2.x logs a prompt both as `agent/inbox/spliced` (inbox
 * bookkeeping) and as a native `user/message` with the durable seq and
 * `source.rpcId`. Emitting both looked like a duplicate and produced a seq-less
 * user message no client could correlate. But identical text is NOT identical
 * input — a user may legitimately send the same sentence twice — so matching on a
 * content signature silently deleted a real message. The spliced entry names the
 * message it describes (`inserted[].id`), and that id is the only safe key.
 *
 * Trade-off, stated rather than hidden: if a host emits a spliced copy with no id
 * AND its native counterpart has no matching id, the copy is delivered (duplicate)
 * instead of being dropped. Delivering a duplicate is recoverable; deleting a real
 * user message is not.
 */
export declare const translateRecords: (records: readonly HistoryRecord[]) => unknown[];
/**
 * Read one snapshot frame and translate it, releasing the stream on every path.
 *
 * The stream is opened for the snapshot only, so it must be closed even when:
 *   - the first frame never arrives (the client disconnects, the host stalls),
 *   - the first frame is malformed, or
 *   - the translation throws.
 * Cancellation is its own controller combined with the caller's signal: aborting
 * a history read must never cancel the session's turn (only `session.cancel`
 * does that), and must not disturb other observers of the same session.
 *
 * `rawRecords` and `throughSeq` are returned for the paging extension: the cursor
 * must be derived from the host's own durable records and snapshot cursor, not
 * from the translated (and partially dropped) event list.
 */
export declare const readHistory: (streamer: {
    stream(request: InvokeRemoteRequest): Promise<AsyncIterable<unknown>>;
}, sessionId: string, options?: ReadHistoryOptions) => Promise<{
    events: unknown[];
    hasMore: boolean;
    projections: unknown;
    rawRecords: HistoryRecord[];
    throughSeq: number | null;
}>;
/**
 * Close a stream nobody will iterate (the read already timed out).
 *
 * Kept off the instance so `readHistory` stays a pure function: the caller passes
 * the cleanup budget and the release is bounded, because an uncooperative
 * `return()` must not hold the event loop open.
 */
export declare const releaseUnobserved: (stream: AsyncIterable<unknown>, cleanupTimeoutMs: number) => Promise<void>;
