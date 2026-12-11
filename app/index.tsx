import { useCallback, useEffect, useState } from "react";
import { Alert, Pressable, ScrollView, StatusBar, StyleSheet, Text, type StyleProp, type TextStyle, type ViewStyle, View } from "react-native";
import * as Clipboard from "expo-clipboard";
import { Stack, useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import { SafeAreaView } from "react-native-safe-area-context";
import { apiConfig } from "../src/components/apiConfig";
import { ActionChevron, AppHeader, AppIcon, COLORS, LoadingSkeleton, NetworkLineGraph, type MaterialIconName } from "../src/components/design";
import { recordAndEnrichTelemetry } from "../src/components/telemetryHistory";
import { getUsageMonitorState } from "../src/features/wifi-monitor/usageAlerts";
import { normalizeDeviceNameKey, readDeviceNames } from "../src/components/preferences";
import { useAutoRefresh } from "../src/components/useAutoRefresh";

export { apiConfig };

type DashboardAlert = {
  id: string;
  title: string;
  body: string;
  at: number;
};

export type DeviceInfo = {
  id: string;
  ipAddress: string;
  macAddress: string;
  reachable: boolean | null;
  hostname: string;
  bytesTotal: number | null;
  dailyBytes: number | null;
  receivedBytes: number | null;
  transmittedBytes: number | null;
  liveKbps: number | null;
  warn: boolean;
  firstSeen: string | null;
  lastSeen: string | null;
  updatedAt: string | null;
  samples: ReadonlyArray<DeviceSample>;
  identity: DeviceIdentity;
};

export type DeviceSample = {
  at: number;
  bytesTotal: number;
  dailyBytes: number;
  liveKbps: number;
};

export type NetworkSample = {
  at: number;
  bytesTotal: number;
  liveKbps: number;
};

export const getDeviceUsageStatus = (
  device: Pick<DeviceInfo, "dailyBytes" | "warn">,
): { label: string; color: string } => {
  if (device.warn || (device.dailyBytes !== null && device.dailyBytes >= 2 * 1024 ** 3)) {
    return { label: "2 GB alert", color: COLORS.red };
  }
  if (device.dailyBytes !== null && device.dailyBytes >= 1.5 * 1024 ** 3) {
    return { label: "Usage is high", color: COLORS.orange };
  }
  if (device.dailyBytes === null) return { label: "Usage unavailable", color: COLORS.secondary };
  return { label: "Normal", color: COLORS.green };
};

export type DeviceCategory = "uno" | "gateway" | "phone" | "unknown";
export type DeviceType =
  | "Uno Gateway Monitor"
  | "Gateway / Hotspot Monitor"
  | "Phone"
  | "Unknown Client";

export type DeviceIdentity = {
  name: string;
  type: DeviceType;
  iconLetter: string;
  source: string;
  vendorHint: string;
  category: DeviceCategory;
};

type DashboardData = {
  loading: boolean;
  error: string | null;
  devices: ReadonlyArray<DeviceInfo>;
  source: string | null;
  connected: boolean;
  monitorStatus: MonitorStatus;
};

export type MonitorStatus = "started" | "stopped" | "unknown";

type RecordValue = Record<string, unknown>;

const asRecord = (value: unknown): RecordValue | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as RecordValue
    : null;

const stringField = (record: RecordValue, ...keys: string[]): string => {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
};

const numberField = (record: RecordValue, ...keys: string[]): number | null => {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
  }
  return null;
};

const entriesFrom = (payload: unknown, key: string): ReadonlyArray<unknown> => {
  const record = asRecord(payload);
  const value = record?.[key] ?? record?.data ?? payload;
  if (Array.isArray(value)) return value;
  const nested = asRecord(value);
  const entries = nested?.[key] ?? nested?.data;
  return Array.isArray(entries) ? entries : [];
};

export const getDeviceIdentity = (ip: string, mac: string): DeviceIdentity => {
  const normalizedMac = normalizeDeviceNameKey(mac);
  const isValidMac = /^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(normalizedMac);
  const isRandomizedMac = isValidMac && (Number.parseInt(normalizedMac.slice(0, 2), 16) & 0x02) !== 0;
  const vendorHint = normalizedMac.startsWith("14:b5:cd")
    ? "Espressif / Arduino"
    : normalizedMac.startsWith("56:bb:b5")
      ? "Local Hotspot"
      : normalizedMac.startsWith("0c:f3:46")
        ? "Xiaomi"
        : isRandomizedMac
          ? "Randomized MAC"
          : isValidMac
            ? `OUI ${normalizedMac.slice(0, 8).toUpperCase()}`
            : "Unknown Vendor";
  const category: DeviceCategory = vendorHint === "Espressif / Arduino"
    ? "uno"
    : vendorHint === "Local Hotspot"
      ? "gateway"
      : vendorHint === "Xiaomi" || isRandomizedMac
        ? "phone"
        : "unknown";
  const name = category === "uno"
    ? "Uno Gateway Monitor"
    : category === "gateway"
      ? "Laptop Hotspot"
      : vendorHint === "Xiaomi"
        ? "Phone"
        : isRandomizedMac
          ? "Private Wi-Fi Device"
          : vendorHint;
  const type: DeviceType = category === "uno"
    ? "Uno Gateway Monitor"
    : category === "gateway"
      ? "Gateway / Hotspot Monitor"
      : category === "phone"
        ? "Phone"
        : "Unknown Client";
  return {
    name,
    type,
    iconLetter: name.charAt(0) || "?",
    source: ip ? `Main Network - ${ip}` : "Main Network",
    vendorHint,
    category,
  };
};

