import { Linking, Platform } from "react-native";
import { apiConfig } from "./apiConfig";

export type PermissionName = "notifications" | "network";

export type PermissionCheckResult = {
  granted: boolean;
  canAskAgain: boolean;
  detail: string;
};

interface PermissionBridge {
  check(name: PermissionName): Promise<boolean>;
  request?(name: PermissionName): Promise<boolean>;
}

const bridge = (): PermissionBridge | undefined =>
  (globalThis as typeof globalThis & { __NETGUARD_PERMISSION_BRIDGE__?: PermissionBridge })
    .__NETGUARD_PERMISSION_BRIDGE__;

const checkNetworkAccess = async (): Promise<PermissionCheckResult> => {
  const native = bridge();
  if (native) {
    const granted = await native.check("network");
    return { granted, canAskAgain: true, detail: granted ? "Native bridge granted" : "Native bridge denied" };
  }
  if (Platform.OS === "web" && typeof navigator !== "undefined" && navigator.onLine === false) {
    return { granted: false, canAskAgain: true, detail: "Browser is offline" };
  }
  const { base, key } = apiConfig();
  if (!base || !key) {
    return { granted: false, canAskAgain: true, detail: "Waiting for connection setup" };
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5_000);
  try {
    const response = await fetch(`${base}/api/devices`, {
      headers: { "x-api-key": key },
      signal: controller.signal,
    });
    return response.ok
      ? { granted: true, canAskAgain: true, detail: "Connected to NetGuard service" }
      : { granted: false, canAskAgain: true, detail: "Waiting for network service" };
  } catch {
    return { granted: false, canAskAgain: true, detail: "Waiting for network connection" };
  } finally {
    clearTimeout(timeout);
  }
};

const checkDetailed = async (name: PermissionName): Promise<PermissionCheckResult> => {
  const native = bridge();
  if (native) {
    const granted = await native.check(name);
    return { granted, canAskAgain: true, detail: granted ? "Granted" : "Not granted" };
  }
  if (name === "network") {
    return checkNetworkAccess();
  }
  if (Platform.OS === "web") {
    if (!("Notification" in globalThis)) {
      return { granted: false, canAskAgain: false, detail: "Browser notifications unsupported" };
    }
    const status = Notification.permission;
    return {
      granted: status === "granted",
      canAskAgain: status === "default",
      detail: status === "granted"
        ? "Browser notifications allowed"
        : status === "denied"
          ? "Blocked in browser settings"
          : "Not requested yet",
    };
  }
  const Notifications = await import("expo-notifications");
  const status = await Notifications.getPermissionsAsync();
  return {
    granted: status.granted,
    canAskAgain: status.canAskAgain ?? true,
    detail: status.granted ? "Granted" : "Not granted",
  };
};

const requestDetailed = async (name: PermissionName): Promise<PermissionCheckResult> => {
  const native = bridge();
  if (native?.request) {
    const granted = await native.request(name);
    return { granted, canAskAgain: true, detail: granted ? "Granted" : "Not granted" };
  }
  if (name === "network") {
    return checkNetworkAccess();
  }
  if (Platform.OS === "web") {
    if (!("Notification" in globalThis)) {
      return { granted: false, canAskAgain: false, detail: "Browser notifications unsupported" };
    }
    const result = await Notification.requestPermission();
    return {
      granted: result === "granted",
      canAskAgain: result === "default",
      detail: result === "granted"
        ? "Browser notifications allowed"
        : "Enable notifications in browser site settings",
    };
  }
  const Notifications = await import("expo-notifications");
  const current = await Notifications.getPermissionsAsync();
  if (current.granted) {
    return { granted: true, canAskAgain: true, detail: "Granted" };
  }
  if (current.canAskAgain === false) {
    await Linking.openSettings();
    return { granted: false, canAskAgain: false, detail: "Opened system settings" };
  }
  const updated = await Notifications.requestPermissionsAsync();
  return {
    granted: updated.granted,
    canAskAgain: updated.canAskAgain ?? false,
    detail: updated.granted ? "Granted" : "Permission denied",
  };
};

const check = async (name: PermissionName): Promise<boolean> => (await checkDetailed(name)).granted;
const request = async (name: PermissionName): Promise<boolean> => (await requestDetailed(name)).granted;

export const permissionService = { check, request, checkDetailed, requestDetailed };
