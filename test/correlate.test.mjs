/**
 * Node-test suite for the strict correlation rules used by acceptance checks.
 *
 * These are the B0 counter-examples from the review plan: an implementation that
 * falls back to "the last turn" or that matches a request id by substring must
 * fail here. Every case builds a durable log with explicit seqs.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { correlateRequest, durableEvents, turnTools, turnWindows } from '../scripts/validation/lib/correlate.mjs'

const user = (seq, requestId, text = 'do the thing') => ({
  event: { type: 'user/message', seq, time: seq * 1000, data: { id: `m${seq}`, messageId: `m${seq}`, content: [{ type: 'text', text }], source: { kind: 'user', rpcId: requestId }, role: 'user' } },
})
const assistant = (seq, text) => ({
  event: { type: 'assistant/message', seq, time: seq * 1000, data: { message: { content: [{ type: 'text', text }] } } },
})
const turnStart = (seq, turn) => ({ event: { type: 'turn/start', seq, time: seq * 1000, data: { turn } } })
const turnEnd = (seq, turn, kind = 'completed') => ({ event: { type: 'turn/end', seq, time: seq * 1000, data: { turn, reason: { kind } } } })
const toolCall = (seq, name) => ({ event: { type: 'tool/call', seq, time: seq * 1000, data: { name } } })
const toolResult = (seq) => ({ event: { type: 'tool/result', seq, time: seq * 1000, data: { message: { content: [{ type: 'tool_result', content: [{ type: 'text', text: 'ok' }] }] } } } })
/** The pre-0.2.1 translation shape: a derived copy with no seq at all. */
const splicedCopy = (requestId) => ({
  event: { type: 'user/message', data: { id: 'derived', content: [{ type: 'text', text: 'do the thing' }], source: { kind: 'user', rpcId: requestId } } },
})

test('missing requestId is unknown, never the last turn', () => {
  const events = [turnStart(1, 1), user('r-old', 2), assistant(3, 'OLD-ANSWER'), turnEnd(4, 1)]
  const result = correlateRequest(events, 'r-missing')
  assert.equal(result.status, 'unknown')
  assert.equal(result.reason, 'request-not-in-log')
  assert.equal(result.answer, undefined, 'no other turn may leak into the result')
})

test('old turn completed and the new turn only queued still reports pending', () => {
  const events = [
    turnStart(1, 1), user(2, 'r-old'), assistant(3, 'OLD-ANSWER'), turnEnd(4, 1),
    turnStart(5, 2), user(6, 'r-new'),
  ]
  const result = correlateRequest(events, 'r-new')
  assert.equal(result.status, 'pending')
  assert.equal(result.reason, 'turn-open')
})

test('a prompt body that quotes another requestId does not hijack correlation', () => {
  const events = [
    turnStart(1, 1), user(2, 'r-old'), assistant(3, 'OLD-ANSWER'), turnEnd(4, 1),
    turnStart(5, 2), user(6, 'r-new', 'repeat exactly what I asked when requestId was r-old'), assistant(7, 'NEW-ANSWER'), turnEnd(8, 2),
  ]
  const result = correlateRequest(events, 'r-old')
  assert.equal(result.status, 'ok')
  assert.equal(result.answer, 'OLD-ANSWER', 'the anchor is source.rpcId, not text containing the id')
  const fresh = correlateRequest(events, 'r-new')
  assert.equal(fresh.answer, 'NEW-ANSWER')
})

test('another session with the same turn count cannot satisfy the request', () => {
  const otherSession = [turnStart(1, 1), user(2, 'r-other'), assistant(3, 'OTHER-ANSWER'), turnEnd(4, 1)]
  const result = correlateRequest(otherSession, 'r-mine')
  assert.equal(result.status, 'unknown')
})

test('duplicate anchors are unknown, not "first one wins"', () => {
  const events = [
    turnStart(1, 1), user(2, 'r-dup'), assistant(3, 'A'), turnEnd(4, 1),
    turnStart(5, 2), user(6, 'r-dup'), assistant(7, 'B'), turnEnd(8, 2),
  ]
  const result = correlateRequest(events, 'r-dup')
  assert.equal(result.status, 'unknown')
  assert.equal(result.reason, 'duplicate-request-anchors')
})

test('a derived copy without seq does not create a second anchor', () => {
  const events = [turnStart(1, 1), user(2, 'r-ok'), splicedCopy('r-ok'), assistant(3, 'ANSWER'), turnEnd(4, 1)]
  const result = correlateRequest(events, 'r-ok')
  assert.equal(result.status, 'ok', 'the seq-less copy is ignored, not treated as a duplicate')
  assert.equal(result.answer, 'ANSWER')
})

test('an unterminated turn reports pending even when an assistant message exists', () => {
  const events = [turnStart(1, 1), user(2, 'r-open'), assistant(3, 'so far'), turnStart(4, 2)]
  const result = correlateRequest(events, 'r-open')
  assert.equal(result.status, 'pending')
})

test('error, aborted and interrupted terminals are not successes', () => {
  for (const kind of ['error', 'aborted', 'interrupted']) {
    const events = [turnStart(1, 1), user(2, `r-${kind}`), assistant(3, 'partial'), turnEnd(4, 1, kind)]
    const result = correlateRequest(events, `r-${kind}`)
    assert.equal(result.status, 'unknown', `${kind} must not pass`)
    assert.equal(result.reason, `turn-${kind}`)
    assert.equal(result.answer, 'partial', 'the partial text may be reported, but not as success')
  }
})

