# System Architecture & Data Flows

NetGuard separates passive wireless packet capture on the **Uno Q** edge node from cloud storage on **Neon Postgres** and user presentation in the **Expo Router** client. The mobile/web client never talks directly to the Uno Q; all telemetry and remote-control commands flow over HTTPS through **Vercel Serverless Functions**.

---

## Component Topology

```mermaid
flowchart TB
    subgraph Edge["Uno Q Host (linux/arm64, NetworkManager + wlan0)"]
        subgraph Container["Docker Container: monitor (512 MiB limit)"]
            SD["spike_detector.py<br/>State machine & Scapy Dot11 capture"]
            DT["device_tracker.py<br/>Ping sweep + ARP / ip neigh"]
            SQ["sync.py<br/>SQLite WAL/queue (/data/queue.db)"]
            SD -->|"5s routine batches & spike_alert"| SQ
            SD -->|"t=15s managed window"| DT
            DT -->|"device_discovery payload"| SQ
        end
        DBUS["/run/dbus socket"] -.->|"nmcli managed/reconnect"| SD
    end

    subgraph Cloud["Vercel Serverless Functions (api/*.js, ESM, 10s maxDuration)"]
        WS["POST /api/wifi-stats<br/>(NETGUARD_INGEST_API_KEY)"]
        CT["GET / POST /api/control<br/>(NETGUARD_API_KEY)"]
        DV["GET /api/devices<br/>(NETGUARD_API_KEY)"]
        US["GET /api/usage<br/>(NETGUARD_API_KEY)"]
        PS["src/server/push.js<br/>Expo Push API (100-msg batches)"]
    end

    NEON[("Neon Postgres<br/>devices, events, alerts,<br/>control, push_tokens")]

    subgraph Client["Expo Router App (Android / iOS / Web)"]
        UI["app/ Screens<br/>Home, Devices, Graph, Reports, Settings, Alerts, Status"]
        MC["MonitorControl<br/>START / STOPPED state machine"]
        UA["usageAlerts.ts + usageMetrics.ts<br/>AsyncStorage history & local cap checks"]
    end

    SQ -->|"POST JSON (x-api-key)"| WS
    SD -->|"GET / POST control ACK"| CT
    WS -->|"storeWifiStats() CTE"| NEON
    WS -.->|"spike_alert push"| PS
    CT <-->|"read/write control row id=1"| NEON
    DV -->|"5-min online window query"| NEON
    US -->|"devices + alerts + wlan0 sum"| NEON
    MC <-->|"10s poll while transitioning"| CT
    UI <-->|"AutoRefresh 5–180s"| DV
    UI <-->|"AutoRefresh 5–180s"| US
    US -->|"wlan0 deltas"| UA
```

---

## Primary Data Flows

### 1. Edge Capture -> Cloud Ingestion -> Database Aggregation
1. **Monitor Mode Capture (`MONITOR_WINDOW_S = 120s`)**:
   - `spike_detector.py` queries `/api/control`. When status is `START`, it records the active Wi-Fi channel frequency via `iw dev wlan0 link`, unmanages `wlan0` in NetworkManager (`nmcli`), brings the link down, switches `iw dev wlan0 set type monitor` (with one retry after `2s`), restores the link up, and sets the captured frequency.
   - Scapy `sniff(iface=WIFI_IFACE, timeout=1.0, store=False, ...)` inspects 802.11 `Dot11` data frames (`frame.type == 2`).
   - Every `5s` (`MONITOR_BATCH_WRITE_INTERVAL_S`), accumulated per-MAC counters (`bytes`, `received_bytes`, `transmitted_bytes`) are drained via `CaptureState.drain_report()` as a `routine_report` and persisted into SQLite (`/data/queue.db`).
   - If any single MAC transmits/receives `>= 10 MiB` (`10 * 1024 * 1024` bytes) within a sliding `5s` window (`BUCKET_S = 5`), capture stops immediately, queues a final `spike_alert` payload containing `{ event_id, event_type, devices, mac, bytes }`, and restores managed Wi-Fi (`finally` block).
2. **Managed / Shared Wi-Fi Window (`MANAGED_WINDOW_S = 60s`)**:
   - At `t = 5s` (`DISCOVERY_START_S`), `device_tracker.discover_devices()` runs a 32-worker concurrent ping sweep over the local IPv4 route subnet (`/proc/net/route`), reads `ip neigh show` and `/proc/net/arp`, and queues a `device_discovery` payload with `{ mac, ip_address, reachable, bytes: 0 }`.
   - At `t = 10s` (`UPLOAD_CONTROL_START_S`), `sync.flush_pending()` drains `pending_payloads` in FIFO order via HTTPS `POST /api/wifi-stats`. Failed uploads remain queued in SQLite and are retried on future managed windows.
   - When `STOPPED`, Uno stays in managed/shared Wi-Fi mode and polls `/api/control` every `10s` (`STOPPED_CONTROL_POLL_INTERVAL_S`), allowing `START MONITORING` to take effect within ~10 seconds.
