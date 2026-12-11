# NetGuard

NetGuard is a defensive Wi-Fi monitoring system for your own network and devices. It pairs a lightweight Python packet/ARP monitor on an **Uno Q** (`linux/arm64` Docker) with **Vercel** serverless APIs, **Neon Postgres**, and an **Expo Router** mobile/web app.

It reports only measured kernel/packet telemetry and never invents devices, traffic totals, or verification results.

---

## Architecture & Data Flow

```mermaid
flowchart LR
    subgraph Uno["Uno Q (monitor/spike_detector.py)"]
        CAP["Monitor Mode (120s)<br/>Scapy Dot11 + 10 MiB/5s Spike"]
        ARP["Shared/Managed Mode<br/>ARP & Ping Sweep (device_tracker.py)"]
        SQLITE[("SQLite Queue<br/>/data/queue.db")]
        CAP --> SQLITE
        ARP --> SQLITE
    end

    subgraph Vercel["Vercel Serverless API (api/*.js)"]
        INGEST["POST /api/wifi-stats<br/>(NETGUARD_INGEST_API_KEY)"]
        CTRL["GET/POST /api/control<br/>(NETGUARD_API_KEY)"]
        DEV["GET /api/devices"]
        USE["GET /api/usage"]
    end

    NEON[("Neon Postgres<br/>devices, events, alerts,<br/>control, push_tokens")]

    subgraph App["Expo Router App (app/)"]
        UI["Home · Devices · Graph · Reports · Settings"]
        LOCAL["Local Interface Alerts<br/>(usageAlerts.ts)"]
    end

    SQLITE -- "HTTPS flush (sync.py)" --> INGEST
    Uno <-- "Poll START / STOPPED" --> CTRL
    INGEST --> NEON
    CTRL <--> NEON
    NEON --> DEV
    NEON --> USE
    DEV --> UI
    USE --> UI
    CTRL <--> UI
    USE --> LOCAL
```

### Uno Q Mode Lifecycle

```text
  [GET /api/control]
         │
         ├── status == "START" ──► Enter wlan0 monitor mode (120s, Scapy Dot11)
         │                            ├─ Flush batches every 5s -> /data/queue.db
         │                            ├─ Immediate break on >=10 MiB in 5s ("spike_alert")
         │                            └─ Restore managed Wi-Fi -> 60s Managed Window:
         │                                 ├─ t=5s: ARP/ping discovery ("device_discovery")
         │                                 └─ t=10s: Flush /data/queue.db -> /api/wifi-stats
         │
         └── status == "STOPPED" (or unreachable) ──► Stay in managed/shared Wi-Fi mode (60s cycle):
                                                        ├─ t=5s: ARP/ping discovery
                                                        ├─ t=10s: Upload inventory -> /api/wifi-stats
                                                        └─ Poll /api/control every 10s -> switch on START
```

---

## App Screen Wireframe

```text
+-----------------------------------------------------------------------+
|  [Logo] NetGuard                                   ● Connected / SYNC |
+-----------------------------------------------------------------------+
|  / (Home)                                                             |
|  +-----------------------------------------------------------------+  |
|  | Total Usage (Sum of device WAN totals)   Live speed · Refresh   |  |
|  +-----------------------------------------------------------------+  |
|  | Live Graph Preview  (/graph)                                    |  |
|  +-----------------------------------------------------------------+  |
|  | Devices (N)                         View all -> /?view=devices  |  |
|  |  | [Icon] Device Name            [● Online]                     |  |
|  |  |        192.168.1.x · Vendor                                  |  |
|  |  |        [aa:bb:cc:dd:ee:ff ❐]  [Normal / 2 GB alert]          |  |
|  |  |        Today: 120 MB · Total: 1.4 GB                     >   |  |
|  +-----------------------------------------------------------------+  |
|  | Alerts (Neon + local caps)          View all -> /reports        |  |
|  +-----------------------------------------------------------------+  |
+-----------------------------------------------------------------------+
|  [Devices]      [Graph]       (( Home ))      [Reports]    [Settings] |
+-----------------------------------------------------------------------+

Sub-routes:
  • /device/[id]  — Device identity, copyable MAC, custom local rename, samples
  • /status       — Live device inventory & combined router WAN counter summary
  • /alerts       — Local hourly / daily / weekly caps & 2x anomaly notifications
  • /settings     — Monitor Control (START/STOP), auto-refresh, device names,
                    permissions check, and link to /status & /alerts
```