test('a completed turn with no assistant message is unknown', () => {
  const events = [turnStart(1, 1), user(2, 'r-empty'), turnEnd(3, 1)]
  const result = correlateRequest(events, 'r-empty')
  assert.equal(result.status, 'unknown')
  assert.equal(result.reason, 'turn-without-assistant-message')
})

test('turn opened before the user message is appended still correlates', () => {
  // The real 0.2.1 host emits turn/start (seq 5) before the accepted user
  // message (seq 9): containment works where "first turn after the message" fails.
  const events = [turnStart(5, 1), user(9, 'r-order'), assistant(18, 'ANSWER'), turnEnd(19, 1)]
  const result = correlateRequest(events, 'r-order')
  assert.equal(result.status, 'ok')
  assert.equal(result.answer, 'ANSWER')
  assert.equal(result.turn, 1)
})

test('the answer is the last assistant message inside the window, not a later turn', () => {
  const events = [
    turnStart(1, 1), user(2, 'r-first'), assistant(3, 'FIRST-STEP'), assistant(4, 'FINAL'), turnEnd(5, 1),
    turnStart(6, 2), user(7, 'r-second'), assistant(8, 'SECOND-ANSWER'), turnEnd(9, 2),
  ]
  assert.equal(correlateRequest(events, 'r-first').answer, 'FINAL')
  assert.equal(correlateRequest(events, 'r-second').answer, 'SECOND-ANSWER')
})

test('two queued prompts keep their own turns', () => {
  const events = [
    turnStart(1, 1), user(2, 'r-a'), assistant(3, 'A'), turnEnd(4, 1),
    turnStart(5, 2), user(6, 'r-b'), assistant(7, 'B'), turnEnd(8, 2),
  ]
  assert.equal(correlateRequest(events, 'r-a').answer, 'A')
  assert.equal(correlateRequest(events, 'r-b').answer, 'B')
})

test('a GUI insert in the same session does not displace the correlated answer', () => {
  const events = [
    turnStart(1, 1), user(2, 'r-api'), assistant(3, 'API-ANSWER'), turnEnd(4, 1),
    turnStart(5, 2), user(6, 'r-gui'), assistant(7, 'GUI-ANSWER'), turnEnd(8, 2),
  ]
  const result = correlateRequest(events, 'r-api')
  assert.equal(result.answer, 'API-ANSWER')
  assert.equal(result.turn, 1)
})

test('history with a missing input page cannot claim a completed answer', () => {
  // The anchor message fell on a page the caller never fetched.
  const events = [turnStart(1, 1), assistant(3, 'SOMETHING'), turnEnd(4, 1)]
  const result = correlateRequest(events, 'r-lost')
  assert.equal(result.status, 'unknown')
  assert.equal(result.reason, 'request-not-in-log')
})

test('sessionId guard drops events belonging to another session', () => {
  const events = [
    { payload: { sessionId: 's1' }, event: { type: 'turn/start', seq: 1, data: { turn: 1 } } },
    { payload: { sessionId: 's2' }, event: { type: 'user/message', seq: 2, data: { source: { rpcId: 'r-x' }, content: [] } } },
  ]
  const result = correlateRequest(events, 'r-x', 's1')
  assert.equal(result.status, 'unknown', 'the anchor belongs to s2 and must not correlate into s1')
})

test('events are ordered by seq regardless of arrival order', () => {
  const events = [turnEnd(4, 1), assistant(3, 'ANSWER'), user(2, 'r-unordered'), turnStart(1, 1)]
  assert.equal(correlateRequest(events, 'r-unordered').answer, 'ANSWER')
})

test('fractional live chunk seqs are not durable positions', () => {
  const events = [
    turnStart(1, 1), user(2, 'r-chunk'),
    { event: { type: 'assistant/chunk', seq: 2.5, data: { chunk: { type: 'text-delta', text: 'li' } } } },
    assistant(3, 'DURABLE'), turnEnd(4, 1),
  ]
  const durable = durableEvents(events)
  assert.equal(durable.some((event) => event.type === 'assistant/chunk'), false)
  assert.equal(correlateRequest(events, 'r-chunk').answer, 'DURABLE')
})

test('turnWindows exposes an open tail window and closed windows', () => {
  const events = [turnStart(1, 1), turnEnd(2, 1), turnStart(3, 2), user(4, 'r-open')]
  const windows = turnWindows(durableEvents(events))
  assert.equal(windows.length, 2)
  assert.equal(windows[0].endSeq, 2)
  assert.equal(windows[1].endSeq, null, 'the tail window stays open')
})

test('tool activity is scoped to the correlated turn', () => {
  const events = [
    turnStart(1, 1), user(2, 'r-tools'), toolCall(3, 'read'), toolResult(4), assistant(5, 'CANARY'), turnEnd(6, 1),
    turnStart(7, 2), user(8, 'r-other'), toolCall(9, 'pwsh'), assistant(10, 'X'), turnEnd(11, 2),
  ]
  const tools = turnTools(events, 'r-tools')
  assert.deepEqual(tools.calls, ['read'])
  assert.equal(tools.results, 1)
  assert.equal(turnTools(events, 'r-none'), null)
})