export const deviceCategoryColor = (category: DeviceCategory): { background: string; border: string; text: string } => {
  switch (category) {
    case "uno":
      return { background: "rgba(59,130,246,0.18)", border: "rgba(96,165,250,0.42)", text: "#93C5FD" };
    case "gateway":
      return { background: "rgba(249,115,22,0.16)", border: "rgba(251,146,60,0.4)", text: "#FDBA74" };
    case "phone":
      return { background: "rgba(34,197,94,0.16)", border: "rgba(74,222,128,0.4)", text: "#86EFAC" };
    case "unknown":
      return { background: "rgba(148,163,184,0.13)", border: "rgba(148,163,184,0.3)", text: "#CBD5E1" };
  }
};

export const parseDevices = (payload: unknown): ReadonlyArray<DeviceInfo> =>
  entriesFrom(payload, "devices").flatMap((value): ReadonlyArray<DeviceInfo> => {
    const record = asRecord(value);
    if (!record) return [];
    const ipAddress = stringField(record, "ip_address", "ip", "address");
    const macAddress = stringField(record, "mac_address", "mac");
    if (!ipAddress && !macAddress) return [];
    const hostname = stringField(record, "hostname", "device_name");
    const baseIdentity = getDeviceIdentity(ipAddress, macAddress);
    const rawSamples = Array.isArray(record.samples) ? record.samples : [];
    const samples = rawSamples.flatMap((sample): ReadonlyArray<DeviceSample> => {
      const sampleRecord = asRecord(sample);
      if (!sampleRecord) return [];
      const at = typeof sampleRecord.at === "string" ? Date.parse(sampleRecord.at) : sampleRecord.at;
      const bytesTotal = numberField(sampleRecord, "bytes_total", "bytesTotal");
      const dailyBytes = numberField(sampleRecord, "daily_bytes", "dailyBytes") ?? 0;
      const liveKbps = sampleRecord.live_kbps ?? sampleRecord.liveKbps;
      if (
        typeof at !== "number" || !Number.isFinite(at)
        || bytesTotal === null
        || typeof liveKbps !== "number" || !Number.isFinite(liveKbps) || liveKbps < 0
      ) return [];
      return [{ at, bytesTotal, dailyBytes, liveKbps }];
    }).sort((left, right) => left.at - right.at);
    const liveKbps = record.live_kbps ?? record.liveKbps;
    const dailyBytes = numberField(record, "daily_bytes", "dailyBytes");
    return [{
      id: macAddress || ipAddress,
      ipAddress,
      macAddress: macAddress.toLowerCase(),
      reachable: typeof record.online === "boolean"
        ? record.online
        : typeof record.reachable === "boolean" ? record.reachable : null,
      hostname,
      bytesTotal: numberField(record, "bytes_total", "bytesTotal", "bytes"),
      dailyBytes,
      receivedBytes: numberField(record, "received_bytes", "receivedBytes"),
      transmittedBytes: numberField(record, "transmitted_bytes", "transmittedBytes"),
      liveKbps: typeof liveKbps === "number" && Number.isFinite(liveKbps) && liveKbps >= 0
        ? liveKbps
        : null,
      warn: typeof record.warn === "boolean"
        ? record.warn
        : (dailyBytes !== null && dailyBytes >= 2 * 1024 ** 3),
      firstSeen: stringField(record, "first_seen", "firstSeen") || null,
      lastSeen: stringField(record, "last_seen", "lastSeen") || null,
      updatedAt: stringField(record, "updated_at", "updatedAt") || null,
      samples,
      identity: baseIdentity,
    }];
  });

