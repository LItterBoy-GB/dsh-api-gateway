#!/usr/bin/env node
/**
 * G-series acceptance runner (S3).
 *
 * These are the checks that need a REAL host and, for most of them, a real model
 * turn. They live in the repository so a reviewer can re-run them instead of
 * trusting a screenshot from someone's D:/temp directory.
 *
 * Configuration (all explicit, nothing hardcoded, no key on argv):
 *   DSH_GATEWAY_BASE   e.g. http://127.0.0.1:34111/api-gw/v1
 *   DSH_GATEWAY_KEY    control key (never printed)
 *   DSH_ACCEPT_CWD     an existing workspace directory for new sessions
 *   DSH_ACCEPT_OUT     evidence JSON output path
 *   DSH_ACCEPT_CASES   comma list, default all: g01,g02,g05,g07
 *
 * Cases that need a GUI (g03, g04) or a host restart (g06) cannot be driven from
 * here; they are reported as REQUIRES-OPERATOR rather than silently skipped, so a
 * green run never implies they were checked.
 *
 * Exit 0 only when every attempted case passes; 1 otherwise.
 */
import { writeFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { correlateRequest } from './lib/correlate.mjs'

const base = (process.env.DSH_GATEWAY_BASE ?? '').replace(/\/+$/, '')
const key = process.env.DSH_GATEWAY_KEY ?? ''
const cwd = process.env.DSH_ACCEPT_CWD ?? ''
const out = process.env.DSH_ACCEPT_OUT ?? ''
const cases = (process.env.DSH_ACCEPT_CASES ?? 'g01,g02,g05,g07').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)

if (base === '' || key === '' || cwd === '') {
  console.error('FAIL  DSH_GATEWAY_BASE, DSH_GATEWAY_KEY and DSH_ACCEPT_CWD are all required.')
  process.exit(1)
}

/**
 * Evidence identity: which ARTIFACT and which HOST produced this run.
 *
 * Without these a result cannot be tied to a package, and an older run can be
 * mistaken for the current build. `DSH_CANDIDATE_TGZ` is optional but strongly
 * recommended; when absent the field says so instead of guessing.
 */
const candidateTgz = process.env.DSH_CANDIDATE_TGZ ?? ''
let candidateSha256 = null
if (candidateTgz !== '') {
  try {
    const { createHash } = await import('node:crypto')
    const { readFileSync } = await import('node:fs')
    candidateSha256 = createHash('sha256').update(readFileSync(candidateTgz)).digest('hex').toUpperCase()
  } catch {
    candidateSha256 = null
  }
}
const hostInfo = await (async () => {
  try {
    const response = await fetch(base + '/health')
    const body = await response.json()
    return { dshVersion: body.dshVersion, hostVersion: body.hostVersion, answerer: body.answerer }
  } catch (error) {
    return { error: String(error?.message ?? error) }
  }
})()

const evidence = {
  at: new Date().toISOString(),
  base,
  cwd,
  cases,
  candidate: { path: candidateTgz === '' ? null : candidateTgz, sha256: candidateSha256 },
  host: hostInfo,
  results: [],
  steps: [],
}
const step = (name, value) => { evidence.steps.push({ name, at: Date.now(), ...value }) }
const redact = (text) => (key === '' ? String(text) : String(text).split(key).join('<redacted>'))

const call = async (path, { method = 'GET', body = null, headers = {}, timeoutMs = 60_000 } = {}) => {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(base + path, {
      method,
      body,
      headers: { 'content-type': 'application/json', 'x-api-key': key, ...headers },
      signal: controller.signal,
    })
    const text = await response.text()
    let parsed = null
    try { parsed = JSON.parse(text) } catch { /* non-JSON failure */ }
    return { status: response.status, text: redact(text), parsed }
  } finally {
    clearTimeout(timer)
  }
}

const rpc = (method, payload) => call('/proxy/' + method, {
  method: 'POST',
  body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method, payload }),
})

const newSession = async () => {
  const created = await rpc('session.create', { cwd })
  if (created.parsed?.result?.ok !== true) throw new Error('session.create failed: ' + created.text.slice(0, 200))
  return created.parsed.result.value.sessionId
}

