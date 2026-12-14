/**
 * ohdsh-api-facade — 0.1.2 适配层（进程内 typertGateway 直调）。
 *
 * 0.1.2 起网关不再回环 HTTP 转发（/api 带两层鉴权、dotted 端点 404），
 * 改为直调宿主内置的 `typertGateway`（@deepseek-ai/dsh-api-gateway 提供的
 * 进程内 Remote 分发器）：白名单方法 → invoke → 同一套严格 descriptor
 * 校验与业务实现。对外信封（client-request / server-response）不变。
 */
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
/** 白名单方法 → 0.1.2 Remote 坐标。Phase 2 起逐个补齐其余白名单方法。 */
export const REMOTE_METHODS = {
    'session.list': { namespace: 'session', method: 'list' },
    'session.create': { namespace: 'session', method: 'create' },
    'session.prompt': { namespace: 'session', method: 'prompt' },
    'session.cancel': { namespace: 'session', method: 'cancel' },
    // 2026-09-09 拍板「功能面 = web 全集」：白名单余下方法全部补映射
    // （老契约字段形状取自生产安装的 0.1.1 dsh-host-apiproxy sessions.d.ts 实证）。
    'session.rename': { namespace: 'session', method: 'rename' },
    'session.fork': { namespace: 'session', method: 'fork' },
    'session.updateQueue': { namespace: 'session', method: 'updateQueue' },
    'session.attachment': { namespace: 'session', method: 'attachment' },
    // 0.2.3-alpha.3 起模型目录移到设置控制器的 `models` 命名空间（升级卡
    // v0.2.3-alpha.3/models-remote：`remote.session.modelCatalog()` →
    // `remote.models.catalog()`）。老宿主只有 session/modelCatalog——见
    // MODEL_CATALOG_ENDPOINTS 的回落链。
    'session.models': { namespace: 'models', method: 'catalog' },
    'session.selectModel': { namespace: 'session', method: 'selectModel' },
};
/**
 * Where `session.models` lives, newest first.
 *
 * The catalog moved out of the Session controller at DSH `0.2.3-alpha.3`
 * (`models/catalog`); 0.1.2–0.2.3-alpha.2 hosts only export
 * `session/modelCatalog`. Dispatching the new coordinate first and falling back
 * on the host's "no active Remote method exports this endpoint" keeps one code
 * path for every corridor instead of a version switch.
 */
const MODEL_CATALOG_ENDPOINTS = [
    { namespace: 'models', method: 'catalog' },
    { namespace: 'session', method: 'modelCatalog' },
];
/** The host's own wording for "this coordinate is not served" (dispatch, not business failure). */
const MISSING_ENDPOINT = /no active Remote method exports this endpoint/i;
/** Protocol fallback when no host version can be read. */
export const UNKNOWN_HOST_VERSION = '0.0.1';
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
export const probeHostDshVersion = () => {
    const packages = ['dsh', 'dsh-base'];
    const sourceOf = (name) => (name === 'dsh' ? 'dsh-package' : 'dsh-base-package');
    const readVersion = (path) => {
        try {
            const version = JSON.parse(readFileSync(path, 'utf8')).version;
            return typeof version === 'string' && version !== '' ? version : null;
        }
        catch {
            return null;
        }
    };
    // 1. Ask Node's resolver first: it understands the profile's real layout
    //    (hoisted links, pnpm store entries, workspace links).
    const require = createRequire(import.meta.url);
    for (const name of packages) {
        try {
            const resolved = require.resolve(`@deepseek-ai/${name}/package.json`);
            const version = readVersion(resolved);
            if (version !== null)
                return { version, source: sourceOf(name), known: true, detail: resolved };
        }
        catch {
            // not resolvable from here: fall through to the directory walk
        }
    }
    // 2. Walk up the directory tree looking for the package beside the plugin.
    let dir = dirname(fileURLToPath(import.meta.url));
    for (let depth = 0; depth < 8; depth += 1) {
        for (const name of packages) {
            const candidate = join(dir, 'node_modules', '@deepseek-ai', name, 'package.json');
            if (!existsSync(candidate))
                continue;
            const version = readVersion(candidate);
            if (version !== null)
                return { version, source: sourceOf(name), known: true, detail: candidate };
        }
        const parent = dirname(dir);
        if (parent === dir)
            break;
        dir = parent;
    }
    return {
        version: UNKNOWN_HOST_VERSION,
        source: 'unknown',
        known: false,
        detail: 'no @deepseek-ai/dsh or dsh-base package.json is resolvable from the plugin',
    };
};
/**
 * Version string for display. Kept for callers that only want the string, but
 * use {@link probeHostDshVersion} whenever a decision depends on it.
 */
