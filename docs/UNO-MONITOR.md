# Uno Q Edge Monitor (`monitor/` & `device_tracker.py`)

The Uno Q container is the data collection plane of NetGuard. It alternates between **802.11 monitor mode** (for packet-level byte counting and burst spike detection across devices sharing the wireless channel) and **managed mode** (for ARP/ICMP host discovery, control polling, and cloud sync).

---

## Source Modules

- [`monitor/spike_detector.py`](../monitor/spike_detector.py) — Main control loop, `CaptureState` accounting, `nmcli`/`iw` mode transitions, Scapy sniffing, and managed-window scheduling.
- [`monitor/sync.py`](../monitor/sync.py) — Persistent SQLite offline queue (`/data/queue.db`) and HTTPS payload uploader.
- [`src/features/wifi-monitor/device_tracker.py`](../src/features/wifi-monitor/device_tracker.py) — Kernel route inspection, multithreaded ICMP ping sweep, and ARP/neighbor table aggregation.
- [`monitor/Dockerfile`](../monitor/Dockerfile) & [`docker-compose.yml`](../docker-compose.yml) — `linux/arm64` runtime container packaging.

---

## Constants & Timing Schedule

Defined in [`monitor/spike_detector.py`](../monitor/spike_detector.py):

| Constant | Default Value | Purpose |
| :--- | :--- | :--- |
| `BUCKET_S` | `5` seconds | Sliding window length for burst spike detection |
| `SPIKE_LIMIT_BYTES` | `10 * 1024 * 1024` (`10 MiB`) | Threshold per MAC within `BUCKET_S` triggering `spike_alert` |
| `MONITOR_WINDOW_S` | `120` seconds | Maximum continuous monitor-mode sniff window before restoring Wi-Fi |
| `MONITOR_BATCH_WRITE_INTERVAL_S` | `5` seconds | Interval between `CaptureState.drain_report()` writes to SQLite |
| `MANAGED_WINDOW_S` | `60` seconds | Managed Wi-Fi window following a capture cycle |
| `COOLDOWN_S` | `60` seconds | Minimum managed window duration after a `spike_alert` (`max(MANAGED_WINDOW_S, COOLDOWN_S)`) |
| `DISCOVERY_START_S` | `5` seconds | Delay into a managed window before running ARP/ping discovery |
| `UPLOAD_CONTROL_START_S` | `10` seconds | Delay into a managed window before flushing `/data/queue.db` to Vercel |
| `STOPPED_CONTROL_POLL_INTERVAL_S` | `10` seconds | Polling interval in `STOPPED` / recovery mode so `START` takes effect within ~10s |
| `CONTROL_POLL_INTERVAL_S` | `180` seconds | Baseline full cycle interval (`MONITOR_WINDOW_S + MANAGED_WINDOW_S`) |
| `WIFI_CONNECT_ATTEMPTS` | `3` attempts (`5s` delay) | Retries for `nmcli con up <WIFI_CONNECTION>` when restoring managed Wi-Fi |

### Environment Variables Resolved by the Edge Monitor
- `WIFI_IFACE` (default: `"wlan0"`)
- `WIFI_CONNECTION` (from `.env`, optional) — NetworkManager connection profile name to reconnect after monitor mode; when unset, `spike_detector.py` remembers the active Wi-Fi/hotspot profile connected before capture (`nmcli -g GENERAL.CONNECTION device show <iface>`) or falls back to saved `802-11-wireless` profiles
- `DATABASE_PATH` (default: `"/data/queue.db"`)
- `EXPO_PUBLIC_API_BASE_URL` or fallback `EXPO_PUBLIC_API_BASE` — Base HTTPS origin used for `/api/control`
- `NETGUARD_STATS_ENDPOINT` — Ingestion URL (if `EXPO_PUBLIC_API_BASE_URL` is unset, `_control_url()` strips trailing `/api/wifi-stats`)
- `NETGUARD_API_KEY` (fallbacks: `EXPO_PUBLIC_NETGUARD_API_KEY`, `EXPO_PUBLIC_CONTROL_API_KEY`, `EXPO_PUBLIC_API_KEY`) — Client/control key sent to `/api/control`
- `NETGUARD_INGEST_API_KEY` (fallback: `EXPO_PUBLIC_INGEST_API_KEY`) — Ingestion key sent to `/api/wifi-stats`

---

## 802.11 Packet Attribution & Spike Detection

### Frame Filtering (`CaptureState.add` & `_record_packet`)
1. Scapy `sniff(iface=WIFI_IFACE, timeout=1.0, store=False, stop_filter=stop_on_spike)` processes packets in memory (`store=False` keeps RAM minimal).
2. Only 802.11 `Dot11` **data frames** (`frame.type == 2`) are counted; management/control frames are ignored.
3. Direction and client MAC are decoded from the `FCfield` `ToDS` (`0x1`) and `FromDS` (`0x2`) bits:
   - `ToDS=1, FromDS=0` (station -> AP): `mac = frame.addr2`, counted as `transmitted_bytes`.
   - `FromDS=1, ToDS=0` (AP -> station): `mac = frame.addr1`, counted as `received_bytes`.
   - Other combinations (`IBSS` / `WDS`): `mac = frame.addr2`, counted as `transmitted_bytes`.
4. `CaptureState.add()` rejects invalid MAC syntax, non-positive lengths, `00:00:00:00:00:00`, and multicast/broadcast MACs where the least-significant bit of the first octet is set (`mac_octets[0] & 1`).
5. Total packet size `len(packet)` is added to both `devices[mac]` and a per-MAC `deque[(monotonic_ts, octets)]`. Entries older than `now - 5s` are evicted before checking `bucket_totals[mac] >= 10 MiB`.

