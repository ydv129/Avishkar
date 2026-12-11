# Backend API & Neon Postgres Reference

NetGuard's cloud backend runs as ESM serverless functions under [`api/`](../api/) (configured in [`vercel.json`](../vercel.json) with `"framework": null` and `maxDuration: 10` seconds) backed by **Neon Serverless Postgres** (`@neondatabase/serverless`) via [`src/server/neon.js`](../src/server/neon.js).

---

## Neon Postgres Schema

Defined in [`src/server/neon-schema.sql`](../src/server/neon-schema.sql):

### `devices`
Stores one row per discovered MAC address.
- `mac text PRIMARY KEY` — Lowercase colon-separated MAC (`aa:bb:cc:dd:ee:ff`).
- `name text NOT NULL` — Initially `COALESCE(NULLIF(incoming.name, ''), incoming.mac)`, updated only when a non-MAC custom name is supplied.
- `ip_address text` — Updated when `reachable IS NOT NULL` (`device_discovery`).
- `bytes bigint NOT NULL DEFAULT 0 CHECK (bytes >= 0)` — Cumulative total bytes observed across monitor batches.
- `received_bytes bigint NOT NULL DEFAULT 0 CHECK (received_bytes >= 0)`
- `transmitted_bytes bigint NOT NULL DEFAULT 0 CHECK (transmitted_bytes >= 0)`
- `daily_bytes bigint NOT NULL DEFAULT 0 CHECK (daily_bytes >= 0)` — Incremented while `devices.daily_date = CURRENT_DATE`, reset to the incoming batch's bytes when `daily_date` rolls over to a new UTC date.
- `daily_date date NOT NULL DEFAULT CURRENT_DATE`
- `alerted boolean NOT NULL DEFAULT false` — Latched `true` for the current UTC day once `daily_bytes >= 2 * 1024^3` (`2 GiB`).
- `updated_at timestamptz NOT NULL DEFAULT now()`
- `first_seen timestamptz NOT NULL DEFAULT now()`
- `last_seen timestamptz` — Set when `reachable IS NOT NULL`.
- `reachable boolean` — Last reported reachability (`true` / `false` / `NULL`).
- Index: `devices_last_seen_idx ON devices (last_seen DESC)`.

### `events`
Idempotency ledger for ingested edge payloads.
- `event_id text PRIMARY KEY`
- `event_type text NOT NULL CHECK (event_type IN ('routine_report', 'spike_alert', 'device_discovery'))`
- `created_at timestamptz NOT NULL DEFAULT now()`

### `alerts`
Persists generated backend alerts (`usage_limit` and `spike_alert`).
- `id text PRIMARY KEY` — `'usage-limit:' || mac || ':' || daily_date` or `'spike:' || event_id`.
- `event_type text NOT NULL`
- `mac text NOT NULL`
- `name text NOT NULL`
- `bytes bigint NOT NULL CHECK (bytes >= 0)`
- `"at" timestamptz NOT NULL DEFAULT now()`
- `push_delivered boolean NOT NULL DEFAULT false`
- Index: `alerts_at_idx ON alerts ("at" DESC)`.

### `control`
Single-row remote monitor control state (`id = 1`).
- `id integer PRIMARY KEY CHECK (id = 1)`
- `status text NOT NULL CHECK (status IN ('START', 'STOPPED'))`
- `"updatedAt" timestamptz NOT NULL DEFAULT now()`
- `"observedStatus" text CHECK ("observedStatus" IN ('START', 'STOPPED'))`
- `"observedAt" timestamptz`

### `push_tokens`
Registered Expo push tokens (used by [`src/server/push.js`](../src/server/push.js)).
- `token text PRIMARY KEY`
- `created_at timestamptz NOT NULL DEFAULT now()`

---

## Atomic Ingestion CTE (`storeWifiStats`)

Implemented in [`src/server/neon.js`](../src/server/neon.js):

