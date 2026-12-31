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
export const DEFAULT_HISTORY_LIMIT = 50
/** Upper bound accepted from a caller, to keep one page bounded. */
export const MAX_HISTORY_LIMIT = 200
/** Cursor format version, so the encoding can evolve without ambiguity. */
const CURSOR_VERSION = 1
/** Cursor length cap: a longer string is rejected before any work is done. */
const MAX_CURSOR_LENGTH = 512

/** One host record as `session/page` / `session/follow` spells it. */
export interface HistoryRecord {
  type?: unknown
  event?: { type?: unknown; seq?: unknown; data?: unknown }
}

/** A decoded, validated paging position. */
export interface HistoryCursor {
  readonly sessionId: string
  readonly throughSeq: number
  readonly beforeSeq: number
}

/** Why a cursor was refused; surfaced as a 400-style client error. */
export type CursorRejection =
  | 'cursor-too-long'
  | 'cursor-malformed'
  | 'cursor-version-unsupported'
  | 'cursor-session-mismatch'
  | 'cursor-not-advancing'
  | 'cursor-out-of-range'

/**
 * Encode a paging position as an opaque token.
 * Base64url of `v1:<sessionId>:<throughSeq>:<beforeSeq>` — deliberately not
 * authenticated (it carries no privilege) and deliberately not a bare offset.
 */
export const encodeCursor = (cursor: HistoryCursor): string => {
  const raw = [CURSOR_VERSION, cursor.sessionId, cursor.throughSeq, cursor.beforeSeq].join(':')
  return Buffer.from(raw, 'utf8').toString('base64url')
}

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
export const decodeCursor = (token: unknown, sessionId: string): { ok: true; cursor: HistoryCursor } | { ok: false; reason: CursorRejection } => {
  if (typeof token !== 'string' || token === '') return { ok: false, reason: 'cursor-malformed' }
  if (token.length > MAX_CURSOR_LENGTH) return { ok: false, reason: 'cursor-too-long' }
  let raw: string
  try {
    raw = Buffer.from(token, 'base64url').toString('utf8')
  } catch {
    return { ok: false, reason: 'cursor-malformed' }
  }
  const parts = raw.split(':')
  if (parts.length !== 4) return { ok: false, reason: 'cursor-malformed' }
  const [versionText, cursorSession, throughText, beforeText] = parts
  if (versionText !== String(CURSOR_VERSION)) return { ok: false, reason: 'cursor-version-unsupported' }
  if (cursorSession !== sessionId) return { ok: false, reason: 'cursor-session-mismatch' }
  if (!/^-?\d+$/.test(throughText) || !/^-?\d+$/.test(beforeText)) return { ok: false, reason: 'cursor-malformed' }
  const throughSeq = Number(throughText)
  const beforeSeq = Number(beforeText)
  if (!Number.isSafeInteger(throughSeq) || !Number.isSafeInteger(beforeSeq)) return { ok: false, reason: 'cursor-malformed' }

  // Empty-session sentinel: the only legitimate negative values, and only paired.
  if (throughSeq === -1 || beforeSeq === -1) {
    if (throughSeq === -1 && beforeSeq === -1) return { ok: true, cursor: { sessionId, throughSeq, beforeSeq } }
    return { ok: false, reason: 'cursor-out-of-range' }
  }
  if (throughSeq < 0 || beforeSeq < 0) return { ok: false, reason: 'cursor-out-of-range' }
  // A page must move backwards.
  if (beforeSeq > throughSeq) return { ok: false, reason: 'cursor-not-advancing' }
  return { ok: true, cursor: { sessionId, throughSeq, beforeSeq } }
}

/** Validate a caller-supplied `limit`; undefined falls back to the host default. */
export const resolveLimit = (value: unknown): { ok: true; limit: number } | { ok: false; reason: string } => {
  if (value === undefined || value === null) return { ok: true, limit: DEFAULT_HISTORY_LIMIT }
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    return { ok: false, reason: 'limit must be a positive integer' }
  }
  if (value > MAX_HISTORY_LIMIT) return { ok: false, reason: `limit must be <= ${MAX_HISTORY_LIMIT}` }
  return { ok: true, limit: value }
}

/** The host's snapshot cursor, which anchors `throughSeq` for a paging run. */
export const snapshotThroughSeq = (snapshot: { cursor?: unknown }): number => {
  const cursor = snapshot.cursor
  if (typeof cursor === 'number' && Number.isInteger(cursor)) return cursor
  if (typeof cursor === 'string' && /^-?\d+$/.test(cursor)) return Number(cursor)
  // No host cursor: fall back to "everything up to now" as the host spells it.
  return -1
}

/** Durable seqs present in a page, in ascending order. */
export const durableSeqs = (records: readonly HistoryRecord[]): number[] => {
  const seqs: number[] = []
  for (const record of records) {
    const seq = record?.event?.seq
    if (Number.isInteger(seq)) seqs.push(seq as number)
  }
  return seqs.sort((left, right) => left - right)
}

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
export const nextCursorFor = (records: readonly HistoryRecord[], throughSeq: number, sessionId: string): string | null => {
  const seqs = durableSeqs(records)
  if (seqs.length === 0) return null
  const earliest = seqs[0]
  if (earliest <= 0) return null // nothing can precede seq 0
  return encodeCursor({ sessionId, throughSeq, beforeSeq: earliest })
}

/**
 * Build the `session/page` request for one older page.
 * @param sessionId - session to page.
 * @param cursor - the decoded position (`beforeSeq` is exclusive).
 * @param limit - `maxMessages`, in logical messages.
 */
export const pageRequestArgs = (sessionId: string, cursor: HistoryCursor, limit: number): Record<string, unknown> => ({
  request: {
    address: { kind: 'session', sessionId },
    throughSeq: cursor.throughSeq,
    beforeSeq: cursor.beforeSeq,
    maxMessages: limit,
  },
})

/** Read an older page using the legacy coordinate, or the 0.4 replacement.
 * Only a missing `session/page` dispatch triggers the fallback: business
 * errors and cancellation must never be retried as a different operation.
 */
export const invokeHistoryPage = async (
  invoke: (request: { namespace: string; method: string; args: Record<string, unknown>; signal: AbortSignal }) => Promise<unknown>,
  sessionId: string,
  cursor: HistoryCursor,
  limit: number,
  signal: AbortSignal,
): Promise<unknown> => {
  const request = { namespace: 'session', method: 'page', args: pageRequestArgs(sessionId, cursor, limit), signal }
  try {
    return await invoke(request)
  } catch (error) {
    const message = String((error as Error)?.message ?? error)
    if (signal.aborted || !/session\/page: no active Remote method exports this endpoint\s*$/i.test(message)) throw error
    return await invoke({ ...request, method: 'events' })
  }
}

/**
 * Detect a capability gap honestly: a page that reports more data while giving
 * us no way to reach it is `hasMore:true` with no cursor, and the caller must
 * report truncation rather than completeness.
 */
export const pagingOutcome = (
  records: readonly HistoryRecord[],
  hostHasMore: boolean,
  throughSeq: number,
  sessionId: string,
): { hasMore: boolean; nextCursor: string | null; capabilityGap: boolean } => {
  const seqs = durableSeqs(records)
  if (!hostHasMore) return { hasMore: false, nextCursor: null, capabilityGap: false }
  const cursor = seqs.length === 0 ? null : (seqs[0] <= 0 ? null : encodeCursor({ sessionId, throughSeq, beforeSeq: seqs[0] }))
  return { hasMore: cursor !== null, nextCursor: cursor, capabilityGap: cursor === null }
}
