/**
 * ohdsh-api-facade — history paging (B3).
 *
 * The frozen `session.history` contract returns `{events, hasMore, projections}`
 * read from the FIRST frame of a `session/follow` snapshot. The host truncates
 * that snapshot (50 logical messages by default), so `hasMore:true` used to be a
 * dead end: there was no way to ask for the rest. This module adds an OPTIONAL
 * extension on the same route:
 *
 *   request  {sessionId, cursor?, limit?}
 *   response {events, hasMore, projections, throughSeq?, nextCursor?}
 *
 * A request without `cursor` keeps working exactly as before. A request WITH a
 * cursor pages backwards through the durable log using the host's own
 * `session/page` or `session/events` Remote (`{address, throughSeq, beforeSeq, maxMessages}`).
 *
 * Design rules that matter for correctness (see the review plan §7.1):
 *   - `throughSeq` is pinned to the ORIGINAL snapshot cursor for the whole
 *     pagination run, so events produced while we page never shift the window.
 *   - `nextCursor` is derived from the EARLIEST durable seq in the page, never
 *     from a projection watermark, a fractional chunk seq, or an array length.
 *   - The cursor is opaque, versioned, and bound to the sessionId, throughSeq and
 *     beforeSeq; foreign/edited cursors are rejected rather than silently used.
 *   - `hasMore:true` without a usable next cursor is reported as a capability
 *     gap, never disguised as "complete history".
 */
/** Host default for `maxMessages` when the caller does not pin a limit. */
export declare const DEFAULT_HISTORY_LIMIT = 50;
/** Upper bound accepted from a caller, to keep one page bounded. */
export declare const MAX_HISTORY_LIMIT = 200;
/** One host record as `session/page` / `session/follow` spells it. */
export interface HistoryRecord {
    type?: unknown;
    event?: {
        type?: unknown;
        seq?: unknown;
        data?: unknown;
    };
}
/** A decoded, validated paging position. */
export interface HistoryCursor {
    readonly sessionId: string;
    readonly throughSeq: number;
    readonly beforeSeq: number;
}
/** Why a cursor was refused; surfaced as a 400-style client error. */
export type CursorRejection = 'cursor-too-long' | 'cursor-malformed' | 'cursor-version-unsupported' | 'cursor-session-mismatch' | 'cursor-not-advancing' | 'cursor-out-of-range';
/**
 * Encode a paging position as an opaque token.
 * Base64url of `v1:<sessionId>:<throughSeq>:<beforeSeq>` — deliberately not
 * authenticated (it carries no privilege) and deliberately not a bare offset.
 */
export declare const encodeCursor: (cursor: HistoryCursor) => string;
/**
 * Decode and validate a cursor against the session being read.
 *
 * Range rules come from the host contract, not from what "looks numeric":
 *   - `throughSeq` is the snapshot cursor (>= 0) or the documented empty-session
 *     sentinel `-1`; nothing below that exists.
 *   - `beforeSeq` is exclusive and must be a non-negative position, EXCEPT in the
 *     empty sentinel pair `(-1, -1)` where no page exists at all.
 *   - a real `beforeSeq` may not be paired with the empty anchor, because that
 *     combination addresses a window the host never produced.
 *
 * @param token - the opaque cursor from the request.
 * @param sessionId - the session the request names.
 * @returns the position, or the reason it was refused.
 */
export declare const decodeCursor: (token: unknown, sessionId: string) => {
    ok: true;
    cursor: HistoryCursor;
} | {
    ok: false;
    reason: CursorRejection;
};
/** Validate a caller-supplied `limit`; undefined falls back to the host default. */
export declare const resolveLimit: (value: unknown) => {
    ok: true;
    limit: number;
} | {
    ok: false;
    reason: string;
};
/** The host's snapshot cursor, which anchors `throughSeq` for a paging run. */
export declare const snapshotThroughSeq: (snapshot: {
    cursor?: unknown;
}) => number;
/** Durable seqs present in a page, in ascending order. */
export declare const durableSeqs: (records: readonly HistoryRecord[]) => number[];
/**
 * Compute the cursor position for the NEXT (older) page.
 *
 * `beforeSeq` is exclusive on the host side (`session/page` returns records
 * strictly before it), so the position is the earliest seq we have seen.
 * When the page carries no durable record there is nothing older to
 * ask for, and no cursor is produced.
 * @param records - the page just returned.
 * @param throughSeq - the pinned anchor of this paging run.
 * @param sessionId - the session being paged.
 * @returns the next cursor token, or null when the page had no durable records.
 */
export declare const nextCursorFor: (records: readonly HistoryRecord[], throughSeq: number, sessionId: string) => string | null;
/**
 * Build the `session/page` request for one older page.
 * @param sessionId - session to page.
 * @param cursor - the decoded position (`beforeSeq` is exclusive).
 * @param limit - `maxMessages`, in logical messages.
 */
export declare const pageRequestArgs: (sessionId: string, cursor: HistoryCursor, limit: number) => Record<string, unknown>;
/** Read an older page using the legacy coordinate, or the 0.4 replacement.
 * Only a missing `session/page` dispatch triggers the fallback: business
 * errors and cancellation must never be retried as a different operation.
 */
export declare const invokeHistoryPage: (invoke: (request: {
    namespace: string;
    method: string;
    args: Record<string, unknown>;
    signal: AbortSignal;
}) => Promise<unknown>, sessionId: string, cursor: HistoryCursor, limit: number, signal: AbortSignal) => Promise<unknown>;
/**
 * Detect a capability gap honestly: a page that reports more data while giving
 * us no way to reach it is `hasMore:true` with no cursor, and the caller must
 * report truncation rather than completeness.
 */
export declare const pagingOutcome: (records: readonly HistoryRecord[], hostHasMore: boolean, throughSeq: number, sessionId: string) => {
    hasMore: boolean;
    nextCursor: string | null;
    capabilityGap: boolean;
};