3. **Neon Atomic Ingestion (`src/server/neon.js`)**:
   - `storeWifiStats(payload)` runs a single SQL Common Table Expression (CTE) transaction:
     - Inserts `event_id` into `events` with `ON CONFLICT DO NOTHING` to guarantee idempotency across SQLite retries.
     - Upserts `devices` rows (preserving byte totals during `device_discovery`, accumulating `bytes` / `received_bytes` / `transmitted_bytes`, and rolling over `daily_bytes` + `alerted` when `daily_date` changes).
     - Inserts a deduplicated `usage_limit` alert (`'usage-limit:' || mac || ':' || daily_date`) once `daily_bytes >= 2 GiB`.
     - Inserts a `spike_alert` alert (`'spike:' || event_id`) and triggers best-effort Expo push notification via `src/server/push.js`.

---

## Remote Monitor Control Handshake

Stopping the Uno Q edge monitor takes up to one cycle because the Uno drops its Wi-Fi IP connection while `wlan0` is in monitor mode. NetGuard coordinates this transition using two columns on `control (id = 1)`: requested `status` (`START` | `STOPPED`) and Uno-reported `observedStatus` (`START` | `STOPPED` | `NULL`).

```mermaid
sequenceDiagram
    autonumber
    participant User as App User (MonitorControl)
    participant API as POST/GET /api/control
    participant DB as Neon control (id=1)
    participant Uno as Uno Q (spike_detector.py)

    User->>API: POST { status: "STOPPED" }
    API->>DB: status='STOPPED', observedStatus=NULL
    API-->>User: { status: "STOPPED", observedStatus: null }
    Note over User: UI enters STOPPING (30s) -> WAITING,<br/>polling GET /api/control every 10s

    Note over Uno: Finishes current 120s capture<br/>& restores managed Wi-Fi
    Uno->>API: GET /api/control
    API-->>Uno: { status: "STOPPED", observedStatus: null }
    Uno->>API: POST { status: "STOPPED", observedStatus: "STOPPED" }
    API->>DB: observedStatus='STOPPED', observedAt=now()
    API-->>Uno: { status: "STOPPED", observedStatus: "STOPPED" }
    Note over Uno: Stays in managed mode;<br/>allows SSH access

    User->>API: GET /api/control (10s poll)
    API-->>User: { status: "STOPPED", observedStatus: "STOPPED" }
    Note over User: UI transitions to STOPPED<br/>("You can connect over SSH")

    User->>API: POST { status: "START" }
    API->>DB: status='START', observedStatus=NULL
    Note over Uno: Next _managed_window poll sees START,<br/>clears ACK if needed & starts capture
```

---

## Security & Deployment Boundaries

| Boundary | Enforcement Mechanism | Source Files |
| :--- | :--- | :--- |
| **Client vs. Edge Authentication** | Read/control routes validate `NETGUARD_API_KEY` (`x-api-key`); telemetry ingestion validates separate `NETGUARD_INGEST_API_KEY`. | [`api/control.js`](../api/control.js), [`api/devices.js`](../api/devices.js), [`api/usage.js`](../api/usage.js), [`api/wifi-stats.js`](../api/wifi-stats.js) |
| **Strict HTTPS on Edge Requests** | Both `_control_url()` and `sync._post_payload()` parse endpoints with `urlsplit()` and reject non-`https` schemes or embedded credentials. Same check applies to `EXPO_PUSH_ENDPOINT` in `push.js`. | [`monitor/spike_detector.py`](../monitor/spike_detector.py), [`monitor/sync.py`](../monitor/sync.py), [`src/server/push.js`](../src/server/push.js) |
| **Deploy Artifact Isolation** | `.vercelignore` excludes `app/`, `src/features/`, `docs/`, `Dockerfile*`, and `*.py` from Vercel bundles; `.dockerignore` excludes `app/`, `api/`, `docs/`, `node_modules/`, and `.env*` from the Docker build context. | [`.vercelignore`](../.vercelignore), [`.dockerignore`](../.dockerignore) |
| **MAC & Input Validation** | `/api/wifi-stats` enforces strict lowercase `aa:bb:cc:dd:ee:ff` MAC regex, safe-integer byte checks (`received + transmitted === bytes`), IPv4 check via `node:net.isIP`, and max 512 devices per payload. | [`api/wifi-stats.js`](../api/wifi-stats.js) |
| **No Fabricated Data** | All client parsers drop malformed rows rather than substituting placeholder values, and APIs return empty arrays (`devices: []`) when Neon has no records. | [`app/index.tsx`](../app/index.tsx), [`api/devices.js`](../api/devices.js), [`api/usage.js`](../api/usage.js) |