---

## Project Layout

```text
Avishkar/
├── api/                         # Vercel serverless handlers (ESM)
│   ├── control.js               # GET/POST monitor START/STOP state (auto-heals control table)
│   ├── devices.js               # GET discovered devices (5-minute online window)
│   ├── usage.js                 # GET per-device bytes, daily totals, alerts, wlan0 aggregate
│   └── wifi-stats.js            # POST telemetry ingestion (routine_report, spike_alert, device_discovery)
├── app/                         # Active Expo Router screens (entry: expo-router/entry)
│   ├── _layout.tsx              # Root stack + bottom tab bar + usage monitor bootstrap
│   ├── index.tsx                # Home dashboard & Devices view (/?view=devices)
│   ├── graph.tsx                # Network speed & sample history
│   ├── reports.tsx              # In-memory per-device WAN snapshot reports
│   ├── status.tsx               # System status route (/status)
│   ├── alerts.tsx               # Local hourly/daily/weekly usage caps & notifications
│   ├── settings.tsx             # Monitor START/STOP, auto-refresh, device names, permissions
│   └── device/[id].tsx          # Individual device detail & local rename
├── assets/images/               # App icon, logo, splash screen
├── monitor/                     # Uno Q capture & cloud sync container
│   ├── Dockerfile               # Python 3.12-slim + iw/iproute2/iputils-ping/nmcli + scapy
│   ├── spike_detector.py        # Monitor/managed mode loop & 10 MiB/5s spike detector
│   ├── sync.py                  # Persistent SQLite offline queue & HTTPS uploader
│   ├── test_spike_detector.py   # 18 unit tests for capture, control, and mode switching
│   └── test_sync.py             # SQLite queue retry test
├── src/
│   ├── components/              # Shared UI, config, preferences, permissions, monitor control
│   ├── features/wifi-monitor/   # ARP/ping discovery (device_tracker.py) & local usage alerts
│   └── server/                  # Neon Postgres client (neon.js), schema (neon-schema.sql), push (push.js)
├── docker-compose.yml           # Uno Q service definition (512 MiB limit, log rotation)
├── package.json                 # Expo SDK 58 + React 19 + TypeScript 6 (pnpm)
├── requirements.txt             # Python runtime dependency (scapy)
├── tsconfig.json                # Strict TypeScript config
└── vercel.json                  # Vercel function config (api/*.js maxDuration: 10s)
```

---

## Environment Variables

Create a root `.env` (never commit real secrets). See [`.env.example`](./.env.example).

### Mobile / Web App (`.env`)
```dotenv
EXPO_PUBLIC_API_BASE_URL=https://avishkarsms1.vercel.app
EXPO_PUBLIC_NETGUARD_API_KEY=<your-client-api-key>
```
*(Fallback names `EXPO_PUBLIC_API_BASE`, `EXPO_PUBLIC_API_KEY`, and `EXPO_PUBLIC_CONTROL_API_KEY` are also supported.)*

### Uno Q Monitor (`.env` on Uno Q)
```dotenv
EXPO_PUBLIC_API_BASE_URL=https://avishkarsms1.vercel.app
NETGUARD_STATS_ENDPOINT=https://avishkarsms1.vercel.app/api/wifi-stats
NETGUARD_API_KEY=<your-client-api-key>
NETGUARD_INGEST_API_KEY=<separate-router-ingestion-key>
WIFI_IFACE=wlan0
WIFI_CONNECTION=<your-nmcli-hotspot-profile-name>
DATABASE_PATH=/data/queue.db
```

