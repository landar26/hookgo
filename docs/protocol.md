# hookgo relay protocol

The contract between the cloud relay and the macOS app. Source of truth for the
message shapes is [`src/relay/protocol.ts`](../src/relay/protocol.ts); this
document explains the parts a Swift implementation has to get right.

Two rules shape everything below:

- **The relay stores no payloads.** Requests and responses pass through memory
  and are discarded. History, search and replay are local-only features.
- **The relay never learns your forwarding target, provider or signing secret.**
  There are no columns for them. The server only ever knows `slug → device_id`.

---

## 1. Bootstrap

### `GET /v1/config`

Unauthenticated. Call before registering.

```json
{
  "success": true,
  "result": {
    "public_host": "hookgo.deeptrans.pro",
    "relay_url": "wss://hookgo.deeptrans.pro/v1/relay",
    "hook_url_template": "https://hookgo.deeptrans.pro/hooks/{slug}",
    "fallback_hosts": [],
    "min_app_version": null,
    "abuse_email": "support@hookgo.deeptrans.pro"
  }
}
```

`fallback_hosts` is the domain-failover hook. If the primary domain is ever
flagged by Safe Browsing or an email gateway, every endpoint dies at once; the
app should poll this and be able to move without shipping a build.

### `POST /v1/devices/register`

Unauthenticated, rate limited to 5/minute per source IP.

```json
{ "platform": "macos", "app_version": "0.1.0" }
```

```json
{
  "success": true,
  "result": {
    "device_id": "dev_…",
    "device_token": "dvt_…",
    "plan": "beta",
    "limits": { "max_endpoints": 5, "monthly_webhooks": 20000 },
    "public_host": "hookgo.deeptrans.pro",
    "relay_url": "wss://hookgo.deeptrans.pro/v1/relay",
    "hook_url_template": "https://hookgo.deeptrans.pro/hooks/{slug}"
  }
}
```

**`device_token` is shown exactly once.** The server stores only its SHA-256, so
it cannot be re-issued or recovered. Write it to the Keychain before doing
anything else; losing it means losing every endpoint bound to it.

---

## 2. Control plane

Every route below takes `Authorization: Bearer <device_token>`.

| Method | Path | Notes |
|---|---|---|
| `GET` | `/v1/devices/me` | plan, limits, live usage, `connected` |
| `POST` | `/v1/endpoints` | `{ "label": "Stripe Dev" }` → endpoint + public URL |
| `GET` | `/v1/endpoints` | this device's endpoints only |
| `PATCH` | `/v1/endpoints/:id` | `{ "label": …, "enabled": … }` |
| `DELETE` | `/v1/endpoints/:id` | |

Endpoint shape:

```json
{
  "id": "ep_…",
  "slug": "a8Fk3Lp9Qx7mB2vT4nR6yW",
  "url": "https://hookgo.deeptrans.pro/hooks/a8Fk3Lp9Qx7mB2vT4nR6yW",
  "label": "Stripe Dev",
  "enabled": true,
  "disabled_reason": null,
  "created_at": 1755172302000,
  "last_request_at": null,
  "request_count": 0
}
```

`disabled_reason` is `"inactive_30d"` when an endpoint was reclaimed after 30
days without traffic, `"user"` when the user disabled it, `"abuse"` after a
takedown. `PATCH { "enabled": true }` restores it **with the same slug**, so a
URL already pasted into a provider dashboard keeps working — surface this as a
one-click restore rather than making the user create a new endpoint.

Errors use `{ "success": false, "errors": [{ "code": …, "message": … }] }`.
`402` means a plan ceiling was hit; `401` an unknown token; `403` a disabled
device.

---

## 3. WebSocket relay

### Connecting

```
GET wss://hookgo.deeptrans.pro/v1/relay
Authorization: Bearer <device_token>
X-Hookgo-App-Version: 0.1.0
```

`URLSessionWebSocketTask` can set both headers on its `URLRequest`. **Do not put
the token in the query string** — query strings land in access logs and proxy
history, and this token is the device's only credential.

One socket per device covers every endpoint it owns. Opening a second socket
closes the first with code `1000`; treat an unexpected `1000` as "another
instance took over", not as a transport error to reconnect through.

### Keepalive

The runtime answers a text frame `ping` with `pong` without waking the relay, so
a periodic `ping` is free. Send one every 30–60s and reconnect with backoff if a
`pong` does not arrive.

### Bodies are base64 — always

`body_b64` holds the raw bytes, base64-encoded, with `body_encoding: "base64"`.

This is deliberate and it matters more here than anywhere else in the system.
A JSON string cannot hold arbitrary bytes and silently normalises the ones it
can. Every provider's HMAC is computed over the exact bytes of the request body,
so a lossy transport would produce signature failures that look like the user's
bug. **Verify signatures against `Data(base64Encoded: body_b64)`, never against a
re-encoded string.**

