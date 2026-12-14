/**
 * Host admission for the facade's own routes.
 *
 * DSH 0.2.2-rc.2 made `webServer.register` / `registerUpgrade` default to
 * `auth: 'required'` (upgrade card `v0.2.2-rc.2/connection-page-peer`), so a route
 * that declares no rule is answered by the host's token gate — 401 for a client
 * without a host session, 503 when no authorization decision exists. The facade
 * authenticates with its own API key, so it must declare `anonymous` explicitly;
 * without this the documented `GET {base}/health` probe never reaches the plugin.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import plugin from '../lib/index.js'

const PREFIX = '/api-gw/v1'

const boot = async (config = {}) => {
  const root = new Context()
  const routes = []
  const upgrades = []
  const disposers = []
  root.provide('webServer', {
    register: (route) => { routes.push(route); return () => {} },
    registerUpgrade: (route) => { upgrades.push(route); return () => {} },
  })
  root.provide('typertGateway', { invoke: async () => ({}), stream: async () => ({
    async *[Symbol.asyncIterator]() { await new Promise(() => {}) },
  }) })
  const bootCtx = root.intercept('logger', { level: 3 })
  const fiber = bootCtx.plugin(plugin, {
    apiKeys: ['k1'],
    proxyTarget: 'http://127.0.0.1:1/api',
    ...config,
  })
  await fiber
  disposers.push(() => fiber.dispose())
  return { root, fiber, routes, upgrades }
}

/** Minimal Node response double: enough for `sendJson`. */
const call = async (handler, url, method = 'GET') => {
  const chunks = []
  const res = {
    statusCode: 0,
    headers: {},
    headersSent: false,
    setHeader(name, value) { this.headers[name] = value; return this },
    writeHead(code, headers) {
      this.statusCode = code
      this.headers = { ...this.headers, ...(headers ?? {}) }
      this.headersSent = true
      return this
    },
    end(body) { if (body !== undefined) chunks.push(Buffer.isBuffer(body) ? body : Buffer.from(String(body))) },
    destroy() {},
  }
  await handler({ method, url, headers: {}, on() {}, destroy() {} }, res)
  const text = Buffer.concat(chunks).toString('utf8')
  return { status: res.statusCode, text, json: text === '' ? null : JSON.parse(text) }
}

test('admission: the gateway prefix route and both mux upgrades are anonymous', async () => {
  const { fiber, routes, upgrades } = await boot()
  try {
    const route = routes.find((entry) => entry.kind === 'prefix' && entry.path === PREFIX)
    assert.ok(route, 'the gateway prefix route must be registered')
    assert.equal(route.auth, 'anonymous',
      'a 0.2.2+ host denies a route that declares no rule before the gateway key is read')

    assert.equal(upgrades.length, 2, 'canonical mux + /proxy alias')
    for (const upgrade of upgrades) {
      assert.equal(upgrade.auth, 'anonymous', 'mux upgrade ' + upgrade.path + ' must be anonymous too')
    }
  } finally {
    await fiber.dispose()
  }
})

test('admission: /health answers without any credential, even while disabled', async () => {
  const { fiber, routes } = await boot({ enabled: false })
  try {
    const route = routes.find((entry) => entry.path === PREFIX)
    const { status, json } = await call(route.handler, PREFIX + '/health')
    assert.equal(status, 200, 'monitoring must not need a key')
    assert.equal(json.status, 'disabled')
    assert.equal(json.enabled, false)
    assert.equal(json.apiKeySet, true, 'the health payload reports only whether a key exists')
    assert.equal(Object.prototype.hasOwnProperty.call(json, 'apiKeys'), false, 'no key material in /health')
  } finally {
    await fiber.dispose()
  }
})

test('admission: a business path still refuses a request without the gateway key', async () => {
  const { fiber, routes } = await boot()
  try {
    const route = routes.find((entry) => entry.path === PREFIX)
    // The proxy plane is POST-only; the key gate runs before anything else.
    const { status, json } = await call(route.handler, PREFIX + '/proxy/session.list', 'POST')
    assert.equal(status, 401, 'anonymous host admission must not weaken the gateway key gate')
    assert.equal(typeof json.error, 'string')
  } finally {
    await fiber.dispose()
  }
})
