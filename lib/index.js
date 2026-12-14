import { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createRequire } from 'node:module';
import z from '@deepseek-ai/schemastery';
import { WebSocket, WebSocketServer } from 'ws';
import { provisionDecision, resolveCorsOrigin, routeSegments } from './http.js';
import { DEFAULT_PROXY_WHITELIST, isProxyMethodAllowed } from './proxy.js';
import { HOST_DESCRIBE, HOST_VERSION, invokeRemote, isMigrated, readHistory, translateRecords, HISTORY_CLEANUP_TIMEOUT_MS } from './adapter.js';
import { FollowRegistry, hostSupportsAssistantStream } from './streams.js';
import { ControlBridge } from './streams.js';
import { Answerer } from './answerer.js';
import { isRemoteSandboxMode, REMOTE_SANDBOX_MODES } from './sandbox-mode.js';
import { HostBridge, HostCallError } from './host-bridge.js';
import { decodeCursor, nextCursorFor, pageRequestArgs, pagingOutcome, resolveLimit, snapshotThroughSeq } from './history-paging.js';
/** Single source of truth for the version advertised by the service index. */
const VERSION = (() => {
    try {
        return String(createRequire(import.meta.url)('../package.json').version ?? '0.0.0');
    }
    catch {
        return '0.0.0';
    }
})();
/** 诊断用：概括一个服务的类名与原型方法，供 /health 的 answererError 暴露。 */
const describeService = (value) => {
    if (value === undefined || value === null)
        return 'undefined';
    const proto = Object.getPrototypeOf(value);
    const names = Object.getOwnPropertyNames(proto ?? {}).filter((n) => n !== 'constructor');
    const ctor = proto?.constructor?.name ?? '?';
    return `${ctor} [${names.join(',')}]`;
};
/**
 * Extract a session id from any of the payload shapes the host uses for session
 * lifecycle events.
 *
 * The host is not uniform: `session/created` and `session/disposed` pass the
 * session object, while `api-session/added` / `api-session/removed` pass a summary
 * or a bare id. Accepting all three keeps the subscription from silently missing
 * the event that matters.
 *
 * @param candidate - session object, summary object, or id string.
 * @returns the id, or null when the payload carries none.
 */
const sessionIdOf = (candidate) => {
    if (typeof candidate === 'string')
        return candidate === '' ? null : candidate;
    if (candidate === null || typeof candidate !== 'object')
        return null;
    const record = candidate;
    if (typeof record.id === 'string' && record.id !== '')
        return record.id;
    if (typeof record.sessionId === 'string' && record.sessionId !== '')
        return record.sessionId;
    if (record.session !== undefined && typeof record.session === 'object') {
        const inner = record.session;
        if (typeof inner.id === 'string' && inner.id !== '')
            return inner.id;
    }
    return null;
};
/**
 * Extract the session from an `agent/*` payload.
 *
 * The controller re-publishes session availability on `agent/created` and
 * `agent/disposed`; that is the only signal for a session whose Agent becomes
 * resident without a fresh `session/created` (the cold-wake path).
 *
 * @param payload - `{ agent: { session } }` per the host event.
 * @returns the session, or null.
 */
const agentSessionOf = (payload) => {
    if (payload === null || typeof payload !== 'object')
        return null;
    const agent = payload.agent;
    if (agent === null || typeof agent !== 'object')
        return null;
    return agent.session ?? null;
};
export const Config = z.object({
    prefix: z.string().default('/api-gw/v1'),
    enabled: z.boolean().default(true),
    // role('secret') on the ARRAY, not on its items: the settings redaction
    // only honours the top-level field role, so the old item-level role left
    // static keys readable in settings.describe.
    apiKeys: z.array(z.string()).role('secret').default([]),
    provisionedKey: z.string().role('secret'),
    allowKeyProvision: z.boolean().default(true),
    adminKey: z.string().role('secret'),
    corsOrigin: z.union([z.string(), z.array(z.string())]).default('*'),
    exposeErrors: z.boolean().default(true),
    proxyTarget: z.string().default('http://127.0.0.1:3080/api'),
    allowFullAccess: z.boolean().default(false),
    proxyWhitelist: z.array(z.string()).default([...DEFAULT_PROXY_WHITELIST]),
    historyTimeoutMs: z.number().step(1).min(1).default(30_000),
});
/**
 * The profile entry id this plugin's config row carries — the id in the bundle
 * patch (`cordis.patch.yml`) and the documented install. 0.3.0 writes settings by
 * entry id, so persistence needs this exact namespace; DSH ships a built-in
 * `@deepseek-ai/dsh-api-gateway` (the typert Remote dispatcher), so a card keyed
 * 'api-gateway' would be indistinguishable from it in the plugin list.
 */
const SETTINGS_NS = 'ohdsh-api-facade';
/**
 * Resolve this plugin's own profile entry id. 0.2.0+ writes settings by entry id
 * and offers no way to register one, so the id comes from `describe()`: the
 * documented `ohdsh-api-facade` row first, then any entry whose serialized schema
 * is exactly this Config (a profile that renamed the row still gets durable
 * writes). `null` means no entry of ours is addressable — the caller then keeps
 * the memory-only posture instead of failing writes at request time.
 */
