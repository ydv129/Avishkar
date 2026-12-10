# NetGuard

NetGuard is a defensive network-monitoring app for the user's own network and devices. It combines an Expo app, Vercel API handlers, and gateway telemetry. It must not invent devices, traffic totals, reports, or verification results.

## Project layout

- `app/` - Active Expo Router routes used by `expo-router/entry`.
- `assets/icon.png` - NetGuard launcher icon.
- `src/features/wifi-monitor/` - Wi-Fi monitoring and local usage-alert logic.
- `src/mobile/` - Additional/older mobile screens, hooks, and services; it is not the active root route tree.
- `api/` - Vercel serverless API handlers.
- `src/cloud/` - Gateway and cloud integration code.
- `src/features/sim-monitor/` and `src/features/reports/` - SIM and report feature code.

The Stage 5 instructions also refer to `src/mobile/app/`; the active app in this checkout is the root `app/` directory. Keep that distinction in mind when adding routes.

## Current stage status

| Stage | Status |
| --- | --- |
| 1 · Wi-Fi monitoring | Mode 1 router and monitor containers create the Uno Q access point, discover DHCP/ARP clients, and count per-device WAN traffic. Hardware and WAN-interface validation are still required. |
| 2 · Reports and signing | Not complete end-to-end. The active Reports screen shows recent in-memory snapshots and labels them unsigned; signature generation and verification are not wired through that screen. |
| 3 · SIM monitoring | Future scope. This build does not collect real SIM usage. The screen only offers manual Android mobile-data settings; mobile data is never disabled automatically. |
| 4 · Vercel API | Device telemetry, alerts, and monitor control state use Neon Postgres. Configure the app and ingestion keys plus `DATABASE_URL` before use. |
| 5 · Mobile app | The active Expo app includes dashboard, graph, reports, status, settings, and usage-alert screens. Native notification/background behavior still needs validation on real Android/iOS builds. |

Signed GitHub integrity recovery is not configured. The self-healing endpoint reports that state explicitly; it does not pull, replace, or execute source code.

## Run locally (development computer)

Use a Node.js release supported by Expo SDK 58 (`^22.13.0`, `^24.3.0`, `^26.0.0`, or `>=27.0.0`) and `pnpm`. Run from the repository root:

```bash
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm run test:usage
pnpm run start
```

`pnpm run start` opens the Expo development server. To start a platform directly, use `pnpm run android`, `pnpm run ios`, or `pnpm run web`. Local notifications and scheduled background sampling require a native app build; they are not fully testable in a browser.

Create `.env` in the repository root for the app's API connection:

```dotenv
EXPO_PUBLIC_API_BASE_URL=https://avishkarsms.vercel.app
EXPO_PUBLIC_NETGUARD_API_KEY=<your-client-api-key>
NETGUARD_INGEST_API_KEY=<separate-router-ingestion-key>
# NETGUARD_API_KEY is optional; the monitor defaults to EXPO_PUBLIC_NETGUARD_API_KEY
# Optional override; defaults to <EXPO_PUBLIC_API_BASE_URL>/api/wifi-stats
# NETGUARD_STATS_ENDPOINT=https://avishkarsms.vercel.app/api/wifi-stats
```

Replace the placeholder locally; do not commit a real key. `EXPO_PUBLIC_` variables are bundled into the app and are not confidential.

## Deploy the Vercel API

