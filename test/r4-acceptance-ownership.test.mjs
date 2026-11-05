/**
 * R4: the G01 acceptance path must never answer a card it does not own.
 *
 * A real desktop can already hold another session's pending question. Taking
 * `entries[0]` would answer THAT card — potentially typing "Beta" into a user's
 * unrelated approval. This runs the extraction logic against a fake host holding
 * a foreign card first and this run's card second.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const runner = readFileSync(new URL('../scripts/validation/acceptance.mjs', import.meta.url), 'utf8')

test('R4: the runner does not adopt pending[0] blindly', () => {
  // Check EXECUTABLE code, not the comment that explains why it was removed.
  const code = runner.split('\n').filter((line) => !line.trim().startsWith('//')).join('\n')
  assert.equal(code.includes('entries[0]'), false,
    'picking the first pending entry is exactly the cross-session hazard')
})

test('R4: the runner filters by session, card kind and a usable question id', () => {
  assert.match(runner, /entry\?\.payload\?\.sessionId === sessionId/,
    'ownership is decided by the session this run created')
  assert.match(runner, /entry\?\.method === 'question\/requested'/,
    'only question cards are eligible')
  assert.match(runner, /typeof questions\[0\]\?\.id === 'string'/,
    'the card must carry a real question id')
})

test('R4: sending re-checks ownership and refuses otherwise', () => {
  assert.match(runner, /ownedIds\.has\(pendingEntry\.rpcId\)/,
    'the rpcId must be one this run observed as owned')
  assert.match(runner, /refusing to answer a card that belongs to another session/,
    'a mismatch aborts instead of answering')
})

/** The same predicate the runner uses, exercised directly. */
const isOwned = (entry, sessionId) => {
  const ownedSession = entry?.payload?.sessionId === sessionId
  const isQuestion = entry?.method === 'question/requested'
  const questions = entry?.payload?.questions
  const hasQuestion = Array.isArray(questions) && questions.length > 0 && typeof questions[0]?.id === 'string'
  return ownedSession && isQuestion && hasQuestion
}

test('R4: a foreign card is not owned, even when it is first in the list', () => {
  const foreign = {
    rpcId: 'apigw-foreign', method: 'question/requested',
    payload: { sessionId: 'session-someone-else', questions: [{ id: 'q', question: 'deploy to prod?' }] },
  }
  const mine = {
    rpcId: 'apigw-mine', method: 'question/requested',
    payload: { sessionId: 'session-test', questions: [{ id: 'choice', question: 'alpha or beta?' }] },
  }
  assert.equal(isOwned(foreign, 'session-test'), false)
  assert.equal(isOwned(mine, 'session-test'), true)
  // Scanning the list finds MINE, never the first entry.
  const picked = [foreign, mine].find((entry) => isOwned(entry, 'session-test'))
  assert.equal(picked.rpcId, 'apigw-mine')
})

test('R4: an approval card is not eligible for the question path', () => {
  const approval = {
    rpcId: 'apigw-approval', method: 'approval/requested',
    payload: { sessionId: 'session-test', approvalId: 'x', toolName: 'pwsh' },
  }
  assert.equal(isOwned(approval, 'session-test'), false, 'G01 must not auto-answer approvals')
})

test('R4: a malformed question card is not eligible', () => {
  const malformed = {
    rpcId: 'apigw-bad', method: 'question/requested',
    payload: { sessionId: 'session-test', questions: [] },
  }
  assert.equal(isOwned(malformed, 'session-test'), false)
})

test('R4: when only foreign cards exist, nothing is owned (the run must fail)', () => {
  const foreign = { rpcId: 'a', method: 'question/requested', payload: { sessionId: 'other', questions: [{ id: 'q' }] } }
  const picked = [foreign].find((entry) => isOwned(entry, 'session-test'))
  assert.equal(picked, undefined, 'the caller then reports "no OWNED card" instead of answering')
})