const resolveSettingsNamespace = (forms) => {
    const descriptors = forms.describe();
    if (descriptors.some((descriptor) => descriptor.ns === SETTINGS_NS))
        return SETTINGS_NS;
    const schema = JSON.stringify(Config.toJSON());
    const match = descriptors.find((descriptor) => descriptor.schema !== undefined && JSON.stringify(descriptor.schema) === schema);
    return match === undefined ? null : match.ns;
};
export default {
    inject: ['webServer'],
    Config,
    apply(ctx, config) {
        const webServer = ctx.webServer;
        // Mutable runtime config: seeded from the composition row, then re-applied
        // live from the settings namespace (settings integration) below.
        let cfg = config;
        let settingsScope = null;
        /**
         * Fallback home for a minted key when there is no settings provider to
         * persist it in. A deployment without one cannot make the key durable, so it
         * keeps the old in-memory behaviour and says so in the log; everywhere else
         * cfg.provisionedKey is the real storage.
         */
        let volatileKey = null;
        // ---- primitives ----
        const randomToken = (prefix, length) => {
            const alphabet = '0123456789abcdefghijklmnopqrstuvwxyz';
            let s = prefix;
            const pool = randomBytes(length * 2);
            let cursor = 0;
            while (s.length < prefix.length + length && cursor < pool.length) {
                const byte = pool[cursor++];
                // 252 = 7 * 36: rejecting >= 252 avoids modulo bias.
                if (byte < 252)
                    s += alphabet[byte % 36];
            }
            while (s.length < prefix.length + length)
                s += alphabet[randomBytes(1)[0] % 36];
            return s;
        };
        /** Constant-time string comparison (timing-attack resistant). */
        const safeEqual = (a, b) => {
            const ab = Buffer.from(a, 'utf8');
            const bb = Buffer.from(b, 'utf8');
            if (ab.length !== bb.length)
                return false;
            return timingSafeEqual(ab, bb);
        };
        const errorDetail = (error) => {
            const message = String(error?.message ?? error);
            return cfg.exposeErrors ? message : 'internal error (set exposeErrors: true for details)';
        };
        /**
         * Access-Control-Allow-Origin carries a single value, so an allow-list is
         * matched against the request Origin and echoed (with Vary: Origin); a
         * disallowed requester gets no header at all.
         */
        const setCors = (res, req) => {
            const requestOrigin = typeof req?.headers?.origin === 'string' ? req.headers.origin : undefined;
            const { origin, vary } = resolveCorsOrigin(cfg.corsOrigin, requestOrigin);
            if (origin !== null)
                res.setHeader('Access-Control-Allow-Origin', origin);
            if (vary)
                res.setHeader('Vary', 'Origin');
            res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
            res.setHeader('Access-Control-Allow-Headers', 'content-type, authorization, x-api-key, x-admin-key');
            res.setHeader('Access-Control-Max-Age', '600');
        };
        const sendJson = (res, status, obj) => {
            res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(obj));
        };
        /**
         * Build the cancellation signal for one HTTP request's host work.
         *
         * Three independent reasons must be able to stop it, and the caller must be
         * able to tell them apart afterwards:
         *   1. the route deadline (`historyTimeoutMs`) — the host stalled;
         *   2. the client going away (aborted request / closed response) — nobody is
         *      waiting for the answer any more;
         *   3. plugin teardown (`lifetime`) — the composition row is gone.
         *
         * A normal completion is NOT any of these: the returned `reason()` stays null
         * and the response is delivered as a success. Cancelling here never reaches
         * `session.cancel`; it only closes the short snapshot stream this read opened.
         *
         * @param req - the incoming request (abort + close are both watched).
         * @param res - the response (closing early also means "give up").
         * @param lifetime - plugin-lifetime signal.
         * @param timeoutMs - deadline for this one read.
         */
        const requestScope = (req, res, lifetime, timeoutMs) => {
            const controller = new AbortController();
            let reason = null;
            const stop = (why) => {
                if (reason === null)
                    reason = why;
                if (!controller.signal.aborted)
                    controller.abort();
            };
            const timer = setTimeout(() => stop('timeout'), timeoutMs);
            const onAbort = () => stop('client-gone');
            const onClose = () => {
                // `close` also fires after a normal end; only an unfinished response means
                // the client left, so a completed read is never mislabelled.
                if (!res.writableEnded)
                    stop('client-gone');
            };
            const onLifetime = () => stop('lifetime');
            req.once('aborted', onAbort);
            res.once('close', onClose);
            if (lifetime.aborted)
                stop('lifetime');
            else
                lifetime.addEventListener('abort', onLifetime, { once: true });
            return {
                signal: controller.signal,
                reason: () => reason,
                dispose: () => {
                    clearTimeout(timer);
                    req.removeListener('aborted', onAbort);
                    res.removeListener('close', onClose);
                    lifetime.removeEventListener('abort', onLifetime);
                },
            };
        };
        /**
         * Backoff schedule for re-mounting a dead remote answerer.
         *
         * Bounded on purpose: a host that keeps refusing the `$events` handshake must
         * not spin, and the last delay repeats so recovery stays possible without
         * flooding the host.
         */
        const ANSWERER_RECOVERY_DELAYS_MS = [1_000, 5_000, 15_000];
        /**
         * Extract the caller-visible business code from a thrown host failure.
         *
         * The host reports its code on `detail.code`, not on the error itself, so
         * reading only `error.code` collapsed every business failure (`unknown
         * session`, `forbidden`, …) into `gateway/internal` — which told a caller
         * nothing and made real errors indistinguishable from a plugin bug.
         *
         * @param error - the caught value.
         * @returns the host's code when present, else a classified fallback.
         */
        const businessCode = (error) => {
            const direct = error?.code;
            if (typeof direct === 'string' && direct !== '')
                return direct;
            const detail = error?.detail?.code;
            if (typeof detail === 'string' && detail !== '')
                return detail;
            if (error instanceof HostCallError) {
                if (error.failure === 'peer-unavailable' || error.failure === 'peer-disposed')
                    return 'gateway/unavailable';
                if (error.failure === 'call-rejected' || error.failure === 'result-rejected')
                    return 'gateway/rejected';
            }
            return 'gateway/internal';
        };
        /**
         * Map a thrown request-level failure onto `[status, body]`.
         *
         * One mapping for every route, because a caller should not have to know which
         * handler produced the error:
         *   413 oversized body, 408 body read timeout, 400 malformed envelope,
         *   502 only when the host transport itself failed.
         */
        const bodyOrTransportFailure = (error) => {
            if (error instanceof BodyReadError) {
                const status = error.code === 'body_too_large' ? 413 : 408;
                return [status, { error: error.code, detail: error.code === 'body_too_large' ? error.message : errorDetail(error) }];
            }
            if (error instanceof HostCallError) {
                // The host answered; the plugin is not the broken hop.
                if (error.failure === 'call-rejected' || error.failure === 'result-rejected') {
                    return [200, { error: error.failure, detail: errorDetail(error) }];
                }
                if (error.failure === 'peer-unavailable' || error.failure === 'peer-disposed') {
                    return [503, { error: error.failure, detail: errorDetail(error) }];
                }
                return [502, { error: 'host_transport_failed', detail: errorDetail(error) }];
            }
            return [502, { error: 'host_transport_failed', detail: errorDetail(error) }];
        };
        /**
         * Buffered body read with a fixed cap and timeout, so a stalled client
         * cannot pin the proxy. The body is NOT parsed: the proxy forwards bytes.
         *
         * Failures carry a stable code so the HTTP layer can answer 413 for an
         * oversized body and 408 for a stalled read, instead of folding both into a
         * generic "upstream unreachable" 502 (the upstream was never the problem).
         */
        const BODY_TIMEOUT_MS = 30_000;
        const BODY_LIMIT_BYTES = 1_000_000;
        class BodyReadError extends Error {
            code;
            constructor(code, message) {
                super(message);
                this.code = code;
                this.name = 'BodyReadError';
            }
        }
        const readBodyRaw = (req) => new Promise((resolve, reject) => {
            const chunks = [];
            let size = 0;
            let settled = false;
            const timer = setTimeout(() => {
                if (settled)
                    return;
                settled = true;
                reject(new BodyReadError('body_timeout', 'request body was not fully received before the timeout'));
                try {
                    req.destroy();
                }
                catch { /* noop */ }
            }, BODY_TIMEOUT_MS);
            req.on('data', (chunk) => {
                size += chunk.length;
                if (size > BODY_LIMIT_BYTES) {
                    if (settled)
                        return;
                    settled = true;
                    clearTimeout(timer);
                    reject(new BodyReadError('body_too_large', `request body exceeds ${BODY_LIMIT_BYTES} bytes`));
                    return;
                }
                chunks.push(chunk);
            });
            req.on('end', () => {
                if (settled)
                    return;
                settled = true;
                clearTimeout(timer);
                resolve(Buffer.concat(chunks));
            });
            req.on('error', (error) => {
                if (settled)
                    return;
                settled = true;
                clearTimeout(timer);
                reject(error);
            });
        });
        // ---- auth ----
        const bearerToken = (req) => {
            const header = req.headers['authorization'];
            if (typeof header !== 'string' || !header.startsWith('Bearer '))
                return null;
            return header.slice(7).trim();
        };
        /** Every key the deployment currently honours, from all three sources. */
        const acceptedKeys = () => {
            const keys = cfg.apiKeys.filter((key) => key !== '');
            if (cfg.provisionedKey !== undefined && cfg.provisionedKey !== '')
                keys.push(cfg.provisionedKey);
            if (volatileKey !== null)
                keys.push(volatileKey);
            return keys;
        };
        const keyAccepted = (candidate) => {
            if (candidate === null || candidate === '')
                return false;
            // Every candidate is compared against every key rather than short-circuiting
            // on the first match, so the work does not depend on which key was supplied.
            let matched = false;
            for (const key of acceptedKeys())
                if (safeEqual(candidate, key))
                    matched = true;
            return matched;
        };
        const authorized = (req) => {
            const xKey = req.headers['x-api-key'];
            return keyAccepted(bearerToken(req)) || keyAccepted(typeof xKey === 'string' ? xKey : null);
        };
        const isAdmin = (req) => {
            if (cfg.adminKey === undefined || cfg.adminKey === '')
                return false;
            const supplied = req.headers['x-admin-key'];
            return typeof supplied === 'string' && safeEqual(supplied, cfg.adminKey);
        };
        const requireAuth = (req, res) => {
            if (authorized(req))
                return true;
            sendJson(res, 401, { error: 'unauthorized', hint: 'Provide X-API-Key (or Authorization: Bearer <key>). POST ' + cfg.prefix + '/key provisions a key (first call only).' });
            return false;
        };
        /**
         * Whether this host's live assistant stream may be requested.
         *
         * Decided from the version PROBE, and only when the version is known:
         *   - unknown host  → conservative, no `assistantStream` flag (the proven
         *     request shape), and `hostVersion.known === false` says why;
         *   - known 0.2.x+  → opt in;
         *   - known 0.1.x   → keep the legacy shape.
         */
        const assistantStreamSupported = HOST_VERSION.known && hostSupportsAssistantStream(HOST_VERSION.version);
        /** Generous: unary calls answer quickly, but a slow create must not hang. */
        const PROXY_TIMEOUT_MS = 60_000;
        /**
         * The single host-call boundary (0.2.x Peer plumbing).
         *
         * Every dispatch — unary, follow/control streams, the `$events` wire stream
         * and its result delivery — goes through this one object, so the owner Peer is
         * created once, shared by everything that must present the SAME identity
         * (`$events/result` compares it), and disposed with the plugin. Older hosts
         * without `createPeer` keep the proven peer-less request shape.
         */
        /**
         * Plugin lifetime. Every per-request signal is composed with this one, so an
         * unload stops in-flight host reads instead of leaving them to finish against
         * a disposed peer. Aborted once, in the effect teardown below.
         */
        const lifetime = new AbortController();
        const hostBridge = new HostBridge({
            services: () => {
                const connection = ctx.get('connection', true);
                const shared = connection?.createSharedFetchHandler?.('/api');
                return {
                    gateway: ctx.get('typertGateway', true),
                    // The event-result carrier is the shared Fetch handler; the peer factory
                    // is the connection service itself.
                    connection: shared,
                    peerFactory: connection,
                };
            },
            // A legal absolute URL: the shared Fetch handler parses this as a URL, and a
            // relative spelling throws "Invalid URL" before the route is ever reached.
            resultUrl: 'http://ohdsh-internal/api/$events/result',
            log: (line) => ctx.logger?.warn?.(line),
        });
        /**
         * 0.1.2 起：已迁移方法经 typertGateway 进程内直调，网关自己造
         * server-response 信封（信封契约不变，manager 零感知）。
         * 未迁移方法诚实报 501——绝不静默走已失效的回环转发。
         */
        const proxyInProcess = async (req, res, method) => {
            const raw = await readBodyRaw(req);
            let envelope = {};
            try {
                envelope = JSON.parse(raw.toString('utf8') || '{}');
            }
            catch (error) {
                return sendJson(res, 400, { error: 'bad_json', detail: errorDetail(error) });
            }
            if (envelope.method !== method) {
                return sendJson(res, 400, { error: 'method_mismatch', hint: 'envelope method must match the path method' });
            }
            const rpcId = typeof envelope.rpcId === 'string' ? envelope.rpcId : '';
            if (method === 'session.history') {
                // history = follow snapshot (first page) + optional `session/page` paging.
                // The response keeps its frozen shape and only ADDS throughSeq/nextCursor,
                // so a caller that never sends a cursor sees exactly the old contract.
                const payload = (envelope.payload ?? {});
                if (typeof payload.sessionId !== 'string') {
                    return sendJson(res, 400, { error: 'bad_request', hint: 'session.history requires payload.sessionId' });
                }
                const limitResult = resolveLimit(payload.limit);
                if (!limitResult.ok) {
                    return sendJson(res, 400, { error: 'bad_request', hint: limitResult.reason });
                }
                const sessionId = payload.sessionId;
                let cursor = null;
                if (payload.cursor !== undefined && payload.cursor !== null) {
                    cursor = decodeCursor(payload.cursor, sessionId);
                    if (!cursor.ok) {
                        return sendJson(res, 400, { error: 'bad_cursor', reason: cursor.reason });
                    }
                }
                const gateway = ctx.get('typertGateway', true);
                if (gateway === undefined || gateway.stream === undefined) {
                    return sendJson(res, 501, { error: 'service_unavailable', hint: 'host typertGateway stream is not available' });
                }
                try {
                    const streamer = {
                        // `stream()` hands the signal to the host open, so the request scope
                        // governs BOTH the open and the first-frame wait.
                        stream: (request) => hostBridge.stream(request),
                    };
                    if (cursor === null) {
                        // First page: the frozen follow-snapshot read, now bounded by the route
                        // deadline and the caller's lifetime, and windowable by `limit`.
                        const scope = requestScope(req, res, lifetime.signal, cfg.historyTimeoutMs);
                        let value;
                        try {
                            value = await readHistory(streamer, sessionId, {
                                cleanupTimeoutMs: HISTORY_CLEANUP_TIMEOUT_MS,
                                maxMessages: limitResult.limit,
                                signal: scope.signal,
                            });
                        }
                        catch (error) {
                            // Distinguish "we gave up waiting" from "the host said no": the caller
                            // needs to know the history is UNKNOWN, not empty.
                            const why = scope.reason();
                            if (why !== null) {
                                ctx.logger?.warn?.(`[ohdsh-api-facade] session.history stopped (${why}) after ${cfg.historyTimeoutMs}ms`);
                                return sendJson(res, 200, {
                                    type: 'server-response',
                                    rpcId,
                                    result: { ok: false, error: { code: `gateway/${why === 'timeout' ? 'timeout' : 'cancelled'}`, message: `history read stopped: ${why}` } },
                                });
                            }
                            throw error;
                        }
                        finally {
                            scope.dispose();
                        }
                        const throughSeq = snapshotThroughSeq({ cursor: value.throughSeq });
                        const nextCursor = value.hasMore ? nextCursorFor(value.rawRecords, throughSeq, sessionId) : null;
                        // throughSeq is always reported (when the host gave a cursor) so a
                        // caller can pin the window and correlate without paging at all.
                        const anchor = throughSeq === -1 ? {} : { throughSeq };
                        return sendJson(res, 200, {
                            type: 'server-response',
                            rpcId,
                            result: {
                                ok: true,
                                value: {
                                    events: value.events,
                                    hasMore: value.hasMore && nextCursor !== null,
                                    projections: value.projections,
                                    ...anchor,
                                    ...(nextCursor !== null ? { nextCursor } : {}),
                                    // A host that truncates without a usable position is a capability
                                    // gap; report it instead of pretending the history is complete.
                                    ...(value.hasMore && nextCursor === null ? { truncated: true, reason: 'no-paging-position' } : {}),
                                },
                            },
                        });
                    }
                    // Older page via the host's own `session/page` (0.2.x).
                    //
                    // Classification is by ERROR IDENTITY, not by matching words in a
                    // message: a missing session or a permission failure used to be
                    // rewritten into "paging unsupported", which told the caller the wrong
                    // thing and hid a real business error. Only an unavailable METHOD means
                    // the capability is missing.
                    const pageScope = requestScope(req, res, lifetime.signal, cfg.historyTimeoutMs);
                    let page;
                    try {
                        page = await hostBridge.invoke({
                            namespace: 'session',
                            method: 'page',
                            args: pageRequestArgs(sessionId, cursor.cursor, limitResult.limit),
                            signal: pageScope.signal,
                        });
                    }
                    catch (error) {
                        const why = pageScope.reason();
                        if (why !== null) {
                            return sendJson(res, 200, {
                                type: 'server-response',
                                rpcId,
                                result: { ok: false, error: { code: `gateway/${why === 'timeout' ? 'timeout' : 'cancelled'}`, message: `history page stopped: ${why}` } },
                            });
                        }
                        const failure = error instanceof HostCallError ? error.failure : 'transport';
                        const code = error?.detail?.code;
                        // Three independent signals that the METHOD is missing (not that the
                        // session is unknown or the caller lacks permission).
                        const codeMissing = typeof code === 'string'
                            && /^(gateway\/method-unavailable|gateway\/ambiguous-endpoint)$/.test(code);
                        const messageMissing = /not a function|is not available|no callable|method-unavailable/i
                            .test(String(error?.message ?? error));
                        const unavailable = failure === 'gateway-unavailable'
                            || codeMissing
                            || (failure === 'transport' && messageMissing);
                        if (unavailable) {
                            return sendJson(res, 200, {
                                type: 'server-response',
                                rpcId,
                                result: { ok: false, error: { code: 'history/paging-unsupported', message: 'this host exposes no session/page Remote' } },
                            });
                        }
                        // Real business error (unknown session, permission, bad window): keep it.
                        throw error;
                    }
                    finally {
                        pageScope.dispose();
                    }
                    const pageValue = page;
                    const records = Array.isArray(pageValue.records) ? pageValue.records : [];
                    const events = translateRecords(records);
                    const outcome = pagingOutcome(records, pageValue.hasMore === true, cursor.cursor.throughSeq, sessionId);
                    return sendJson(res, 200, {
                        type: 'server-response',
                        rpcId,
                        result: {
                            ok: true,
                            value: {
                                events,
                                hasMore: outcome.hasMore,
                                projections: null,
                                throughSeq: cursor.cursor.throughSeq,
                                ...(outcome.nextCursor !== null ? { nextCursor: outcome.nextCursor } : {}),
                                ...(outcome.capabilityGap ? { truncated: true, reason: 'no-paging-position' } : {}),
                            },
                        },
                    });
                }
                catch (error) {
                    const code = businessCode(error);
                    const message = String(error?.message ?? error);
                    ctx.logger?.warn?.('[ohdsh-api-facade] in-process session.history failed: ' + message);
                    return sendJson(res, 200, {
                        type: 'server-response',
                        rpcId,
                        result: { ok: false, error: { code, message } },
                    });
                }
            }
            if (!isMigrated(method)) {
                return sendJson(res, 501, { error: 'method_not_migrated', hint: 'this method is not yet served in-process on the 0.1.2 host' });
            }
            // host.describe 由 facade 合成：version = 宿主真实 DSH 版本，
            // allowFullAccess = 本部署是否开锁 danger-full-access（manager 据此
            // 决定 UI 是否放行第三档权限——2026-09-11 拍板「风险告知+用户决策」）。
            // hostVersion 说明 version 从哪来；known:false 时它不是宿主版本。
            if (method === 'host.describe') {
                return sendJson(res, 200, {
                    type: 'server-response',
                    rpcId,
                    result: {
                        ok: true,
                        value: {
                            version: HOST_DESCRIBE.version,
                            allowFullAccess: cfg.allowFullAccess,
                            hostVersion: { known: HOST_VERSION.known, source: HOST_VERSION.source },
                        },
                    },
                });
            }
            const gateway = ctx.get('typertGateway', true);
            if (gateway === undefined) {
                return sendJson(res, 501, { error: 'service_unavailable', hint: 'host typertGateway is not available' });
            }
            try {
                // The bridge attaches the owner Peer (0.2.x) or keeps the proven peer-less
                // shape (0.1.x); payload translation stays in adapter.argsFor.
                const value = await invokeRemote({ invoke: (request) => hostBridge.invoke(request) }, method, envelope.payload, AbortSignal.timeout(PROXY_TIMEOUT_MS));
                // 直播桥：会话经网关建立/唤醒时即入流（follow 流事件经 mux 广播）。
                if (method === 'session.create') {
                    const created = value;
                    if (typeof created.sessionId === 'string')
                        registry.ensure(created.sessionId);
                }
                if (method === 'session.prompt') {
                    const p = (envelope.payload ?? {});
                    if (typeof p.sessionId === 'string')
                        registry.ensure(p.sessionId);
                }
                return sendJson(res, 200, { type: 'server-response', rpcId, result: { ok: true, value } });
            }
            catch (error) {
                const code = error?.code;
                const message = String(error?.message ?? error);
                ctx.logger?.warn?.('[ohdsh-api-facade] in-process ' + method + ' failed: ' + message);
                return sendJson(res, 200, {
                    type: 'server-response',
                    rpcId,
                    result: { ok: false, error: { code, message } },
                });
            }
        };
        /**
         * respond 桥路由（Phase 3b）。manager 按「统一 base + 方法」假设拼
         * `${base}/respond`（rpc/mux/respond 三个推导同源），老文档面则是
         * `/proxy/respond`——两条路径同一处理函数（mux 双路径同款先例）。
         *
         * 回执契约 = 老 apiproxy 的 { accepted, reason? }：manager respond.ts
         * 只认 accepted === true，HTTP 恒 200。settle 命中即回填挂起项——
         * 含 decline（not-ok + 'cancelled'）：老契约里也算认领成功。
         */
        const dispatchRespond = async (req, res) => {
            if (!requireAuth(req, res))
                return;
            const raw = await readBodyRaw(req);
            let envelope = {};
            try {
                envelope = JSON.parse(raw.toString('utf8') || '{}');
            }
            catch (error) {
                return sendJson(res, 400, { error: 'bad_json', detail: errorDetail(error) });
            }
            if (envelope.type !== 'client-response') {
                return sendJson(res, 200, { accepted: false, reason: 'bad-response' });
            }
            const { found } = answerer.settle(envelope);
            return sendJson(res, 200, found ? { accepted: true } : { accepted: false, reason: 'not-pending' });
        };
        /**
         * 0.1.2 mux 桥：外层 WS 客户端集合 + 每会话 follow 流注册表。
         * 事件泵把增量 SessionEventEntry 与快照投影翻译成老 mux 帧广播
         * （mirror 0.1.1 全量广播语义；manager 本地按 sessionId 过滤）。
         */
        const outerSockets = new Set();
        let registry;
        let answerer;
        let controlBridge;
        /** 应答器挂载状态诊断（/health 与 GET / 可见）：mode remote|fallback|none。 */
        const answererStats = {
            mode: 'none', frames: 0, waterfalls: 0, error: '', broadcasts: 0,
            waterfallEvents: [], lastBroadcastAt: 0, lastBroadcastSockets: 0,
            /**
             * Separate from `mode`: `mode` says which answerer PATH is installed, while
             * these say whether the remote pump is actually alive. They can disagree —
             * that disagreement is exactly the N02 defect, so both are reported.
             */
            remoteState: 'stopped',
            remoteReason: null,
        };
        /** 兜底 ctx.on 监听器的卸载器；远程路径就绪后替换。 */
        let disposeFallback = null;
        {
            const streamer = {
                stream: async (request) => {
                    // Shared boundary: one owner Peer for every follow/control stream.
                    return hostBridge.stream(request);
                },
            };
            // The `assistantStream` gate below reads the PROBE, not the version string: a
            // fallback '0.0.1' must not silently disable live chunks on a real 0.2.x host,
            // and an unknown host stays conservative instead of claiming support.
            registry = new FollowRegistry(streamer, (json) => {
                for (const ws of outerSockets) {
                    if (ws.readyState === WebSocket.OPEN) {
                        try {
                            ws.send(json);
                        }
                        catch { /* socket going away */ }
                    }
                }
            }, (line) => ctx.logger?.warn?.(line), assistantStreamSupported);
            answerer = new Answerer((json) => {
                answererStats.broadcasts += 1;
                answererStats.lastBroadcastAt = Date.now();
                answererStats.lastBroadcastSockets = outerSockets.size;
                for (const ws of outerSockets) {
                    if (ws.readyState === WebSocket.OPEN) {
                        try {
                            ws.send(json);
                        }
                        catch { /* socket going away */ }
                    }
                }
            }, (line) => ctx.logger?.warn?.(line));
            // live projections 桥（0.1.2 实测）：host-wide session/control 流的
            // baseline + projection 增量 → 老 session/projection 帧。
            controlBridge = new ControlBridge(streamer, (json) => {
                for (const ws of outerSockets) {
                    if (ws.readyState === WebSocket.OPEN) {
                        try {
                            ws.send(json);
                        }
                        catch { /* socket going away */ }
                    }
                }
            }, (line) => ctx.logger?.warn?.(line));
        }
        /**
         * Subscribe to the host's session lifecycle so a session created or woken
         * OUTSIDE the API (the GUI's own "new session") is followed too.
         *
         * This is the G04 fix. `registry.ensure()` used to run only from the API paths
         * (`session.create` / `session.prompt`) and once at mux handshake, so a session
         * the GUI created never opened a follow stream: the mux stayed silent for it
         * (measured: 0 frames for GUI activity vs 83 for API activity).
         *
         * `session/created` and `api-session/added` both fire for a new/woken session
         * (the controller re-publishes on `agent/created` / `agent/disposed`), and
         * `registry.ensure()` is idempotent, so subscribing to both is safe and covers
         * the cold-wake path where only the agent event arrives.
         *
         * Every listener is registered through the effect so unload unsubscribes; a
         * disposed session is released so a later re-create can follow again.
         *
         * @returns disposer that removes all lifecycle subscriptions.
         */
        const subscribeSessionLifecycle = () => {
            const follow = (candidate) => {
                const id = sessionIdOf(candidate);
                if (id === null)
                    return;
                registry.ensure(id);
            };
            const release = (candidate) => {
                const id = sessionIdOf(candidate);
                if (id === null)
                    return;
                // Closing is safe even if the id is unknown; a re-created session will be
                // ensured again by the next `session/created`.
                void registry.close(id);
            };
            const subscribers = [
                // The durable session exists (created in this process).
                ['session/created', follow],
                // The controller's list-facing publication: covers new sessions AND a
                // session whose agent just became resident (cold wake).
                ['api-session/added', follow],
                // An agent attached to (or detached from) a session.
                ['agent/created', (payload) => follow(agentSessionOf(payload))],
                // A session went away: stop following it, so a later re-create works.
                ['session/disposed', release],
                ['api-session/removed', release],
            ];
            const disposers = [];
            for (const [event, handler] of subscribers) {
                try {
                    const off = ctx.on(event, handler);
                    if (typeof off === 'function')
                        disposers.push(off);
                }
                catch (error) {
                    // An older host without this event simply falls back to the API paths.
                    ctx.logger?.debug?.(`[ohdsh-api-facade] host has no ${event} event: ${String(error?.message ?? error)}`);
                }
            }
            return disposers;
        };
        /** The mux WebSocket route: downlink only, broadcast via the registry. */
        const proxyUpgrade = (wss, req, socket, head) => {
            if (!authorized(req)) {
                // Refuse before protocol negotiation, so an unauthenticated caller
                // never reaches the handshake.
                socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
                return;
            }
            wss.handleUpgrade(req, socket, head, (outer) => {
                outer.on('message', () => outer.close(1008, 'downlink only'));
                outerSockets.add(outer);
                outer.on('close', () => { outerSockets.delete(outer); });
                outer.on('error', () => { outerSockets.delete(outer); });
                // Snapshot the sessions that already exist when a client connects. Sessions
                // created later are picked up by the lifecycle subscription below, not here.
                followAllKnownSessions();
            });
        };
        /**
         * Follow every session the host currently knows about.
         *
         * Called once per mux handshake. Sessions created AFTER a client connects are
         * covered by the lifecycle subscription below; this only backfills.
         */
        const followAllKnownSessions = () => {
            const sessions = ctx.get('sessions', true);
            if (sessions?.list === undefined)
                return;
            try {
                for (const session of sessions.list()) {
                    if (typeof session?.id === 'string' && session.id !== '')
                        registry.ensure(session.id);
                }
            }
            catch (error) {
                // A hostile/broken store must not break the mux handshake.
                ctx.logger?.warn?.('[ohdsh-api-facade] could not enumerate sessions: ' + String(error?.message ?? error));
            }
        };
        /** Upstream liveness for /health: the in-process Remote dispatcher. */
        const healthUpstream = () => {
            return ctx.get('typertGateway', true) !== undefined ? 'ok' : 'unreachable';
        };
        // ---- HTTP dispatch ----
        const dispatch = async (req, res) => {
            setCors(res, req);
            if (req.method === 'OPTIONS') {
                res.writeHead(204);
                res.end();
                return;
            }
            const seg = routeSegments(cfg.prefix, req.url);
            if (seg === null)
                return sendJson(res, 404, { error: 'not_found', service: 'ohdsh-api-facade' });
            // health stays reachable while disabled, for monitoring
            if (seg.length === 1 && seg[0] === 'health' && req.method === 'GET') {
                const upstream = healthUpstream();
                return sendJson(res, 200, {
                    status: cfg.enabled ? 'ok' : 'disabled',
                    enabled: cfg.enabled,
                    upstream,
                    apiKeySet: acceptedKeys().length > 0,
                    dshVersion: HOST_DESCRIBE.version,
                    // Diagnostics: whether dshVersion is a real host version or the
                    // protocol fallback, and what the capability gates decided.
                    hostVersion: { known: HOST_VERSION.known, source: HOST_VERSION.source, detail: HOST_VERSION.detail },
                    capabilities: { assistantStream: assistantStreamSupported },
                    allowFullAccess: cfg.allowFullAccess,
                    answerer: answererStats.mode,
                    answererFrames: answererStats.frames,
                    answererWaterfalls: answererStats.waterfalls,
                    answererPending: answerer.pendingCount(),
                    answererPendingIds: answerer.pendingIds(),
                    answererError: answererStats.error,
                    // LIVE state from the answerer itself, so a dead pump cannot be masked by
                    // a stale "remote" label on the mode field.
                    answererRemote: answerer.remoteStatus(),
                    answererLive: answerer.isRemoteLive(),
                    // Delivery accounting: a card whose outcome never reached the host must
                    // be visible here instead of looking like an answered turn.
                    answererResultDelivered: answerer.stats.resultDelivered,
                    answererResultFailures: answerer.stats.resultFailures,
                    answererLastResultError: answerer.lastResultError,
                    answererBroadcasts: answererStats.broadcasts,
                    answererWaterfallEvents: answererStats.waterfallEvents,
                    answererLastBroadcastAt: answererStats.lastBroadcastAt,
                    answererLastBroadcastSockets: answererStats.lastBroadcastSockets,
                });
            }
            if (!cfg.enabled)
                return sendJson(res, 503, { error: 'service_disabled' });
            if (seg.length === 0 && req.method === 'GET') {
                return sendJson(res, 200, {
                    service: 'ohdsh-api-facade', version: VERSION,
                    answerer: answererStats.mode,
                    answererFrames: answererStats.frames,
                    answererWaterfalls: answererStats.waterfalls,
                    answererPending: answerer.pendingCount(),
                    endpoints: [
                        { method: 'GET', path: cfg.prefix + '/health', auth: false },
                        { method: 'POST', path: cfg.prefix + '/key', auth: 'first call only' },
                        { method: 'POST', path: cfg.prefix + '/admin/enable', auth: 'admin' },
                        { method: 'POST', path: cfg.prefix + '/admin/rotate-key', auth: 'admin' },
                        { method: 'POST', path: cfg.prefix + '/proxy/<method>', auth: true, note: 'apiproxy unary passthrough (whitelisted)' },
                        { method: 'POST', path: cfg.prefix + '/respond', auth: true, note: 'answer questions / approvals (manager base+method form)' },
                        { method: 'POST', path: cfg.prefix + '/proxy/respond', auth: true, note: 'answer questions / approvals (legacy path)' },
                        { method: 'GET', path: cfg.prefix + '/answerer/pending', auth: true, note: 'recovery channel: pending question/approval broadcasts (card-loss fix)' },
                        { method: 'POST', path: cfg.prefix + '/sessions/{id}/sandbox-mode', auth: true, note: 'per-session sandbox override (read-only | workspace-write)' },
                        { method: 'GET', path: cfg.prefix + '/events.mux', auth: true, note: 'WebSocket, downlink only' },
                    ],
                });
            }
            /**
             * One-time bootstrap: mint the first key, then close for good.
             *
             * Unauthenticated *only* while the deployment has no key from any source --
             * the single moment when there is no credential that could be demanded. The
             * minted key is persisted before it is returned, so provisionDecision
             * refuses every later call, including after a restart. A caller that
             * already holds a key is refused too: it has nothing to learn here, and
             * echoing a stored secret back over an authenticated request is a way to
             * leak the *other* keys a deployment has.
             */
            if (seg.length === 1 && seg[0] === 'key' && req.method === 'POST') {
                const decision = provisionDecision({
                    provisionedKey: cfg.provisionedKey,
                    apiKeys: cfg.apiKeys,
                    allowKeyProvision: cfg.allowKeyProvision,
                    prefix: cfg.prefix,
                });
                if (decision.action === 'refuse') {
                    return sendJson(res, decision.status, { error: decision.error, hint: decision.hint });
                }
                const minted = randomToken('apigw-', 32);
                if (settingsScope !== null) {
                    try {
                        await settingsScope.update({ provisionedKey: minted });
                    }
                    catch (error) {
                        // Reported rather than returned: handing out a key that silently did
                        // not persist is how the caller ends up with a credential that dies
                        // at the next restart without anyone knowing why.
                        return sendJson(res, 500, { error: 'settings_update_failed', detail: errorDetail(error) });
                    }
                    // The settings watcher refreshes cfg asynchronously; setting it here
                    // means the key works on the very next request either way.
                    cfg = { ...cfg, provisionedKey: minted };
                }
                else {
                    volatileKey = minted;
                    ctx.logger?.warn?.('[ohdsh-api-facade] no settings provider: the provisioned key is in memory only and will not survive a restart. Set config.apiKeys for a durable key.');
                }
                // Never logged: the log is the one place a secret leaks without anyone
                // authenticating for it.
                ctx.logger?.info?.('[ohdsh-api-facade] API key provisioned (one-time bootstrap now closed)');
                return sendJson(res, 200, { apiKey: minted, persisted: settingsScope !== null });
            }
            // Admin surface (X-Admin-Key): runtime master switch + key rotation.
            if (seg.length === 2 && seg[0] === 'admin' && seg[1] === 'enable' && req.method === 'POST') {
                if (!isAdmin(req))
                    return sendJson(res, 401, { error: 'admin_unauthorized' });
                let body = {};
                try {
                    body = JSON.parse((await readBodyRaw(req)).toString('utf8') || '{}');
                }
                catch (error) {
                    return sendJson(res, 400, { error: errorDetail(error) });
                }
                const nextEnabled = body.enabled === true;
                if (settingsScope !== null) {
                    try {
                        await settingsScope.update({ enabled: nextEnabled });
                    }
                    catch (error) {
                        return sendJson(res, 500, { error: 'settings_update_failed', detail: errorDetail(error) });
                    }
                }
                // Mirrored locally, not left to a settings watcher: 0.3.0 has none, and a
                // switch that only takes effect after the row remounts is not a switch.
                cfg = { ...cfg, enabled: nextEnabled };
                return sendJson(res, 200, { enabled: cfg.enabled });
            }
            // Replaces the provisioned key only. apiKeys is the operator's own list
            // and rotating over it would silently revoke keys the gateway was never
            // asked to manage.
            if (seg.length === 2 && seg[0] === 'admin' && seg[1] === 'rotate-key' && req.method === 'POST') {
                if (!isAdmin(req))
                    return sendJson(res, 401, { error: 'admin_unauthorized' });
                const minted = randomToken('apigw-', 32);
                if (settingsScope !== null) {
                    try {
                        await settingsScope.update({ provisionedKey: minted });
                    }
                    catch (error) {
                        return sendJson(res, 500, { error: 'settings_update_failed', detail: errorDetail(error) });
                    }
                    cfg = { ...cfg, provisionedKey: minted };
                }
                else {
                    volatileKey = minted;
                }
                ctx.logger?.info?.('[ohdsh-api-facade] API key rotated');
                return sendJson(res, 200, { apiKey: minted, persisted: settingsScope !== null });
            }
            // respond 桥：manager 拼 `${base}/respond`；/proxy/respond 是网关文档面
            // 老路径——两条同处理。必须在通用 proxy 分支之前，否则 respond 会落到
            // 白名单外的迁移检查上（501）。
            const respondPath = (seg.length === 1 && seg[0] === 'respond')
                || (seg.length === 2 && seg[0] === 'proxy' && seg[1] === 'respond');
            if (respondPath && req.method === 'POST') {
                try {
                    await dispatchRespond(req, res);
                }
                catch (error) {
                    ctx.logger?.warn?.('[ohdsh-api-facade] respond failed: ' + String(error));
                    if (res.headersSent) {
                        try {
                            res.destroy();
                        }
                        catch { /* noop */ }
                        ;
                        return;
                    }
                    return sendJson(res, 500, { error: 'internal_error', detail: errorDetail(error) });
                }
                return;
            }
            // 卡片链(2026-09-17):manager 的挂起问答恢复通道——question/approval 帧
            // 只广播一次,断线窗口/manager 重启后卡片即永久丢失。本端点把仍挂起的
            // 载荷(rpcId + method + payload)按需交给 manager,由它重放/重建卡片。
            if (seg.length === 2 && seg[0] === 'answerer' && seg[1] === 'pending' && req.method === 'GET') {
                if (!requireAuth(req, res))
                    return;
                return sendJson(res, 200, { pending: answerer.pendingList() });
            }
            // The proxy surface: auth first, then whitelist (fail closed), then bytes.
            // Auth before whitelist so an unauthenticated caller cannot probe which
            // methods exist by telling 403 from 401 apart.
            if (seg.length === 2 && seg[0] === 'proxy' && req.method === 'POST') {
                if (!requireAuth(req, res))
                    return;
                const method = seg[1];
                if (!isProxyMethodAllowed(method, cfg.proxyWhitelist)) {
                    return sendJson(res, 403, { error: 'method_not_allowed', hint: 'The requested apiproxy method is not on the proxy whitelist.' });
                }
                try {
                    await proxyInProcess(req, res, method);
                }
                catch (error) {
                    ctx.logger?.warn?.('[ohdsh-api-facade] proxy ' + method + ' failed: ' + String(error));
                    if (res.headersSent) {
                        try {
                            res.destroy();
                        }
                        catch { /* noop */ }
                        ;
                        return;
                    }
                    return sendJson(res, ...bodyOrTransportFailure(error));
                }
                return;
            }
            /**
             * Per-session sandbox-mode override.
             *
             * The wire contract has no sandbox field: session.create takes
             * { cwd | workspaceId, sessionId?, agentPreset? }, and no RPC switches a
             * session's mode. The host keeps the override as `sandbox/mode` log
             * events (dsh-sandbox-policy/session-mode), and its write path is
             * process-internal — so this small route is the only way a remote client
             * (the manager) can pin a fresh session's mode before the first prompt.
             *
             * Capped at workspace-write by default: danger-full-access needs the
             * operator's explicit `allowFullAccess` opt-in (风险告知，2026-09-09 拍板：
             * 不限制 docker-only，只做告警).
             * Only live sessions can be pinned; the override is durable (log replay
             * restores it after a cold wake), so one call at creation time suffices.
             */
            if (seg.length === 3 && seg[0] === 'sessions' && seg[2] === 'sandbox-mode' && req.method === 'POST') {
                if (!requireAuth(req, res))
                    return;
                const sessionId = seg[1];
                let body = {};
                try {
                    body = JSON.parse((await readBodyRaw(req)).toString('utf8') || '{}');
                }
                catch (error) {
                    return sendJson(res, 400, { error: 'bad_json', detail: errorDetail(error) });
                }
                if (!isRemoteSandboxMode(body.mode, cfg.allowFullAccess)) {
                    return sendJson(res, 400, {
                        error: 'invalid_mode',
                        hint: 'mode must be one of: ' + REMOTE_SANDBOX_MODES.join(', ')
                            + (cfg.allowFullAccess ? ', danger-full-access' : ' (danger-full-access needs allowFullAccess)'),
                    });
                }
                if (body.mode === 'danger-full-access') {
                    // 风险告知：每次命中都留一条醒目告警（拍板：不做环境限制，只告知）。
                    ctx.logger?.warn?.(`[ohdsh-api-facade] session ${sessionId} pinned to danger-full-access by a remote client (allowFullAccess is ON)`);
                }
                // Soft dependency: a host without the session store degrades cleanly
                // instead of breaking plugin startup (RULE 2).
                const sessions = ctx.get('sessions', true);
                if (sessions === undefined) {
                    return sendJson(res, 501, { error: 'service_unavailable', hint: 'host session store is not available' });
                }
                const session = sessions.get(sessionId);
                if (session === undefined) {
                    return sendJson(res, 409, {
                        error: 'session_not_live',
                        hint: 'only live (attached) sessions accept a sandbox-mode override',
                    });
                }
                setSandboxMode(session, body.mode);
                return sendJson(res, 200, { sessionId, mode: body.mode });
            }
            return sendJson(res, 404, { error: 'not_found' });
        };
        // ---- mount ----
        // One noServer acceptor for all mux upgrades; handleUpgrade is called
        // per connection so the auth check runs before protocol negotiation.
        const wss = new WebSocketServer({ noServer: true });
        wss.on('error', () => { });
        let disposeRoute = null;
        const disposeUpgrades = [];
        /**
         * Session-lifecycle unsubscribers. Registered once at mount and released at
         * unload, so a GUI-created session is followed without the API ever seeing it.
         */
        const disposeLifecycle = [];
        {
            for (const off of subscribeSessionLifecycle())
                disposeLifecycle.push(off);
        }
        const mountRoutes = () => {
            if (disposeRoute !== null) {
                try {
                    disposeRoute();
                }
                catch { /* noop */ }
                ;
                disposeRoute = null;
            }
            while (disposeUpgrades.length > 0) {
                try {
                    disposeUpgrades.pop()();
                }
                catch { /* noop */ }
            }
            const route = {
                kind: 'prefix',
                path: cfg.prefix,
                // 0.2.2-rc.2 起 WebServer 路由默认 auth:'required'（宿主要先认证出 Peer
                // 才放行），监控用的 /health 会因此变成 401。本网关自带 API-Key 鉴权，
                // 保留自己的准入边界：整条 prefix 显式声明 anonymous。升级卡
                // v0.2.2-rc.2/connection-page-peer（"Previously public handlers … need
                // explicit anonymous declarations"）。
                auth: 'anonymous',
                // The promise is returned so the carrier (and tests) can await the
                // full response lifecycle; SSE-style long responses were removed in S3.
                handler: (req, res) => Promise.resolve(dispatch(req, res)).catch((error) => {
                    ctx.logger?.warn?.('[ohdsh-api-facade] request failed: ' + String(error));
                    try {
                        if (res.headersSent)
                            res.destroy();
                        else
                            sendJson(res, 500, { error: 'internal_error', detail: errorDetail(error) });
                    }
                    catch { /* noop */ }
                }),
            };
            disposeRoute = webServer.register(route);
            // Two upgrade paths: the canonical one (matching the plan's surface)
            // and one under /proxy so a client whose base is the proxy prefix
            // (the manager's uniform base + method assumption) derives the mux
            // URL without any special case.
            for (const path of [cfg.prefix + '/events.mux', cfg.prefix + '/proxy/events.mux']) {
                const upgrade = {
                    path,
                    // Same admission boundary as the HTTP prefix above: the mux handshake
                    // authenticates with the gateway key, not with a host session token.
                    auth: 'anonymous',
                    handler: (req, socket, head) => proxyUpgrade(wss, req, socket, head),
                };
                disposeUpgrades.push(webServer.registerUpgrade(upgrade));
            }
        };
        ctx.effect(() => {
            mountRoutes();
            // 兜底：ctx.on 瀑布监听器（connection 注入不到或 $events 打不开的部署）。
            // 挂上即生效；远程路径就绪后由下方 inject fiber 替换。
            answererStats.mode = 'fallback';
            disposeFallback = answerer.mount(ctx);
            // live projections 桥：一个宿主级 control 流，随插件生命周期开关。
            controlBridge.start();
            return () => {
                // Stop in-flight host work first: pending history reads and page calls
                // observe this signal, so they release their host streams instead of
                // finishing against a disposed peer.
                lifetime.abort();
                // Unsubscribe from the session lifecycle before the registry goes away, so
                // a host event arriving during teardown cannot re-open a follow stream.
                while (disposeLifecycle.length > 0) {
                    try {
                        disposeLifecycle.pop()();
                    }
                    catch { /* noop */ }
                }
                // Bounded, awaited teardown: the control pump and follow streams release
                // their iterators before the route disappears. Both are best-effort and
                // never throw at unload.
                void controlBridge.dispose().catch((error) => {
                    ctx.logger?.warn?.('[ohdsh-api-facade] control bridge dispose failed: ' + String(error));
                });
                void registry.dispose().catch((error) => {
                    ctx.logger?.warn?.('[ohdsh-api-facade] follow registry dispose failed: ' + String(error));
                });
                if (disposeFallback !== null) {
                    disposeFallback();
                    disposeFallback = null;
                }
                if (disposeRoute !== null) {
                    try {
                        disposeRoute();
                    }
                    catch { /* noop */ }
                    ;
                    disposeRoute = null;
                }
                while (disposeUpgrades.length > 0) {
                    try {
                        disposeUpgrades.pop()();
                    }
                    catch { /* noop */ }
                }
                // Release the owner Peer with the composition row that created it; it must
                // not be parked on the host's permanent root scope.
                void hostBridge.dispose().catch((error) => {
                    ctx.logger?.warn?.('[ohdsh-api-facade] host bridge dispose failed: ' + String(error));
                });
                // Terminated rather than closed politely: an unload must not wait on
                // clients that keep their sockets open.
                for (const client of wss.clients)
                    client.terminate();
                wss.close();
            };
        });
        // 方案 A：connection 服务可能晚于 facade 注册（ctx.get optional 不等待，
        // 注入会等——gateway 同款拿法）。就绪后开 $events 客户端流替换兜底。
        ctx.inject(['connection'], (connectionCtx) => {
            const cctx = connectionCtx;
            cctx.effect(() => {
                let disposeRemote = null;
                let disposed = false;
                /** Teardown of the CURRENT mount; replaced on each successful recovery. */
                let unmount = null;
                /** Mount generation: a stale attempt must not drive the status. */
                let generation = 0;
                let retryTimer;
                let retryIndex = 0;
                /**
                 * Generation whose recovery timer is already pending. Collapses the
                 * pump-onStop and mount-catch paths of ONE failure into a single retry,
                 * so a duplicate timer cannot later replace a healthy mount.
                 */
                let recoveringFor = null;
                /** Guard so overlapping recovery attempts cannot pile up. */
                let mounting = false;
                const carrier = () => ({
                    // The wire stream and its results both go through the shared bridge, so
                    // `$events` and `$events/result` present the SAME owner Peer identity
                    // (the gateway rejects a result from any other Peer).
                    openStream: (endpoint, payload, signal) => hostBridge.openEvents(endpoint, payload, signal),
                    sendResult: async (args, signal) => {
                        // Strict: HTTP 200 inside the gateway is not success. The bridge
                        // rejects 403 / bad envelope / result.ok:false, so a failed answer
                        // can never be broadcast as "answered".
                        await hostBridge.sendEventResult(args, signal);
                    },
                    onFrame: (kind, event) => {
                        answererStats.frames += 1;
                        if (kind === 'waterfall') {
                            answererStats.waterfalls += 1;
                            if (typeof event === 'string' && answererStats.waterfallEvents.length < 8)
                                answererStats.waterfallEvents.push(event);
                        }
                    },
                });
                /**
                 * Schedule ONE recovery attempt for a failed generation.
                 *
                 * A single mount failure reaches here twice: the pump's `onStop` fires and
                 * the mount's own `catch` fires. Without a latch the second call overwrote
                 * `retryTimer`, leaving the first timer alive to replace a later HEALTHY
                 * mount (and drop its pending cards).
                 *
                 * The latch is per generation: `recoveringFor` records which failed
                 * generation already owns a pending timer, so the two paths collapse into
                 * one attempt. A successful mount clears it.
                 *
                 * @param why - human-readable failure reason (logged only).
                 */
                const scheduleRecovery = (why) => {
                    if (disposed)
                        return;
                    // Already scheduled for this generation: the other path's call is a no-op.
                    if (recoveringFor !== null)
                        return;
                    recoveringFor = generation;
                    const delay = ANSWERER_RECOVERY_DELAYS_MS[Math.min(retryIndex, ANSWERER_RECOVERY_DELAYS_MS.length - 1)];
                    retryIndex += 1;
                    ctx.logger?.warn?.(`[ohdsh-api-facade] answerer not live (${why}); retrying in ${delay}ms`);
                    const scheduledFor = recoveringFor;
                    retryTimer = setTimeout(() => {
                        retryTimer = undefined;
                        // Drop the latch only if it still belongs to this attempt; a newer
                        // failure may have taken ownership in the meantime.
                        if (recoveringFor === scheduledFor)
                            recoveringFor = null;
                        if (disposed)
                            return;
                        generation += 1;
                        void mount(generation);
                    }, delay);
                    retryTimer.unref?.();
                };
                const mount = async (thisGeneration) => {
                    if (disposed || mounting)
                        return;
                    mounting = true;
                    try {
                        const connection = cctx.connection;
                        if (connection?.createSharedFetchHandler === undefined) {
                            answererStats.error = `connection carrier missing (${describeService(connection)})`;
                            // The connection service may still land; do not claim to be remote,
                            // and do not spin — health states the reason.
                            answererStats.remoteState = 'unavailable';
                            answererStats.remoteReason = answererStats.error;
                            return;
                        }
                        // Resolves only once the host sends `ready`; the deadline covers the
                        // OPEN too, and lifetime aborts either phase.
                        const teardown = await answerer.mountRemote(carrier(), {
                            generation: thisGeneration,
                            signal: lifetime.signal,
                        });
                        if (disposed || thisGeneration !== generation) {
                            teardown(); // lost a race with unload or a newer generation
                            return;
                        }
                        if (unmount !== null)
                            unmount();
                        unmount = teardown;
                        disposeRemote = teardown;
                        retryIndex = 0;
                        answererStats.mode = 'remote';
                        answererStats.error = '';
                        if (disposeFallback !== null) {
                            disposeFallback();
                            disposeFallback = null;
                        }
                        ctx.logger?.info?.('[ohdsh-api-facade] answerer mounted via in-process remote event client ($events)');
                    }
                    catch (error) {
                        answererStats.error = String(error?.message ?? error);
                        // Never advertise `remote` when the handshake failed: that mismatch was
                        // the defect this supervisor exists to prevent.
                        answererStats.remoteState = 'stopped';
                        answererStats.remoteReason = answererStats.error;
                        ctx.logger?.warn?.('[ohdsh-api-facade] remote event stream unavailable (' + answererStats.error + ') — keeping in-host waterfall listeners');
                        scheduleRecovery(answererStats.error);
                    }
                    finally {
                        mounting = false;
                    }
                };
                // R1: a stream that ends AFTER `ready` must re-mount. Previously only a
                // rejected mount scheduled recovery, so a single event-source drop stopped
                // API answering until the whole plugin/host was reloaded.
                answerer.setRemoteStopHandler((stoppedGeneration, reason) => {
                    if (disposed)
                        return;
                    // Ignore a stale pump: the supervisor only reacts to the mount it owns.
                    if (stoppedGeneration !== generation)
                        return;
                    answererStats.remoteState = 'stopped';
                    answererStats.remoteReason = reason;
                    scheduleRecovery(reason);
                });
                void mount(++generation);
                return () => {
                    disposed = true;
                    answerer.setRemoteStopHandler(null);
                    if (retryTimer !== undefined) {
                        clearTimeout(retryTimer);
                        retryTimer = undefined;
                    }
                    if (unmount !== null) {
                        unmount();
                        unmount = null;
                    }
                    disposeRemote = null;
                };
            });
        });
        // Settings integration. Secret fields (adminKey / apiKeys) are declared
        // role('secret') in the schema, so the wire surface redacts them.
        //
        // Two host shapes, one writer:
        // - 0.1.2 only: register() exposes the gateway Config as a live namespace;
        //   edits land through the returned scope and arrive back via watch().
        // - 0.2.0+: register()/watch() are gone. `ctx.settings` is SettingsForms,
        //   business plugins read the Config cordis resolved for apply(), and an
        //   ordinary config edit remounts this row (so a prefix change re-mounts the
        //   routes without a watcher). Only writes still go through the service, by
        //   profile entry id — resolved from describe(), never assumed.
        //
        // Non-fatal by design: a deployment with no settings service keeps the
        // composition-row config and reports `persisted:false` on provisioning.
        ctx.inject(['settings'], (sctx) => {
            const settings = sctx.settings;
            try {
                if (typeof settings.register === 'function') {
                    const scope = settings
                        .register(SETTINGS_NS, Config, { base: config, applies: 'live' });
                    settingsScope = { update: (patch) => scope.update(patch) };
                    const resolved = scope.get();
                    const prefixChanged = resolved.prefix !== cfg.prefix;
                    cfg = resolved;
                    if (prefixChanged)
                        mountRoutes();
                    scope.watch((next, prev) => {
                        const changed = next.prefix !== prev.prefix;
                        cfg = next;
                        if (changed)
                            mountRoutes();
                    });
                    return;
                }
                if (typeof settings.update !== 'function' || typeof settings.describe !== 'function') {
                    throw new Error('settings service exposes neither register() nor the SettingsForms pair');
                }
                const forms = settings;
                const ns = resolveSettingsNamespace(forms);
                if (ns === null) {
                    ctx.logger?.warn?.('[ohdsh-api-facade] no settings entry matches this plugin: config edits and provisioned keys stay in memory. Add the row id ohdsh-api-facade to the profile patch, or set config.apiKeys for a durable key.');
                    return;
                }
                settingsScope = { update: (patch) => forms.update(ns, patch) };
            }
            catch (error) {
                ctx.logger?.warn?.('[ohdsh-api-facade] settings namespace not registered: ' + String(error));
            }
        });
        ctx.logger?.info?.('[ohdsh-api-facade] mounted at ' + cfg.prefix + ' (facade, enabled=' + String(cfg.enabled) + ')');
        if (cfg.allowFullAccess) {
            ctx.logger?.warn?.('[ohdsh-api-facade] allowFullAccess is ON: remote clients may pin sessions to danger-full-access. This is an operator opt-in with no environment restriction — review before leaving it enabled.');
        }
    },
};
