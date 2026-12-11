# Deployment, Testing & Troubleshooting Guide

---

## Prerequisites

- **Cloud / Client Tooling**:
  - Node.js `^22.13.0 || ^24.3.0 || ^26.0.0 || >=27.0.0` (required by `expo@58.1.0` in `node_modules/expo/package.json`)
  - `pnpm` (`11.x` / `package.json` specifies `"pnpm": "^12.25.1"`)
  - Neon Postgres database project & Vercel account
- **Uno Q Edge Host**:
  - `linux/arm64` host with Wi-Fi adapter supporting monitor mode (`iw`)
  - Docker Engine + Docker Compose plugin
  - Host **NetworkManager** (`nmcli`) with D-Bus socket `/run/dbus` and a preconfigured Wi-Fi / hotspot connection profile (`WIFI_CONNECTION`)

---

## Environment Variables Matrix

Reference template: [`.env.example`](../.env.example). **Never commit real `.env` secrets to Git.**

| Variable | Where Configured | Purpose |
| :--- | :--- | :--- |
| `DATABASE_URL` | Vercel Project Settings | Neon **pooled** Postgres connection string |
| `NETGUARD_API_KEY` | Vercel Settings & Uno Q `.env` | Authenticates client reads/control (`/api/control`, `/api/devices`, `/api/usage`) |
| `NETGUARD_INGEST_API_KEY` | Vercel Settings & Uno Q `.env` | Authenticates telemetry writes (`POST /api/wifi-stats`) |
| `EXPO_PUBLIC_API_BASE_URL` | App `.env` & Uno Q `.env` | Base HTTPS URL of the Vercel deployment (fallback: `EXPO_PUBLIC_API_BASE`) |
| `EXPO_PUBLIC_NETGUARD_API_KEY` | App `.env` | Client API key baked into Expo bundle (fallbacks: `EXPO_PUBLIC_API_KEY`, `EXPO_PUBLIC_CONTROL_API_KEY`) |
| `NETGUARD_STATS_ENDPOINT` | Uno Q `.env` | Full HTTPS ingestion URL (`https://<vercel-domain>/api/wifi-stats`) |
| `WIFI_IFACE` | Uno Q `.env` | Wireless interface name (default: `wlan0`) |
| `WIFI_CONNECTION` | Uno Q `.env` | Host `nmcli` profile name to remember/reconnect after monitor mode (auto-detects active Wi-Fi if omitted) |
| `DATABASE_PATH` | Uno Q `.env` | Path inside container for SQLite queue (default: `/data/queue.db`) |
| `EXPO_PUSH_ENDPOINT` | Vercel Settings (Optional) | HTTPS Expo Push API URL (`https://exp.host/--/api/v2/push/send`) |
| `EXPO_PUSH_ACCESS_TOKEN` | Vercel Settings (Optional) | Bearer token if push gateway access control is enabled |

---

## Step-by-Step Deployment

### 1. Provision Neon Postgres
1. Open the **Neon SQL Editor** for your database.
2. Execute [`src/server/neon-schema.sql`](../src/server/neon-schema.sql) to create `devices`, `events`, `alerts`, `control`, `push_tokens`, and indexes (`alerts_at_idx`, `devices_last_seen_idx`).
3. Copy the **pooled** Postgres connection string into Vercel `DATABASE_URL`.

### 2. Deploy Serverless APIs to Vercel
```bash
pnpm dlx vercel login
pnpm dlx vercel link
pnpm dlx vercel --prod
```

Verify every endpoint using authenticated `curl` requests (checking for HTTP `200` JSON responses rather than unauthenticated `401` checks, which do not test database connectivity):

```bash
curl -sS -H "x-api-key: <NETGUARD_API_KEY>" https://<your-app>.vercel.app/api/control
curl -sS -H "x-api-key: <NETGUARD_API_KEY>" https://<your-app>.vercel.app/api/devices
curl -sS -H "x-api-key: <NETGUARD_API_KEY>" https://<your-app>.vercel.app/api/usage
```

### 3. Deploy Monitor Container on Uno Q
```bash
git clone https://github.com/ydv129/Avishkar.git ~/Avishkar
cd ~/Avishkar
cp .env.example .env
# Edit .env with your Vercel URL, keys, WIFI_IFACE, and nmcli WIFI_CONNECTION name
docker compose up -d --build
docker compose logs -f monitor
docker compose ps
```

