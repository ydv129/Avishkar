import { useCallback, useEffect, useState } from "react";
import { ActivityIndicator, ScrollView, StatusBar, StyleSheet, Text, View } from "react-native";
import { Stack, useFocusEffect, useLocalSearchParams } from "expo-router";
import { SafeAreaView } from "react-native-safe-area-context";
import {
  apiConfig,
  deviceCategoryColor,
  DeviceRow,
  fetchJson,
  fetchMonitorStatus,
  formatBytes,
  isUnoLive,
  mergeLiveDeviceLists,
  type DeviceInfo,
  type MonitorStatus,
} from "./index";
import { AppHeader, AppIcon, COLORS, LoadingSkeleton } from "../src/components/design";
import { normalizeDeviceNameKey, readDeviceNames } from "../src/components/preferences";
import { recordAndEnrichTelemetry } from "../src/components/telemetryHistory";
import { useAutoRefresh } from "../src/components/useAutoRefresh";

type ReportItem = {
  id: number;
  time: number;
  devices: ReadonlyArray<DeviceInfo>;
  source: string | null;
};

let localReports: ReadonlyArray<ReportItem> = [];

function ReportsView({ refreshKey, intervalSeconds, deviceId }: { refreshKey: number; intervalSeconds: number; deviceId?: string }) {
  const [reports, setReports] = useState<ReadonlyArray<ReportItem>>(localReports);
  const [monitorStatus, setMonitorStatus] = useState<MonitorStatus>("unknown");
  const [deviceNames, setDeviceNames] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [lastUpdated, setLastUpdated] = useState<number | null>(null);

  useFocusEffect(useCallback(() => {
    let active = true;
    void readDeviceNames().then((names) => {
      if (active) setDeviceNames(names);
    }).catch((caught: unknown) => {
      console.error("Unable to load saved device names", caught);
    });
    return () => { active = false; };
  }, []));

  useEffect(() => {
    const controller = new AbortController();
    const load = async (): Promise<void> => {
      const { base, key, controlKey } = apiConfig();
      if (!base || !key) {
        setSyncing(true);
        setLoading(false);
        return;
      }
      setLoading(reports.length === 0);
      setSyncing(false);
      try {
        const [devicePayload, usagePayload, nextMonitorStatus] = await Promise.all([
          fetchJson(`${base}/api/devices`, key, controller.signal),
          fetchJson(`${base}/api/usage`, key, controller.signal),
          fetchMonitorStatus(base, controlKey, controller.signal),
        ]);
        if (controller.signal.aborted) return;
        setMonitorStatus(nextMonitorStatus);
        const time = Date.now();
        const devices = await recordAndEnrichTelemetry(
          mergeLiveDeviceLists(devicePayload, usagePayload),
          time,
        );
        if (controller.signal.aborted) return;
        if (devices.length > 0) {
          const usageRecord = typeof usagePayload === "object"
            && usagePayload !== null
            && !Array.isArray(usagePayload)
            ? usagePayload as Record<string, unknown>
            : null;
          const report: ReportItem = {
            id: time,
            time,
            devices,
            source: usageRecord?.source === "uno-wifi" ? "uno-wifi" : null,
          };
          setReports((current) => {
            localReports = [report, ...current].slice(0, 20);
            return localReports;
          });
        }
        setLastUpdated(time);
        setLoading(false);
      } catch (caught) {
        if (controller.signal.aborted) return;
        console.warn("Reports telemetry sync deferred:", caught);
        setSyncing(true);
        setLoading(false);
      }
    };
    void load();
    return () => {
      controller.abort();
    };
  }, [refreshKey]);

  const latestReport = reports[0];
  const discoveredDevices = latestReport?.devices ?? [];
  const normalizedDeviceId = deviceId?.toLowerCase();
  const visibleDevices = deviceId
    ? discoveredDevices.filter((device) =>
      device.macAddress.toLowerCase() === normalizedDeviceId || device.ipAddress === deviceId
    )
    : discoveredDevices;
  const measuredDevices = visibleDevices.filter((device) => device.bytesTotal !== null);
  const combinedBytes = measuredDevices.length > 0
    ? measuredDevices.reduce((total, device) => total + (device.bytesTotal ?? 0), 0)
    : null;
  const combinedReceived = measuredDevices.some((device) => device.receivedBytes !== null)
    ? measuredDevices.reduce((total, device) => total + (device.receivedBytes ?? 0), 0)
    : null;
  const combinedTransmitted = measuredDevices.some((device) => device.transmittedBytes !== null)
    ? measuredDevices.reduce((total, device) => total + (device.transmittedBytes ?? 0), 0)
    : null;

  return (
    <SafeAreaView style={styles.screen} edges={["top", "bottom", "left", "right"]}>
      <StatusBar barStyle="light-content" />
      <ScrollView style={styles.screen} contentContainerStyle={styles.page} showsVerticalScrollIndicator={false}>
        <View style={styles.content}>
        <Stack.Screen options={{ headerShown: false }} />
        <AppHeader liveStatus={syncing ? "Syncing" : isUnoLive(latestReport?.source ?? null, discoveredDevices) ? "Connected - UNO-NetGuard" : reports.length ? "Waiting for Uno" : "Syncing"} />
        <View style={styles.titleRow}>
          <AppIcon name="assessment" color={COLORS.gold} size={22} />
          <Text style={styles.title}>Reports</Text>
        </View>
        <Text style={styles.subtitle}>Per-device WAN, download/upload split, and telemetry history keyed by MAC address.</Text>
        <Text style={styles.metaCaption}>Auto refresh: {intervalSeconds}s · Last updated: {lastUpdated === null ? "Waiting for data" : new Date(lastUpdated).toLocaleTimeString()}</Text>

        {loading && reports.length === 0 ? (
          <View style={styles.stateCard}>
            <ActivityIndicator color={palette.cyan} />
            <Text style={styles.stateTitle}>Loading network snapshot</Text>
            <Text style={styles.stateText}>Reading monitor device telemetry.</Text>
            <LoadingSkeleton lines={3} />
          </View>
        ) : reports.length === 0 ? (
          <View style={styles.stateCard}>
            <View style={styles.emptyIcon}><AppIcon name="assessment" size={23} color={COLORS.gold} /></View>
            <Text style={styles.stateTitle}>No reports yet</Text>
            <Text style={styles.stateText}>Per-device reports appear automatically once the Uno-NetGuard monitor posts measured data.</Text>
          </View>
        ) : (
          <>
            <View style={styles.reportTop}>
              <Text style={styles.reportKicker}>{deviceId ? "INDIVIDUAL DEVICE REPORT" : "PER-DEVICE REPORTS"}</Text>
            </View>
            <View style={styles.combinedTotal}>
              <Text style={styles.combinedTotalText}>
                COMBINED WAN TOTAL · {visibleDevices.length} {visibleDevices.length === 1 ? "DEVICE" : "DEVICES"}
              </Text>
              <Text style={styles.metricValue}>{formatBytes(combinedBytes)}</Text>
              <View style={styles.splitRow}>
                <Text style={styles.splitText}>Down: <Text style={styles.splitStrong}>{formatBytes(combinedReceived)}</Text></Text>
                <Text style={styles.splitText}>Up: <Text style={styles.splitStrong}>{formatBytes(combinedTransmitted)}</Text></Text>
              </View>
              <Text style={styles.reportTime}>
                Snapshot: {new Date(latestReport.time).toLocaleString()}
              </Text>
            </View>
            {visibleDevices.length > 0 ? visibleDevices.map((device) => {
              const identityColor = deviceCategoryColor(device.identity.category);
              const sharePct = combinedBytes && combinedBytes > 0 && device.bytesTotal !== null
                ? ((device.bytesTotal / combinedBytes) * 100).toFixed(1)
                : null;
              return (
                <View key={device.id} style={[styles.reportCard, { borderColor: identityColor.border }]}>
                  <DeviceRow
                    device={device}
                    name={deviceNames[normalizeDeviceNameKey(device.macAddress)]}
                    monitorStatus={monitorStatus}
                  />
                  <View style={styles.deviceUsage}>
                    <View style={styles.usageHead}>
                      <Text style={styles.metricLabel}>THIS DEVICE · WAN BREAKDOWN</Text>
                      {sharePct !== null ? <Text style={styles.shareBadge}>{sharePct}% share</Text> : null}
                    </View>
                    <View style={styles.breakdownGrid}>
                      <View style={styles.breakdownCell}>
                        <Text style={styles.cellLabel}>Total WAN</Text>
                        <Text style={styles.cellValue}>{formatBytes(device.bytesTotal)}</Text>
                      </View>
                      <View style={styles.breakdownCell}>
                        <Text style={styles.cellLabel}>Today</Text>
                        <Text style={styles.cellValue}>{formatBytes(device.dailyBytes)}</Text>
                      </View>
                      <View style={styles.breakdownCell}>
                        <Text style={styles.cellLabel}>Downloaded</Text>
                        <Text style={styles.cellValue}>{formatBytes(device.receivedBytes)}</Text>
                      </View>
                      <View style={styles.breakdownCell}>
                        <Text style={styles.cellLabel}>Uploaded</Text>
                        <Text style={styles.cellValue}>{formatBytes(device.transmittedBytes)}</Text>
                      </View>
                    </View>
                    <Text style={styles.limitText}>
                      {device.warn ? "2 GB daily limit reached" : "Within 2 GB daily limit"}
                    </Text>
                    <Text style={styles.historyTitle}>Observed snapshots for {device.macAddress || "this device"}</Text>
                    {device.samples.length > 0 ? device.samples.slice(-10).reverse().map((entry) => (
                      <View key={entry.at} style={styles.historyRow}>
                        <Text style={styles.historyTime}>{new Date(entry.at).toLocaleString()}</Text>
                        <Text style={styles.historyBytes}>
                          WAN {formatBytes(entry.bytesTotal)} · Today {formatBytes(entry.dailyBytes)} · {(entry.liveKbps / 8).toFixed(1)} KB/s
                        </Text>
                      </View>
                    )) : (
                      <Text style={styles.noDeviceUsage}>Baseline counters recorded; waiting for next monitor snapshot.</Text>
                    )}
                  </View>
                </View>
              );
            }) : (
              <View style={styles.stateCard}>
                <Text style={styles.stateTitle}>{deviceId ? "This device has no monitor usage data" : "No monitor devices reported"}</Text>
                <Text style={styles.stateText}>{deviceId ? "No per-device samples are available yet." : "Per-device reports appear only for devices returned by monitor telemetry."}</Text>
              </View>
            )}
          </>
        )}
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

export default function Reports() {
  const { refreshKey, intervalSeconds } = useAutoRefresh();
  const { deviceId } = useLocalSearchParams<{ deviceId?: string }>();
  return <ReportsView refreshKey={refreshKey} intervalSeconds={intervalSeconds} deviceId={deviceId} />;
}

const palette = { background: COLORS.background, white: COLORS.white, muted: COLORS.secondary, secondary: COLORS.secondary, cyan: COLORS.gold };
const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: palette.background },
  page: { alignItems: "center", padding: 16, paddingTop: 16, paddingBottom: 36 },
  content: { width: "100%", maxWidth: 820 },
  title: { marginTop: 0, color: palette.white, fontSize: 22, fontWeight: "800" },
  subtitle: { marginTop: 4, color: palette.secondary, fontSize: 12, lineHeight: 18 },
  metaCaption: { marginTop: 6, marginBottom: 16, color: palette.secondary, fontSize: 12 },
  stateCard: { minHeight: 220, alignItems: "center", justifyContent: "center", padding: 22, borderRadius: 16, backgroundColor: COLORS.card, borderWidth: 1, borderColor: COLORS.border },
  emptyIcon: { width: 44, height: 44, alignItems: "center", justifyContent: "center", borderRadius: 15, backgroundColor: "rgba(26,86,219,0.16)" },
  stateTitle: { marginTop: 12, color: "#E2E8F0", fontSize: 13, fontWeight: "700", textAlign: "center" },
  stateText: { maxWidth: 280, marginTop: 5, color: palette.muted, fontSize: 12, lineHeight: 18, textAlign: "center" },
  reportCard: { gap: 12, padding: 16, marginBottom: 12, borderRadius: 16, backgroundColor: COLORS.card, borderWidth: 1 },
  deviceUsage: { paddingTop: 12, borderTopWidth: 1, borderTopColor: "rgba(255,255,255,0.08)" },
  usageHead: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 10 },
  shareBadge: { color: "#93C5FD", fontSize: 11, fontWeight: "800" },
  breakdownGrid: { flexDirection: "row", flexWrap: "wrap", gap: 8, marginBottom: 10 },
  breakdownCell: {
    flex: 1,
    minWidth: 120,
    padding: 10,
    borderRadius: 10,
    backgroundColor: "rgba(15,23,42,0.55)",
    borderWidth: 1,
    borderColor: COLORS.border,
  },
  cellLabel: { color: palette.muted, fontSize: 11, fontWeight: "600" },
  cellValue: { marginTop: 3, color: palette.white, fontSize: 14, fontWeight: "800" },
  limitText: { color: palette.secondary, fontSize: 12, fontWeight: "600" },
  historyTitle: { marginTop: 12, marginBottom: 6, color: palette.secondary, fontSize: 12, fontWeight: "700" },
  historyRow: { paddingVertical: 8, borderTopWidth: 1, borderTopColor: "rgba(255,255,255,0.06)" },
  historyTime: { color: palette.muted, fontSize: 11 },
  historyBytes: { marginTop: 3, color: "#CBD5E1", fontSize: 12 },
  noDeviceUsage: { paddingVertical: 8, color: palette.muted, fontSize: 12 },
  combinedTotal: { gap: 6, padding: 16, marginBottom: 12, borderRadius: 16, backgroundColor: COLORS.card, borderWidth: 1, borderColor: COLORS.blue },
  combinedTotalText: { color: "#DBEAFE", fontSize: 12, fontWeight: "800", letterSpacing: 0.5 },
  splitRow: { flexDirection: "row", gap: 16 },
  splitText: { color: palette.secondary, fontSize: 12 },
  splitStrong: { color: palette.white, fontWeight: "700" },
  reportTop: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 9, paddingBottom: 10 },
  reportKicker: { color: COLORS.gold, fontSize: 12, fontWeight: "800", letterSpacing: 1.1 },
  reportTime: { color: palette.secondary, fontSize: 11 },
  metricValue: { color: palette.white, fontSize: 22, fontWeight: "800" },
  metricLabel: { color: palette.muted, fontSize: 11, fontWeight: "700", letterSpacing: 0.8 },
  titleRow: { flexDirection: "row", alignItems: "center", gap: 9 },
});
