# hookgo — cloud relay

The server side of hookgo: a Cloudflare Worker that receives public webhooks and
relays them to a developer's Mac over WebSocket, returning the local response
along the same path.

Implements PRD v2 §6 (relay), §7 (response relay), §16.4/16.6 (quotas and cost
control), §18.2/18.4 (topology and minimal storage) and all of §19 (abuse and
domain safety).

The macOS app lives in `../hookgo_mac`. The wire contract between the two is
[`docs/protocol.md`](docs/protocol.md).

## Shape

```
Provider
  │ POST https://hooks.<domain>/hooks/a8Fk3Lp9Qx7m
  ▼
Worker gateway               browser-probe guard · 1 MB cap · 60 rpm · slug→device (cached)
  │ stub.fetch() by device_id
  ▼
DeviceRelay (Durable Object, SQLite)
  │                          hard quota · counters · offline tally · request/response pairing
  │ hibernatable WebSocket
  ▼
Desktop app → localhost → 200 / 400 / 500
  │ same path back
  ▼
Worker response sanitiser → Provider
```

One Durable Object per **device**, not per endpoint: a Mac holds a single
WebSocket however many endpoints it owns, and quota lands naturally at the device
level.

## What the server deliberately does not know

`endpoints` has no `forward_to`, `provider` or `signing_secret` column. Those
live only in the app and its Keychain (PRD §3.3, §18.4). Payloads pass through
memory and are never written to D1. Device tokens are stored as SHA-256 only.

## Setup

```bash
npm install
```

```bash
cp .dev.vars.example .dev.vars
```

```bash
npm run seedLocalDb
```

## Develop

```bash
npx wrangler dev
```

The root serves the marketing site (`public/`); OpenAPI docs moved to `/v1/docs`
and the schema to `/v1/openapi.json`. The ops console is at `/admin/`.

In a second terminal, exercise the whole chain — register a device, create an
endpoint, connect a stand-in app, drive a real localhost server, and assert the
abuse guards:

```bash
npm run smoke
```

## Test

```bash
npm test
```

Runs `wrangler deploy --dry-run` followed by the Vitest workers-pool suite:
auth, plan ceilings, cron reclamation, every abuse guard, and the full relay
round trip including a byte-exactness check on the body.

```bash
npm run typecheck
```

## Deploy

The production identity is `hookgo.deeptrans.pro`, configured as the custom
domain and `PUBLIC_HOST` in `wrangler.jsonc`. The same origin is used by the
website, API, relay and public webhook URLs. Canonical/hreflang links,
`public/robots.txt` and `public/sitemap.xml` also contain the absolute host and
must stay in sync if it ever changes.

The abuse address is defined in `src/constants.ts` for `browserNotice()` and
`GET /v1/config`. Static HTML cannot import Worker code, so the same address is
also present in the abuse pages and every page footer. Keep all copies in sync.

Create an ignored `.env.production` file containing production values, then run
the uploader. Entries already declared under `vars` in `wrangler.jsonc` are
skipped; all remaining entries are uploaded as encrypted Worker secrets. The
script confirms the target before making changes and refuses to read a
Git-tracked file. The retired `ABUSE_EMAIL` key is also ignored if an older
dotenv file still contains it.

```dotenv
ADMIN_TOKEN=replace-with-a-long-random-value
```

```bash
npm run env:upload
```

To upload a different file to a named Wrangler environment:

```bash
npm run env:upload -- --env staging .env.staging
```

Non-secret settings such as `PUBLIC_HOST` remain under `vars` in
`wrangler.jsonc`. They may be present in the dotenv source file, but the upload
script will not send them to Cloudflare's secrets API.

```bash
npm run deploy
```

`predeploy` applies D1 migrations to the remote database.

## Bindings

| Binding | Purpose |
|---|---|
| `DB` (D1) | devices, endpoints, licenses, monthly usage |
| `RELAY` (Durable Object) | WebSocket per device, hard quota, request pairing |
| `GATEWAY_RL` | 60 req/min per endpoint |
| `REGISTER_RL` | 5 registrations/min per IP |
| `ADMIN_TOKEN` (secret) | guards `/v1/admin/*` — the kill switch and the ops console |