Check what `nmcli` profiles exist on the Uno host before starting:
```bash
nmcli connection show
iw dev wlan0 info
```

### 4. Run the Expo App Locally
```bash
pnpm install --frozen-lockfile
pnpm run start       # Expo Dev Server / QR code
pnpm run dev         # Expo Start with cleared Metro cache
pnpm run android     # Launch Android target
pnpm run ios         # Launch iOS target
pnpm run web         # Launch Web browser client
```

---

## Validation & Automated Test Suite

Run all checks from the repository root (`Avishkar/`):

### TypeScript, Usage Metrics & Expo Web Bundle
```bash
pnpm run typecheck
pnpm run test:usage
pnpm exec expo export --platform web --output-dir dist
```
- `pnpm run typecheck` runs `tsc --noEmit` with strict settings (`noUnusedLocals`, `noUnusedParameters`).
- `pnpm run test:usage` executes Node's native test runner on [`usageMetrics.test.ts`](../src/features/wifi-monitor/usageMetrics.test.ts) (`4` tests covering counter-reset handling, hour/day/week/previous-day totals, cap alert deduplication, and 2x anomaly baseline logic).
- `pnpm exec expo export --platform web --output-dir dist` verifies Metro bundling across all routes (`_layout`, `index`, `graph`, `reports`, `settings`, `status`, `alerts`, `device/[id]`). *(If running offline/sandboxed, set `EXPO_NO_TELEMETRY=1`.)*

### Python Syntax & Unit Tests
```bash
python3 -m py_compile monitor/spike_detector.py monitor/sync.py src/features/wifi-monitor/device_tracker.py
python3 -m unittest discover -s monitor -v
python3 -m unittest discover -s src/features/wifi-monitor -v
```
- [`monitor/test_spike_detector.py`](../monitor/test_spike_detector.py): **18 tests** verifying `CaptureState` direction tracking, multicast rejection, 5-second rolling spike eviction, 5s batch drains, `/api/control` URL fallback, retry-once monitor mode entry, `nmcli` reconnection, and `_managed_window` timing.
- [`monitor/test_sync.py`](../monitor/test_sync.py): **1 test** verifying queued SQLite payload retention on upload failure.
- [`src/features/wifi-monitor/test_device_tracker.py`](../src/features/wifi-monitor/test_device_tracker.py): **2 tests** verifying kernel route parsing and ARP neighbor filtering on the connected subnet.

---

## Troubleshooting Runbook

| Symptom | Likely Cause | Resolution |
| :--- | :--- | :--- |
| **`/api/control` returns `502` while `/api/devices` works** | `control` table missing or columns misnamed, or `DATABASE_URL` unconfigured | Ensure `src/server/neon-schema.sql` ran; `api/control.js` also auto-runs `ensureControlTable()` on `42P01`/`42703` errors |
| **Monitor logs `unable to enter monitor mode`** | Adapter/driver does not support monitor mode, or `wlan0` was not connected to Wi-Fi before capture | Verify `iw list` shows `monitor` under supported interface modes and confirm `iw dev wlan0 link` shows an active link before capture |
| **Uno loses Wi-Fi after monitor capture & won't reconnect** | `WIFI_CONNECTION` in `.env` does not match host `nmcli` connection profile name | Run `nmcli connection show` on Uno Q and set exact profile name in `.env`, then restart `docker compose up -d` |
| **App shows `Checking monitor status...` or `Stopping...` for ~2–3 minutes** | Normal cycle delay: Uno drops IP connectivity while capturing for up to `120s` + `35s` into managed window | Keep hotspot/Wi-Fi ON; Settings polls every `10s` until `observedStatus === "STOPPED"` is stamped |
| **Graph screen shows `"Waiting for router samples"`** | `/api/usage` currently returns cumulative/daily counters without time-series `samples` arrays | Expected behavior; real-time device totals and `/api/devices` online states remain live |
| **App shows `"The API key is incorrect"` or HTTP `401`** | Client `EXPO_PUBLIC_NETGUARD_API_KEY` differs from Vercel `NETGUARD_API_KEY` | Align keys in Vercel Project Settings and local `.env`, then restart Expo with `pnpm run dev` |
| **Local notifications / background sampling inactive on Web** | `expo-notifications` listeners and `expo-background-task` require native iOS/Android builds | Browser permissions can be reviewed in Settings; full background sampling requires Android/iOS build |