const history = async (sessionId, extra = {}) => {
  const result = await rpc('session.history', { sessionId, ...extra })
  return { raw: result, value: result.parsed?.result?.value ?? null, ok: result.parsed?.result?.ok === true }
}

/** Wait for a turn, treating "request not in log yet" as transient. */
const waitTurn = async (sessionId, requestId, timeoutMs = 240_000) => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const page = await history(sessionId)
    const correlated = correlateRequest(page.value?.events ?? [], requestId, sessionId)
    const transient = correlated.status === 'unknown' && correlated.reason === 'request-not-in-log'
    if (correlated.status === 'ok') return correlated
    if (correlated.status === 'unknown' && !transient) return correlated
    if (Date.now() > deadline) return { status: 'timeout' }
    await new Promise((r) => setTimeout(r, 700))
  }
}

const submit = async (sessionId, text) => {
  const requestId = 'g-' + randomUUID()
  const sent = await rpc('session.prompt', {
    sessionId, requestId, mode: 'queue', clientTimeZone: 'Asia/Shanghai',
    content: [{ type: 'text', text }],
  })
  return { requestId, sent }
}

const check = (name, ok, detail) => {
  evidence.results.push({ name, ok, detail: redact(JSON.stringify(detail ?? null)).slice(0, 900) })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${redact(JSON.stringify(detail ?? null)).slice(0, 300)}`)
}

// ---- G01: pure HTTP, no mux connection ----
if (cases.includes('g01')) {
  const sessionId = await newSession()
  const { requestId } = await submit(sessionId, 'Use ask_user_question to ask me one question with options Alpha and Beta. Then reply with only the option I chose.')
  // No mux is opened anywhere in this case: only HTTP may be used.
  let pendingEntry = null
  const deadline = Date.now() + 180_000
  let sawRunning = false
  // Ownership: the host may already hold OTHER sessions' cards (a real desktop can).
  // Answering entries[0] blindly could type "Beta" into a user's unrelated question.
  let foreignSeen = 0
  const ownedIds = new Set()
  while (Date.now() < deadline) {
    const pending = await call('/answerer/pending')
    const list = await rpc('session.list', {})
    const row = (list.parsed?.result?.value?.items ?? []).find((x) => x.sessionId === sessionId)
    if (row?.running === true) sawRunning = true
    for (const entry of pending.parsed?.pending ?? []) {
      // Only this run's session, only a question card, and only with a usable id.
      const ownedSession = entry?.payload?.sessionId === sessionId
      const isQuestion = entry?.method === 'question/requested'
      const questions = entry?.payload?.questions
      const hasQuestion = Array.isArray(questions) && questions.length > 0 && typeof questions[0]?.id === 'string'
      if (ownedSession && isQuestion && hasQuestion) { ownedIds.add(entry.rpcId); pendingEntry = entry; break }
      foreignSeen += 1
    }
    if (pendingEntry !== null) break
    await new Promise((r) => setTimeout(r, 500))
  }
  check('G01 no foreign card was adopted', pendingEntry === null || pendingEntry.payload.sessionId === sessionId,
    { foreignSeen, adoptedSession: pendingEntry?.payload?.sessionId ?? null })
  check('G01 waiting state is visible over HTTP alone', pendingEntry !== null,
    { pending: pendingEntry !== null, foreignSeen, note: pendingEntry === null ? 'no OWNED card appeared' : undefined })
  check('G01 running is distinguishable while waiting', sawRunning, { observedRunning: sawRunning })
  if (pendingEntry !== null) {
    // Re-check ownership at send time: never answer a card we do not own.
    if (pendingEntry.payload?.sessionId !== sessionId || !ownedIds.has(pendingEntry.rpcId)) {
      check('G01 respond refused an unowned card', false, { rpcId: pendingEntry.rpcId })
      throw new Error('refusing to answer a card that belongs to another session')
    }
    const question = pendingEntry.payload?.questions?.[0]
    const answered = await call('/respond', {
      method: 'POST',
      body: JSON.stringify({
        type: 'client-response',
        rpcId: pendingEntry.rpcId,
        result: { ok: true, value: { sessionId: pendingEntry.payload.sessionId, answer: { answers: [{ id: question.id, selected: ['Beta'] }] } } },
      }),
    })
    check('G01 respond over HTTP is accepted', answered.parsed?.accepted === true, { accepted: answered.parsed?.accepted })
    const done = await waitTurn(sessionId, requestId)
    check('G01 the turn completes after a pure-HTTP answer', done.status === 'ok', { status: done.status, answer: String(done.answer ?? '').slice(0, 80) })
    const health = await call('/health')
    check('G01 delivery is only counted after host confirmation', (health.parsed?.answererResultDelivered ?? 0) >= 1,
      { delivered: health.parsed?.answererResultDelivered, failures: health.parsed?.answererResultFailures })
  }
  evidence.g01Session = sessionId
}

// ---- G02: answerer recovery ----
if (cases.includes('g02')) {
  const health = await call('/health')
  const live = health.parsed?.answererLive
  check('G02 health exposes a live answerer state', live === true, { answererLive: live, remote: health.parsed?.answererRemote })
  // The pump must be recoverable: after a host restart the mount re-runs. That
  // restart is an operator action (G06), so here we assert the reported state is
  // coherent rather than claiming we exercised recovery.
  check('G02 answerer mode and live state agree', (health.parsed?.answerer === 'remote') === (live === true),
    { mode: health.parsed?.answerer, live })
}

// ---- G05: two sessions stay isolated ----
if (cases.includes('g05')) {
  const [a, b] = await Promise.all([newSession(), newSession()])
  // A gets a LONG turn so it is genuinely RUNNING when cancelled; B runs
  // concurrently throughout. The earlier version waited for both to finish before
  // cancelling, so it only ever tested "cancel a finished session".
  const sa = await submit(a, 'Write a very long detailed essay about the history of printing, many paragraphs. Do not stop early.')
  const sb = await submit(b, 'Reply with exactly SESSION-B-ONLY.')
  const requestIds = { a: sa.requestId, b: sb.requestId }

  // Wait until A is observably running (turn/start without turn/end).
  const runningDeadline = Date.now() + 60_000
  let sawAStart = false
  while (Date.now() < runningDeadline && !sawAStart) {
    const page = await history(a)
    const events = page.value?.events ?? []
    sawAStart = events.some((e) => e.event?.type === 'turn/start')
      && !events.some((e) => e.event?.type === 'turn/end')
    if (!sawAStart) await new Promise((r) => setTimeout(r, 400))
  }
  check('G05 A was actually running before the cancel', sawAStart, { sawAStart })

  // Cancel A WHILE B keeps working.
  const cancelled = await rpc('session.cancel', { sessionId: a })
  check('G05 cancel of a running turn is accepted', cancelled.parsed?.result?.ok === true,
    { ok: cancelled.parsed?.result?.ok })

  // A must terminate as aborted/unknown - never as a successful answer.
  const da = await waitTurn(a, requestIds.a, 60_000)
  check('G05 the cancelled turn is not reported as completed', da.status !== 'ok',
    { status: da.status, reason: da.reason ?? null, kind: da.kind ?? null })
  // The raw log must attribute the stop to a cancellation, not a silent exit.
  const cancelledPage = await history(a)
  const cancelKinds = (cancelledPage.value?.events ?? [])
    .filter((e) => e.event?.type === 'turn/end')
    .map((e) => e.event?.data?.reason?.kind)
  check('G05 the log records the turn as aborted', cancelKinds.includes('aborted'),
    { turnEndKinds: cancelKinds })

  // B must be unaffected by A's cancellation.
  const db = await waitTurn(b, requestIds.b, 180_000)
  check('G05 B completes despite A being cancelled', db.status === 'ok', { b: db.status })
  check('G05 answers do not cross sessions',
    String(db.answer ?? '').includes('SESSION-B') && !String(db.answer ?? '').includes('SESSION-A'),
    { b: String(db.answer ?? '').slice(0, 60) })

  const cont = await submit(a, 'Reply with exactly A-AFTER-CANCEL.')
  const doneCont = await waitTurn(a, cont.requestId)
  check('G05 A remains usable after cancel', doneCont.status === 'ok',
    { status: doneCont.status, answer: String(doneCont.answer ?? '').slice(0, 60) })
  evidence.g05Sessions = { a, b }
  evidence.g05RequestIds = requestIds
}

// ---- G07: paging with duplicate text ----
if (cases.includes('g07')) {
  const sessionId = await newSession()
  const requests = []
  for (let i = 1; i <= 3; i += 1) {
    const s = await submit(sessionId, `Turn ${i}: reply with exactly PAGE-${i}.`)
    requests.push(s.requestId)
    await waitTurn(sessionId, s.requestId)
  }
  const first = await history(sessionId, { limit: 2 })
  check('G07 a small limit truncates the first page', first.value?.hasMore === true, { hasMore: first.value?.hasMore })
  const throughSeq = first.value?.throughSeq
  let cursor = first.value?.nextCursor ?? null
  const pages = []
  const seqs = []
  const collect = (events) => events.map((e) => e.event?.seq).filter(Number.isInteger)
  seqs.push(...collect(first.value?.events ?? []))
  let guard = 0
  while (cursor !== null && guard < 30) {
    const page = await history(sessionId, { cursor, limit: 2 })
    if (!page.ok) { check('G07 a page request failed', false, { raw: page.raw.text.slice(0, 200) }); break }
    pages.push({ events: page.value?.events?.length, hasMore: page.value?.hasMore })
    seqs.push(...collect(page.value?.events ?? []))
    if (page.value?.throughSeq !== throughSeq) {
      check('G07 the paging window stays pinned', false, { expected: throughSeq, got: page.value?.throughSeq })
    }
    cursor = page.value?.nextCursor ?? null
    guard += 1
  }
  const unique = [...new Set(seqs)].sort((x, y) => x - y)
  check('G07 the walk covers the durable range', unique.length > 0 && unique.at(-1) === throughSeq,
    { pages: pages.length + 1, unique: unique.length, max: unique.at(-1), throughSeq })
  // Every requested turn is still resolvable after paging.
  const full = await history(sessionId)
  const found = requests.filter((id) => correlateRequest(full.value?.events ?? [], id, sessionId).status === 'ok')
  check('G07 no turn is lost or misattributed', found.length === requests.length, { found: found.length, of: requests.length })
  // Identical text twice must remain two user messages.
  const r1 = await submit(sessionId, 'Reply with exactly DUP.')
  await waitTurn(sessionId, r1.requestId)
  const r2 = await submit(sessionId, 'Reply with exactly DUP.')
  await waitTurn(sessionId, r2.requestId)
  const dupPage = await history(sessionId)
  const anchors = (dupPage.value?.events ?? []).filter((e) => {
    const id = e.event?.data?.source?.rpcId
    return id === r1.requestId || id === r2.requestId
  })
  check('G07 identical prompts stay two distinct turns', anchors.length === 2, { anchors: anchors.length })
  const badCursor = await history(sessionId, { cursor: 'not-a-cursor' })
  check('G07 a bad cursor is refused', badCursor.ok === false, { status: badCursor.raw.status })
  evidence.g07Session = sessionId
}

// Cases that need an operator; reported, never counted as passed.
const operator = []
if (cases.includes('g03')) operator.push('g03 (GUI bidirectional: needs the desktop GUI)')
if (cases.includes('g04')) operator.push('g04 (GUI new-session follow: needs the desktop GUI)')
if (cases.includes('g06')) operator.push('g06 (host restart mid-turn: needs an isolated host restart)')
for (const entry of operator) console.log(`REQUIRES-OPERATOR  ${entry}`)
evidence.requiresOperator = operator

const failed = evidence.results.filter((entry) => !entry.ok)
if (out !== '') {
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, JSON.stringify(evidence, null, 2))
  console.log(`evidence: ${out}`)
}
console.log('')
console.log(`${evidence.results.length - failed.length}/${evidence.results.length} checks passed`)
if (failed.length > 0) {
  console.error(`FAIL  ${failed.map((entry) => entry.name).join('; ')}`)
  process.exit(1)
}
console.log('OK    acceptance cases passed')