### Cloud → App

`relay.hello`, sent immediately on connect:

```json
{
  "type": "relay.hello",
  "protocol_version": 1,
  "device_id": "dev_…",
  "missed": [{ "endpoint_id": "ep_…", "count": 3, "since": 1755172302000 }],
  "usage": { "period": "2026-08", "webhooks": 128, "monthly_limit": 20000 }
}
```

`missed` counts webhooks rejected with `503` while the app was offline, and is
cleared by being reported. Show it once — "你离线期间有 3 个 webhook 被拒绝".
Payloads are *not* kept: there is nothing to replay, by design.

`webhook.request`:

```json
{
  "type": "webhook.request",
  "request_id": "…",
  "endpoint_id": "ep_…",
  "method": "POST",
  "path": "/hooks/a8Fk3Lp9Qx7mB2vT4nR6yW",
  "query": "",
  "headers": { "stripe-signature": "t=…,v1=…", "content-type": "application/json" },
  "body_b64": "eyJ0…",
  "body_encoding": "base64",
  "received_at": 1755172302123
}
```

Headers arrive lower-cased, with transport plumbing (`host`, `content-length`,
`cf-*`, hop-by-hop) removed and everything else — signature headers above all —
untouched.

`relay.error` carries a `code`/`message` for protocol-level problems.

### App → Cloud

Reply with the same `request_id` within the forwarding timeout (30s):

```json
{
  "type": "webhook.response",
  "request_id": "…",
  "status": 200,
  "headers": { "content-type": "application/json" },
  "body_b64": "e30=",
  "body_encoding": "base64",
  "duration_ms": 42
}
```

If localhost could not be reached at all:

```json
{ "type": "webhook.error", "request_id": "…", "reason": "local_unavailable" }
```

`reason` is one of `local_unavailable`, `local_timeout`, `forward_refused`. Use
this rather than fabricating a 5xx — the relay turns it into a `502`, which keeps
"your server returned an error" distinguishable from "your server was not there".

---

## 4. What the provider sees

| Status | Cause |
|---|---|
| *localhost's own status* | delivered — relayed verbatim, per PRD §7 |
| `403` | endpoint disabled (reclaimed, user-disabled, or taken down) |
| `404` | unknown or malformed slug |
| `413` | request body over 1 MB |
| `429` | 60 req/min per endpoint, or the monthly/daily quota is exhausted |
| `502` | app reported it could not reach localhost |
| `503` | no app connected for this device |
| `504` | app accepted the request but did not answer within 30s |

Diagnostics on every gateway response:

- `x-hookgo-relay`: `delivered` / `offline` / `timeout` / `quota_month` /
  `quota_day` / `local_unavailable` / `blocked-browser` / `error`
- `x-hookgo-duration-ms`: localhost round trip
- `x-hookgo-body-withheld`: `content_type` or `too_large` when the body was
  replaced

### Responses are sanitised on the way out

Only `application/json` (including `+json`), `text/plain`, `application/xml`
(including `+xml`) and empty bodies are relayed back to the public internet.
Anything else — `text/html` above all — has its body replaced with a fixed
notice while **the status code is preserved**. `Set-Cookie` is always stripped,
and only `content-type`, `content-language` and `retry-after` pass through.

This is not a style choice. The gateway returns a user's machine's response to
arbitrary public callers; without it the domain is a free reverse proxy for
phishing pages, and a single blacklisting takes every user's endpoint down at
once (PRD §19.1).

For the same reason, requests that look like a browser navigation
(`Sec-Fetch-Mode: navigate`, `Sec-Fetch-Dest: document`,
`Upgrade-Insecure-Requests`, or an `Accept` asking for `text/html`) are answered
with a plain-text notice and never forwarded. Note the User-Agent is *not* used
as a signal on its own — Slack and Shopify send UA strings containing "Mozilla".

---

## 5. Quotas

| Plan | Endpoints | Webhooks/month |
|---|---|---|
| `free` | 1 | 500 |
| `beta` | 5 | 20,000 |
| `pro` | 5 | 20,000 |

Plus 60 requests/minute per endpoint and 5,000/day per device.

The monthly ceiling is **hard**: over it, the gateway returns `429` and the
webhook is not delivered. Counters live in the device's Durable Object, which is
the authoritative source; `usage_months` in D1 is a batched copy for reporting
and may lag by up to a minute.

During the public beta every device is registered on `beta`, i.e. Pro quota at no
charge. Show Pro features with a `[PRO]` badge and the future price from day one
(PRD §16.3) — the switch to paid should read as a promise kept, not a price hike.