There is no KV binding. PRD §18.2 suggested KV for rate-limit counting, but
§16.6 requires the free tier's 500/month to be a *hard* ceiling and KV is
eventually consistent. The `ratelimit` binding absorbs floods without waking a
Durable Object, and the DO's SQLite provides the strongly consistent monthly
counter; D1 is written only in batches from the DO's alarm, so the hot path does
no database writes.

## Abuse response

PRD §19.2 #6 commits to disabling a reported endpoint within five minutes.

Normally: open `/admin/`, paste the ADMIN_TOKEN, paste the reported URL. The
console resolves it to the endpoint and its owning device, shows every other
endpoint the same device is running, and disables one or all of them.

The curl path stays supported and must keep working — if the console is down or
unreachable, the five-minute commitment still has to be met. An abuse report
only ever contains a URL, so the kill switch takes a slug:

```bash
curl -X POST https://hooks.<domain>/v1/admin/endpoints/<slug>/disable -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' -d '{"reason":"abuse"}'
```

```bash
curl -X POST https://hooks.<domain>/v1/admin/endpoints/<slug>/enable -H "Authorization: Bearer $ADMIN_TOKEN"
```

Both are effective within seconds — they invalidate the edge cache rather than
waiting out the TTL. Endpoints are disabled, never deleted, so a false positive
is reversible.

`GET /v1/admin/lookup?q=<url|slug|ep_…|dev_…>` accepts a full URL with a query
string, which is the shape a report actually arrives in.

### Known gap

`devices.disabled_at` is enforced by both `deviceAuth` and the gateway, but
nothing writes it — there is no device-level kill switch. A determined abuser
can rotate across the endpoints their plan allows. The console's sibling list
and its bulk-disable cover the practical case; a
`POST /v1/admin/devices/:id/disable` is the real fix.

## Layout

```
src/
  index.ts              router, cron, Durable Object export
  gateway.ts            /hooks/:slug — the public entry point
  plans.ts              plan limits and relay constants
  env.d.ts              secret bindings wrangler types cannot see
  lib/                  ids (base62 slugs), crypto, HTTP guards
  middleware/auth.ts    Bearer device_token → device
  relay/
    protocol.ts         WebSocket envelopes (shared contract with Swift)
    deviceRelay.ts      the Durable Object
    upgrade.ts          GET /v1/relay
  endpoints/            chanfana control-plane routes
    admin/              lookup, overview, disable, enable (ADMIN_TOKEN)
public/                 static assets, served ahead of the Worker
  index.html            landing page
  proof.html            the six causes and the recompute story
  pricing.html          Free/Pro split, [PRO] badges, beta promise
  abuse.html            PRD 19.2 #6 report entry point
  privacy.html          what the server stores, in full
  404.html              also what a browser sees at the bare /hooks path
  _headers              CSP; the /admin/* rule is load-bearing, see below
  robots.txt            \_ the only two files that name the host
  sitemap.xml           /
  admin/                ops console — vanilla JS, no build, no framework
migrations/0001_init.sql
docs/protocol.md        contract for the macOS client
scripts/smoke.mjs       end-to-end check against wrangler dev
```

## Two things not to "simplify"

**`run_worker_first` in `wrangler.jsonc` must stay an array.** This Worker's
compatibility date is past 2025-04-01, so `assets_navigation_prefers_asset_serving`
is on: without the explicit list, a browser navigating to `/hooks/<slug>` is
answered by the asset layer's `404.html` before the Worker ever runs. That
deletes the plain-text browser notice (PRD §19.2 #1) and starts serving
renderable HTML inside the webhook namespace (§19.2 #2) — and one Safe Browsing
flag on this domain kills every user's endpoint at once (§19.1).
`tests/integration/siteRouting.test.ts` guards it.

**`public/admin/admin.js` must contain no `innerHTML`.** `endpoints.label` is
user-authored free text, device registration is anonymous and unauthenticated,
and the console holds `ADMIN_TOKEN` in `sessionStorage`. Every API-derived
string goes through `textContent`; the `/admin/*` CSP in `public/_headers` is
the second layer, not the first.

```bash
grep -rn "innerHTML\|insertAdjacentHTML\|document.write" public/admin/   # must be empty
```
