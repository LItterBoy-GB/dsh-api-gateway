/**
 * B3 paging tests: cursors, limits and honest truncation.
 *
 * Cursor rules under test: opaque, versioned, session-bound, monotonic, and
 * derived ONLY from durable record seqs. A host page that reports more data but
 * gives no position must surface as truncated, never as complete history.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  decodeCursor, durableSeqs, encodeCursor, MAX_HISTORY_LIMIT, nextCursorFor,
  pageRequestArgs, pagingOutcome, resolveLimit, snapshotThroughSeq, DEFAULT_HISTORY_LIMIT,
} from '../lib/history-paging.js'

const record = (seq) => ({ type: 'event', event: { type: 'assistant/message', seq, data: {} } })
const chunkRecord = (seq) => ({ type: 'chunks', event: { type: 'assistant/chunk', seq: seq + 0.5, data: {} } })

test('a cursor round-trips and stays bound to its session', () => {
  const token = encodeCursor({ sessionId: 'session-a', throughSeq: 100, beforeSeq: 51 })
  const decoded = decodeCursor(token, 'session-a')
  assert.equal(decoded.ok, true)
  assert.deepEqual(decoded.cursor, { sessionId: 'session-a', throughSeq: 100, beforeSeq: 51 })
  // It is opaque, not a bare offset.
  assert.equal(/^\d+$/.test(token), false)
})

test('a cursor from another session is refused', () => {
  const token = encodeCursor({ sessionId: 'session-a', throughSeq: 10, beforeSeq: 5 })
  const decoded = decodeCursor(token, 'session-b')
  assert.equal(decoded.ok, false)
  assert.equal(decoded.reason, 'cursor-session-mismatch')
})

test('malformed, over-long and wrong-version cursors are distinguishable', () => {
  assert.equal(decodeCursor('', 's').reason, 'cursor-malformed')
  assert.equal(decodeCursor('not-base64url!!', 's').reason, 'cursor-malformed')
  assert.equal(decodeCursor('x'.repeat(600), 's').reason, 'cursor-too-long')
  const wrongVersion = Buffer.from('v9:s:1:0'.replace('v9', '9'), 'utf8').toString('base64url')
  assert.equal(decodeCursor(wrongVersion, 's').reason, 'cursor-version-unsupported')
  const badNumbers = Buffer.from('1:s:abc:def', 'utf8').toString('base64url')
  assert.equal(decodeCursor(badNumbers, 's').reason, 'cursor-malformed')
})

test('a cursor that does not move backwards is refused', () => {
  const token = encodeCursor({ sessionId: 's', throughSeq: 5, beforeSeq: 9 })
  assert.equal(decodeCursor(token, 's').reason, 'cursor-not-advancing')
})

test('limit accepts positive integers up to the cap and rejects the rest', () => {
  assert.deepEqual(resolveLimit(undefined), { ok: true, limit: DEFAULT_HISTORY_LIMIT })
  assert.deepEqual(resolveLimit(1), { ok: true, limit: 1 })
  assert.deepEqual(resolveLimit(MAX_HISTORY_LIMIT), { ok: true, limit: MAX_HISTORY_LIMIT })
  assert.equal(resolveLimit(0).ok, false)
  assert.equal(resolveLimit(-1).ok, false)
  assert.equal(resolveLimit(1.5).ok, false)
  assert.equal(resolveLimit(MAX_HISTORY_LIMIT + 1).ok, false)
  assert.equal(resolveLimit('10').ok, false)
})

test('snapshotThroughSeq reads the host cursor and falls back to -1', () => {
  assert.equal(snapshotThroughSeq({ cursor: 42 }), 42)
  assert.equal(snapshotThroughSeq({ cursor: '42' }), 42)
  assert.equal(snapshotThroughSeq({ cursor: undefined }), -1, 'an empty session uses -1')
  assert.equal(snapshotThroughSeq({ cursor: 'not-a-number' }), -1)
})

test('durableSeqs ignores fractional chunk seqs and sorts ascending', () => {
  assert.deepEqual(durableSeqs([record(9), chunkRecord(9), record(3), record(7)]), [3, 7, 9])
  assert.deepEqual(durableSeqs([]), [])
})

test('nextCursorFor pages from the EARLIEST durable seq, not the array length', () => {
  const page = [record(120), chunkRecord(119), record(71)]
  const token = nextCursorFor(page, 500, 's1')
  assert.notEqual(token, null)
  const decoded = decodeCursor(token, 's1')
  assert.equal(decoded.ok, true)
  assert.deepEqual(decoded.cursor, { sessionId: 's1', throughSeq: 500, beforeSeq: 71 }, 'beforeSeq is exclusive on the host side')
})

test('nextCursorFor yields no cursor when nothing older can exist', () => {
  assert.equal(nextCursorFor([], 100, 's1'), null)
  assert.equal(nextCursorFor([record(0)], 100, 's1'), null, 'seq 0 has nothing before it')
})

test('a page that claims hasMore without a position is a capability gap', () => {
  const gap = pagingOutcome([], true, 100, 's1')
  assert.equal(gap.hasMore, false, 'hasMore must not be advertised without a reachable next page')
  assert.equal(gap.nextCursor, null)
  assert.equal(gap.capabilityGap, true, 'the gap is reported so the caller can say "truncated"')

  const fine = pagingOutcome([record(40), record(39)], true, 100, 's1')
  assert.equal(fine.hasMore, true)
  assert.equal(fine.capabilityGap, false)
  assert.notEqual(fine.nextCursor, null)

  const done = pagingOutcome([record(40)], false, 100, 's1')
  assert.equal(done.hasMore, false)
  assert.equal(done.nextCursor, null)
})

test('pageRequestArgs pins throughSeq and passes maxMessages as the limit', () => {
  const args = pageRequestArgs('s1', { sessionId: 's1', throughSeq: 90, beforeSeq: 41 }, 25)
  assert.deepEqual(args, {
    request: {
      address: { kind: 'session', sessionId: 's1' },
      throughSeq: 90,
      beforeSeq: 41,
      maxMessages: 25,
    },
  })
})

test('a full pagination walk over more than one snapshot page stays ordered and gap-free', () => {
  // Simulated host: 130 durable events, pages of 50 logical messages.
  const total = 130
  const hostPage = (throughSeq, beforeSeq, limit) => {
    const upper = Math.min(throughSeq + 1, beforeSeq)
    const lower = Math.max(0, upper - limit)
    const records = []
    for (let seq = lower; seq < upper; seq += 1) records.push(record(seq))
    return { records, hasMore: lower > 0 }
  }

  // Pages arrive newest-first (the snapshot is the recent tail); a caller that
  // wants durable order prepends each older page in front of what it already has.
  let seen = []
  let throughSeq = total - 1
  let cursor = null
  let pages = 0
  let hasMore = true
  while (hasMore && pages < 10) {
    const beforeSeq = cursor === null ? total : cursor.beforeSeq
    const { records, hasMore: more } = hostPage(throughSeq, beforeSeq, 50)
    seen = [...durableSeqs(records), ...seen]
    const outcome = pagingOutcome(records, more, throughSeq, 's1')
    hasMore = outcome.hasMore
    if (outcome.nextCursor === null) break
    const decoded = decodeCursor(outcome.nextCursor, 's1')
    assert.equal(decoded.ok, true)
    cursor = decoded.cursor
    throughSeq = decoded.cursor.throughSeq
    pages += 1
  }

  assert.equal(hasMore, false, 'the walk terminates')
  assert.equal(pages, 2, 'three pages: 50 + 50 + 30')
  assert.equal(seen.length, total, 'every durable event is delivered exactly once')
  const unique = new Set(seen)
  assert.equal(unique.size, total, 'no duplicates across pages')
  assert.deepEqual(seen, [...seen].sort((a, b) => a - b), 'after prepending, history is in ascending order')
  for (let i = 1; i < seen.length; i += 1) assert.equal(seen[i], seen[i - 1] + 1, 'no gaps')
})

test('throughSeq stays pinned so events produced mid-walk cannot shift the window', () => {
  const throughSeq = 60
  const firstPage = [record(60), record(59), record(58)]
  const token = nextCursorFor(firstPage, throughSeq, 's1')
  const decoded = decodeCursor(token, 's1')
  assert.equal(decoded.cursor.throughSeq, 60, 'the anchor does not follow new events')
  // New events (61, 62) appear while paging; the next request still asks for
  // records before 58 with the ORIGINAL anchor.
  const args = pageRequestArgs('s1', decoded.cursor, 2)
  assert.equal(args.request.throughSeq, 60)
  assert.equal(args.request.beforeSeq, 58)
})