The current configured API base URL is [`https://avishkarsms.vercel.app`](https://avishkarsms.vercel.app). It serves API routes, not a website; a 404 at `/` is expected. API routes require the `x-api-key` header. An unauthenticated request returning 401 only confirms that the route is reachable; it does not confirm gateway data is working.

Before deploying, configure these server-side variables in the Vercel project settings:

```text
NETGUARD_API_KEY=<app-client-api-key>
NETGUARD_INGEST_API_KEY=<separate-router-ingestion-key>
DATABASE_URL=<neon-postgres-connection-string>
BLOB_READ_WRITE_TOKEN=<private-vercel-blob-store-token-for-push-tokens-only>
```

Run [`src/server/neon-schema.sql`](./src/server/neon-schema.sql) in the Neon SQL Editor before deploying. Use Neon’s pooled connection string for `DATABASE_URL`. Wi-Fi telemetry, device discovery, alerts, and monitor control state use Neon; Blob is optional and is only used for push-token storage. Existing Blob telemetry is not imported automatically, so the Neon tables start with new data.

`EXPO_PUBLIC_NETGUARD_API_KEY` in the app must match `NETGUARD_API_KEY`. The Uno monitor's `NETGUARD_INGEST_API_KEY` must match the separate ingestion key configured in Vercel; keep it separate from the app key. Do not put `DATABASE_URL`, either server-side key, or the Blob token in the mobile app.

The Uno and app monitor-control checks run every 3 minutes; monitor START/STOP changes may take up to 3 minutes to be observed. App data auto-refresh defaults to 3 minutes and remains adjustable in Settings.

To deploy manually from this repository, first authenticate and link it to the correct Vercel project, then deploy production:

```bash
pnpm dlx vercel login
pnpm dlx vercel link
pnpm dlx vercel --prod
```

If Vercel is connected to the GitHub repository, push the reviewed changes to its production branch to trigger the configured deployment. Review `git status` before staging so unrelated files are not included:

```bash
git status --short
git add <reviewed-files>
git commit -m "Finalize NetGuard usage monitoring"
git push origin main
```

Verify with an authenticated `GET` request to `https://avishkarsms.vercel.app/api/status` and `https://avishkarsms.vercel.app/api/usage`. A successful status response and real interface counters confirm the gateway connection; do not treat an unauthenticated 401 as a successful data check.

## Configure and run Mode 1 on Uno Q

The Uno Q needs Docker Engine, the Docker Compose plugin, and Wi-Fi hardware that supports AP mode. The Wi-Fi AP interface and a separate WAN interface must both be available; set `WAN_IFACE` to the actual internet-facing interface. Add the required values to a private root `.env`; do not commit it. Set `NETGUARD_INGEST_API_KEY` to the separate ingestion key configured in Vercel. `NETGUARD_STATS_ENDPOINT` is optional and defaults to `<EXPO_PUBLIC_API_BASE_URL>/api/wifi-stats`. The same `API_SECRET` (at least 32 characters) is used only for the router-to-monitor HMAC link. `WIFI_PASSWORD` must be 8–63 letters, digits, underscores, or hyphens. Optional Telegram variables enable alert delivery.

Clone the repository once:

```bash
git clone https://github.com/HYDRA143/Avishkar.git ~/Avishkar
cd ~/Avishkar
```

On the Uno Q, start both services from the repository root:

```bash
docker compose up -d --build
docker compose logs -f router monitor
```

When the app's STOP control keeps Wi-Fi in managed/shared mode, the monitor performs local ARP/ping discovery in the background and uploads the latest device presence to Vercel. View scan and upload status with `docker compose logs -f monitor`. Device traffic counters remain a separate measurement and are not inferred from discovery.

The router creates `UNO-NetGuard`, serves DHCP, and NATs client WAN traffic. It binds its telemetry API to loopback; the monitor polls it locally and uploads device samples over HTTPS. Check service health and the local router endpoint on the Uno Q:

```bash
docker compose ps
```

No public router tunnel is required. Validate AP/WAN routing and real client traffic on the Uno Q before relying on usage totals or enabling production deployment.

## Run the app

The active routes include `/`, `/graph`, `/reports`, `/status`, `/settings`, `/alerts`, and `/sim_bypass`.

## Usage measurements and alerts

Router telemetry reports cumulative per-MAC WAN counters, daily deltas, and DHCP/association status. Neon stores device counters, discovery presence, event IDs, alerts, and monitor control state across serverless requests. The Reports screen builds recent snapshots in memory from the Neon-backed APIs; it does not store a separate report history. If the database is unavailable, the API reports an error; it does not invent traffic totals.

The Uno monitor alerts once per device when measured daily WAN usage reaches 2 GiB and can notify through the Uno display and optional Telegram. The app warns from 1.5 GiB and marks the 2 GiB threshold as reached. It also retains its existing locally stored hourly, daily, and weekly Uno-interface caps and anomaly reminders; these remain separate from router per-device limits.

Usage history begins after monitoring is enabled and the initial counter baseline is collected; there is no retroactive history. Counter resets can leave an interval uncounted. Sampling runs about once per minute while the app is open. OS background tasks have a 15-minute minimum and may be delayed, so background totals and alerts are approximate and may arrive late. Data and alert history are stored locally on the phone.

## Reports, SIM, and recovery limitations

- Reports in the active app are recent in-memory telemetry snapshots, not signed or durable audit records.
- SIM usage is unavailable until a supported Android data source and permissions are implemented.
- GitHub integrity checks require a trusted signed baseline before verification or manual restoration can be implemented safely. No automatic source replacement is enabled.

## Validation

```bash
pnpm run typecheck
pnpm run test:usage
pnpm exec expo install --check
pnpm exec expo export --platform web --output-dir dist
bash -n router/start_wifi.sh
python3 -m unittest discover -s router
python3 -m unittest discover -s monitor
```

The metrics tests exercise calculations only; their test inputs are isolated from the app and are never used as operational telemetry.