### Vercel Project Settings (Server-Side Only)
```text
DATABASE_URL=<neon-pooled-postgres-connection-string>
NETGUARD_API_KEY=<your-client-api-key>
NETGUARD_INGEST_API_KEY=<separate-router-ingestion-key>
# Optional Expo push delivery for spike alerts:
EXPO_PUSH_ENDPOINT=https://exp.host/--/api/v2/push/send
EXPO_PUSH_ACCESS_TOKEN=
```

---

## Setup & Deployment Commands

### 1. Initialize Neon Postgres
Run [`src/server/neon-schema.sql`](./src/server/neon-schema.sql) in the **Neon SQL Editor** before deploying, and configure Vercel `DATABASE_URL` with Neon's **pooled** connection string.

### 2. Deploy Vercel API
Deploy via Git push to `main` (if linked in Vercel) or manually with the Vercel CLI:

```bash
pnpm dlx vercel login
pnpm dlx vercel link
pnpm dlx vercel --prod
```

Verify deployed endpoints with an authenticated request (a `401` without `x-api-key` only proves the route exists, not database health):

```bash
curl -sS -H "x-api-key: <NETGUARD_API_KEY>" https://avishkarsms1.vercel.app/api/control
curl -sS -H "x-api-key: <NETGUARD_API_KEY>" https://avishkarsms1.vercel.app/api/devices
curl -sS -H "x-api-key: <NETGUARD_API_KEY>" https://avishkarsms1.vercel.app/api/usage
```

### 3. Run Monitor Container on Uno Q
Requires Docker Engine, the Docker Compose plugin, NetworkManager (`nmcli`), and a Wi-Fi adapter supporting monitor mode.

```bash
git clone https://github.com/ydv129/Avishkar.git ~/Avishkar
cd ~/Avishkar
# Create .env with your keys and WIFI_CONNECTION profile name
docker compose up -d --build
docker compose logs -f monitor
docker compose ps
```

### 4. Run Mobile / Web App Locally
Requires Node.js (`^22.13.0`, `^24.3.0`, `^26.0.0`, or `>=27.0.0`) and `pnpm`.

```bash
pnpm install --frozen-lockfile
pnpm run start       # Expo Go / Dev Client menu
pnpm run android     # Launch Android
pnpm run ios         # Launch iOS
pnpm run web         # Launch Web UI
```

---

## Validation Commands

Run from the repository root:

```bash
# TypeScript & Expo checks
pnpm run typecheck
pnpm run test:usage
pnpm exec expo install --check
pnpm exec expo export --platform web --output-dir dist

# Python checks & unit tests
python3 -m py_compile monitor/spike_detector.py monitor/sync.py src/features/wifi-monitor/device_tracker.py
python3 -m unittest discover -s monitor -v
python3 -m unittest discover -s src/features/wifi-monitor -v
```

---

## Operational Notes & Limitations

- **Thresholds**: The app warns from **1.5 GiB** daily per device and marks **2 GiB** as reached; the Uno monitor triggers an immediate `spike_alert` when a single MAC transfers **10 MiB** within **5 seconds**.
- **Online status**: `/api/devices` treats devices seen within the last **5 minutes** as online (aligned with the ~3-minute monitor/managed cycle).
- **Control lag**: Switching between `START` and `STOPPED` in Settings updates Neon immediately. From `STOPPED` (shared mode), Uno polls `/api/control` every **10 seconds** and enters monitor mode right away. From active monitor capture (`START`), Uno checks after finishing its active cycle.
- **Graphs & Reports**: `/api/usage` returns cumulative (`bytes_total`), daily (`daily_bytes`), download (`received_bytes`), and upload (`transmitted_bytes`) totals per MAC plus `updated_at`; the app records consecutive observed counter snapshots locally to plot interval speeds and per-device report history.
- **Local notifications**: Native background sampling (15-minute OS minimum) and local notifications require a native Android/iOS build and are skipped on Web.