export const readHostDshVersion = () => probeHostDshVersion().version;
/** The probe result for this process (computed once, like the version it carries). */
export const HOST_VERSION = probeHostDshVersion();
/**
 * 0.1.2 无 host.describe Remote；网关合成它。version 返回宿主树的真实 DSH
 * 版本（读不到时是协议号，并由 HOST_VERSION.known 明确标记），manager 的
 * 探活与状态页据此展示节点版本，兼容性告警仍以 manager 侧 COMPAT 校验为准。
 */
export const HOST_DESCRIBE = Object.freeze({ version: HOST_VERSION.version });
/** 无 0.1.2 Remote 对应、由网关合成的白名单方法。 */
const SYNTHETIC_METHODS = new Set(['host.describe']);
/** 已迁移（含合成）的方法才能直调。 */
export const isMigrated = (method) => REMOTE_METHODS[method] !== undefined || SYNTHETIC_METHODS.has(method);
/**
 * manager 的旧 payload → 0.1.2 的命名 args（wire 字段名由 descriptor 决定）。
 * `session.list` 的 Host 签名是 `list(_request: SessionListRequest, signal)`：
 * 参数名就是 `_request`，且 `cursor?: string` 可选项不能带 null（strict codec）。
 */
export const argsFor = (method, payload) => {
    switch (method) {
        case 'session.list': {
            const p = (payload ?? {});
            return { _request: { ...(typeof p.cursor === 'string' ? { cursor: p.cursor } : {}) } };
        }
        case 'session.create': {
            // Host 签名 create(request: SessionCreateRequest)：wire 字段名 = request
            //（A1-01 实测：workspace/create 与 session/create 都用 {request:{...}}）。
            // 可选字段一律剔除 null/undefined（strict codec 只认 string 或缺失）。
            const p = (payload ?? {});
            return {
                request: {
                    ...(typeof p.cwd === 'string' ? { cwd: p.cwd } : {}),
                    ...(typeof p.sessionId === 'string' ? { sessionId: p.sessionId } : {}),
                    ...(typeof p.agentPreset === 'string' ? { agentPreset: p.agentPreset } : {}),
                    ...(typeof p.workspaceId === 'string' ? { workspaceId: p.workspaceId } : {}),
                },
            };
        }
        case 'session.prompt': {
            // 0.1.2 要求必填 requestId（客户端铸的身份，落在被接受的用户消息上）。
            // 旧契约没有这个字段——由翻译员铸造，契约冻结的代价归网关扛。
            const p = (payload ?? {});
            return {
                request: {
                    requestId: typeof p.requestId === 'string' ? p.requestId : `apigw-${randomBytes(16).toString('hex')}`,
                    ...(typeof p.sessionId === 'string' ? { sessionId: p.sessionId } : {}),
                    ...(p.mode === 'queue' || p.mode === 'steer' ? { mode: p.mode } : { mode: 'queue' }),
                    ...(Array.isArray(p.content) ? { content: p.content } : { content: [] }),
                    ...(typeof p.clientTimeZone === 'string' ? { clientTimeZone: p.clientTimeZone } : {}),
                },
            };
        }
        case 'session.cancel': {
            const p = (payload ?? {});
            return { request: { ...(typeof p.sessionId === 'string' ? { sessionId: p.sessionId } : {}) } };
        }
        // ---- 2026-09-09 补齐：老契约（0.1.1 sessions.d.ts）→ 0.1.2 request 命名 ----
        case 'session.rename': {
            const p = (payload ?? {});
            return {
                request: {
                    ...(typeof p.sessionId === 'string' ? { sessionId: p.sessionId } : {}),
                    ...(typeof p.title === 'string' ? { title: p.title } : {}),
                },
            };
        }
        case 'session.fork': {
            const p = (payload ?? {});
            return {
                request: {
                    ...(typeof p.sessionId === 'string' ? { sessionId: p.sessionId } : {}),
                    ...(typeof p.atSeq === 'number' ? { atSeq: p.atSeq } : {}),
                },
            };
        }
        case 'session.updateQueue': {
            // QueueAction 词汇两端一致（edit/remove/steer），原样透传。
            const p = (payload ?? {});
            return {
                request: {
                    ...(typeof p.sessionId === 'string' ? { sessionId: p.sessionId } : {}),
                    ...(typeof p.itemId === 'string' ? { itemId: p.itemId } : {}),
                    ...(p.action === undefined ? {} : { action: p.action }),
                },
            };
        }
        case 'session.attachment': {
            const p = (payload ?? {});
            return {
                request: {
                    ...(typeof p.sessionId === 'string' ? { sessionId: p.sessionId } : {}),
                    ...(typeof p.attachmentId === 'string' ? { attachmentId: p.attachmentId } : {}),
                },
            };
        }
        case 'session.selectModel': {
            const p = (payload ?? {});
            return {
                request: {
                    ...(typeof p.sessionId === 'string' ? { sessionId: p.sessionId } : {}),
                    ...(typeof p.provider === 'string' ? { provider: p.provider } : {}),
                    ...(typeof p.model === 'string' ? { model: p.model } : {}),
                    ...(typeof p.reasoningEffort === 'string' ? { reasoningEffort: p.reasoningEffort } : {}),
                },
            };
        }
        case 'session.models':
            // 0.1.2 只有 host-wide modelCatalog()（无 request 参数）——strict codec
            // 下多传 args 会被拒，直接给空 args；返回值由 invokeRemote 翻译回老形状。
            return {};
        default:
            return {};
    }
};
/**
 * 0.1.2 `session/modelCatalog` 返回值 → 老契约 `SessionModels`
 * （两端口径都来自 dsh 类型实证：0.1.1 dsh-host-apiproxy sessions.d.ts 的
 * SessionModels vs 0.1.2 session-controller types.ts 的 ModelCatalog）：
 * - `current` ← `default`（老契约的「会话下一步模型选择」）
 * - `routable` ← `routableProviders` 包含 `default.provider`（老契约语义 =
 *   当前 provider 是否有 adapter 在服务）
 * - `groups` / `failures` 字段形状两端一致，原样透传。
 */
