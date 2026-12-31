# Changelog

All notable changes to the facade are documented here. The facade is consumed
by commit pin (`github:litestartup-com/dsh-api-gateway#<sha>`), so each entry
records the peer window and the compatibility verification scope for that
release.

## 0.2.13

### Changed

- Allow DSH `0.4.0-rc.2` in the existing DSH peer ranges so the desktop
  bundle compatibility check can load the facade. Previously supported peer
  ranges remain unchanged; other 0.4 releases are not yet declared supported.
- Page older session history through `session/events` when the host no longer
  exports `session/page`, preserving the pinned cursor and legacy endpoint.

## 0.2.12

### Fixed

- **`session.models` works on 0.2.3-alpha.3+ hosts**: the model catalog moved out
  of the Session controller into the settings controller's `models` namespace
  (upgrade card `v0.2.3-alpha.3/models-remote`:
  `remote.session.modelCatalog()` → `remote.models.catalog()`). The facade kept
  calling `session/modelCatalog`, so on DSH `0.3.0-rc.1` the call failed with
  `invoke: typert gateway: session/modelCatalog: no active Remote method exports
  this endpoint` — a remote client could list sessions but not pick a model.
  The adapter now dispatches `models/catalog` first and falls back to
  `session/modelCatalog` **only** on that dispatch error, so 0.1.2–0.3.x share one
  code path; a business refusal (`models/provider-credentials-unavailable`, …)
  reaches the caller unchanged instead of triggering the fallback.

### Compatibility verification scope

- Verified live on the desktop profile (DSH `0.3.0-rc.1`, facade 0.2.12):
  `session.models` returns the deployment catalog instead of the missing-endpoint
  error; `host.describe`, `session.list`, `session.create` answer normally.
- `node --test`: 216/216 (new fallback + legacy-coordinate tests).

## 0.2.11

### Fixed