export const mergeDeviceLists = (
  ...lists: ReadonlyArray<ReadonlyArray<DeviceInfo>>
): ReadonlyArray<DeviceInfo> => {
  const devices = new Map<string, DeviceInfo>();
  for (const list of lists) {
    for (const device of list) {
      const key = normalizeDeviceNameKey(device.macAddress) || device.ipAddress;
      if (!key) continue;
      const previous = devices.get(key);
      devices.set(key, previous ? {
        ...previous,
        ...device,
        ipAddress: device.ipAddress || previous.ipAddress,
        reachable: previous.reachable === false ? false : (device.reachable ?? previous.reachable),
        hostname: device.hostname || previous.hostname,
        bytesTotal: device.bytesTotal ?? previous.bytesTotal,
        dailyBytes: device.dailyBytes ?? previous.dailyBytes,
        receivedBytes: device.receivedBytes ?? previous.receivedBytes,
        transmittedBytes: device.transmittedBytes ?? previous.transmittedBytes,
        liveKbps: device.liveKbps ?? previous.liveKbps,
        firstSeen: device.firstSeen ?? previous.firstSeen,
        lastSeen: device.lastSeen ?? previous.lastSeen,
        updatedAt: device.updatedAt ?? previous.updatedAt,
        samples: device.samples.length ? device.samples : previous.samples,
      } : device);
    }
  }
  return [...devices.values()];
};

export const mergeLiveDeviceLists = (
  discoveredPayload: unknown,
  usagePayload: unknown,
): ReadonlyArray<DeviceInfo> => {
  const merged = mergeDeviceLists(
    parseDevices(discoveredPayload),
    parseDevices(usagePayload),
  );
  return [...merged].sort((left, right) => {
    const leftRank = left.reachable === true ? 0 : left.reachable === false ? 1 : 2;
    const rightRank = right.reachable === true ? 0 : right.reachable === false ? 1 : 2;
    if (leftRank !== rightRank) return leftRank - rightRank;
    const byteDiff = (right.dailyBytes ?? -1) - (left.dailyBytes ?? -1);
    if (byteDiff !== 0) return byteDiff;
    const rightSeen = right.lastSeen ? Date.parse(right.lastSeen) : 0;
    const leftSeen = left.lastSeen ? Date.parse(left.lastSeen) : 0;
    return rightSeen - leftSeen;
  });
};

export const aggregateDeviceSamples = (
  devices: ReadonlyArray<DeviceInfo>,
): ReadonlyArray<NetworkSample> => {
  const aggregate = new Map<number, NetworkSample>();
  for (const device of devices) {
    for (const sample of device.samples) {
      const current = aggregate.get(sample.at) ?? {
        at: sample.at,
        bytesTotal: 0,
        liveKbps: 0,
      };
      aggregate.set(sample.at, {
        at: sample.at,
        bytesTotal: current.bytesTotal + sample.bytesTotal,
        liveKbps: current.liveKbps + sample.liveKbps,
      });
    }
  }
  return [...aggregate.values()].sort((left, right) => left.at - right.at);
};

const parseBackendAlerts = (payload: unknown): ReadonlyArray<DashboardAlert> =>
  entriesFrom(payload, "alerts").flatMap((value): ReadonlyArray<DashboardAlert> => {
    const record = asRecord(value);
    if (!record) return [];
    const id = stringField(record, "id");
    const eventType = stringField(record, "event_type");
    const name = stringField(record, "name", "mac");
    const bytes = numberField(record, "bytes");
    const atRaw = stringField(record, "at");
    const at = atRaw ? Date.parse(atRaw) : Number.NaN;
    if (!id || !Number.isFinite(at)) return [];
    const title = eventType === "spike_alert"
      ? "Wi-Fi usage spike"
      : eventType === "usage_limit"
        ? "2 GB daily limit reached"
        : "Network alert";
    const body = `${name || "Device"}${bytes === null ? "" : ` · ${formatBytes(bytes)}`}`;
    return [{ id, title, body, at }];
  });