export const translateModelCatalog = (catalog) => {
    const c = catalog;
    if (c === null || c === undefined)
        return null;
    const provider = typeof c.default?.provider === 'string' ? c.default.provider : '';
    const routableProviders = Array.isArray(c.routableProviders) ? c.routableProviders : [];
    return {
        current: c.default ?? null,
        routable: routableProviders.includes(provider),
        groups: c.groups ?? [],
        failures: c.failures ?? [],
    };
};
/** 一次直调：返回业务 value；抛错时由调用方翻译成 server-response 错误信封。 */
export const invokeRemote = async (invoker, method, payload, signal) => {
    if (SYNTHETIC_METHODS.has(method)) {
        // 合成面不触碰 invoker：值由网关按冻结契约直接给出。
        if (method === 'host.describe')
            return HOST_DESCRIBE;
        throw new Error(`gateway: synthetic method ${JSON.stringify(method)} has no producer`);
    }
    const target = REMOTE_METHODS[method];
    if (target === undefined) {
        throw new Error(`gateway: method ${JSON.stringify(method)} is not migrated to the in-process adapter`);
    }
    const args = argsFor(method, payload);
    if (method === 'session.models') {
        return translateModelCatalog(await invokeModelCatalog(invoker, args, signal));
    }
    const value = await invoker.invoke({ namespace: target.namespace, method: target.method, args, signal });
    return value;
};
/**
 * Read the model catalog from the first coordinate this host serves.
 *
 * Only a dispatch-level "endpoint not exported" falls through to the legacy
 * coordinate; a business refusal (no credentials, provider down) is the host's
 * answer and must reach the caller unchanged.
 */