- **`/health` and the mux are reachable on 0.2.2+ hosts again**: DSH
  `0.2.2-rc.2` made every `webServer.register`/`registerUpgrade` route default to
  `auth: 'required'` (upgrade card `v0.2.2-rc.2/connection-page-peer`:
  "previously public handlers, resources, fallbacks, and upgrades need explicit
  anonymous declarations"). The facade declares no rule, so on a 0.2.2+/0.3 host
  the host answered **401** (or 503 without an authorization decision) before the
  plugin's own API-Key gate ran — measured on the desktop profile against DSH
  `0.3.0-rc.1`: `GET /api-gw/v1/health` → `401 unauthorized`.
  The HTTP prefix route and both mux upgrade routes now declare
  `auth: 'anonymous'`. Admission is unchanged in substance: every business
  endpoint still requires the gateway API key, the whitelist still refuses
  unlisted methods, and `/health` exposes no secret (`apiKeySet` is a boolean).
  Older hosts (≤ `0.2.2-rc.1`) ignore the field.

### Compatibility verification scope

- Verified: `tsc` against the `0.3.0-rc.1` host types, `node --test` (all green),
  and a live desktop-profile probe (`/api-gw/v1/health` → 200 with
  `hostVersion.known:false` and `dshVersion:"0.0.1"` — the desktop host packages
  live inside `app.asar`, so the version probe stays on the sentinel there).

## 0.2.10

### Changed

- **DSH `0.3.0-rc.1` joins the peer window**: `@deepseek-ai/dsh-sandbox-policy`,
  `@deepseek-ai/dsh-session` and `@deepseek-ai/dsh-settings` now declare
  `^0.1.2-rc.1 || ^0.2.0-0 || ^0.2.1-rc.1 || ^0.2.2-0 || ^0.3.0-0` (five-range).
  The old ceiling stopped below the 0.3.0 line, and DSH enforces peers at install
  **and** startup, so a 0.3 host refused the whole bundle with
  `incompatible-version` instead of mounting the row.
- **Settings writes survive 0.2.0+ (`SettingsForms`)**: `@deepseek-ai/dsh-settings`
  dropped `SettingsProvider` / `register()` / `watch()` at `0.2.0-rc.2` and never
  brought them back — `0.3.0-rc.1` exposes `SettingsForms` only. The plugin now
  feature-detects the service: the legacy `register()` path stays for `0.1.2`
  hosts, and every later host resolves **its own profile entry id** from
  `settings.describe()` (`ohdsh-api-facade` first, else the entry whose serialized
  schema is exactly this Config) and persists through `settings.update(ns, patch)`.
  No entry of ours → the previous memory-only posture plus a warning, never a
  write that fails at request time.
- **`enabled` admin switch mirrors locally**: 0.2.0+ has no settings watcher, so
  `POST {prefix}/admin/enable` now applies the new value to the live runtime as
  well as persisting it (it previously relied on `watch()`).
- **Live `prefix` edits on 0.2.0+** come from the Loader remounting the row (an
  ordinary config change), not from a settings watcher; `apply()` re-mounts the
  routes at the new prefix.
- **Type gate moved to the current corridor**: devDependencies pin the DSH
  `0.3.0-rc.1` host (`@deepseek-ai/dsh-base` plus every package this plugin
  imports, `cordis ^4.2.0`, `schemastery ~3.20.0`), so `pnpm build` compiles
  against the newest corridor the peer window names. The same source still
  compiles unchanged against the `0.1.2-rc.1` types — both type checks were run.
  The emitted `lib/types/*.d.ts` therefore carry schemastery 3.20 generics; the
  peer range stays `^3.18.1` so 0.2.x hosts (3.18.x) still pass DSH's peer check —
  only a consumer that type-checks this package against a 3.18 host tree needs a
  matching `schemastery` in its own devDependencies. Runtime is unaffected.

### Fixed

- `test/proxy.test.mjs` asserted the `0.0.1` sentinel for `host.describe`. With a
  real host package resolvable from the dev tree the version probe now reports the
  installed version, so the test asserts the contract (sentinel only when nothing
  resolves, probe value otherwise) instead of one snapshot of it.

### Compatibility verification scope

- **Declared (semver)**: `0.1.2-rc.1`, `0.2.0`, `0.2.1-rc.1`, `0.2.2-0`, `0.3.0-0`.
- **Verified this release**: `tsc` against the `0.3.0-rc.1` host types,
  `node --test` (212/212) on that tree, and the strip-types parse of `src/`.
- **Not verified**: any live host run on `0.3.0-rc.1` — it has no
  `docker/profile-lock` entry or conformance corridor yet. The 0.2.x corridors are
  unchanged from 0.2.9.

## 0.2.9

### Fixed

- **Question/approval resume on 0.2.x hosts**: `$events/result` is now sent with the
  owner peer. The shared Fetch handler defaults to the browser peer, so the host
  rejected the result as cross-peer (or read an undefined `signal`) and interactive
  cards never resumed.

## 0.2.8

### Changed

- **0.2.2 compatibility** (align-06): `session/control` projection delta frames are
  adapted to the batched `changes: [{key, val}]` shape used by DSH 0.2.2-rc.5.
- **Tool failure codes**: `tool/result` errors now surface `data.error.name` and
  `data.error.code` to remote clients instead of a generic failure.
- Tests: 89/89 passing on the 0.2.2-rc.5 types.

## 0.2.7

### Fixed

- **In-process invoke/stream** now passes the owner peer to the host gateway
  (`session.list` and other 0.2.x calls no longer die on
  `Cannot read properties of undefined (reading 'signal')`).

## 0.2.6

### Changed

- **Peer window expanded** in `package.json` `peerDependencies`, from
  `^0.1.2-rc.1 || ^0.2.0-0` to
  `^0.1.2-rc.1 || ^0.2.0-0 || ^0.2.1-rc.1 || ^0.2.2-0`, for
  `@deepseek-ai/dsh-sandbox-policy`, `@deepseek-ai/dsh-session`, and
  `@deepseek-ai/dsh-settings`. The previous window did not match `0.2.1-rc.5`
  or `0.2.2-rc.5` (npm semver prerelease rules require the same
  major.minor.patch); the expansion lets the `0.2.1` and `0.2.2` DSH corridors
  resolve against this facade.

### Compatibility verification scope

- **Declared (semver)**: `0.1.2-rc.1`, `0.2.0`, `0.2.1-rc.1`, `0.2.2-0`.
- **Verified end-to-end (unchanged this release)**: `0.2.0-rc.2`, `0.1.5-rc.2`,
  `0.1.2-rc.1`. `0.2.1-rc.5` and `0.2.2-rc.5` are declared but **not yet
  verified**; the manager version matrix marks them `pending` until the pilot
  and conformance gates pass (ALIGN-26 follow-up cards).
- **Gate for this release**: `npm run build` (type check) + `npm test` (unit)
  green. The pinned conformance suite is re-run in the ALIGN-26 matrix step,
  not as part of this peer-range change.