export function DeviceRow({
  device,
  divider: _divider = false,
  name,
  monitorStatus = "unknown",
}: {
  device: DeviceInfo;
  divider?: boolean;
  name?: string;
  monitorStatus?: MonitorStatus;
}) {
  const router = useRouter();
  const color = deviceCategoryColor(device.identity.category);
  const usageStatus = getDeviceUsageStatus(device);
  const stopped = monitorStatus === "stopped";
  const hostname = device.hostname.trim();
  const hasDistinctHostname = Boolean(
    hostname && hostname.toLowerCase() !== device.macAddress.trim().toLowerCase(),
  );
  const statusTone = device.reachable === true
    ? {
        label: stopped ? "Shared · Online" : "Online",
        dot: COLORS.green,
        text: "#6EE7B7",
        bg: "rgba(34,197,94,0.12)",
        border: "rgba(34,197,94,0.3)",
      }
    : device.reachable === false
      ? { label: "Offline", dot: COLORS.red, text: "#FCA5A5", bg: "rgba(239,68,68,0.12)", border: "rgba(239,68,68,0.3)" }
      : stopped
        ? { label: "Shared mode", dot: COLORS.orange, text: COLORS.orange, bg: "rgba(249,115,22,0.12)", border: "rgba(249,115,22,0.3)" }
        : { label: "Seen", dot: COLORS.secondary, text: COLORS.secondary, bg: "rgba(148,163,184,0.12)", border: "rgba(148,163,184,0.25)" };
  const subtitleParts = [
    device.ipAddress || "No IP",
    hasDistinctHostname ? hostname : device.identity.vendorHint,
  ];
  const icon: MaterialIconName = device.identity.category === "uno"
    ? "security"
    : device.identity.category === "gateway"
      ? "router"
      : device.identity.category === "phone"
        ? "smartphone"
        : "devices";
  const targetId = device.macAddress || device.ipAddress;

  return (
    <View style={[styles.deviceRow, { borderLeftColor: color.text }]}>
      <Pressable
        onPress={() => {
          if (targetId) {
            router.push({ pathname: "/device/[id]", params: { id: targetId } });
          }
        }}
        style={({ pressed }) => [
          styles.deviceHeaderPress,
          pressed && targetId ? styles.deviceRowPressed : null,
        ]}
        accessibilityRole={targetId ? "button" : undefined}
        accessibilityLabel={`${getDeviceDisplayName(device, name)}, ${device.identity.type}`}
        disabled={!targetId}
      >
        <View style={[styles.deviceAvatar, { backgroundColor: color.background, borderColor: color.border }]}>
          <AppIcon name={icon} size={20} color={color.text} />
        </View>
        <View style={styles.deviceCopy}>
          <View style={styles.deviceTitleRow}>
            <Text style={styles.deviceName} numberOfLines={1}>{getDeviceDisplayName(device, name)}</Text>
            <View style={[styles.deviceStatusPill, { backgroundColor: statusTone.bg, borderColor: statusTone.border }]}>
              <View style={[styles.deviceStatusDot, { backgroundColor: statusTone.dot }]} />
              <Text style={[styles.deviceStatus, { color: statusTone.text }]}>{statusTone.label}</Text>
            </View>
          </View>
          <Text style={styles.deviceAddress} numberOfLines={1}>{subtitleParts.join(" · ")}</Text>
        </View>
        {targetId ? <ActionChevron color={COLORS.secondary} bg="rgba(148,163,184,0.1)" /> : null}
      </Pressable>

      <View style={styles.deviceFooter}>
        <View style={styles.deviceMetaRow}>
          {device.macAddress ? <CopyableMac macAddress={device.macAddress} label={false} /> : null}
          {device.dailyBytes !== null ? (
            <View style={[styles.usageBadge, { borderColor: usageStatus.color }]}>
              <Text style={[styles.deviceUsageStatus, { color: usageStatus.color }]}>{usageStatus.label}</Text>
            </View>
          ) : null}
        </View>
        <Pressable
          onPress={() => {
            if (targetId) {
              router.push({ pathname: "/device/[id]", params: { id: targetId } });
            }
          }}
          disabled={!targetId}
          style={({ pressed }) => [styles.deviceMetricsBar, pressed && targetId ? styles.deviceRowPressed : null]}
          accessibilityRole={targetId ? "button" : undefined}
          accessibilityLabel={`View traffic details for ${getDeviceDisplayName(device, name)}`}
        >
          {device.bytesTotal !== null && device.bytesTotal > 0 ? (
            <>
              <Text style={styles.deviceMetricText}>
                Today <Text style={styles.deviceMetricStrong}>{device.dailyBytes === null ? "—" : formatBytes(device.dailyBytes)}</Text>
              </Text>
              <Text style={styles.deviceMetricDot}>·</Text>
              <Text style={styles.deviceMetricText}>
                Total <Text style={styles.deviceMetricStrong}>{formatBytes(device.bytesTotal)}</Text>
              </Text>
              {!stopped && device.liveKbps !== null && device.liveKbps > 0 ? (
                <>
                  <Text style={styles.deviceMetricDot}>·</Text>
                  <Text style={styles.deviceMetricText}>{(device.liveKbps / 8).toFixed(1)} KB/s</Text>
                </>
              ) : stopped ? (
                <>
                  <Text style={styles.deviceMetricDot}>·</Text>
                  <Text style={styles.deviceMonitorPaused}>Live paused</Text>
                </>
              ) : null}
            </>
          ) : stopped ? (
            <Text style={styles.deviceMonitorPaused}>Shared mode · Discovery active</Text>
          ) : (
            <Text style={styles.deviceDetailMuted}>Awaiting traffic sample</Text>
          )}
        </Pressable>
      </View>
    </View>
  );
}

export const fetchJson = async (url: string, key: string, signal: AbortSignal): Promise<unknown> => {
  const response = await fetch(url, { headers: { "x-api-key": key }, signal });
  const body: unknown = await response.json();
  if (!response.ok) {
    const message = stringField(asRecord(body) ?? {}, "error");
    throw new Error(message || `Request failed with status ${response.status}`);
  }
  return body;
};

export const getDeviceDisplayName = (device: DeviceInfo, savedName?: string): string => {
  const normalizedSavedName = savedName?.trim();
  if (
    normalizedSavedName
    && normalizedSavedName.toLowerCase() !== device.macAddress.trim().toLowerCase()
  ) {
    return normalizedSavedName;
  }
  return device.identity.name || device.identity.vendorHint;
};

