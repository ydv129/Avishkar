import AsyncStorage from "@react-native-async-storage/async-storage";
import type { DeviceInfo, DeviceSample } from "../../app/index";

const TELEMETRY_HISTORY_KEY = "netguard.telemetry.samples.v1";
const MAX_SAMPLES_PER_DEVICE = 20;
const MIN_IDLE_SAMPLE_GAP_MS = 30_000;

type StoredHistoryMap = Record<string, DeviceSample[]>;

let memoryHistory: StoredHistoryMap | null = null;
let loadPromise: Promise<StoredHistoryMap> | null = null;

const readHistory = async (): Promise<StoredHistoryMap> => {
  if (memoryHistory !== null) return memoryHistory;
  if (loadPromise) return loadPromise;

  loadPromise = (async () => {
    try {
      const raw = await AsyncStorage.getItem(TELEMETRY_HISTORY_KEY);
      if (!raw) {
        memoryHistory = {};
        return memoryHistory;
      }
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        memoryHistory = {};
        return memoryHistory;
      }
      const sanitized: StoredHistoryMap = {};
      for (const [mac, entries] of Object.entries(parsed)) {
        if (!Array.isArray(entries)) continue;
        const valid = entries.filter((item): item is DeviceSample =>
          typeof item === "object"
          && item !== null
          && typeof (item as DeviceSample).at === "number"
          && Number.isFinite((item as DeviceSample).at)
          && typeof (item as DeviceSample).bytesTotal === "number"
          && Number.isSafeInteger((item as DeviceSample).bytesTotal)
          && (item as DeviceSample).bytesTotal >= 0
          && typeof (item as DeviceSample).dailyBytes === "number"
          && Number.isSafeInteger((item as DeviceSample).dailyBytes)
          && (item as DeviceSample).dailyBytes >= 0
          && typeof (item as DeviceSample).liveKbps === "number"
          && Number.isFinite((item as DeviceSample).liveKbps)
          && (item as DeviceSample).liveKbps >= 0
        );
        if (valid.length > 0) {
          sanitized[mac.toLowerCase()] = valid.slice(-MAX_SAMPLES_PER_DEVICE);
        }
      }
      memoryHistory = sanitized;
      return memoryHistory;
    } catch {
      memoryHistory = {};
      return memoryHistory;
    } finally {
      loadPromise = null;
    }
  })();

  return loadPromise;
};

export const recordAndEnrichTelemetry = async (
  devices: ReadonlyArray<DeviceInfo>,
  now = Date.now(),
): Promise<ReadonlyArray<DeviceInfo>> => {
  const history = await readHistory();
  let dirty = false;

  const enriched = devices.map((device) => {
    const key = device.macAddress.trim().toLowerCase();
    if (!key) return device;

    if (device.samples.length > 0) {
      history[key] = [...device.samples].slice(-MAX_SAMPLES_PER_DEVICE);
      dirty = true;
      return device;
    }

    const existing = history[key] ?? [];
    if (device.bytesTotal === null) {
      return existing.length > 0
        ? { ...device, samples: existing, liveKbps: existing[existing.length - 1]?.liveKbps ?? device.liveKbps }
        : device;
    }

    const updatedMs = device.updatedAt ? Date.parse(device.updatedAt) : Number.NaN;
    const sampleAt = Number.isFinite(updatedMs) && updatedMs > 0
      ? Math.max(updatedMs, (existing[existing.length - 1]?.at ?? 0))
      : now;
    const effectiveAt = existing.length > 0 && sampleAt <= existing[existing.length - 1].at
      ? now
      : sampleAt;
    const previous = existing[existing.length - 1];
    const dailyBytes = device.dailyBytes ?? 0;

    if (!previous) {
      const firstSample: DeviceSample = {
        at: effectiveAt,
        bytesTotal: device.bytesTotal,
        dailyBytes,
        liveKbps: device.liveKbps ?? 0,
      };
      history[key] = [firstSample];
      dirty = true;
      return { ...device, samples: history[key], liveKbps: firstSample.liveKbps };
    }

    const elapsedMs = effectiveAt - previous.at;
    const counterChanged = device.bytesTotal !== previous.bytesTotal || dailyBytes !== previous.dailyBytes;
    if (elapsedMs > 0 && (counterChanged || elapsedMs >= MIN_IDLE_SAMPLE_GAP_MS)) {
      const deltaBytes = device.bytesTotal >= previous.bytesTotal
        ? device.bytesTotal - previous.bytesTotal
        : 0;
      const elapsedSeconds = elapsedMs / 1000;
      const measuredKbps = elapsedSeconds > 0 ? (deltaBytes * 8) / elapsedSeconds / 1000 : 0;
      const nextSample: DeviceSample = {
        at: effectiveAt,
        bytesTotal: device.bytesTotal,
        dailyBytes,
        liveKbps: Number.isFinite(measuredKbps) && measuredKbps >= 0 ? measuredKbps : 0,
      };
      history[key] = [...existing, nextSample].slice(-MAX_SAMPLES_PER_DEVICE);
      dirty = true;
    }

    const currentSamples = history[key] ?? existing;
    const latestRate = currentSamples[currentSamples.length - 1]?.liveKbps ?? device.liveKbps;
    return {
      ...device,
      samples: currentSamples,
      liveKbps: device.liveKbps ?? latestRate ?? null,
    };
  });

  if (dirty) {
    memoryHistory = history;
    void AsyncStorage.setItem(TELEMETRY_HISTORY_KEY, JSON.stringify(history)).catch(() => undefined);
  }

  return enriched;
};
