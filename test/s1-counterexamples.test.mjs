/**
 * S1 counter-examples (N03 / N04 / N05).
 *
 * These deliberately assert CORRECT behaviour, so they FAIL against the code as
 * it stands and pass only after the S1 fixes. Keeping them in the suite is the
 * point: the review plan requires a failed case on record per defect.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { correlateRequest } from '../scripts/validation/lib/correlate.mjs'
import { decodeCursor, encodeCursor } from '../lib/history-paging.js'
import { translateRecords } from '../lib/adapter.js'

const user = (seq, requestId, text = 'go') => ({
  event: { type: 'user/message', seq, data: { id: `m${seq}`, content: [{ type: 'text', text }], source: { kind: 'user', rpcId: requestId } } },
})
const assistant = (seq, text) => ({ event: { type: 'assistant/message', seq, data: { message: { content: [{ type: 'text', text }] } } } })
const turnStart = (seq) => ({ event: { type: 'turn/start', seq, data: { turn: 1 } } })
const turnEnd = (seq, kind) => ({ event: { type: 'turn/end', seq, data: { turn: 1, reason: { kind } } } })

// ---------- N03: only `completed` is success ----------

test('N03: an unknown terminal reason is not a success', () => {
  const events = [turnStart(1), user(2, 'r-1'), assistant(3, 'text'), turnEnd(4, 'future-failure')]
  const result = correlateRequest(events, 'r-1')
  assert.equal(result.status, 'unknown', 'an unrecognised reason must never be reported as ok')
  assert.equal(result.reason, 'turn-future-failure')
})

test('N03: every non-completed terminal reason is non-success', () => {
  for (const kind of ['error', 'aborted', 'interrupted', 'cancelled', 'timeout', 'blocked', 'something-new']) {
    const events = [turnStart(1), user(2, 'r'), assistant(3, 'partial'), turnEnd(4, kind)]
    const result = correlateRequest(events, 'r')
    assert.notEqual(result.status, 'ok', `reason ${kind} must not be ok`)
  }
})

test('N03: completed is the only reason that yields ok', () => {
  const events = [turnStart(1), user(2, 'r'), assistant(3, 'answer'), turnEnd(4, 'completed')]
  const result = correlateRequest(events, 'r')
  assert.equal(result.status, 'ok')
  assert.equal(result.answer, 'answer')
})

test('N03: a missing reason kind is not a success', () => {
  const events = [turnStart(1), user(2, 'r'), assistant(3, 'answer'), { event: { type: 'turn/end', seq: 4, data: {} } }]
  assert.notEqual(correlateRequest(events, 'r').status, 'ok')
})

// ---------- N04: cursors carry only valid host positions ----------

test('N04: a negative throughSeq below -1 is rejected', () => {
  const token = Buffer.from('1:s:-2:-3', 'utf8').toString('base64url')
  const decoded = decodeCursor(token, 's')
  assert.equal(decoded.ok, false, 'throughSeq below -1 is not a host position')
})

test('N04: a negative beforeSeq is rejected', () => {
  const token = Buffer.from('1:s:10:-3', 'utf8').toString('base64url')
  assert.equal(decodeCursor(token, 's').ok, false, 'beforeSeq must be a non-negative host position')
})

test('N04: the empty-session sentinel (-1) only pairs with itself', () => {
  const emptyPage = encodeCursor({ sessionId: 's', throughSeq: -1, beforeSeq: -1 })
  assert.equal(decodeCursor(emptyPage, 's').ok, true, '(-1,-1) is the documented empty marker')
  const mixed = Buffer.from('1:s:-1:5', 'utf8').toString('base64url')
  assert.equal(decodeCursor(mixed, 's').ok, false, 'a real beforeSeq cannot pair with the empty anchor')
})

test('N04: a valid in-range cursor still decodes', () => {
  const token = encodeCursor({ sessionId: 's', throughSeq: 40, beforeSeq: 12 })
  const decoded = decodeCursor(token, 's')
  assert.equal(decoded.ok, true)
  assert.deepEqual(decoded.cursor, { sessionId: 's', throughSeq: 40, beforeSeq: 12 })
})

// ---------- N05: dedupe by identity, never by text across different ids ----------

test('N05: two distinct messages with identical text are both kept', () => {
  const records = [
    { type: 'event', event: { type: 'agent/inbox/spliced', seq: 3, data: { inserted: [{ id: 'id-A', role: 'user', content: [{ type: 'text', text: 'same' }] }] } } },
    { type: 'event', event: { type: 'user/message', seq: 9, data: { id: 'id-B', content: [{ type: 'text', text: 'same' }], source: { rpcId: 'r-B' } } } },
  ]
  const users = translateRecords(records).filter((entry) => entry.event.type === 'user/message')
  assert.equal(users.length, 2, 'same text does not prove the same input; both must survive')
})

test('N05: a spliced copy is dropped only when its own id is present natively', () => {
  const records = [
    { type: 'event', event: { type: 'agent/inbox/spliced', seq: 3, data: { inserted: [{ id: 'id-A', role: 'user', content: [{ type: 'text', text: 'hello' }] }] } } },
    { type: 'event', event: { type: 'user/message', seq: 9, data: { id: 'id-A', content: [{ type: 'text', text: 'hello' }], source: { rpcId: 'r-A' } } } },
  ]
  const users = translateRecords(records).filter((entry) => entry.event.type === 'user/message')
  assert.equal(users.length, 1, 'the same id is one message')
  assert.equal(users[0].event.seq, 9)
})

test('N05: an id-less spliced copy is translated, not silently merged by text', () => {
  const records = [
    { type: 'event', event: { type: 'agent/inbox/spliced', seq: 3, data: { inserted: [{ role: 'user', content: [{ type: 'text', text: 'legacy' }] }] } } },
  ]
  const users = translateRecords(records).filter((entry) => entry.event.type === 'user/message')
  assert.equal(users.length, 1, 'a legacy copy without an id is still delivered')
})
