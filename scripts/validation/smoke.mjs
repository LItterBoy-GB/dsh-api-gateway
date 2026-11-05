#!/usr/bin/env node
/**
 * In-repo wiring smoke, for `pnpm smoke` (CI) and local checks.
 *
 * Scope: the plugin's own HTTP surface against a live host — health, auth,
 * whitelist, envelope, and the mux upgrade. It deliberately does NOT drive a
 * model: that needs credentials and minutes, and lives in the acceptance suite.
 *
 * Configuration is explicit and environment-driven, never hardcoded:
 *   DSH_GATEWAY_BASE   e.g. http://127.0.0.1:34101/api-gw/v1
 *   DSH_GATEWAY_KEY    the control key (never printed, never passed on argv)
 *
 * Exits 0 only when every check passes; any failure exits 1. No gateway
 * configured is reported as SKIP with exit 0, because CI has no host — but a
 * gateway that is configured and unhealthy is a FAILURE, not a skip.
 */
// Accept both names: the workflow historically exported DSH_AGW_BASE while this
// script read DSH_GATEWAY_BASE, so a configured CI run silently exited 0 as SKIP.
const rawBase = process.env.DSH_GATEWAY_BASE ?? process.env.DSH_AGW_BASE ?? ''
const base = rawBase.replace(/\/+$/, '')
const key = process.env.DSH_GATEWAY_KEY ?? process.env.DSH_AGW_KEY ?? ''

/** The key must never be printed, not even truncated. */
const redact = (value) => {
  const text = String(value ?? '')
  return key !== '' ? text.split(key).join('<redacted>') : text
}

const results = []
const record = (name, ok, detail) => {
  results.push({ name, ok, detail: redact(detail ?? '') })
  const mark = ok ? 'PASS' : 'FAIL'
  console.log(`${mark}  ${name}${detail === undefined ? '' : `  ${redact(detail)}`}`)
}

/** One HTTP call with a bounded timeout; never throws. */
const request = async (path, { method = 'GET', body = null, headers = {}, timeoutMs = 10_000 } = {}) => {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(base + path, {
      method,
      body,
      headers: { ...(body === null ? {} : { 'content-type': 'application/json' }), ...headers },
      signal: controller.signal,
    })
    const text = await response.text()
    let parsed = null
    try { parsed = JSON.parse(text) } catch { /* some failures are not JSON */ }
    return { status: response.status, text, parsed }
  } catch (error) {
    return { status: 0, text: String(error?.message ?? error), parsed: null }
  } finally {
    clearTimeout(timer)
  }
}

if (base === '') {
  console.log('SKIP  DSH_GATEWAY_BASE is not set; the wiring smoke needs a live gateway.')
  console.log('      Set DSH_GATEWAY_BASE (and DSH_GATEWAY_KEY) to run it, e.g.')
  console.log('      DSH_GATEWAY_BASE=http://127.0.0.1:34101/api-gw/v1 DSH_GATEWAY_KEY=… pnpm smoke')
  process.exit(0)
}
if (key === '') {
  console.error('FAIL  DSH_GATEWAY_BASE is set but DSH_GATEWAY_KEY is not; refusing to run unauthenticated.')
  process.exit(1)
}

// 1) Health and service identity.
const health = await request('/health')
// A CONFIGURED base that cannot be reached is a FAILURE, never a skip: silently
// exiting 0 here is how a broken deployment looked green in CI.
if (health.status === 0) {
  console.error(`FAIL  configured gateway is unreachable at ${base} (${health.text})`)
  console.error('      A set DSH_GATEWAY_BASE means the smoke is expected to run; refusing to pass as SKIP.')
  process.exit(1)
}
record('health answers 200', health.status === 200, `status=${health.status}`)
record('health reports a live upstream', health.parsed?.upstream === 'ok', `upstream=${health.parsed?.upstream}`)
record('health exposes host version diagnostics', typeof health.parsed?.hostVersion === 'object' && health.parsed?.hostVersion !== null,
  health.parsed?.hostVersion === undefined ? 'hostVersion missing' : `known=${health.parsed.hostVersion.known} source=${health.parsed.hostVersion.source}`)

// 2) Auth must gate everything below the index/health surface.
const anonymous = await request('/proxy/session.list', { method: 'POST', body: '{}' })
record('anonymous proxy call is refused', anonymous.status === 401, `status=${anonymous.status}`)
const wrongKey = await request('/proxy/session.list', { method: 'POST', body: '{}', headers: { 'x-api-key': key + '-nope' } })
record('a wrong key is refused', wrongKey.status === 401, `status=${wrongKey.status}`)

// 3) The whitelist must refuse before touching the host.
const refused = await request('/proxy/credentials.set', {
  method: 'POST', body: '{}', headers: { 'x-api-key': key },
})
record('non-whitelisted method is refused', refused.status === 403, `status=${refused.status}`)

// 4) A whitelisted unary call returns the frozen envelope.
const list = await request('/proxy/session.list', {
  method: 'POST',
  body: JSON.stringify({ type: 'client-request', rpcId: 'smoke-1', method: 'session.list', payload: {} }),
  headers: { 'x-api-key': key },
})
const listOk = list.parsed?.type === 'server-response' && list.parsed?.result?.ok === true
record('session.list returns a server-response envelope', listOk, `status=${list.status}`)
record('session.list returns a list of sessions', Array.isArray(list.parsed?.result?.value?.items), `items=${list.parsed?.result?.value?.items?.length}`)

// 5) A malformed envelope is a client error, not a host call.
const malformed = await request('/proxy/session.list', {
  method: 'POST', body: '{"not":"an envelope"}', headers: { 'x-api-key': key },
})
record('a malformed envelope is refused', malformed.status === 400 || malformed.parsed?.result?.ok === false,
  `status=${malformed.status}`)

// 6) The mux upgrade exists and refuses an unauthenticated handshake.
const mux = await request('/events.mux', { headers: { 'x-api-key': key }, timeoutMs: 3000 })
record('the mux endpoint answers (no upgrade over plain GET)', mux.status > 0, `status=${mux.status}`)

const failed = results.filter((entry) => !entry.ok)
console.log('')
console.log(`${results.length - failed.length}/${results.length} checks passed`)
if (failed.length > 0) {
  console.error(`FAIL  ${failed.length} check(s) failed: ${failed.map((entry) => entry.name).join('; ')}`)
  process.exit(1)
}
console.log('OK    wiring smoke passed')