### Mode Switching Details
- **`enter_monitor_mode()`**:
  1. Checks `iw dev <iface> info` (`_wireless_type()` must be `"managed"` or `"monitor"`).
  2. Reads current operating frequency from `iw dev <iface> link` (`_connected_frequency()`) plus channel width (`HT20`, `HT40+`/`HT40-`, `80MHz`, `160MHz`) and `center1` from `iw dev <iface> info` (`_connected_channel_args()`).
  3. Runs `nmcli device set <iface> managed no` and disconnects the interface if active.
  4. Cycles `ip link set <iface> down` -> `iw dev <iface> set type monitor` -> `ip link set <iface> up`. If the driver stays `managed`, waits `2s` and retries once before aborting capture and calling `leave_monitor_mode()`.
  5. Enables `iw dev <iface> set monitor otherbss` (best-effort) and locks the exact channel width/center frequency (`iw dev <iface> set freq ...`, falling back to base frequency if needed).
- **`_ensure_managed_wifi()`**:
  1. Drops link, restores `type managed`, brings link up, re-enables `nmcli device set <iface> managed yes`.
  2. Executes `nmcli con up <WIFI_CONNECTION>` up to `3` times with `5s` backoff.

---

## Shared-Mode Device Discovery (`device_tracker.py`)

When running in managed mode (`DISCOVERY_START_S = 5s` into `_managed_window`), `_scan_shared_devices()` calls `discover_devices()` to inspect the local network without relying on router admin APIs:

1. **Active Local IP Detection (`_local_ip`)**: Opens an unconnected-data UDP socket to `1.1.1.1:80` and calls `getsockname()[0]` (no external traffic is required). Returns `DiscoveryResult((), "No real device - Run on Uno Q / real WiFi")` if no route exists.
2. **Kernel Route & Subnet Resolution (`_route_info`)**: Parses `/proc/net/route` little-endian hex fields (`Destination`, `Gateway`, `Mask`, `Flags`) to pick the most specific active route (`Flags & 0x3 == 0x1`, longest prefix) containing `local_ip`, plus the default gateway (`0.0.0.0`, `Flags & 0x3 == 0x3`). Falls back to `<local_ip>/24` if no route entry matches.
3. **Concurrent Ping Sweep (`ThreadPoolExecutor`, `PING_WORKERS = 32`)**: Pings host addresses (`ping -n -c 1 -W 1 <ip>`), bounding sweeps on large subnets (`prefixlen < 22`) to the enclosing `/24` around `local_ip`, to populate the kernel ARP cache rapidly.
4. **Neighbor Table Merge (`_read_neighbor_table`)**: Reads `ip neigh show` first (keeping valid IPv4 + `dev` + `lladdr` MAC entries), then fills any missing entries from `/proc/net/arp` (skipping incomplete `0x0` entries).
5. **Gateway & Local Host**: Adds the Uno's own interface MAC from `/sys/class/net/<iface>/address` (`reachable=True`) and adds `gateway_ip` with `reachable=False` only if it was missing from ARP.
6. **Queue Format**: Valid MAC entries are queued into `/data/queue.db` with `event_type: "device_discovery"` and zeroed byte counters (`bytes: 0`, `received_bytes: 0`, `transmitted_bytes: 0`).

---

## SQLite Offline Queue (`monitor/sync.py`)

Table schema inside `DATABASE_PATH` (default `/data/queue.db`):

```sql
CREATE TABLE IF NOT EXISTS pending_payloads (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id TEXT NOT NULL UNIQUE,
    payload TEXT NOT NULL
);
```

- Every SQLite operation uses `contextlib.closing(_open_queue())` so file descriptors never leak.
- `queue_payload()` uses `INSERT OR IGNORE` keyed on `event_id` (UUIDv4 string) so duplicate writes are ignored.
- `flush_pending()` iterates `ORDER BY id LIMIT 1` (oldest-first FIFO):
  - `POST`s compact JSON (`separators=(",", ":")`) with `x-api-key: NETGUARD_INGEST_API_KEY` and a `10s` timeout.
  - Deletes the row only on HTTP `2xx`.
  - On `URLError`, `TimeoutError`, `OSError`, `RuntimeError`, or `ValueError`, stops flushing immediately (`return False`) and preserves remaining payloads for the next window.

---

## Docker Container Configuration

| File | Setting | Purpose |
| :--- | :--- | :--- |
| [`docker-compose.yml`](../docker-compose.yml) | `platform: linux/arm64` | Matches Uno Q ARM64 architecture |
| | `network_mode: host` & `privileged: true` | Required for raw 802.11 packet capture (`PF_PACKET`) and `iw` interface mode control |
| | `mem_limit: 512m` | Caps container RAM to fit the Uno Q host safely |
| | `/run/dbus:/run/dbus` | Gives container `nmcli` access to the host NetworkManager daemon |
| | `./data:/data` | Persists `queue.db` across container restarts/rebuilds |
| | `logging: json-file (10m x 3)` | Prevents container logs from filling Uno Q flash storage |
| [`monitor/Dockerfile`](../monitor/Dockerfile) | Base `python:3.12-slim` | Lightweight Python image with `iw`, `iproute2`, `iputils-ping`, `network-manager`, and `scapy` |
| | `HEALTHCHECK` (every `60s`) | Scans `/proc/[0-9]*/cmdline` in pure Python to confirm `spike_detector.py` is running |