1. **Idempotent Event Insert (`event_insert`)**: Inserts `(event_id, event_type, now_at)` with `ON CONFLICT (event_id) DO NOTHING`. Because downstream CTEs (`incoming`, `spike_alerts`) `CROSS JOIN event_insert`, duplicate retries produce zero double-counted bytes.
2. **Device Upsert (`upserted`)**:
   - On `device_discovery` events, incoming byte contributions are forced to `0` so inventory sweeps update `ip_address`, `reachable`, and `last_seen` without disturbing captured traffic counters.
   - On `routine_report` / `spike_alert`, `bytes`, `received_bytes`, and `transmitted_bytes` accumulate cumulatively, while `daily_bytes` accumulates within the same `daily_date` (UTC ISO date prefix) and resets on date rollover.
3. **Alert Generation (`usage_alerts`, `spike_alerts`)**:
   - `usage_limit` alert is inserted once per `(mac, daily_date)` when `upserted.daily_bytes >= 2 * 1024 ** 3`.
   - `spike_alert` alert is inserted for the offending MAC and 5-second byte count.

---

## API Endpoints Reference

All endpoints enable CORS (`Access-Control-Allow-Origin: *`, `Access-Control-Allow-Headers: x-api-key, Content-Type`) and return `200` on `OPTIONS` preflight, `405` on unsupported methods, and `503` if required environment variables (`DATABASE_URL`, `NETGUARD_API_KEY`, or `NETGUARD_INGEST_API_KEY`) are missing.

### 1. `POST /api/wifi-stats` ([`api/wifi-stats.js`](../api/wifi-stats.js))
Ingests telemetry from the Uno Q monitor.
- **Auth header**: `x-api-key: <NETGUARD_INGEST_API_KEY>` (`401` on mismatch).
- **Request body**:
  ```json
  {
    "event_id": "uuid-or-string-max-128",
    "event_type": "routine_report | spike_alert | device_discovery",
    "devices": [
      {
        "mac": "aa:bb:cc:dd:ee:ff",
        "bytes": 1024,
        "received_bytes": 700,
        "transmitted_bytes": 324,
        "name": "Optional label (max 128 chars)",
        "ip_address": "192.168.1.42",
        "reachable": true
      }
    ]
  }
  ```
  *Note*: Single-MAC legacy shape `{ event_type, mac, bytes, received_bytes?, transmitted_bytes? }` is also normalized into `devices[]`. For `spike_alert`, top-level `mac` and `bytes` are required. For `device_discovery`, `devices` must be non-empty and every entry must include IPv4 `ip_address` and boolean `reachable`. Max `512` devices per request, no duplicate MACs, and `received_bytes + transmitted_bytes === bytes` must hold.
- **Behavior & Responses**:
  - `200 { accepted: true, skipped: true, reason: "No captured traffic" }` when a `routine_report` has all devices at `0` bytes.
  - `200 { accepted: true, duplicate: true }` when `event_id` was already ingested (if `spike_alert` push is still pending, retries push delivery).
  - `200 { accepted: true }` on fresh insertion; fires best-effort Expo push for `spike_alert` and sets `push_delivered = true` on success.
  - `400` on schema validation failure; `502` on database error.

### 2. `GET / POST /api/control` ([`api/control.js`](../api/control.js))
Manages desired and observed Uno monitor state.
- **Auth header**: `x-api-key: <NETGUARD_API_KEY>` (`401` on mismatch).
- **Auto-Heal**: If Postgres returns `42P01` (undefined table) or `42703` (undefined column), `ensureControlTable(sql)` creates/alters the `control` table and retries cleanly.
- **`GET /api/control` response**:
  - `{ status: "START" }` when row `id = 1` does not exist yet, otherwise `{ status, updatedAt?, observedStatus, observedAt }`.
