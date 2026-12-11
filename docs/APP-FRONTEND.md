# Frontend App & Alerts Architecture (`app/`, `src/components/`, `src/features/wifi-monitor/`)

The NetGuard client is built with **Expo SDK 58** (`~58.1.0`), **React 19** (`19.3.0`), **React Native 0.88**, and **Expo Router** (`~58.0.33`) targeting Android, iOS, and Web from a single strict TypeScript codebase.

---

## Routes & Navigation Layout

[`app/_layout.tsx`](../app/_layout.tsx) wraps the root stack in `SafeAreaProvider` + `SafeAreaView`, starts local usage monitoring (`startUsageMonitor()` on mount), and renders a persistent 5-tab `BottomNavigation` bar:

| Tab / Route | File | Role |
| :--- | :--- | :--- |
| **Home** (`/` or `/?view=home`) | [`app/index.tsx`](../app/index.tsx) | Live network status, total WAN usage, live graph preview, prioritized devices preview, Neon + local alerts |
| **Devices** (`/?view=devices`) | [`app/index.tsx`](../app/index.tsx) | Full sorted device inventory with MAC vendor hints, copyable MAC pill, and `Normal` / `Usage is high` / `2 GB alert` status |
| **Graph** (`/graph`) | [`app/graph.tsx`](../app/graph.tsx) | Aggregate WAN total, live KB/s rate, 7-point line graph preview, recent 20 samples, and discovered devices |
| **Reports** (`/reports` or `/reports?deviceId=...`) | [`app/reports.tsx`](../app/reports.tsx) | In-memory snapshot reports (`localReports`, capped at `20`) showing combined and per-device WAN totals and sample lists |
| **Settings** (`/settings`) | [`app/settings.tsx`](../app/settings.tsx) | Remote `MonitorControl`, auto-refresh selector (`5s`/`10s`/`30s`/`60s`/`180s`), local MAC rename editor, `About` + `/status` link, `/alerts` link, and interactive permissions review |
| **Device Detail** (`/device/[id]`) | [`app/device/[id].tsx`](../app/device/[id].tsx) | Identity card (IP, copyable MAC, hostname, vendor hint, monitor status), custom MAC rename form, and speed history |
| **System Status** (`/status`) | [`app/status.tsx`](../app/status.tsx) | Live device count, per-device list, combined WAN total, and `Connected - UNO-NetGuard` / `Disconnected` readout |
| **Usage Alerts** (`/alerts`) | [`app/alerts.tsx`](../app/alerts.tsx) | Router device threshold badges plus local `wlan0` hourly/daily/weekly GB cap configuration, 2x anomaly toggle, and background monitor diagnostics |

---

## Screen Wireframe Map

```text
+-----------------------------------------------------------------------+
|  [Logo] NetGuard                         [● Connected - UNO-NetGuard] |
+-----------------------------------------------------------------------+
|                                                                       |
|   / (Home)                               /?view=devices               |
|   +---------------------------------+    +-------------------------+  |
|   | Combined WAN Total · Live Speed |    | Sorted Device Cards     |  |
|   +---------------------------------+    |  • Icon + Name + Online |  |
|   | Network Speed Graph Preview     |    |  • IP · Vendor          |  |
|   +---------------------------------+    |  • [MAC ❐] [Usage Tag]  |  |
|   | Discovered Devices Preview      |    |  • Today / Total  ->    |  |
|   +---------------------------------+    +-------------------------+  |
|   | Alerts (Neon + Local Usage)     |                                 |
|   +---------------------------------+    /device/[id]                 |
|                                          • Identity + Copyable MAC    |
|   /settings                              • Save / Reset Local Name    |
|   • MonitorControl (START/STOP/WAIT)     • Sample History             |
|   • Auto Refresh (5/10/30/60/180s)                                    |
|   • Device Names (MAC-keyed editor)      /alerts                      |
|   • About & System Status -> /status     • Per-device router caps     |
|   • Usage Alerts -> /alerts              • Hourly / Daily / Weekly GB |
|   • Permissions (Notifications/API)      • 2x Anomaly + Alert Feed    |
+-----------------------------------------------------------------------+
|  [Devices]      [Graph]       (( Home ))      [Reports]    [Settings] |
+-----------------------------------------------------------------------+
```

