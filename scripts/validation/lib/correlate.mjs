/**
 * Strict turn correlation for acceptance checks.
 *
 * The frozen wire contract has three different identities that are easy to
 * confuse, and conflating them is how a test reports another turn's answer as a
 * success:
 *
 *   sessionId   the persistent conversation
 *   requestId   the client-minted id on ONE accepted user message
 *   turn / seq  host-assigned, monotonic only inside one session
 *
 * Rules enforced here (a test tool, not library code):
 *   1. Only a NATIVE `user/message` whose `data.source.rpcId` equals the
 *      request id anchors the request. Text that merely contains the id (a
 *      prompt quoting another id) does not.
 *   2. A turn is the [turn/start.seq, turn/end.seq] window containing that
 *      message's seq. The host may open the window BEFORE appending the message,
 *      so we look for containment, not "first turn/start after the message".
 *   3. The answer is the LAST `assistant/message` inside that window. Nothing
 *      outside the window is used, and no fallback to "the last turn" exists.
 *   4. A missing anchor, a duplicate anchor, or an unterminated window is
 *      `unknown` — never a success.
 *   5. `completed` is the only terminal reason that counts as success.
 *
 * Everything is derived from durable seqs; fractional live-chunk seqs and
 * projection watermarks are never used.
 */

/**
 * Terminal reasons that mean success. This is an ALLOW-LIST on purpose: the host
 * may add words (`cancelled`, `timeout`, `blocked`, or something new), and a
 * deny-list silently classifies every unknown word as success. Anything not
 * listed here is `unknown`, never an answer.
 */
const SUCCESS_REASONS = new Set(['completed'])

/**
 * Durable seqs are host-assigned integers. Fractional seqs belong to live
 * `assistant/chunk` frames (the facade synthesizes base + 1 - 1/(n+1)) and are
 * never a recovery position, so they are rejected here rather than sorted in.
 */
const asSeq = (value) => (Number.isInteger(value) ? value : null)

/** Unwrap either `{event}` records or bare events. */
const eventOf = (entry) => {
  const event = entry?.event ?? entry
  return event !== null && typeof event === 'object' ? event : null
}

/**
 * Attach durable seqs to the wire events of one session.
 * @param events - `session.history` events (or raw host records).
 * @param sessionId - expected session; mismatched entries are dropped.
 * @returns plain events with numeric seqs only.
 */
export const durableEvents = (events, sessionId) => {
  const out = []
  for (const entry of events ?? []) {
    const event = eventOf(entry)
    if (event === null) continue
    const seq = asSeq(event.seq)
    if (seq === null) continue // live chunks carry fractional seqs; derived copies carry none
    const owner = entry?.payload?.sessionId ?? event.sessionId
    if (sessionId !== undefined && owner !== undefined && owner !== sessionId) continue
    out.push({ ...event, seq })
  }
  return out.sort((left, right) => left.seq - right.seq)
}

/**
 * Turn windows of one session, ordered by start seq.
 * A window that never receives `turn/end` keeps `end: null` and stays open.
 */
export const turnWindows = (durable) => {
  const windows = []
  let open = null
  for (const event of durable) {
    if (event.type === 'turn/start') {
      open = { startSeq: event.seq, endSeq: null, end: null, turn: event.data?.turn ?? null, events: [] }
      windows.push(open)
      continue
    }
    if (open === null) continue
    open.events.push(event)
    if (event.type === 'turn/end') {
      open.endSeq = event.seq
      open.end = event
      open = null
    }
  }
  return windows
}

/**
 * Correlate one prompt requestId with its turn and final answer.
 * @param events - history events for the session (any order).
 * @param requestId - the client-minted id submitted with `session.prompt`.
 * @param sessionId - optional session guard.
 * @returns
 *   `{status:'ok', seq, turn, answer, reason}` when the anchoring turn completed;
 *   `{status:'pending', …}` while its window is still open;
 *   `{status:'unknown', reason:'…'}` for missing/ambiguous/unusable evidence.
 */
export const correlateRequest = (events, requestId, sessionId) => {
  if (typeof requestId !== 'string' || requestId === '') {
    return { status: 'unknown', reason: 'missing-request-id' }
  }
  const durable = durableEvents(events, sessionId)

  // 1. Native anchors only. A spliced/derived copy has no seq and is not a request.
  const anchors = durable.filter(
    (event) => event.type === 'user/message' && event.data?.source?.rpcId === requestId,
  )
  if (anchors.length === 0) return { status: 'unknown', reason: 'request-not-in-log' }
  if (anchors.length > 1) {
    return { status: 'unknown', reason: 'duplicate-request-anchors', seqs: anchors.map((a) => a.seq) }
  }

  const anchorSeq = anchors[0].seq
  const windows = turnWindows(durable)

  // 2. Containment, not "first window after the message": a host may open the
  //    turn before it appends the accepted user message.
  const window = windows.find((candidate) => candidate.startSeq <= anchorSeq
    && (candidate.endSeq === null || anchorSeq <= candidate.endSeq))
  if (window === undefined) return { status: 'unknown', reason: 'no-turn-window', anchorSeq }

  if (window.endSeq === null) {
    return { status: 'pending', reason: 'turn-open', anchorSeq, turn: window.turn, startSeq: window.startSeq }
  }

  // 3. Final answer = last assistant message INSIDE this window.
  const messages = window.events.filter((event) => event.type === 'assistant/message')
  const answer = messages.length === 0 ? null : assistantText(messages.at(-1))

  const reason = window.end?.data?.reason ?? null
  const kind = typeof reason?.kind === 'string' ? reason.kind : 'unknown'
  if (!SUCCESS_REASONS.has(kind)) {
    // Includes error/aborted/interrupted and every future/unrecognised word.
    return { status: 'unknown', reason: `turn-${kind}`, kind, anchorSeq, turn: window.turn, answer, detail: reason }
  }
  if (answer === null) {
    return { status: 'unknown', reason: 'turn-without-assistant-message', anchorSeq, turn: window.turn, kind }
  }
  return {
    status: 'ok',
    seq: anchorSeq,
    turn: window.turn,
    answer,
    reason: kind,
    turnStartSeq: window.startSeq,
    turnEndSeq: window.endSeq,
  }
}

/** Visible text of one assistant message (reasoning is not answer text). */
export const assistantText = (event) => {
  const content = event?.data?.message?.content ?? event?.data?.content ?? []
  if (!Array.isArray(content)) return null
  const text = content
    .filter((block) => block?.type === 'text')
    .map((block) => String(block.text ?? ''))
    .join('')
  return text === '' ? null : text
}

/**
 * Tool activity inside the correlated turn, for T07-style assertions.
 * @returns `{calls, results}` or null when the request has no completed turn.
 */
export const turnTools = (events, requestId, sessionId) => {
  const durable = durableEvents(events, sessionId)
  const anchor = durable.find(
    (event) => event.type === 'user/message' && event.data?.source?.rpcId === requestId,
  )
  if (anchor === undefined) return null
  const window = turnWindows(durable).find((candidate) => candidate.startSeq <= anchor.seq
    && (candidate.endSeq === null || anchor.seq <= candidate.endSeq))
  if (window === undefined) return null
  return {
    calls: window.events.filter((event) => event.type === 'tool/call').map((event) => event.data?.name ?? ''),
    results: window.events.filter((event) => event.type === 'tool/result').length,
  }
}
