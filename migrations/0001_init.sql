-- Migration number: 0001 	 2026-08-14T00:00:00.000Z
--
-- hookgo control plane. The server deliberately knows as little as possible
-- (PRD 18.4): forward_to, provider and signing_secret live only on the user's
-- Mac. The server only ever learns `slug -> device_id`.

CREATE TABLE IF NOT EXISTS devices (
    id TEXT PRIMARY KEY NOT NULL,          -- dev_<base62>
    token_hash TEXT NOT NULL UNIQUE,       -- SHA-256(device_token), hex. The token itself is never stored.
    plan TEXT NOT NULL DEFAULT 'beta',     -- free | beta | pro  (beta = Pro quota, free during public beta)
    license_id TEXT,                       -- unused until V1.0
    platform TEXT,
    app_version TEXT,
    created_at INTEGER NOT NULL,           -- unix ms
    last_seen_at INTEGER,
    disabled_at INTEGER,
    disabled_reason TEXT
);

CREATE TABLE IF NOT EXISTS endpoints (
    id TEXT PRIMARY KEY NOT NULL,          -- ep_<base62>
    device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    slug TEXT NOT NULL UNIQUE,             -- 22 chars base62, high entropy (PRD 19.2 #4)
    label TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    last_request_at INTEGER,
    request_count INTEGER NOT NULL DEFAULT 0,  -- lifetime; flushed from the DO, not written on the hot path
    disabled_at INTEGER,
    disabled_reason TEXT                   -- 'inactive_30d' | 'abuse' | 'user'
);

CREATE INDEX IF NOT EXISTS idx_endpoints_device ON endpoints(device_id);
CREATE INDEX IF NOT EXISTS idx_endpoints_reclaim ON endpoints(enabled, last_request_at);

-- Table only for now. Activation lands in V1.0 (PRD 17.1); during the public
-- beta every device is created with plan='beta'.
CREATE TABLE IF NOT EXISTS licenses (
    id TEXT PRIMARY KEY NOT NULL,
    license_key_hash TEXT NOT NULL UNIQUE,
    plan TEXT NOT NULL DEFAULT 'pro',
    max_devices INTEGER NOT NULL DEFAULT 3,
    expires_at INTEGER,
    created_at INTEGER NOT NULL
);

-- One row per device per month rather than a single devices.monthly_usage
-- counter: rollover is free, no reset job, and history stays visible.
-- Written by the DO's alarm in batches, read by GET /v1/devices/me.
CREATE TABLE IF NOT EXISTS usage_months (
    device_id TEXT NOT NULL,
    period TEXT NOT NULL,                  -- 'YYYY-MM' (UTC)
    webhooks INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (device_id, period)
);
