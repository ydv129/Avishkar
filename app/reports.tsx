import { useCallback, useEffect, useState } from "react";
import { ActivityIndicator, ScrollView, StatusBar, StyleSheet, Text, View } from "react-native";
import { Stack, useFocusEffect, useLocalSearchParams } from "expo-router";
import { SafeAreaView } from "react-native-safe-area-context";
import {
  apiConfig,
  deviceCategoryColor,
  DeviceRow,
  fetchJson,
  formatBytes,
  mergeDeviceLists,
  parseDevices,
  type DeviceInfo,
} from "./index";
import { AppHeader, AppIcon, COLORS, ErrorCard, LoadingSkeleton } from "./_components/design";
import { normalizeDeviceNameKey, readDeviceNames } from "./_components/preferences";
import { useAutoRefresh } from "./_components/useAutoRefresh";

type ReportItem = {
  id: number;
  time: number;
  devices: ReadonlyArray<DeviceInfo>;
  source: string | null;
};

let localReports: ReadonlyArray<ReportItem> = [];

function ReportsView({ refreshKey, intervalSeconds, deviceId }: { refreshKey: number; intervalSeconds: number; deviceId?: string }) {
  const [reports, setReports] = useState<ReadonlyArray<ReportItem>>(localReports);
  const [deviceNames, setDeviceNames] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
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
      const { base, key } = apiConfig();
      if (!base || !key) {
        setError("Mobile API configuration is missing");
        setLoading(false);
        return;
      }
      setLoading(true);
      setError(null);
      try {
        const [devicePayload, usagePayload] = await Promise.all([
          fetchJson(`${base}/api/devices`, key, controller.signal),
          fetchJson(`${base}/api/usage`, key, controller.signal),
        ]);
        if (!controller.signal.aborted) {
          const time = Date.now();
          const devices = mergeDeviceLists(
            parseDevices(devicePayload),
            parseDevices(usagePayload),
          );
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
        }
      } catch (caught) {
        if (!controller.signal.aborted) {
          setError(caught instanceof Error ? caught.message : "Unable to load reports");
          setLoading(false);
        }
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

  return (
    <SafeAreaView style={styles.screen} edges={["top", "bottom", "left", "right"]}>
      <StatusBar barStyle="light-content" />
      <ScrollView style={styles.screen} contentContainerStyle={styles.page} showsVerticalScrollIndicator={false}>
        <View style={styles.content}>
        <Stack.Screen options={{ headerShown: false }} />
        <AppHeader liveStatus={error ? "Disconnected" : latestReport?.source === "uno-wifi" ? "Connected - UNO-NetGuard" : reports.length ? "Connected - Main Network" : "SYNCING"} />
        <View style={styles.titleRow}><AppIcon name="assessment" color={COLORS.gold} size={22} /><Text style={styles.title}>Reports</Text></View>
        <Text style={styles.subtitle}>Combined and per-device WAN totals from monitor telemetry, keyed by MAC address.</Text>
        <Text style={styles.subtitle}>Auto refresh: {intervalSeconds}s · Last updated: {lastUpdated === null ? "Waiting for data" : new Date(lastUpdated).toLocaleTimeString()}</Text>

        {error ? <ErrorCard title="Reports unavailable" message={error} /> : null}

        {loading && reports.length === 0 ? (
          <View style={styles.stateCard}>
            <ActivityIndicator color={palette.cyan} />
            <Text style={styles.stateTitle}>Loading network snapshot</Text>
            <Text style={styles.stateText}>Reading monitor device telemetry.</Text>
            <LoadingSkeleton lines={3} />
          </View>
        ) : reports.length === 0 && !error ? (
          <View style={styles.stateCard}>
            <View style={styles.emptyIcon}><AppIcon name="assessment" size={23} color={COLORS.gold} /></View>
            <Text style={styles.stateTitle}>No reports yet</Text>
            <Text style={styles.stateText}>Per-device reports appear after the Uno-NetGuard monitor posts measured data.</Text>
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
              <Text style={styles.reportTime}>
                Snapshot: {new Date(latestReport.time).toLocaleString()}
              </Text>
            </View>
            {visibleDevices.length > 0 ? visibleDevices.map((device) => {
              const identityColor = deviceCategoryColor(device.identity.category);
              return (
                <View key={device.id} style={[styles.reportCard, { borderColor: identityColor.border }]}>
                  <DeviceRow
                    device={device}
                    name={deviceNames[normalizeDeviceNameKey(device.macAddress)]}
                  />
                  <View style={styles.deviceUsage}>
                    <Text style={styles.metricLabel}>THIS DEVICE · WAN TOTAL</Text>
                    <Text style={styles.metricValue}>{formatBytes(device.bytesTotal)}</Text>
                    <Text style={styles.historyTitle}>Today: {formatBytes(device.dailyBytes)}</Text>
                    <Text style={styles.historyTitle}>
                      {device.warn ? "2 GB daily limit reached" : "Daily limit not reached"}
                    </Text>
                    <Text style={styles.historyTitle}>Recent samples for {device.macAddress || "this device"}</Text>
                    {device.samples.length > 0 ? device.samples.slice(-20).reverse().map((entry) => (
                      <View key={entry.at} style={styles.historyRow}>
                        <Text style={styles.historyTime}>{new Date(entry.at).toLocaleString()}</Text>
                        <Text style={styles.historyBytes}>WAN total {formatBytes(entry.bytesTotal)}</Text>
                        <Text style={styles.historyBytes}>
                          Today {formatBytes(entry.dailyBytes)} · Live {(entry.liveKbps / 8).toFixed(1)} KB/s
                        </Text>
                      </View>
                    )) : (
                      <Text style={styles.noDeviceUsage}>Current totals are shown above; no sample history is available yet.</Text>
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

const palette = { background: COLORS.background, white: COLORS.white, muted: COLORS.secondary, secondary: COLORS.secondary, indigo: COLORS.blue, cyan: COLORS.gold };
const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: palette.background },
  page: { alignItems: "center", padding: 16, paddingTop: 16, paddingBottom: 36 },
  content: { width: "100%", maxWidth: 820 },
  header: { flexDirection: "row", alignItems: "center", gap: 12 },
  back: { width: 38, height: 38, alignItems: "center", justifyContent: "center", borderRadius: 13, backgroundColor: "rgba(255,255,255,0.06)", borderWidth: 1, borderColor: "rgba(255,255,255,0.09)" },
  backGlyph: { color: palette.white, fontSize: 28, lineHeight: 31 },
  headerCopy: { flex: 1 },
  kicker: { color: "#A5B4FC", fontSize: 8, fontWeight: "800", letterSpacing: 1.5 },
  title: { marginTop: 0, color: palette.white, fontSize: 23, fontWeight: "800" },
  headerMark: { width: 38, height: 38, alignItems: "center", justifyContent: "center", borderRadius: 13, backgroundColor: "rgba(99,102,241,0.2)", borderWidth: 1, borderColor: "rgba(129,140,248,0.3)" },
  headerMarkText: { color: palette.cyan, fontWeight: "800", fontSize: 17 },
  subtitle: { marginTop: 14, marginBottom: 18, color: palette.secondary, fontSize: 12 },
  errorCard: { padding: 13, marginBottom: 14, borderRadius: 14, backgroundColor: "rgba(239,68,68,0.08)", borderWidth: 1, borderColor: "rgba(239,68,68,0.2)" },
  errorTitle: { color: COLORS.red, fontSize: 14, fontWeight: "700" },
  errorText: { marginTop: 4, color: palette.secondary, fontSize: 12, lineHeight: 18 },
  stateCard: { minHeight: 220, alignItems: "center", justifyContent: "center", padding: 22, borderRadius: 16, backgroundColor: COLORS.card, borderWidth: 1, borderColor: COLORS.border },
  emptyIcon: { width: 44, height: 44, alignItems: "center", justifyContent: "center", borderRadius: 15, backgroundColor: "rgba(26,86,219,0.16)" },
  emptyGlyph: { color: "#A5B4FC", fontSize: 22 },
  stateTitle: { marginTop: 12, color: "#E2E8F0", fontSize: 13, fontWeight: "700", textAlign: "center" },
  stateText: { maxWidth: 280, marginTop: 5, color: palette.muted, fontSize: 12, lineHeight: 18, textAlign: "center" },
  inlineButton: { paddingHorizontal: 16, paddingVertical: 12, marginTop: 16, borderRadius: 12, backgroundColor: COLORS.blue, borderWidth: 1, borderColor: COLORS.blue },
  inlineButtonText: { color: COLORS.white, fontSize: 13, fontWeight: "700" },
  reportCard: { padding: 16, marginBottom: 12, borderRadius: 16, backgroundColor: COLORS.card, borderWidth: 1 },
  deviceUsage: { paddingTop: 10, borderTopWidth: 1, borderTopColor: "rgba(255,255,255,0.08)" },
  historyTitle: { marginTop: 11, marginBottom: 5, color: palette.secondary, fontSize: 12, fontWeight: "700" },
  historyRow: { paddingVertical: 8, borderTopWidth: 1, borderTopColor: "rgba(255,255,255,0.06)" },
  historyTime: { color: palette.muted, fontSize: 12 },
  historyBytes: { marginTop: 3, color: "#CBD5E1", fontSize: 12 },
  noDeviceUsage: { paddingVertical: 11, color: palette.muted, fontSize: 13 },
  combinedTotal: { padding: 16, marginBottom: 12, borderRadius: 16, backgroundColor: COLORS.card, borderWidth: 1, borderColor: COLORS.blue },
  combinedTotalText: { color: "#DBEAFE", fontSize: 13, fontWeight: "700" },
  reportTop: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 9, paddingBottom: 15 },
  reportKicker: { color: COLORS.gold, fontSize: 12, fontWeight: "800", letterSpacing: 1.1 },
  reportTime: { marginTop: 6, color: palette.secondary, fontSize: 12 },
  guardBadge: { paddingHorizontal: 8, paddingVertical: 6, borderRadius: 99, backgroundColor: "rgba(99,102,241,0.14)" },
  guardText: { color: "#DBEAFE", fontSize: 12, fontWeight: "800" },
  metrics: { flexDirection: "row", alignItems: "center", paddingTop: 14, borderTopWidth: 1, borderTopColor: "rgba(255,255,255,0.08)" },
  metric: { flex: 1, gap: 5 },
  metricValue: { color: palette.white, fontSize: 16, fontWeight: "800" },
  metricLabel: { color: palette.muted, fontSize: 12, fontWeight: "700", letterSpacing: 0.8 },
  metricDivider: { width: 1, height: 25, marginHorizontal: 8, backgroundColor: "rgba(255,255,255,0.1)" },
  pressed: { opacity: 0.82 },
  titleRow: { flexDirection: "row", alignItems: "center", gap: 9, marginBottom: 6 },
});