export const isUnoLive = (
  source: string | null,
  devices: ReadonlyArray<Pick<DeviceInfo, "reachable">>,
): boolean => source === "uno-wifi" && devices.some((device) => device.reachable === true);

export const getMonitorStatus = (payload: unknown): MonitorStatus => {
  const record = asRecord(payload);
  if (record?.status === "START") return "started";
  if (record?.status === "STOPPED") return "stopped";
  return "unknown";
};

export const fetchMonitorStatus = async (
  base: string,
  key: string,
  signal: AbortSignal,
): Promise<MonitorStatus> => {
  try {
    return getMonitorStatus(await fetchJson(`${base}/api/control`, key, signal));
  } catch (error) {
    if (!signal.aborted) {
      console.warn("Unable to load monitor status", error);
    }
    return "unknown";
  }
};

export function CopyableMac({
  macAddress,
  label = true,
  textStyle,
  containerStyle,
}: {
  macAddress: string;
  label?: boolean;
  textStyle?: StyleProp<TextStyle>;
  containerStyle?: StyleProp<ViewStyle>;
}) {
  if (!macAddress) return null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Copy MAC address ${macAddress}`}
      onPress={(event) => {
        event.stopPropagation();
        void Clipboard.setStringAsync(macAddress).catch((error: unknown) => {
          console.error("Unable to copy device MAC address", error);
          Alert.alert("Copy failed", "Unable to copy the MAC address.");
        });
      }}
      style={[styles.copyableMac, containerStyle]}
    >
      <Text style={[styles.deviceMac, textStyle]}>{label ? `MAC: ${macAddress}` : macAddress}</Text>
      <AppIcon name="content-copy" size={12} color="#60A5FA" />
    </Pressable>
  );
}

export const formatBytes = (bytes: number | null): string => {
  if (bytes === null) return "—";
  if (bytes < 1024) return `${bytes.toFixed(0)} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
};

export const formatSpeed = (bytesPerSecond: number): string => {
  if (bytesPerSecond >= 1024 ** 2) return `${(bytesPerSecond / 1024 ** 2).toFixed(1)} MB/s`;
  if (bytesPerSecond < 1024) return `${bytesPerSecond.toFixed(0)} B/s`;
  return `${(bytesPerSecond / 1024).toFixed(1)} KB/s`;
};

