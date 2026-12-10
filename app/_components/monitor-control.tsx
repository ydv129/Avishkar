import { useEffect, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { COLORS } from "./design";

type RequestedStatus = "START" | "STOPPED";
type ControlPhase = "CHECKING" | "RUNNING" | "STOPPING" | "WAITING" | "STOPPED" | "STARTING";

interface ControlResponse {
  status: RequestedStatus;
  updatedAt?: string;
  observedStatus?: RequestedStatus | null;
  observedAt?: string | null;
}

class ControlError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

const apiConfig = (): { base: string; key: string } => {
  const runtime = globalThis as typeof globalThis & {
    __NETGUARD_CONFIG__?: { apiBaseUrl?: string; apiKey?: string };
  };
  return {
    base: (runtime.__NETGUARD_CONFIG__?.apiBaseUrl ?? process.env.EXPO_PUBLIC_API_BASE_URL ?? "").replace(/\/$/, ""),
    key: runtime.__NETGUARD_CONFIG__?.apiKey ?? process.env.EXPO_PUBLIC_NETGUARD_API_KEY ?? "",
  };
};

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;

const stringField = (record: Record<string, unknown>, ...keys: string[]): string => {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
};

const requestControlApi = async (
  path: string,
  method: "GET" | "POST",
  body?: unknown,
): Promise<unknown> => {
  const { base, key } = apiConfig();
  if (!base || !key) throw new Error("Mobile API configuration is missing");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: {
        "x-api-key": key,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: controller.signal,
    });
    const payload: unknown = await response.json();
    if (!response.ok) {
      throw new ControlError(
        stringField(asRecord(payload) ?? {}, "error") || `Request failed (${response.status})`,
        response.status,
      );
    }
    return payload;
  } finally {
    clearTimeout(timeout);
  }
};

const parseControlResponse = (value: unknown): ControlResponse => {
  const record = asRecord(value);
  if (record?.status !== "START" && record?.status !== "STOPPED") {
    throw new Error("Control API returned an invalid status");
  }
  const observedStatus = record.observedStatus === "START" || record.observedStatus === "STOPPED"
    ? record.observedStatus
    : null;
  return {
    status: record.status,
    updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : undefined,
    observedStatus,
    observedAt: typeof record.observedAt === "string" ? record.observedAt : null,
  };
};

const controlErrorText = (error: unknown): string =>
  error instanceof ControlError && error.status === 401
    ? "The API key is incorrect. Check your app configuration."
    : "Vercel is unreachable. Please try again.";

