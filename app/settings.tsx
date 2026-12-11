import { useCallback, useEffect, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, StatusBar, StyleSheet, Text, TextInput, View } from "react-native";
import { Link, Stack, useFocusEffect } from "expo-router";
import { SafeAreaView } from "react-native-safe-area-context";
import { apiConfig } from "../src/components/apiConfig";
import { AppHeader, AppIcon, COLORS, ErrorCard } from "../src/components/design";
import { MonitorControl } from "../src/components/monitor-control";
import { permissionService, type PermissionCheckResult } from "../src/components/permissionService";
import { parseDevices, fetchJson, type DeviceInfo } from "./index";
import {
  normalizeDeviceNameKey,
  readDeviceNames,
  saveDeviceName,
  REFRESH_INTERVALS,
  type RefreshInterval,
} from "../src/components/preferences";
import { useAutoRefresh } from "../src/components/useAutoRefresh";

type SettingsData = {
  apiConnected: boolean;
  routerOnline: boolean;
};

function SettingsView({
  refreshKey,
  intervalSeconds,
  setRefreshInterval,
}: {
  refreshKey: number;
  intervalSeconds: number;
  setRefreshInterval: (seconds: RefreshInterval) => Promise<void>;
}) {
  const [manualTick, setManualTick] = useState(0);
  const [settings, setSettings] = useState<SettingsData>({ apiConnected: false, routerOnline: false });
  const [devices, setDevices] = useState<ReadonlyArray<DeviceInfo>>([]);
  const [deviceNames, setDeviceNames] = useState<Record<string, string>>({});
  const [nameDrafts, setNameDrafts] = useState<Record<string, string>>({});
  const [nameMessage, setNameMessage] = useState<string | null>(null);
  const [refreshMessage, setRefreshMessage] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [preferenceError, setPreferenceError] = useState<string | null>(null);
  const [notificationsPerm, setNotificationsPerm] = useState<PermissionCheckResult>({
    granted: false,
    canAskAgain: true,
    detail: "Checking…",
  });
  const [networkPerm, setNetworkPerm] = useState<PermissionCheckResult>({
    granted: false,
    canAskAgain: true,
    detail: "Checking…",
  });
  const [permissionMessage, setPermissionMessage] = useState<string | null>(null);
  const [permissionError, setPermissionError] = useState<string | null>(null);
  const [checkingPerms, setCheckingPerms] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const load = async (): Promise<void> => {
      const { base, key } = apiConfig();
      if (!base || !key) {
        setError("Mobile API configuration is missing");
        setSettings({ apiConnected: false, routerOnline: false });
        setLoading(false);
        return;
      }
      setLoading(true);
      setError(null);
      try {
        const [usagePayload, devicePayload] = await Promise.all([
          fetchJson(`${base}/api/usage`, key, controller.signal),
          fetchJson(`${base}/api/devices`, key, controller.signal),
        ]);
        if (controller.signal.aborted) return;
        const usageSource = typeof usagePayload === "object" && usagePayload !== null && !Array.isArray(usagePayload)
          ? (usagePayload as Record<string, unknown>).source
          : null;
        setSettings({ apiConnected: true, routerOnline: usageSource === "uno-wifi" });
        setDevices(parseDevices(devicePayload));
        setLoading(false);
      } catch (caught) {
        if (!controller.signal.aborted) {
          setSettings({ apiConnected: false, routerOnline: false });
          setError(caught instanceof Error ? caught.message : "Unable to load settings");
          setLoading(false);
        }
      }
    };
    void load();
    return () => controller.abort();
  }, [refreshKey, manualTick]);

  useFocusEffect(useCallback(() => {
    let active = true;
    void readDeviceNames().then((names) => {
      if (active) {
        setDeviceNames(names);
        setNameDrafts(names);
      }
    }).catch((caught: unknown) => {
      if (active) setPreferenceError(caught instanceof Error ? caught.message : "Unable to load saved device names");
    });
    return () => { active = false; };
  }, []));

  const persistDeviceName = async (device: DeviceInfo, reset = false): Promise<void> => {
    setPreferenceError(null);
    setNameMessage(null);
    const key = normalizeDeviceNameKey(device.macAddress);
    try {
      const updated = await saveDeviceName(
        device.macAddress,
        reset ? null : nameDrafts[key] ?? deviceNames[key] ?? deviceNames[device.ipAddress] ?? "",
        device.ipAddress,
      );
      setDeviceNames(updated);
      setNameDrafts(updated);
      setNameMessage(reset ? "Device name reset to default." : "Device name saved.");
    } catch (caught) {
      setPreferenceError(caught instanceof Error ? caught.message : "Unable to save device name");
    }
  };

  const runPermissionCheck = useCallback(async (isMounted?: () => boolean): Promise<void> => {
    setCheckingPerms(true);
    try {
      const [notifications, network] = await Promise.all([
        permissionService.checkDetailed("notifications"),
        permissionService.checkDetailed("network"),
      ]);
      if (!isMounted || isMounted()) {
        setNotificationsPerm(notifications);
        setNetworkPerm(network);
        setPermissionError(null);
      }
    } catch (caught) {
      if (!isMounted || isMounted()) {
        setPermissionError(caught instanceof Error ? caught.message : "Unable to check permissions");
      }
    } finally {
      if (!isMounted || isMounted()) setCheckingPerms(false);
    }
  }, []);

  useFocusEffect(useCallback(() => {
    let active = true;
    void runPermissionCheck(() => active);
    return () => { active = false; };
  }, [runPermissionCheck]));

  const requestPermissions = async (): Promise<void> => {
    setPermissionError(null);
    setPermissionMessage(null);
    setCheckingPerms(true);
    try {
      const [notifications, network] = await Promise.all([
        permissionService.requestDetailed("notifications"),
        permissionService.requestDetailed("network"),
      ]);
      setNotificationsPerm(notifications);
      setNetworkPerm(network);
      if (notifications.granted && network.granted) {
        setPermissionMessage("All required permissions are active.");
      } else {
        const notes = [
          !notifications.granted ? `Notifications: ${notifications.detail}` : null,
          !network.granted ? `Network: ${network.detail}` : null,
        ].filter(Boolean);
        setPermissionMessage(notes.join(" · "));
      }
    } catch (caught) {
      setPermissionError(caught instanceof Error ? caught.message : "Unable to request permissions");
    } finally {
      setCheckingPerms(false);
    }
  };

  const liveStatus = error
    ? "Disconnected"
    : settings.routerOnline
      ? "Connected - UNO-NetGuard"
      : settings.apiConnected
        ? "Connected - API Ready"
        : loading
          ? "SYNCING"
          : "Disconnected";

  return (
    <SafeAreaView style={styles.screen} edges={["top", "bottom", "left", "right"]}>
      <StatusBar barStyle="light-content" />
      <ScrollView style={styles.screen} contentContainerStyle={styles.page} showsVerticalScrollIndicator={false}>
        <View style={styles.content}>
        <Stack.Screen options={{ headerShown: false }} />
        <AppHeader liveStatus={liveStatus} />
        <View style={styles.monitorControlIntro}>
          <Text style={styles.monitorControlTitle}>Monitor Control</Text>
          <Text style={styles.sectionCaption}>Monitor ko yahan se STOP / START karo</Text>
        </View>
        <MonitorControl />
        <View style={styles.titleRow}><AppIcon name="settings" color={COLORS.gold} size={22} /><Text style={styles.title}>Settings</Text></View>
        <Text style={styles.subtitle}>Auto refresh, device names, alerts, and permissions.</Text>

        {error ? (
          <ErrorCard
            title="Settings unavailable"
            message={error}
            onRetry={() => setManualTick((tick) => tick + 1)}
          />
        ) : null}

        <View style={styles.sectionHeader}>
          <View><Text style={styles.sectionTitle}>Auto Refresh</Text><Text style={styles.sectionCaption}>Choose how often live screens update</Text></View>
          {loading ? <ActivityIndicator color={palette.cyan} /> : (
            <Pressable
              onPress={() => {
                setRefreshMessage(null);
                setManualTick((tick) => tick + 1);
              }}
              accessibilityRole="button"
              accessibilityLabel="Refresh settings data"
            >
              <Text style={styles.viewAll}>Refresh</Text>
            </Pressable>
          )}
        </View>
        <View style={styles.gatewayCard}>
          {REFRESH_INTERVALS.map((seconds, index) => (
            <Pressable
              key={seconds}
              onPress={() => {
                setPreferenceError(null);
                setRefreshMessage(null);
                void setRefreshInterval(seconds)
                  .then(() => {
                    setRefreshMessage(`Auto refresh set to ${seconds} sec.`);
                    setManualTick((tick) => tick + 1);
                  })
                  .catch((caught: unknown) =>
                    setPreferenceError(caught instanceof Error ? caught.message : "Unable to save auto-refresh interval"));
              }}
              style={[styles.radioRow, index > 0 && styles.separator]}
              accessibilityRole="radio"
              accessibilityState={{ selected: intervalSeconds === seconds }}
            >
              <Text style={styles.detailLabel}>{seconds} sec</Text>
              <View style={[styles.radioOuter, intervalSeconds === seconds && styles.radioOuterSelected]}>
                {intervalSeconds === seconds ? <View style={styles.radioInner} /> : null}
              </View>
            </Pressable>
          ))}
        </View>
        {refreshMessage ? <Text style={styles.feedbackText}>{refreshMessage}</Text> : null}

        <View style={styles.sectionHeader}>
          <View><Text style={styles.sectionTitle}>Device Names</Text><Text style={styles.sectionCaption}>Names are saved on this device</Text></View>
        </View>
        <View style={styles.gatewayCard}>
          {devices.length > 0 ? devices.map((device, index) => {
            const macKey = normalizeDeviceNameKey(device.macAddress);
            const hasMac = Boolean(macKey);
            return (
              <View key={device.id} style={[styles.nameRow, index > 0 && styles.separator]}>
                <View style={styles.nameInputCopy}>
                  <Text style={styles.gatewayTitle}>
                    {(hasMac ? deviceNames[macKey] : undefined) || device.identity.name}
                  </Text>
                  <Text style={styles.gatewayCaption}>{device.ipAddress || "IP not reported"}</Text>
                  {hasMac ? (
                    <TextInput
                      value={nameDrafts[macKey] ?? deviceNames[macKey] ?? ""}
                      onChangeText={(value) => {
                        setNameMessage(null);
                        setNameDrafts((current) => ({ ...current, [macKey]: value }));
                      }}
                      placeholder={device.identity.name}
                      placeholderTextColor={COLORS.secondary}
                      style={styles.nameInput}
                      accessibilityLabel={`Edit name for ${device.ipAddress || macKey}`}
                    />
                  ) : (
                    <Text style={styles.gatewayCaption}>MAC address required to save a custom name.</Text>
                  )}
                </View>
                {hasMac ? (
                  <View style={styles.nameActions}>
                    <Pressable onPress={() => void persistDeviceName(device)} accessibilityRole="button">
                      <Text style={styles.viewAll}>Save</Text>
                    </Pressable>
                    <Pressable onPress={() => void persistDeviceName(device, true)} accessibilityRole="button">
                      <Text style={styles.resetText}>Reset</Text>
                    </Pressable>
                  </View>
                ) : null}
              </View>
            );
          }) : <Text style={styles.gatewayCaption}>{loading ? "Loading discovered devices…" : "No live devices available to rename."}</Text>}
        </View>
        {nameMessage ? <Text style={styles.feedbackText}>{nameMessage}</Text> : null}
        {preferenceError ? <Text style={styles.preferenceError}>{preferenceError}</Text> : null}

        <View style={styles.sectionHeader}>
          <View><Text style={styles.sectionTitle}>About</Text><Text style={styles.sectionCaption}>NetGuard application & system status</Text></View>
        </View>
        <View style={styles.gatewayCard}>
          <View style={styles.detailRow}>
            <Text style={styles.detailLabel}>App version</Text>
            <Text style={styles.detailValue}>1.0.0</Text>
          </View>
          <View style={[styles.detailRow, styles.separator, styles.aboutStatus]}>
            <Text style={styles.detailLabel}>Network</Text>
            <View style={styles.connectionValue}>
              <View style={[
                styles.connectionDot,
                settings.routerOnline ? styles.connectionDotOnline : settings.apiConnected ? styles.connectionDotPending : styles.connectionDotOffline,
              ]} />
              <Text style={[
                styles.detailValue,
                settings.routerOnline ? styles.goodText : settings.apiConnected ? styles.pendingText : styles.disconnectedText,
              ]}>
                {settings.routerOnline
                  ? "Connected - UNO-NetGuard"
                  : settings.apiConnected
                    ? "API Online (Waiting for Uno)"
                    : "Disconnected"}
              </Text>
            </View>
          </View>
          <Link href="/status" asChild>
            <Pressable style={({ pressed }) => [styles.alertsButton, pressed && styles.pressed]}>
              <Text style={styles.alertsButtonText}>View system status</Text>
              <AppIcon name="arrow-forward" color={COLORS.white} size={18} />
            </Pressable>
          </Link>
        </View>

        <View style={styles.sectionHeader}>
          <View><Text style={styles.sectionTitle}>Usage alerts</Text><Text style={styles.sectionCaption}>Router device warnings and local reminders</Text></View>
        </View>
        <View style={styles.alertsCard}>
          <Text style={styles.alertsCaption}>
            Hourly, daily, and weekly caps plus unusual-usage reminders. These apply only to this Uno's interface.
          </Text>
          <Link href="/alerts" asChild>
            <Pressable style={({ pressed }) => [styles.alertsButton, pressed && styles.pressed]}>
              <Text style={styles.alertsButtonText}>Manage usage alerts</Text>
              <AppIcon name="arrow-forward" color={COLORS.white} size={18} />
            </Pressable>
          </Link>
        </View>

        {permissionError ? (
          <View style={styles.permissionError}>
            <Text style={styles.permissionErrorText}>{permissionError}</Text>
          </View>
        ) : null}

        <View style={styles.sectionHeader}>
          <View><Text style={styles.sectionTitle}>Device permissions</Text><Text style={styles.sectionCaption}>Required access for supported features</Text></View>
        </View>
        <View style={styles.permissionCard}>
          <View style={styles.permissionRow}>
            <View style={styles.permissionCopy}>
              <Text style={styles.permissionLabel}>Notifications</Text>
              <Text style={styles.permissionDetail}>{notificationsPerm.detail}</Text>
            </View>
            <Text style={[styles.permissionValue, notificationsPerm.granted && styles.goodText]}>
              {notificationsPerm.granted ? "Granted" : "Not granted"}
            </Text>
          </View>
          <View style={styles.separator} />
          <View style={styles.permissionRow}>
            <View style={styles.permissionCopy}>
              <Text style={styles.permissionLabel}>Network access</Text>
              <Text style={styles.permissionDetail}>{networkPerm.detail}</Text>
            </View>
            <Text style={[styles.permissionValue, networkPerm.granted && styles.goodText]}>
              {networkPerm.granted ? "Granted" : "Unavailable"}
            </Text>
          </View>
          {permissionMessage ? <Text style={styles.permissionHint}>{permissionMessage}</Text> : null}
          <Pressable
            onPress={() => void requestPermissions()}
            disabled={checkingPerms}
            style={({ pressed }) => [styles.permissionButton, pressed && styles.pressed, checkingPerms && styles.disabled]}
            accessibilityRole="button"
          >
            <Text style={styles.permissionButtonText}>
              {checkingPerms ? "Checking permissions…" : "Review & check permissions"}
            </Text>
          </Pressable>
        </View>

        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

export default function Settings() {
  const { refreshKey, intervalSeconds, setRefreshInterval } = useAutoRefresh();
  return <SettingsView refreshKey={refreshKey} intervalSeconds={intervalSeconds} setRefreshInterval={setRefreshInterval} />;
}

const palette = { background: COLORS.background, white: COLORS.white, muted: COLORS.secondary, secondary: COLORS.secondary, cyan: COLORS.gold };
const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: palette.background },
  page: { alignItems: "center", padding: 16, paddingTop: 16, paddingBottom: 36 },
  content: { width: "100%", maxWidth: 820 },
  title: { marginTop: 0, color: palette.white, fontSize: 23, fontWeight: "800" },
  titleRow: { flexDirection: "row", alignItems: "center", gap: 9, marginBottom: 6 },
  monitorControlIntro: { marginTop: 12 },
  monitorControlTitle: { color: palette.white, fontSize: 20, fontWeight: "800" },
  subtitle: { marginTop: 14, marginBottom: 18, color: palette.secondary, fontSize: 12 },
  sectionHeader: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginTop: 17, marginBottom: 10 },
  sectionTitle: { color: palette.white, fontSize: 15, fontWeight: "700" },
  sectionCaption: { marginTop: 4, color: palette.muted, fontSize: 12, lineHeight: 17 },
  gatewayCard: { padding: 16, borderRadius: 16, backgroundColor: COLORS.card, borderWidth: 1, borderColor: COLORS.border },
  gatewayTitle: { color: "#F1F5F9", fontSize: 14, fontWeight: "700" },
  gatewayCaption: { marginTop: 4, color: palette.muted, fontSize: 12 },
  separator: { height: 1, marginVertical: 12, backgroundColor: "rgba(255,255,255,0.08)" },
  detailRow: { flexDirection: "row", justifyContent: "space-between", gap: 10 },
  detailLabel: { color: palette.secondary, fontSize: 13 },
  detailValue: { color: COLORS.orange, fontSize: 13, fontWeight: "700" },
  goodText: { color: COLORS.green },
  pendingText: { color: COLORS.gold },
  disconnectedText: { color: COLORS.red },
  radioRow: { minHeight: 47, flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  radioOuter: { width: 20, height: 20, alignItems: "center", justifyContent: "center", borderWidth: 2, borderColor: COLORS.secondary, borderRadius: 10 },
  radioOuterSelected: { borderColor: COLORS.blue },
  radioInner: { width: 10, height: 10, borderRadius: 5, backgroundColor: COLORS.blue },
  viewAll: { color: "#60A5FA", fontSize: 13, fontWeight: "700" },
  nameRow: { minHeight: 82, flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 10 },
  nameInputCopy: { flex: 1 },
  nameInput: { height: 37, marginTop: 6, paddingHorizontal: 9, borderRadius: 8, color: COLORS.white, backgroundColor: COLORS.background, borderWidth: 1, borderColor: COLORS.border },
  nameActions: { gap: 14 },
  resetText: { color: COLORS.orange, fontSize: 13, fontWeight: "700" },
  aboutStatus: { marginTop: 12, paddingTop: 12 },
  connectionValue: { flexDirection: "row", alignItems: "center", gap: 7 },
  connectionDot: { width: 7, height: 7, borderRadius: 4 },
  connectionDotOnline: { backgroundColor: COLORS.green },
  connectionDotPending: { backgroundColor: COLORS.gold },
  connectionDotOffline: { backgroundColor: COLORS.red },
  feedbackText: { marginTop: 9, color: COLORS.green, fontSize: 12, fontWeight: "600" },
  preferenceError: { marginTop: 9, color: COLORS.red, fontSize: 12 },
  permissionError: { padding: 11, marginTop: 10, borderRadius: 12, backgroundColor: "rgba(239,68,68,0.08)" },
  permissionErrorText: { color: COLORS.red, fontSize: 12 },
  alertsCard: { padding: 16, borderRadius: 16, backgroundColor: COLORS.card, borderWidth: 1, borderColor: COLORS.border },
  alertsCaption: { marginTop: 4, color: palette.muted, fontSize: 12, lineHeight: 17 },
  alertsButton: { minHeight: 48, flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 16, marginTop: 13, borderRadius: 12, backgroundColor: COLORS.blue, borderWidth: 1, borderColor: COLORS.blue },
  alertsButtonText: { color: palette.white, fontSize: 13, fontWeight: "700" },
  permissionCard: { paddingHorizontal: 16, paddingTop: 12, paddingBottom: 16, borderRadius: 16, backgroundColor: COLORS.card, borderWidth: 1, borderColor: COLORS.border },
  permissionRow: { minHeight: 44, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10 },
  permissionCopy: { flex: 1 },
  permissionLabel: { color: palette.secondary, fontSize: 13, fontWeight: "600" },
  permissionDetail: { marginTop: 2, color: palette.muted, fontSize: 11 },
  permissionValue: { color: COLORS.orange, fontSize: 12, fontWeight: "700" },
  permissionHint: { marginTop: 10, color: COLORS.gold, fontSize: 12, lineHeight: 17 },
  permissionButton: { minHeight: 48, alignItems: "center", justifyContent: "center", marginTop: 12, borderRadius: 12, backgroundColor: COLORS.blue, borderWidth: 1, borderColor: COLORS.blue },
  permissionButtonText: { color: palette.white, fontSize: 13, fontWeight: "700" },
  pressed: { opacity: 0.82 },
  disabled: { opacity: 0.6 },
});