- **`POST /api/control`**:
  - App transition request (`{ status: "START" | "STOPPED" }`): Upserts `control (id=1)` with new `status`, `updatedAt = now()`, and resets `observedStatus = NULL`, `observedAt = NULL`. Returns `200`.
  - Uno acknowledgement (`{ status, observedStatus: "START" | "STOPPED" }`): Verifies `status` and `observedStatus` match the current stored `status` (`409` on race/mismatch), then stamps `observedStatus` and `observedAt`.
  - Uno clear ACK (`{ status, observedStatus: null }`): Clears `observedStatus` only if `control.observedStatus === status` (`409` on mismatch).

### 3. `GET /api/devices` ([`api/devices.js`](../api/devices.js))
Returns known MAC inventory with real-time online filtering.
- **Auth header**: `x-api-key: <NETGUARD_API_KEY>`.
- **Online window logic**: Sets `DEVICE_ONLINE_WINDOW_MS = 5 * 60 * 1000` (aligned with the ~3-minute Uno monitor + managed cycle). Computes `age = Date.now() - Date.parse(last_seen)`. `recentlySeen` is true when `-30_000 <= age <= 300_000`. Returns `reachable = device.reachable && recentlySeen` (or `null` if `device.reachable` is not a boolean).
- **Response (`200`)**:
  ```json
  {
    "devices": [
      {
        "id": "aa:bb:cc:dd:ee:ff",
        "mac": "aa:bb:cc:dd:ee:ff",
        "mac_address": "aa:bb:cc:dd:ee:ff",
        "name": "...",
        "hostname": "...",
        "ip_address": "192.168.1.42",
        "reachable": true,
        "first_seen": "2026-12-11T10:00:00.000Z",
        "last_seen": "2026-12-11T10:04:12.000Z"
      }
    ]
  }
  ```

### 4. `GET /api/usage` ([`api/usage.js`](../api/usage.js))
Returns per-device cumulative and daily traffic counters, Neon alerts, and combined `wlan0` totals.
- **Auth header**: `x-api-key: <NETGUARD_API_KEY>`.
- **Response (`200`)**:
  ```json
  {
    "devices": [
      {
        "id": "aa:bb:cc:dd:ee:ff",
        "mac": "aa:bb:cc:dd:ee:ff",
        "mac_address": "aa:bb:cc:dd:ee:ff",
        "name": "...",
        "hostname": "...",
        "ip_address": "",
        "reachable": true,
        "first_seen": "...",
        "last_seen": "...",
        "updated_at": "...",
        "bytes": 123456,
        "bytes_total": 9876543,
        "daily_bytes": 123456,
        "received_bytes": 6000000,
        "transmitted_bytes": 3876543
      }
    ],
    "alerts": [
      {
        "id": "spike:...",
        "event_type": "spike_alert",
        "mac": "aa:bb:cc:dd:ee:ff",
        "name": "...",
        "bytes": 10485760,
        "at": "...",
        "push_delivered": false
      }
    ],
    "source": "uno-wifi",
    "interfaces": [
      {
        "interface": "wlan0",
        "received_bytes": 6000000,
        "transmitted_bytes": 3876543
      }
    ]
  }
  ```
  *Note*: `source` is `"uno-wifi"` when `devices.length > 0`, otherwise `null`.

---

## Push Notification Delivery ([`src/server/push.js`](../src/server/push.js))

- Reads tokens from Postgres table `push_tokens`. When no tokens are stored, `sendPushNotification()` returns immediately without failing ingestion.
- Requires `EXPO_PUSH_ENDPOINT` to be a valid `https:` URL without embedded credentials (and optional Bearer `EXPO_PUSH_ACCESS_TOKEN`).
- Sends Expo push messages in batches of `100` with a `10s` `AbortSignal.timeout`.
- Failures are caught in `sendPushBestEffort()` inside [`api/wifi-stats.js`](../api/wifi-stats.js) so database writes succeed even if push delivery is unconfigured or offline; `push_delivered` remains `false` for future retry.