---

## Shared Client Modules (`src/components/`)

### [`apiConfig.ts`](../src/components/apiConfig.ts)
Resolves `{ base, key, controlKey }` in strict precedence order:
1. `globalThis.__NETGUARD_CONFIG__` (`apiBaseUrl`, `apiKey`, `controlKey`) — useful for runtime overrides/testing.
2. Public Expo environment variables:
   - `base`: `EXPO_PUBLIC_API_BASE_URL` -> `EXPO_PUBLIC_API_BASE` (trailing slash stripped).
   - `key`: `EXPO_PUBLIC_NETGUARD_API_KEY` -> `EXPO_PUBLIC_API_KEY`.
   - `controlKey`: `EXPO_PUBLIC_CONTROL_API_KEY` -> fallback to `key`.

### [`preferences.ts`](../src/components/preferences.ts) & [`useAutoRefresh.ts`](../src/components/useAutoRefresh.ts)
- `REFRESH_INTERVALS`: `[5, 10, 30, 60, 180]` seconds stored under `AsyncStorage` key `netguard.refresh.interval.v1` (defaults to `180` seconds).
- `useAutoRefresh()` reloads the saved interval via `useFocusEffect` whenever a screen gains focus and increments `refreshKey` on that cadence.
- Custom device names are stored under `netguard.device.names.v1` keyed by lowercase MAC via `normalizeDeviceNameKey(mac)`.

### [`monitor-control.tsx`](../src/components/monitor-control.tsx)
Implements a 6-phase remote control state machine against `/api/control`:
- Phases: `"CHECKING" | "RUNNING" | "STOPPING" | "WAITING" | "STOPPED" | "STARTING"`.
- Polls `GET /api/control` every `10_000ms` whenever in a transitional phase (`CHECKING`, `STOPPING`, `WAITING`, `STARTING`).
- Clicking **STOP MONITORING** sends `POST /api/control` with `{ status: "STOPPED" }`, counts down `30s` in `STOPPING`, transitions to `WAITING`, and promotes to `STOPPED` ("Monitoring stopped. You can connect over SSH.") only once `observedStatus === "STOPPED"`.
- Surfaces specific feedback on `401` ("The API key is incorrect. Check your app configuration.") vs. network unreachable errors, and suppresses transient `STOPPING`/`WAITING` poll errors so the countdown stays readable.

### [`permissionService.ts`](../src/components/permissionService.ts)
- **`notifications`**:
  - On Web: inspects `Notification.permission` and calls `Notification.requestPermission()` without importing native-only notification listeners.
  - On Native: dynamically imports `expo-notifications`, calls `getPermissionsAsync()` / `requestPermissionsAsync()`, and opens OS settings via `Linking.openSettings()` if `canAskAgain === false`.
- **`network`**:
  - Checks `navigator.onLine` on Web, then sends an authenticated `GET <base>/api/devices` (with a `5s` `AbortController`) and reports exact connection / HTTP error details.

### [`design.tsx`](../src/components/design.tsx) & [`telemetryHistory.ts`](../src/components/telemetryHistory.ts)
- [`design.tsx`](../src/components/design.tsx) provides shared dark-theme tokens (`#070D1F` background, `#101A33` cards, `#1A56DB` primary blue, `#F5B301` gold accent), `AppHeader` (using `useRouter()` back navigation), `ActionChevron` (aligned `chevron-right` trailing pills for action rows/buttons), `LoadingSkeleton` (`useNativeDriver: Platform.OS !== "web"`), and `NetworkLineGraph`.
- [`telemetryHistory.ts`](../src/components/telemetryHistory.ts) (`recordAndEnrichTelemetry()`) caches genuine observed `/api/usage` counter readings per MAC in `AsyncStorage` (`netguard.telemetry.samples.v1`, max 20 samples/device) and computes interval KB/s rates strictly from measured counter deltas so Home, Graph, Reports, and Device Detail screens share live sample history without fabricating data.
- All navigation buttons use `router.push(...)` directly on `Pressable` components, and screens surface calm syncing/waiting indicators rather than displaying raw backend HTTP error messages to users.