function Dashboard({
  refreshKey,
  intervalSeconds,
  mode,
}: {
  refreshKey: number;
  intervalSeconds: number;
  mode: "home" | "devices";
}) {
  const router = useRouter();
  const [data, setData] = useState<DashboardData>({
    loading: true,
    error: null,
    devices: [],
    source: null,
    connected: false,
    monitorStatus: "unknown",
  });
  const [lastUpdated, setLastUpdated] = useState<number | null>(null);
  const [focusTick, setFocusTick] = useState(0);
  const [alerts, setAlerts] = useState<ReadonlyArray<DashboardAlert>>([]);
  const [deviceNames, setDeviceNames] = useState<Record<string, string>>({});
  useEffect(() => {
    const controller = new AbortController();
    const load = async (): Promise<void> => {
      const { base, key, controlKey } = apiConfig();
      if (!base || !key) {
        setData({
          loading: false,
          error: "syncing",
          devices: [],
          source: null,
          connected: false,
          monitorStatus: "unknown",
        });
        return;
      }
      setData((current) => ({ ...current, loading: current.devices.length === 0, error: null }));
      try {
        const [devicePayload, usagePayload, monitorStatus] = await Promise.all([
          fetchJson(`${base}/api/devices`, key, controller.signal),
          fetchJson(`${base}/api/usage`, key, controller.signal),
          fetchMonitorStatus(base, controlKey, controller.signal),
        ]);
        if (controller.signal.aborted) return;
        const now = Date.now();
        const devices = await recordAndEnrichTelemetry(
          mergeLiveDeviceLists(devicePayload, usagePayload),
          now,
        );
        if (controller.signal.aborted) return;
        setData((current) => ({
          ...current,
          loading: false,
          error: null,
          devices,
          source: stringField(asRecord(usagePayload) ?? {}, "source") || null,
          connected: true,
          monitorStatus,
        }));
        setLastUpdated(now);
        const backendAlerts = parseBackendAlerts(usagePayload);
        setAlerts(backendAlerts.slice(0, 2));
        void getUsageMonitorState().then((monitor) => {
          if (controller.signal.aborted) return;
          const combined = new Map<string, DashboardAlert>();
          for (const alert of [...backendAlerts, ...monitor.recentAlerts]) {
            combined.set(alert.id, alert);
          }
          setAlerts([...combined.values()].sort((left, right) => right.at - left.at).slice(0, 2));
        }).catch((caught: unknown) => {
          console.error("Unable to load recent usage alerts", caught);
        });
      } catch (error) {
        if (controller.signal.aborted) return;
        console.warn("Dashboard telemetry sync deferred:", error);
        setData((current) => ({
          ...current,
          loading: false,
          error: "syncing",
          connected: false,
        }));
      }
    };
    void load();
    return () => {
      controller.abort();
    };
  }, [refreshKey, focusTick]);

  useFocusEffect(useCallback(() => {
    setFocusTick((tick) => tick + 1);
    let active = true;
    void readDeviceNames()
      .then((names) => { if (active) setDeviceNames(names); })
      .catch((caught: unknown) => console.error("Unable to load saved device names", caught));
    return () => { active = false; };
  }, []));

  const measuredDevices = data.devices.filter((device) => device.bytesTotal !== null);
  const totalBytes = measuredDevices.length
    ? measuredDevices.reduce((total, device) => total + (device.bytesTotal ?? 0), 0)
    : null;
  const liveKbps = measuredDevices.reduce((total, device) => total + (device.liveKbps ?? 0), 0);
  const sampleHistory = aggregateDeviceSamples(data.devices).slice(-7);
  const unoLive = isUnoLive(data.source, data.devices);
  const previewDevices = data.devices.slice(0, 4);

  return (
    <SafeAreaView style={styles.safeArea} edges={["top", "bottom", "left", "right"]}>
      <StatusBar barStyle="light-content" />
      <ScrollView style={styles.screen} contentContainerStyle={styles.page} showsVerticalScrollIndicator={false}>
        <View style={styles.content}>
          <Stack.Screen options={{ headerShown: false }} />
          <AppHeader
            liveStatus={data.error
              ? "Syncing"
              : unoLive
                ? "Connected - UNO-NetGuard"
                : data.connected ? "Waiting for Uno" : "Syncing"}
          />
          {mode === "devices" ? (
            <>
              <Text style={styles.title}>Devices ({data.devices.length})</Text>
              <Text style={styles.sectionCaption}>Discovered devices & per-device WAN usage · tap for details</Text>
              <View style={styles.deviceStack}>
                {data.devices.length > 0 ? data.devices.map((device, index) => (
                  <DeviceRow
                    key={device.id}
                    device={device}
                    divider={index > 0}
                    name={deviceNames[normalizeDeviceNameKey(device.macAddress)]}
                    monitorStatus={data.monitorStatus}
                  />
                )) : (
                  <View style={styles.card}><EmptyDevices loading={data.loading} /></View>
                )}
              </View>
            </>
          ) : (
            <>
              <View style={styles.sectionHeading}>
                <View style={styles.sectionTitleRow}>
                  <AppIcon name="data-usage" size={20} color={COLORS.blue} />
                  <Text style={styles.sectionTitle}>Total Usage</Text>
                </View>
              </View>
              <View style={styles.hero}>
                <Text style={styles.usageValueLarge}>
                  {data.monitorStatus === "stopped"
                    ? totalBytes !== null && totalBytes > 0
                      ? formatBytes(totalBytes)
                      : "Shared Mode"
                    : data.monitorStatus === "started" && (totalBytes === null || totalBytes === 0)
                      ? "Waiting for sample…"
                      : totalBytes === null ? data.loading ? "Loading…" : "Waiting for Uno" : formatBytes(totalBytes)}
                </Text>
                <Text style={styles.heroDetail}>
                  {data.monitorStatus === "stopped"
                    ? "Shared mode active · Live packet capture paused"
                    : "Sum of monitor-reported device WAN totals"}
                </Text>
                <View style={styles.liveSpeedRow}>
                  <Text style={styles.liveSpeedLabel}>Live speed</Text>
                  <Text style={[styles.speedValue, liveKbps === 0 && styles.idleSpeed]}>
                    {data.monitorStatus === "stopped"
                      ? "Paused"
                      : data.monitorStatus === "started"
                        ? `${(liveKbps / 8).toFixed(1)} KB/s`
                        : measuredDevices.length === 0
                          ? "Syncing"
                          : liveKbps === 0 ? "Idle" : `${(liveKbps / 8).toFixed(1)} KB/s`}
                  </Text>
                </View>
                <Text style={styles.autoRefreshLabel}>Auto refresh: {intervalSeconds}s</Text>
                <Text style={styles.lastUpdated}>
                  Last updated: {lastUpdated === null ? "Waiting for data" : new Date(lastUpdated).toLocaleTimeString()}
                </Text>
              </View>

              <Pressable
                onPress={() => router.push("/graph")}
                style={({ pressed }) => [styles.card, styles.graphPreviewCard, pressed && styles.actionPressed]}
                accessibilityRole="button"
              >
                <View style={styles.previewHeading}>
                  <Text style={styles.sectionTitle}>Live Graph Preview</Text>
                  <ActionChevron color={COLORS.secondary} bg="rgba(148,163,184,0.12)" />
                </View>
                {sampleHistory.length > 0 ? (
                  <NetworkLineGraph
                    values={sampleHistory.map((point) => point.liveKbps / 8)}
                    labels={sampleHistory.map((point) => new Date(point.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }))}
                  />
                ) : <Text style={styles.chartUnavailable}>No monitor speed samples available yet.</Text>}
              </Pressable>

              <View style={styles.sectionHeading}>
                <Text style={styles.sectionTitle}>Devices ({data.devices.length})</Text>
                <Pressable onPress={() => router.push("/?view=devices")} accessibilityRole="button">
                  <Text style={styles.viewAll}>
                    {data.devices.length > 4 ? `View all (${data.devices.length})` : "View all"}
                  </Text>
                </Pressable>
              </View>
              <View style={styles.deviceStack}>
                {previewDevices.length > 0 ? previewDevices.map((device, index) => (
                  <DeviceRow
                    key={device.id}
                    device={device}
                    divider={index > 0}
                    name={deviceNames[normalizeDeviceNameKey(device.macAddress)]}
                    monitorStatus={data.monitorStatus}
                  />
                )) : (
                  <View style={styles.card}><EmptyDevices loading={data.loading} /></View>
                )}
              </View>

              <View style={styles.sectionHeading}>
                <Text style={styles.sectionTitle}>Alerts</Text>
                <Pressable onPress={() => router.push("/reports")} accessibilityRole="button">
                  <Text style={styles.viewAll}>View all</Text>
                </Pressable>
              </View>
              <View style={styles.card}>
                {alerts.length > 0 ? alerts.map((alert) => (
                  <View key={alert.id} style={styles.alertRow}>
                    <AppIcon name="notifications-active" size={18} color={COLORS.orange} />
                    <View style={styles.deviceCopy}>
                      <Text style={styles.deviceName}>{alert.title}</Text>
                      <Text style={styles.alertBody} numberOfLines={2}>{alert.body}</Text>
                    </View>
                    <Text style={styles.alertTime}>{new Date(alert.at).toLocaleTimeString()}</Text>
                  </View>
                )) : <Text style={styles.noAlerts}>No recent alerts recorded.</Text>}
              </View>
              {data.devices.some((device) => device.warn) ? (
                <View style={[styles.card, styles.routerWarningCard]}>
                  <Text style={styles.deviceWarningTitle}>Per-device usage limit reached</Text>
                  {data.devices.filter((device) => device.warn).map((device) => (
                    <Text key={device.id} style={styles.deviceWarning}>
                      {device.identity.name} · {device.ipAddress || "IP not reported"} · {formatBytes(device.dailyBytes)}
                    </Text>
                  ))}
                </View>
              ) : null}
            </>
          )}
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

function EmptyDevices({ loading }: { loading: boolean }) {
  return (
    <View style={styles.emptyState}>
      <View style={styles.emptyIcon}><AppIcon name="devices" size={23} color={COLORS.gold} /></View>
      <Text style={styles.emptyTitle}>{loading ? "Scanning device inventory" : "No devices reporting"}</Text>
      {loading ? <LoadingSkeleton lines={2} /> : null}
    </View>
  );
}

export default function Home() {
  const { view } = useLocalSearchParams<{ view?: string }>();
  const { refreshKey, intervalSeconds } = useAutoRefresh();
  return (
    <>
      <Stack.Screen options={{ headerShown: false }} />
      <Dashboard refreshKey={refreshKey} intervalSeconds={intervalSeconds} mode={view === "devices" ? "devices" : "home"} />
    </>
  );
}

const palette = {
  background: COLORS.background,
  surface: COLORS.card,
  border: COLORS.border,
  white: COLORS.white,
  secondary: COLORS.secondary,
  muted: COLORS.secondary,
  indigo: COLORS.blue,
  cyan: COLORS.gold,
  green: COLORS.green,
  red: COLORS.red,
};

const styles = StyleSheet.create({
  safeArea: { flex: 1, backgroundColor: palette.background },
  screen: { flex: 1, backgroundColor: palette.background },
  page: { alignItems: "center", paddingHorizontal: 16, paddingTop: 16, paddingBottom: 38 },
  content: { width: "100%", maxWidth: 820 },
  title: { marginBottom: 7, color: palette.white, fontSize: 22, fontWeight: "800" },
  autoRefreshLabel: { marginTop: 16, color: "#DBEAFE", fontSize: 12, fontWeight: "700" },
  lastUpdated: { marginTop: 5, color: palette.secondary, fontSize: 12 },
  viewAll: { color: "#60A5FA", fontSize: 13, fontWeight: "700" },
  alertRow: { minHeight: 62, flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: palette.border },
  alertBody: { marginTop: 4, color: palette.secondary, fontSize: 12, lineHeight: 16 },
  alertTime: { color: palette.muted, fontSize: 11 },
  noAlerts: { paddingVertical: 12, color: palette.muted, fontSize: 13 },
  hero: {
    overflow: "hidden", padding: 20, borderRadius: 16, backgroundColor: COLORS.darkBlue,
    borderWidth: 1, borderColor: "rgba(26,86,219,0.42)", shadowColor: COLORS.blue,
    shadowOpacity: 0.28, shadowRadius: 22, shadowOffset: { width: 0, height: 10 }, elevation: 7,
  },
  usageValueLarge: { marginTop: 16, color: palette.white, fontSize: 34, fontWeight: "800" },
  liveSpeedRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12, marginTop: 14 },
  liveSpeedLabel: { color: palette.secondary, fontSize: 13, fontWeight: "600" },
  heroDetail: { marginTop: 6, color: palette.secondary, fontSize: 12 },
  sectionHeading: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10, marginTop: 22, marginBottom: 11 },
  previewHeading: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10, marginBottom: 12 },
  graphPreviewCard: { marginTop: 18 },
  sectionTitle: { color: palette.white, fontSize: 16, fontWeight: "700" },
  sectionTitleRow: { flexDirection: "row", alignItems: "center", gap: 7 },
  sectionCaption: { marginTop: 4, color: palette.muted, fontSize: 12 },
  card: { padding: 16, borderRadius: 16, backgroundColor: palette.surface, borderWidth: 1, borderColor: palette.border, shadowColor: "#000", shadowOpacity: 0.14, shadowRadius: 18, shadowOffset: { width: 0, height: 8 }, elevation: 3 },
  deviceStack: { gap: 10 },
  deviceRow: {
    gap: 8, paddingHorizontal: 14, paddingVertical: 13,
    borderRadius: 15, backgroundColor: "#0E1730", borderWidth: 1, borderColor: "rgba(148,163,184,0.16)",
    borderLeftWidth: 3,
  },
  deviceHeaderPress: {
    flexDirection: "row", alignItems: "center", gap: 12, borderRadius: 10,
  },
  deviceFooter: { paddingLeft: 54, gap: 6 },
  deviceRowPressed: { opacity: 0.84, backgroundColor: "#142042" },
  deviceAvatar: { width: 42, height: 42, borderRadius: 13, alignItems: "center", justifyContent: "center", borderWidth: 1 },
  deviceCopy: { flex: 1, minWidth: 0, gap: 4 },
  deviceTitleRow: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 8 },
  deviceName: { flex: 1, color: "#F8FAFC", fontSize: 15, fontWeight: "700" },
  deviceAddress: { color: palette.secondary, fontSize: 12 },
  deviceMetaRow: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8, marginTop: 2 },
  deviceMac: { color: "#CBD5E1", fontSize: 11, fontWeight: "600" },
  copyableMac: {
    flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 8, paddingVertical: 3,
    borderRadius: 8, backgroundColor: "rgba(255,255,255,0.05)", borderWidth: 1, borderColor: "rgba(148,163,184,0.16)",
  },
  usageBadge: { paddingHorizontal: 7, paddingVertical: 2, borderRadius: 99, borderWidth: 1, backgroundColor: "rgba(15,23,42,0.55)" },
  deviceUsageStatus: { fontSize: 10, fontWeight: "800", letterSpacing: 0.2 },
  deviceMetricsBar: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6, marginTop: 2 },
  deviceMetricText: { color: palette.secondary, fontSize: 12 },
  deviceMetricStrong: { color: "#E2E8F0", fontWeight: "700" },
  deviceMetricDot: { color: palette.muted, fontSize: 12 },
  deviceDetailMuted: { color: palette.muted, fontSize: 12, fontStyle: "italic" },
  deviceWarning: { marginTop: 4, color: COLORS.red, fontSize: 12, fontWeight: "800" },
  deviceWarningTitle: { marginBottom: 8, color: COLORS.red, fontSize: 14, fontWeight: "800" },
  routerWarningCard: { borderColor: "rgba(239,68,68,0.42)" },
  deviceStatusPill: {
    flexDirection: "row", alignItems: "center", gap: 5, paddingHorizontal: 8, paddingVertical: 3,
    borderRadius: 99, borderWidth: 1,
  },
  deviceStatusDot: { width: 6, height: 6, borderRadius: 3 },
  deviceStatus: { fontSize: 11, fontWeight: "700" },
  deviceMonitorPaused: { color: COLORS.orange, fontSize: 12, fontWeight: "600" },
  emptyState: { minHeight: 158, alignItems: "center", justifyContent: "center", paddingVertical: 20 },
  emptyIcon: { width: 40, height: 40, borderRadius: 14, alignItems: "center", justifyContent: "center", backgroundColor: "rgba(99,102,241,0.15)" },
  emptyTitle: { marginTop: 11, color: "#E2E8F0", fontSize: 12, fontWeight: "700" },
  speedValue: { color: "#C7D2FE", fontSize: 14, fontWeight: "700" },
  idleSpeed: { color: COLORS.orange },
  actionPressed: { backgroundColor: "#17264A", borderColor: "rgba(26,86,219,0.5)" },
  chartUnavailable: { minHeight: 160, padding: 16, color: palette.secondary, fontSize: 13, textAlign: "center", textAlignVertical: "center" },
});