const invokeModelCatalog = async (invoker, args, signal) => {
    let lastError;
    for (const endpoint of MODEL_CATALOG_ENDPOINTS) {
        try {
            return await invoker.invoke({ namespace: endpoint.namespace, method: endpoint.method, args, signal });
        }
        catch (error) {
            lastError = error;
            if (!MISSING_ENDPOINT.test(String(error?.message ?? error)))
                throw error;
        }
    }
    throw lastError;
};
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
export const HISTORY_CLEANUP_TIMEOUT_MS = 2_000;
/** Settle `promise`, or give up after `ms` — used only for cleanup, never for data. */
const settleWithin = async (promise, ms) => {
    let timer;
    try {
        return await Promise.race([
            promise.then(() => 'settled', () => 'settled'),
            new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), ms); }),
        ]);
    }
    finally {
        if (timer !== undefined)
            clearTimeout(timer);
    }
};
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
export const translateRecords = (records) => {
    // Ids already present on native user messages in this batch.
    const nativeIds = new Set();
    for (const record of records) {
        if (record.type !== 'event' || record.event === undefined)
            continue;
        if (record.event.type !== 'user/message')
            continue;
        const data = (record.event.data ?? {});
        if (typeof data.id === 'string' && data.id !== '')
            nativeIds.add(data.id);
    }
    const events = [];
    for (const record of records) {
        if (record.type !== 'event' || record.event === undefined)
            continue; // chunks 打包记录丢弃
        if (record.event.type === 'agent/inbox/spliced') {
            // 词汇映射：老契约认 `user/message`。只剥掉「本批已有同 id 原生事件」的副本；
            // 派生事件不带 seq（不是持久位置），分页游标永远用原始记录范围。
            const d = (record.event.data ?? {});
            for (const item of (d.inserted ?? [])) {
                if (item.role !== 'user')
                    continue;
                if (typeof item.id === 'string' && item.id !== '' && nativeIds.has(item.id))
                    continue;
                events.push({ event: { type: 'user/message', data: { id: item.id, content: item.content } } });
            }
            continue;
        }
        // SessionWireEvent 原样透传：manager 的 eventPayload 已按 {type,seq,data} 信封解析，
        // 不得平铺 data（平铺会弄丢 manager 要读的 data 字段）。
        events.push({ event: record.event });
    }
    return events;
};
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
export const readHistory = async (streamer, sessionId, options = {}) => {
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    if (options.signal !== undefined) {
        if (options.signal.aborted)
            throw new Error('session/follow read aborted before it started');
        options.signal.addEventListener('abort', onAbort, { once: true });
    }
    const cleanupTimeoutMs = options.cleanupTimeoutMs ?? HISTORY_CLEANUP_TIMEOUT_MS;
    let iterator = null;
    let aborted = false;
    /** The open promise, kept so a late stream can be released after a timeout. */
    let pendingOpen = null;
    /** Settle a promise or reject when the signal aborts; never leaves the signal wired. */
    const raceAbort = async (promise, signal, message) => {
        if (signal.aborted)
            throw new Error(message);
        const onAbort = () => { };
        let settled = false;
        try {
            return await Promise.race([
                promise.then((value) => { settled = true; return value; }, (error) => { settled = true; throw error; }),
                new Promise((_, reject) => {
                    const fail = () => {
                        if (!settled)
                            reject(new Error(message));
                    };
                    signal.addEventListener('abort', fail, { once: true });
                    onAbort();
                    // Remove the listener if the promise wins, so a long read cannot keep
                    // an abort listener alive on the caller's signal.
                    promise.then(() => signal.removeEventListener('abort', fail), () => signal.removeEventListener('abort', fail));
                }),
            ]);
        }
        finally {
            onAbort();
        }
    };
    try {
        // The OPEN is cancelled too, not just the first frame: a host that accepts the
        // request and never resolves `stream()` used to hang the whole read. When the
        // deadline fires first, the eventual stream is released below instead of
        // leaking an unobserved iterator.
        pendingOpen = streamer.stream({
            namespace: 'session',
            method: 'follow',
            args: {
                request: {
                    address: { kind: 'session', sessionId },
                    // A paging caller pins the window; the plain read keeps the host default.
                    ...(options.maxMessages !== undefined && Number.isInteger(options.maxMessages) && options.maxMessages > 0
                        ? { maxMessages: options.maxMessages }
                        : {}),
                },
            },
            signal: controller.signal,
        });
        const stream = await raceAbort(pendingOpen, controller.signal, 'session/follow read aborted while opening the stream');
        pendingOpen = null;
        iterator = stream[Symbol.asyncIterator]();
        // Race the first frame against cancellation: a host that never sends the
        // snapshot must not pin the request until some outer timeout fires.
        const first = await Promise.race([
            iterator.next(),
            new Promise((_, reject) => {
                const fail = () => reject(new Error('session/follow read aborted while waiting for the snapshot frame'));
                if (controller.signal.aborted)
                    fail();
                else
                    controller.signal.addEventListener('abort', fail, { once: true });
            }),
        ]);
        if (first.done)
            throw new Error('session/follow stream closed without a snapshot frame');
        const snapshot = first.value;
        if (snapshot.type !== 'snapshot')
            throw new Error(`session/follow first frame is ${String(snapshot.type)}, expected snapshot`);
        const records = (snapshot.records ?? []);
        const events = translateRecords(records);
        const through = typeof snapshot.cursor === 'number' && Number.isInteger(snapshot.cursor)
            ? snapshot.cursor
            : (typeof snapshot.cursor === 'string' && /^-?\d+$/.test(snapshot.cursor) ? Number(snapshot.cursor) : null);
        return {
            events,
            hasMore: snapshot.hasMore === true,
            projections: snapshot.projections ?? null,
            rawRecords: records,
            throughSeq: through,
        };
    }
    catch (error) {
        aborted = controller.signal.aborted;
        throw error;
    }
    finally {
        if (options.signal !== undefined)
            options.signal.removeEventListener('abort', onAbort);
        // Cancel first (so a blocked next() can unwind), then release. Both steps are
        // bounded and never overwrite the business error that got us here.
        if (iterator !== null) {
            if (!aborted)
                controller.abort();
            const released = iterator.return;
            if (typeof released === 'function') {
                await settleWithin(Promise.resolve().then(() => released.call(iterator, undefined)), cleanupTimeoutMs);
            }
        }
        else if (pendingOpen !== null) {
            // We gave up BEFORE the open resolved. The host may still hand us a stream
            // later; attach a handler that closes it, otherwise every timed-out read
            // would leave an unobserved follow stream running for the session's life.
            void pendingOpen.then((late) => releaseUnobserved(late, cleanupTimeoutMs), () => { });
        }
    }
};
/**
 * Close a stream nobody will iterate (the read already timed out).
 *
 * Kept off the instance so `readHistory` stays a pure function: the caller passes
 * the cleanup budget and the release is bounded, because an uncooperative
 * `return()` must not hold the event loop open.
 */
export const releaseUnobserved = async (stream, cleanupTimeoutMs) => {
    try {
        const iterator = stream[Symbol.asyncIterator]();
        const returned = iterator.return;
        if (typeof returned === 'function') {
            await settleWithin(Promise.resolve().then(() => returned.call(iterator, undefined)), cleanupTimeoutMs);
        }
    }
    catch {
        // A stream that cannot even be iterated needs no cleanup.
    }
};
