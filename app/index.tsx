import { useCallback, useEffect, useState } from "react";
import {
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  type StyleProp,
  type TextStyle,
  type ViewStyle,
  View,
  StatusBar,
} from "react-native";
import * as Clipboard from "expo-clipboard";
import { Link, Stack, useFocusEffect, useLocalSearchParams } from "expo-router";
import { SafeAreaView } from "react-native-safe-area-context";
import { AppHeader, AppIcon, COLORS, ErrorCard, LoadingSkeleton, NetworkLineGraph, type MaterialIconName } from "./_components/design";
import { getUsageMonitorState } from "../src/features/wifi-monitor/usageAlerts";
import { normalizeDeviceNameKey } from "./_components/preferences";
import { useAutoRefresh } from "./_components/useAutoRefresh";
import type { UsageMonitorState } from "../src/features/wifi-monitor/usageAlerts";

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
  liveKbps: number | null;
  warn: boolean;
  firstSeen: string | null;
  lastSeen: string | null;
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

export const apiConfig = (): { base: string; key: string } => {
  const runtime = globalThis as typeof globalThis & {
    __NETGUARD_CONFIG__?: { apiBaseUrl?: string; apiKey?: string };
  };
  return {
    base: (runtime.__NETGUARD_CONFIG__?.apiBaseUrl ?? process.env.EXPO_PUBLIC_API_BASE_URL ?? "").replace(/\/$/, ""),
    key: runtime.__NETGUARD_CONFIG__?.apiKey ?? process.env.EXPO_PUBLIC_NETGUARD_API_KEY ?? "",
  };
};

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
  const vendorHint = normalizedMac.startsWith("14:b5:cd")
    ? "Espressif / Arduino"
    : normalizedMac.startsWith("56:bb:b5")
      ? "Local Hotspot"
      : normalizedMac.startsWith("0c:f3:46")
        ? "Xiaomi"
        : /^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(normalizedMac)
          ? `OUI ${normalizedMac.slice(0, 8).toUpperCase()}`
          : "Unknown Vendor";
  const category: DeviceCategory = vendorHint === "Espressif / Arduino"
    ? "uno"
    : vendorHint === "Local Hotspot"
      ? "gateway"
      : vendorHint === "Xiaomi"
        ? "phone"
        : "unknown";
  const name = category === "uno"
    ? "Uno Gateway Monitor"
    : category === "gateway"
      ? "Laptop Hotspot"
      : category === "phone"
        ? "Phone"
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
      liveKbps: typeof liveKbps === "number" && Number.isFinite(liveKbps) && liveKbps >= 0
        ? liveKbps
        : null,
      warn: typeof record.warn === "boolean"
        ? record.warn
        : (dailyBytes !== null && dailyBytes >= 2 * 1024 ** 3),
      firstSeen: stringField(record, "first_seen", "firstSeen") || null,
      lastSeen: stringField(record, "last_seen", "lastSeen") || null,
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
        reachable: device.reachable ?? previous.reachable,
        hostname: device.hostname || previous.hostname,
        bytesTotal: device.bytesTotal ?? previous.bytesTotal,
        dailyBytes: device.dailyBytes ?? previous.dailyBytes,
        liveKbps: device.liveKbps ?? previous.liveKbps,
        firstSeen: device.firstSeen ?? previous.firstSeen,
        lastSeen: device.lastSeen ?? previous.lastSeen,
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
  const onlineDevices = parseDevices(discoveredPayload)
    .filter((device) => device.reachable === true);
  const onlineKeys = new Set(onlineDevices.map((device) =>
    normalizeDeviceNameKey(device.macAddress) || device.ipAddress
  ));
  const currentUsage = parseDevices(usagePayload).filter((device) =>
    onlineKeys.has(normalizeDeviceNameKey(device.macAddress) || device.ipAddress)
  );
  return mergeDeviceLists(onlineDevices, currentUsage);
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
  divider = false,
  name,
  monitorStatus = "unknown",
}: {
  device: DeviceInfo;
  divider?: boolean;
  name?: string;
  monitorStatus?: MonitorStatus;
}) {
  const color = deviceCategoryColor(device.identity.category);
  const usageStatus = getDeviceUsageStatus(device);
  const stopped = monitorStatus === "stopped";
  const hostname = device.hostname.trim();
  const hasDistinctHostname = Boolean(
    hostname && hostname.toLowerCase() !== device.macAddress.trim().toLowerCase(),
  );
  const liveSpeed = monitorStatus === "started"
    ? `${((device.liveKbps ?? 0) / 8).toFixed(1)} KB/s`
    : device.liveKbps === null
      ? "Unavailable"
      : `${(device.liveKbps / 8).toFixed(1)} KB/s`;
  const icon: MaterialIconName = device.identity.category === "uno"
    ? "security"
    : device.identity.category === "gateway"
      ? "router"
      : device.identity.category === "phone"
        ? "smartphone"
        : "device-unknown";
  const row = (
    <Pressable
      style={({ pressed }) => [
        styles.deviceRow,
        divider && styles.rowDivider,
        { backgroundColor: color.background, borderColor: color.border },
        pressed && styles.deviceRowPressed,
      ]}
      accessibilityRole={device.ipAddress || device.macAddress ? "button" : undefined}
      accessibilityLabel={`${device.identity.name}, ${device.identity.type}`}
      disabled={!device.ipAddress && !device.macAddress}
    >
      <View style={[styles.deviceAvatar, { backgroundColor: color.background, borderColor: color.border }]}>
        <AppIcon name={icon} size={22} color={color.text} />
      </View>
      <View style={styles.deviceCopy}>
        <View style={styles.deviceTitleRow}>
          <Text style={styles.deviceName}>{getDeviceDisplayName(device, name)}</Text>
          <View style={[styles.deviceStatusWrap, stopped && styles.deviceMonitorStoppedPill]}>
            {!stopped && device.reachable !== null
              ? <AppIcon name={device.reachable ? "check-circle" : "error"} size={15} color={device.reachable ? COLORS.green : COLORS.red} />
              : null}
            <Text style={[
              styles.deviceStatus,
              device.reachable === true && styles.deviceOnline,
              device.reachable === false && styles.deviceOffline,
              stopped && styles.deviceMonitorStoppedText,
            ]}>
              {stopped
                ? "STOPPED - Monitoring paused"
                : device.reachable === null ? "Status unavailable" : device.reachable ? "Online" : "Offline"}
            </Text>
          </View>
        </View>
        <Text style={styles.deviceAddress}>{device.ipAddress || "IP not reported"}</Text>
        <Text style={styles.deviceDetail}>Vendor: {device.identity.vendorHint}</Text>
        {device.macAddress ? <CopyableMac macAddress={device.macAddress} /> : null}
        {hasDistinctHostname ? <Text style={styles.deviceDetail}>Hostname: {hostname}</Text> : null}
        {stopped ? (
          <>
            <Text style={styles.deviceMonitorPaused}>Live data paused, press START to resume.</Text>
            <Text style={styles.deviceDetail}>Live: Paused</Text>
          </>
        ) : (
          <>
            {device.bytesTotal === null || device.bytesTotal === 0 ? (
              <Text style={styles.deviceDetail}>No traffic yet, waiting for first sample.</Text>
            ) : (
              <Text style={styles.deviceDetail}>
                Total: {formatBytes(device.bytesTotal)} · Today: {device.dailyBytes === null ? "Unavailable" : formatBytes(device.dailyBytes)}
              </Text>
            )}
            <Text style={styles.deviceDetail}>Live: {liveSpeed}</Text>
            {device.dailyBytes !== null
              ? <Text style={[styles.deviceUsageStatus, { color: usageStatus.color }]}>{usageStatus.label}</Text>
              : null}
          </>
        )}
      </View>
      {device.ipAddress || device.macAddress ? <AppIcon name="arrow-forward" size={18} color={COLORS.secondary} /> : null}
    </Pressable>
  );
  if (!device.ipAddress && !device.macAddress) return row;
  return (
    <Link href={{ pathname: "/device/[id]", params: { id: device.macAddress || device.ipAddress } }} asChild>
      {row}
    </Link>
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
      <Text style={styles.copyMacAction}>Copy</Text>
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
  const [data, setData] = useState<DashboardData>({
    loading: true,
    error: null,
    devices: [],
    source: null,
    connected: false,
    monitorStatus: "unknown",
  });
  const [lastUpdated, setLastUpdated] = useState<number | null>(null);
  const [alerts, setAlerts] = useState<ReadonlyArray<DashboardAlert>>([]);
  const [deviceNames, setDeviceNames] = useState<Record<string, string>>({});
  useEffect(() => {
    const controller = new AbortController();
    const load = async (): Promise<void> => {
      const { base, key } = apiConfig();
      if (!base || !key) {
        setData({
          loading: false,
          error: "Mobile API configuration is missing",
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
          fetchMonitorStatus(base, key, controller.signal),
        ]);
        if (controller.signal.aborted) return;
        const now = Date.now();
        const devices = mergeLiveDeviceLists(devicePayload, usagePayload);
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
        if (!controller.signal.aborted) {
          setData((current) => ({
            ...current,
            loading: false,
            error: error instanceof Error ? error.message : "Unable to load network data",
            devices: [],
            source: null,
            connected: false,
            monitorStatus: "unknown",
          }));
        }
      }
    };
    void load();
    return () => {
      controller.abort();
    };
  }, [refreshKey]);

  useFocusEffect(useCallback(() => {
    let active = true;
    void import("./_components/preferences").then(({ readDeviceNames }) => readDeviceNames())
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

  return (
    <SafeAreaView style={styles.safeArea} edges={["top", "bottom", "left", "right"]}>
      <StatusBar barStyle="light-content" />
      <ScrollView style={styles.screen} contentContainerStyle={styles.page} showsVerticalScrollIndicator={false}>
        <View style={styles.content}>
          <Stack.Screen options={{ headerShown: false }} />
          <AppHeader
            liveStatus={data.error
              ? "Disconnected"
              : data.source === "uno-wifi"
                ? "Connected - UNO-NetGuard"
                : data.connected ? "Connected - Main Network" : "SYNCING"}
          />
          {mode === "devices" ? (
            <>
              <Text style={styles.title}>Devices ({data.devices.length})</Text>
              <Text style={styles.sectionCaption}>Monitor-reported devices and per-device WAN usage · tap to open details.</Text>
              <View style={styles.card}>
                {data.devices.length > 0 ? data.devices.map((device, index) => (
                  <DeviceRow
                    key={device.id}
                    device={device}
                    divider={index > 0}
                    name={deviceNames[normalizeDeviceNameKey(device.macAddress)]}
                    monitorStatus={data.monitorStatus}
                  />
                )) : <EmptyDevices loading={data.loading} />}
              </View>
              {data.error ? <ErrorCard title="Live data unavailable" message={data.error} /> : null}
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
                    ? "Monitoring paused"
                    : data.monitorStatus === "started" && (totalBytes === null || totalBytes === 0)
                      ? "No traffic yet, waiting for first sample."
                      : totalBytes === null ? data.loading ? "Loading…" : "No data" : formatBytes(totalBytes)}
                </Text>
                <Text style={styles.heroDetail}>
                  {data.monitorStatus === "stopped"
                    ? "Live data paused, press START to resume."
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
                          ? "Unavailable"
                          : liveKbps === 0 ? "Idle" : `${(liveKbps / 8).toFixed(1)} KB/s`}
                  </Text>
                </View>
                <Text style={styles.autoRefreshLabel}>Auto refresh: {intervalSeconds}s</Text>
                <Text style={styles.lastUpdated}>
                  Last updated: {lastUpdated === null ? "Waiting for data" : new Date(lastUpdated).toLocaleTimeString()}
                </Text>
                {data.error ? <ErrorCard title="Live data unavailable" message={data.error} /> : null}
              </View>

              <Link href="/graph" asChild>
                <Pressable style={({ pressed }) => [styles.card, pressed && styles.actionPressed]}>
                  <View style={styles.sectionHeading}>
                    <Text style={styles.sectionTitle}>Live Graph Preview</Text>
                    <AppIcon name="arrow-forward" size={18} color={COLORS.secondary} />
                  </View>
                  {sampleHistory.length > 0 ? (
                    <NetworkLineGraph
                      values={sampleHistory.map((point) => point.liveKbps / 8)}
                      labels={sampleHistory.map((point) => new Date(point.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }))}
                    />
                  ) : <Text style={styles.chartUnavailable}>No monitor speed samples available yet.</Text>}
                </Pressable>
              </Link>

              <View style={styles.sectionHeading}>
                <Text style={styles.sectionTitle}>Devices ({data.devices.length})</Text>
                <Link href="/?view=devices" asChild>
                  <Pressable><Text style={styles.viewAll}>View all</Text></Pressable>
                </Link>
              </View>
              <View style={styles.card}>
                {data.devices.length > 0 ? data.devices.map((device, index) => (
                  <DeviceRow
                    key={device.id}
                    device={device}
                    divider={index > 0}
                    name={deviceNames[normalizeDeviceNameKey(device.macAddress)]}
                    monitorStatus={data.monitorStatus}
                  />
                )) : <EmptyDevices loading={data.loading} />}
              </View>

              <View style={styles.sectionHeading}>
                <Text style={styles.sectionTitle}>Alerts</Text>
                <Link href="/reports" asChild>
                  <Pressable><Text style={styles.viewAll}>View All</Text></Pressable>
                </Link>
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
  sectionHeading: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10, marginTop: 24, marginBottom: 11 },
  sectionTitle: { color: palette.white, fontSize: 16, fontWeight: "700" },
  sectionTitleRow: { flexDirection: "row", alignItems: "center", gap: 7 },
  sectionCaption: { marginTop: 4, color: palette.muted, fontSize: 12 },
  card: { padding: 16, borderRadius: 16, backgroundColor: palette.surface, borderWidth: 1, borderColor: palette.border, shadowColor: "#000", shadowOpacity: 0.14, shadowRadius: 18, shadowOffset: { width: 0, height: 8 }, elevation: 3 },
  deviceRow: { minHeight: 90, flexDirection: "row", alignItems: "center", gap: 11, paddingHorizontal: 10, paddingVertical: 12, marginVertical: 4, borderRadius: 14, borderWidth: 1 },
  deviceRowPressed: { opacity: 0.78 },
  rowDivider: { borderTopWidth: 1, borderTopColor: "rgba(255,255,255,0.07)" },
  deviceAvatar: { width: 44, height: 44, borderRadius: 22, alignItems: "center", justifyContent: "center", borderWidth: 1 },
  deviceCopy: { flex: 1, minWidth: 0 },
  deviceTitleRow: { flexDirection: "row", justifyContent: "space-between", alignItems: "flex-start", gap: 7, flexWrap: "wrap" },
  deviceName: { flexShrink: 1, color: "#F1F5F9", fontSize: 14, fontWeight: "700" },
  deviceAddress: { marginTop: 4, color: palette.secondary, fontSize: 12 },
  deviceMac: { color: palette.muted, fontSize: 11 },
  copyableMac: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, marginTop: 4 },
  copyMacAction: { color: "#60A5FA", fontSize: 10, fontWeight: "700" },
  deviceDetail: { marginTop: 3, color: palette.secondary, fontSize: 12 },
  deviceUsageStatus: { marginTop: 4, fontSize: 12, fontWeight: "800" },
  deviceWarning: { marginTop: 4, color: COLORS.red, fontSize: 12, fontWeight: "800" },
  deviceWarningTitle: { marginBottom: 8, color: COLORS.red, fontSize: 14, fontWeight: "800" },
  routerWarningCard: { borderColor: "rgba(239,68,68,0.42)" },
  deviceStatusWrap: { flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 1 },
  deviceStatus: { color: palette.muted, fontSize: 12, fontWeight: "700" },
  deviceOnline: { color: "#6EE7B7" },
  deviceOffline: { color: "#FCA5A5" },
  deviceMonitorStoppedPill: { paddingHorizontal: 7, paddingVertical: 4, borderRadius: 99, backgroundColor: "rgba(239,68,68,0.1)", borderWidth: 1, borderColor: "rgba(239,68,68,0.28)" },
  deviceMonitorStoppedText: { color: "#FCA5A5", fontSize: 9, fontWeight: "800", textAlign: "center" },
  deviceMonitorPaused: { marginTop: 5, color: COLORS.orange, fontSize: 12, fontWeight: "700" },
  emptyState: { minHeight: 158, alignItems: "center", justifyContent: "center", paddingVertical: 20 },
  emptyIcon: { width: 40, height: 40, borderRadius: 14, alignItems: "center", justifyContent: "center", backgroundColor: "rgba(99,102,241,0.15)" },
  emptyTitle: { marginTop: 11, color: "#E2E8F0", fontSize: 12, fontWeight: "700" },
  speedValue: { color: "#C7D2FE", fontSize: 14, fontWeight: "700" },
  idleSpeed: { color: COLORS.orange },
  actionPressed: { backgroundColor: "#17264A", borderColor: "rgba(26,86,219,0.5)" },
  chartUnavailable: { minHeight: 160, padding: 16, color: palette.secondary, fontSize: 13, textAlign: "center", textAlignVertical: "center" },
});
