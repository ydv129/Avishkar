import { useEffect, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { apiConfig } from "./apiConfig";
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
  const { base, controlKey } = apiConfig();
  if (!base || !controlKey) throw new Error("Monitor control unavailable");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: {
        "x-api-key": controlKey,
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
    throw new Error("Invalid control state");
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

export function MonitorControl() {
  const [phase, setPhase] = useState<ControlPhase>("CHECKING");
  const phaseRef = useRef(phase);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);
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
        setSyncNotice(null);

        if (currentPhase === "CHECKING") {
          if (control.status === "START" && control.observedStatus === "START") {
            setPhase("RUNNING");
          } else if (control.status === "START") {
            setPhase("STARTING");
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
          if (control.status === "START" && control.observedStatus === "START") {
            setPhase("RUNNING");
          } else if (control.status === "STOPPED") {
            setCycleStartedAt(Date.now());
            setStopElapsedSeconds(0);
            setPhase(control.observedStatus === "STOPPED" ? "STOPPED" : "WAITING");
          }
          return;
        }

        if (control.status === "STOPPED" && control.observedStatus === "STOPPED") {
          setPhase("STOPPED");
          setCycleStartedAt(null);
        } else if (control.status === "START") {
          setPhase("RUNNING");
        }
      } catch (caught) {
        console.warn("Monitor control sync deferred:", caught);
        if (active && phaseRef.current === "CHECKING") {
          setSyncNotice("Syncing with monitor service…");
        }
      } finally {
        busy = false;
      }
    };

    void poll();
    const interval = setInterval(() => void poll(), 10_000);
    return () => {
      active = false;
      clearInterval(interval);
    };
  }, [cycleStartedAt, shouldPoll]);

  const changeStatus = async (status: RequestedStatus): Promise<void> => {
    setSyncNotice(null);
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
      console.warn("Monitor control update deferred:", caught);
      setSyncNotice("Unable to apply right now. Retrying automatically…");
    }
  };

  const disabled = phase === "CHECKING" || phase === "STOPPING" || phase === "WAITING" || phase === "STARTING";
  const buttonText = phase === "RUNNING"
    ? "STOP MONITORING"
    : phase === "STOPPED"
      ? "START MONITORING"
      : phase === "STOPPING"
        ? `Stopping… ${Math.max(0, 30 - stopElapsedSeconds)}s left`
        : phase === "WAITING"
          ? "Waiting for Uno…"
          : phase === "STARTING"
            ? "Starting monitor…"
            : "Checking monitor status…";
  const subText = phase === "RUNNING"
    ? "Packet monitor mode is active. Switch off to allow SSH."
    : phase === "STOPPED"
      ? "Shared mode is active. Uno switches to monitor mode within ~10s of starting."
      : phase === "STOPPING"
        ? "Uno will switch to shared mode on its next poll. Keep hotspot ON."
        : phase === "WAITING"
          ? stopElapsedSeconds >= 90
            ? "Finishing current monitor window before switching to shared mode."
            : "Waiting for Uno confirmation. Keep hotspot ON."
          : phase === "STARTING"
            ? "Waiting for Uno to confirm monitor mode (polls every 10s)…"
            : syncNotice ?? "Checking current monitor state";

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
          <Text style={styles.monitorControlSafeText}>Shared mode active. SSH access is available.</Text>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  monitorControlCard: {
    gap: 10, padding: 14, marginTop: 12, marginBottom: 8, borderRadius: 16,
    backgroundColor: COLORS.card, borderWidth: 1, borderColor: COLORS.border,
  },
  monitorControlButton: {
    minHeight: 48, alignItems: "center", justifyContent: "center", paddingHorizontal: 14,
    borderRadius: 12, backgroundColor: COLORS.blue,
  },
  monitorControlRunning: { backgroundColor: COLORS.red },
  monitorControlStopped: { backgroundColor: COLORS.green },
  monitorControlDisabled: { backgroundColor: "#475569" },
  monitorControlButtonText: { color: COLORS.white, fontSize: 14, fontWeight: "800", textAlign: "center", letterSpacing: 0.4 },
  monitorControlSubText: { color: COLORS.secondary, fontSize: 12, textAlign: "center", lineHeight: 17 },
  monitorControlSafe: {
    padding: 10, borderRadius: 10, backgroundColor: "rgba(34,197,94,0.12)",
    borderWidth: 1, borderColor: "rgba(34,197,94,0.3)",
  },
  monitorControlSafeText: { color: COLORS.green, fontSize: 12, fontWeight: "700", textAlign: "center" },
  actionPressed: { opacity: 0.85 },
});