---

## Device Parsing, Identity & Usage Thresholds ([`app/index.tsx`](../app/index.tsx))

### Device Merging & Sorting (`mergeDeviceLists` & `mergeLiveDeviceLists`)
- `parseDevices()` merges `/api/devices` (discovery reachability + timestamps) and `/api/usage` (byte counters + daily counters) keyed by normalized MAC address (falling back to IP if MAC is absent).
- `mergeLiveDeviceLists()` sorts devices deterministically:
  1. Reachability rank: online (`reachable === true`) -> offline (`false`) -> unavailable (`null`).
  2. Highest `dailyBytes` descending.
  3. Most recent `lastSeen` timestamp descending.

### OUI Vendor Hints (`getDeviceIdentity`)
- `14:b5:cd:*` -> `Uno Gateway Monitor` (`Espressif / Arduino`, category `"uno"`)
- `56:bb:b5:*` -> `Laptop Hotspot` (`Local Hotspot`, category `"gateway"`)
- `0c:f3:46:*` -> `Phone` (`Xiaomi`, category `"phone"`)
- Any other valid MAC -> `OUI XX:XX:XX` (`Unknown Client`)

### Per-Device Daily Threshold Badges (`getDeviceUsageStatus`)
- `< 1.5 GiB`: `Normal` (green)
- `>= 1.5 GiB` (`1.5 * 1024^3`): `Usage is high` (orange)
- `>= 2 GiB` (`2 * 1024^3`) or `device.warn === true`: `2 GB alert` (red)

---

## Local Usage Alerts & Background Task (`usageMetrics.ts` & `usageAlerts.ts`)

1. **Counter Delta Safety (`counterDelta` in [`usageMetrics.ts`](../src/features/wifi-monitor/usageMetrics.ts))**:
   - Computes `current >= previous ? current - previous : 0` on total `wlan0` interface counters (`received_bytes + transmitted_bytes`) so counter resets never create negative or fabricated usage.
2. **Local Time Windows (`calculateUsageTotals`)**:
   - Sums retained samples across local hour, local day, Monday-start local week, and previous local day.
3. **Cap & Anomaly Rules (`evaluateUsageAlerts`)**:
   - Hourly, daily, and weekly byte caps (configured in decimal `GB` in `app/alerts.tsx` where `BYTES_PER_GB = 1_000_000_000`).
   - Unusual increase anomaly: fires once per day when `previousDayBytes > 0` and `dailyBytes >= previousDayBytes * anomalyMultiplier` (default `2x`).
   - Deduplicates alerts per period using `period:<ISO start>`.
4. **Persistence & Retention ([`usageAlerts.ts`](../src/features/wifi-monitor/usageAlerts.ts))**:
   - Keys in `AsyncStorage`: `netguard.usage.settings.v1`, `netguard.usage.samples.v1`, `netguard.usage.counters.v1`, `netguard.usage.alerts.v1`, `netguard.usage.monitor-error.v1`.
   - Samples retain `8` days (`HISTORY_RETENTION_MS`) capped at `11,000` samples; alert history retains the newest `50` records.
5. **Platform Differences**:
   - On Android/iOS (`Platform.OS !== "web"`), `startUsageMonitor()` registers foreground interval (`60_000ms`), `AppState` wake sampling, notification channel `netguard-usage-alerts`, and `expo-background-task` / `expo-task-manager` task `netguard-uno-usage-monitor` (`minimumInterval: 15` minutes).
   - On Web, `expo-notifications` listeners and `expo-background-task` registration are skipped cleanly without warnings.
