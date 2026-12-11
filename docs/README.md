# NetGuard Documentation

Welcome to the technical documentation for **NetGuard** (`Avishkar`), a defensive Wi-Fi and LAN traffic monitoring system designed to monitor your own wireless network and connected clients.

NetGuard combines:
1. **Uno Q Edge Monitor** ([`monitor/`](../monitor/), [`src/features/wifi-monitor/device_tracker.py`](../src/features/wifi-monitor/device_tracker.py)) — A `linux/arm64` Docker container using Scapy 802.11 packet sniffing in monitor mode, `nmcli`/`iw` mode switching, ARP/ping subnet discovery in managed mode, and a persistent SQLite queue.
2. **Vercel Serverless API & Neon Postgres** ([`api/`](../api/), [`src/server/`](../src/server/)) — Stateless ESM endpoints for telemetry ingestion, remote monitor control, device inventory, usage summaries, and optional Expo push notifications backed by `@neondatabase/serverless`.
3. **Expo Router App** ([`app/`](../app/), [`src/components/`](../src/components/), [`src/features/wifi-monitor/`](../src/features/wifi-monitor/)) — A cross-platform Android, iOS, and Web client with live device telemetry, per-device details, reports, local cap alerts, and remote `START` / `STOPPED` monitor control.

---

## Documentation Index

| Document | Scope | Key Modules Covered |
| :--- | :--- | :--- |
| [Architecture & Data Flows](./ARCHITECTURE.md) | End-to-end topology, monitor/managed lifecycle, remote control handshake, security boundaries | `monitor/`, `api/`, `src/server/`, `app/` |
| [Uno Q Edge Monitor](./UNO-MONITOR.md) | Packet capture, 802.11 direction logic, spike detection, ARP/ping discovery, SQLite queue, Docker setup | `monitor/*.py`, `device_tracker.py`, `Dockerfile`, `docker-compose.yml` |
| [Backend API & Database](./BACKEND-API.md) | Neon SQL schema, atomic CTE ingestion, HTTP endpoint contracts, push notification pipeline | `api/*.js`, `src/server/neon.js`, `neon-schema.sql`, `push.js` |
| [Frontend App & Alerts](./APP-FRONTEND.md) | Expo Router screens, wireframes, device identity/merging, local caps, permissions, preferences | `app/*.tsx`, `src/components/*`, `usageAlerts.ts`, `usageMetrics.ts` |
| [Deployment & Testing](./DEPLOYMENT-AND-TESTING.md) | Environment setup, Neon/Vercel/Uno/Expo runbooks, validation suite, troubleshooting guide | `.env.example`, `vercel.json`, `package.json`, `monitor/test_*.py` |

---

## Core Design Principles

- **Measured Telemetry Only**: NetGuard never synthesizes mock devices, estimated megabytes, or fake graph series. When data is unavailable (for example, historical time-series `samples` arrays on `/api/usage`), screens display explicit waiting/empty states.
- **Strict Read/Ingest Key Separation**: Client read/control routes (`/api/devices`, `/api/usage`, `/api/control`) require `NETGUARD_API_KEY`, whereas telemetry ingestion (`/api/wifi-stats`) requires a separate `NETGUARD_INGEST_API_KEY`.
- **Single-Responsibility Edge Footprint**: The Uno Q container runs with a `512 MiB` memory limit (`mem_limit: 512m` in [`docker-compose.yml`](../docker-compose.yml)), `python:3.12-slim`, and no Node/TypeScript runtime on the edge device.
- **Resilient Offline Queueing**: Monitor-mode packet batches, spike alerts, and managed-mode device inventories are written to SQLite (`/data/queue.db`) before attempting HTTPS delivery, ensuring connectivity drops during `wlan0` monitor transitions never lose captured records.