export function MonitorControl() {
  const [phase, setPhase] = useState<ControlPhase>("CHECKING");
  const phaseRef = useRef(phase);
  const [error, setError] = useState<string | null>(null);
  const [cycleStartedAt, setCycleStartedAt] = useState<number | null>(null);
  const [stopElapsedSeconds, setStopElapsedSeconds] = useState(0);

  useEffect(() => {
    phaseRef.current = phase;
  }, [phase]);

  useEffect(() => {
    if (!["STOPPING", "WAITING"].includes(phase) || cycleStartedAt === null) return;
    const timer = setInterval(() => {
      const elapsed = Math.floor((Date.now() - cycleStartedAt) / 1000);
      setStopElapsedSeconds(elapsed);
      if (elapsed >= 30 && phase === "STOPPING") setPhase("WAITING");
    }, 1000);
    return () => clearInterval(timer);
  }, [cycleStartedAt, phase]);

  const shouldPoll = ["CHECKING", "STOPPING", "WAITING", "STARTING"].includes(phase);
  useEffect(() => {
    if (!shouldPoll) return;
    let active = true;
    let busy = false;

    const poll = async (): Promise<void> => {
      if (busy) return;
      busy = true;
      try {
        const control = parseControlResponse(await requestControlApi("/api/control", "GET"));
        if (!active) return;
        const currentPhase = phaseRef.current;
        setError(null);

        if (currentPhase === "CHECKING") {
          if (control.status === "START") {
            setPhase("RUNNING");
          } else if (control.observedStatus === "STOPPED") {
            setCycleStartedAt(null);
            setPhase("STOPPED");
          } else {
            setCycleStartedAt(Date.now());
            setStopElapsedSeconds(0);
            setPhase("WAITING");
          }
          return;
        }

        if (currentPhase === "STARTING") {
          if (control.status === "START") setPhase("RUNNING");
          return;
        }

        if (control.status === "STOPPED" && control.observedStatus === "STOPPED") {
          setPhase("STOPPED");
          setCycleStartedAt(null);
        } else if (control.status === "START") {
          setPhase("RUNNING");
        }
      } catch (caught) {
        if (active) {
          if (phaseRef.current === "STOPPING" || phaseRef.current === "WAITING") setError(null);
          else setError(controlErrorText(caught));
        }
      } finally {
        busy = false;
      }
    };

    void poll();
    const interval = setInterval(() => void poll(), 180_000);
    return () => {
      active = false;
      clearInterval(interval);
    };
  }, [cycleStartedAt, shouldPoll]);

  const changeStatus = async (status: RequestedStatus): Promise<void> => {
    setError(null);
    try {
      parseControlResponse(
        await requestControlApi("/api/control", "POST", { status }),
      );
      if (status === "STOPPED") {
        setCycleStartedAt(Date.now());
        setStopElapsedSeconds(0);
        setPhase("STOPPING");
      } else {
        setPhase("STARTING");
      }
    } catch (caught) {
      setError(controlErrorText(caught));
    }
  };

  const disabled = phase === "CHECKING" || phase === "STOPPING" || phase === "WAITING" || phase === "STARTING";
  const buttonText = phase === "RUNNING"
    ? "STOP MONITORING"
    : phase === "STOPPED"
      ? "START MONITORING"
      : phase === "STOPPING"
        ? `Stopping... ${Math.max(0, 30 - stopElapsedSeconds)}s left`
        : phase === "WAITING"
          ? "Waiting for Uno..."
          : phase === "STARTING"
            ? "Starting monitor..."
            : "Checking monitor status...";
  const subText = phase === "RUNNING"
    ? "Monitoring is running. SSH access is unavailable."
    : phase === "STOPPED"
      ? "Monitoring is stopped. SSH access is available."
      : phase === "STOPPING"
        ? "Uno will check in the next 3 min window. Keep hotspot ON."
        : phase === "WAITING"
          ? stopElapsedSeconds >= 90
            ? "Uno is in monitor mode, it will stop in the next 3 min window."
            : "Stopping... Uno checks every 3 min, please wait. Keep hotspot ON."
          : phase === "STARTING"
            ? "Waiting for monitor control"
            : "Checking Vercel control status";

  return (
    <View style={styles.monitorControlCard}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ disabled }}
        disabled={disabled}
        onPress={() => void changeStatus(phase === "RUNNING" ? "STOPPED" : "START")}
        style={({ pressed }) => [
          styles.monitorControlButton,
          phase === "RUNNING" && styles.monitorControlRunning,
          phase === "STOPPED" && styles.monitorControlStopped,
          disabled && styles.monitorControlDisabled,
          pressed && !disabled && styles.actionPressed,
        ]}
      >
        <Text style={styles.monitorControlButtonText}>{buttonText}</Text>
      </Pressable>
      <Text style={styles.monitorControlSubText}>{subText}</Text>
      {phase === "STOPPED" ? (
        <View style={styles.monitorControlSafe}>
          <Text style={styles.monitorControlSafeText}>Monitoring stopped. You can connect over SSH.</Text>
        </View>
      ) : null}
      {error ? <Text style={styles.monitorControlError}>{error}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  monitorControlCard: {
    gap: 8, padding: 14, marginTop: 16, marginBottom: 8, borderRadius: 16,
    backgroundColor: COLORS.card, borderWidth: 1, borderColor: COLORS.border,
  },
  monitorControlButton: {
    minHeight: 50, alignItems: "center", justifyContent: "center", paddingHorizontal: 14,
    borderRadius: 12, backgroundColor: COLORS.blue,
  },
  monitorControlRunning: { backgroundColor: COLORS.red },
  monitorControlStopped: { backgroundColor: COLORS.green },
  monitorControlDisabled: { backgroundColor: "#64748B" },
  monitorControlButtonText: { color: COLORS.white, fontSize: 14, fontWeight: "800", textAlign: "center" },
  monitorControlSubText: { color: COLORS.secondary, fontSize: 12, textAlign: "center" },
  monitorControlSafe: {
    padding: 11, borderRadius: 10, backgroundColor: "rgba(16,185,129,0.12)",
    borderWidth: 1, borderColor: "rgba(16,185,129,0.32)",
  },
  monitorControlSafeText: { color: COLORS.green, fontSize: 13, fontWeight: "800", textAlign: "center" },
  monitorControlError: { color: COLORS.red, fontSize: 12, fontWeight: "700", textAlign: "center" },
  actionPressed: { backgroundColor: "#17264A", borderColor: "rgba(26,86,219,0.5)" },
});
