import { get, put } from "@vercel/blob";
import { randomUUID } from "node:crypto";
import { sendPushNotification } from "../src/cloud/push";

const USAGE_SUMMARY_PATH = "netguard/usage-summary.json";
const ALERTS_LOG_PATH = "netguard/alerts-log.json";
const MAC_PATTERN = /^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/;
const DAILY_ALERT_LIMIT_BYTES = 2 * 1024 ** 3;

interface ApiRequest {
  method?: string;
  headers: Record<string, string | string[] | undefined>;
  body?: unknown;
}

interface ApiResponse {
  setHeader(name: string, value: string): void;
  status(code: number): ApiResponse;
  json(body: unknown): ApiResponse;
  end(): ApiResponse;
}

interface IncomingDevice {
  mac: string;
  bytes: number;
  received_bytes: number;
  transmitted_bytes: number;
  name?: string;
}

interface UsageDevice extends IncomingDevice {
  name: string;
  daily_bytes: number;
  daily_received_bytes: number;
  daily_transmitted_bytes: number;
  daily_date: string;
  alerted: boolean;
  updated_at: string;
}

interface UsageSummary {
  devices: UsageDevice[];
  event_ids: string[];
}

interface AlertRecord {
  id: string;
  event_type: string;
  mac: string;
  name: string;
  bytes: number;
  at: string;
  push_delivered?: boolean;
}

function cors(res: ApiResponse): void {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "x-api-key, Content-Type");
}

function blobStorageConfigured(): boolean {
  return Boolean(
    process.env.BLOB_READ_WRITE_TOKEN
    || (process.env.VERCEL_OIDC_TOKEN && process.env.BLOB_STORE_ID),
  );
}

async function readJson<T>(
  path: string,
  validate: (value: unknown) => value is T,
  emptyValue: T,
): Promise<T> {
  const result = await get(path, { access: "private", useCache: false });
  if (!result) return emptyValue;
  if (result.statusCode !== 200 || !result.stream) {
    throw new Error(`Private Blob object ${path} could not be read`);
  }
  const value: unknown = await new Response(result.stream).json();
  if (!validate(value)) throw new Error(`Private Blob object ${path} has an invalid format`);
  return value;
}

function isUsageDevice(value: unknown): value is UsageDevice {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const device = value as Record<string, unknown>;
  return typeof device.mac === "string"
    && typeof device.name === "string"
    && safeBytes(device.bytes)
    && safeBytes(device.received_bytes)
    && safeBytes(device.transmitted_bytes)
    && safeBytes(device.daily_bytes)
    && safeBytes(device.daily_received_bytes)
    && safeBytes(device.daily_transmitted_bytes)
    && typeof device.daily_date === "string"
    && typeof device.alerted === "boolean"
    && typeof device.updated_at === "string";
}

const isSummary = (value: unknown): value is UsageSummary => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const summary = value as Record<string, unknown>;
  return Array.isArray(summary.devices)
    && summary.devices.every(isUsageDevice)
    && Array.isArray(summary.event_ids)
    && summary.event_ids.every((eventId) => typeof eventId === "string");
};

const isAlertLog = (value: unknown): value is AlertRecord[] =>
  Array.isArray(value)
  && value.every((alert) =>
    typeof alert === "object"
    && alert !== null
    && typeof alert.id === "string"
    && typeof alert.event_type === "string"
    && typeof alert.mac === "string"
    && typeof alert.name === "string"
    && typeof alert.bytes === "number"
    && Number.isSafeInteger(alert.bytes)
    && alert.bytes >= 0
    && typeof alert.at === "string"
    && (alert.push_delivered === undefined || typeof alert.push_delivered === "boolean")
  );

function safeBytes(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function parseDevice(value: unknown): IncomingDevice {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Invalid device record");
  }
  const candidate = value as Record<string, unknown>;
  const mac = typeof candidate.mac === "string" ? candidate.mac.toLowerCase() : "";
  const bytes = candidate.bytes;
  const receivedBytes = candidate.received_bytes ?? bytes;
  const transmittedBytes = candidate.transmitted_bytes ?? 0;
  if (!MAC_PATTERN.test(mac)) throw new Error("Invalid device MAC address");
  if (
    !safeBytes(bytes)
    || !safeBytes(receivedBytes)
    || !safeBytes(transmittedBytes)
    || (receivedBytes as number) + (transmittedBytes as number) !== bytes
  ) {
    throw new Error("Invalid per-device byte counts");
  }
  if (candidate.name !== undefined && typeof candidate.name !== "string") {
    throw new Error("Invalid device name");
  }
  return {
    mac,
    bytes,
    received_bytes: receivedBytes,
    transmitted_bytes: transmittedBytes,
    ...(typeof candidate.name === "string" && candidate.name.trim()
      ? { name: candidate.name.trim().slice(0, 128) }
      : {}),
  };
}

function parsePayload(body: unknown): {
  eventId: string;
  eventType: "routine_report" | "spike_alert";
  devices: IncomingDevice[];
  spikeMac?: string;
  spikeBytes?: number;
} {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new Error("Request body must be an object");
  }
  const candidate = body as Record<string, unknown>;
  const eventId = candidate.event_id ?? randomUUID();
  const eventType = candidate.event_type;
  if (typeof eventId !== "string" || eventId.length === 0 || eventId.length > 128) {
    throw new Error("Invalid event ID");
  }
  if (eventType !== "routine_report" && eventType !== "spike_alert") {
    throw new Error("Invalid event type");
  }

  let devices: IncomingDevice[];
  if (Array.isArray(candidate.devices)) {
    if (candidate.devices.length > 512) throw new Error("Too many device records");
    devices = candidate.devices.map(parseDevice);
  } else if (typeof candidate.mac === "string" && "bytes" in candidate) {
    devices = [parseDevice({
      mac: candidate.mac,
      bytes: candidate.bytes,
      received_bytes: candidate.received_bytes ?? candidate.bytes,
      transmitted_bytes: candidate.transmitted_bytes ?? 0,
    })];
  } else {
    throw new Error("A device list or MAC byte record is required");
  }
  if (new Set(devices.map((device) => device.mac)).size !== devices.length) {
    throw new Error("Duplicate MAC addresses are not allowed");
  }

  if (eventType === "spike_alert") {
    const spikeMac = typeof candidate.mac === "string" ? candidate.mac.toLowerCase() : "";
    if (!MAC_PATTERN.test(spikeMac) || !safeBytes(candidate.bytes)) {
      throw new Error("Spike alert requires a valid MAC and byte count");
    }
    return { eventId, eventType, devices, spikeMac, spikeBytes: candidate.bytes };
  }
  return { eventId, eventType, devices };
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await put(path, JSON.stringify(value), {
    access: "private",
    addRandomSuffix: false,
    allowOverwrite: true,
    contentType: "application/json",
    cacheControlMaxAge: 0,
  });
}

function corsAuth(req: ApiRequest): boolean {
  return Boolean(
    process.env.NETGUARD_INGEST_API_KEY
    && req.headers["x-api-key"] === process.env.NETGUARD_INGEST_API_KEY,
  );
}

export default async function handler(req: ApiRequest, res: ApiResponse): Promise<ApiResponse> {
  cors(res);
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  if (!process.env.NETGUARD_INGEST_API_KEY) {
    return res.status(503).json({ error: "Telemetry ingestion authentication is not configured" });
  }
  if (!corsAuth(req)) return res.status(401).json({ error: "Unauthorized" });
  if (!blobStorageConfigured()) {
    return res.status(503).json({ error: "Private Blob storage is not configured" });
  }

  let parsed: ReturnType<typeof parsePayload>;
  try {
    parsed = parsePayload(req.body);
  } catch (error) {
    return res.status(400).json({
      error: error instanceof Error ? error.message : "Invalid Wi-Fi stats payload",
    });
  }

  try {
    const summary = await readJson(USAGE_SUMMARY_PATH, isSummary, { devices: [], event_ids: [] });
    const alerts = await readJson(ALERTS_LOG_PATH, isAlertLog, []);
    if (summary.event_ids.includes(parsed.eventId)) {
      if (parsed.eventType === "spike_alert") {
        const savedAlert = alerts.find((alert) => alert.id === `spike:${parsed.eventId}`);
        if (savedAlert && savedAlert.push_delivered !== true) {
          await sendPushNotification(
            "Wi-Fi usage spike",
            `${savedAlert.name} exceeded the 5-second traffic limit.`,
            { mac: savedAlert.mac, bytes: savedAlert.bytes },
          );
          savedAlert.push_delivered = true;
          await writeJson(ALERTS_LOG_PATH, alerts);
        }
      }
      return res.status(200).json({ accepted: true, duplicate: true });
    }

    const now = new Date();
    const nowIso = now.toISOString();
    const day = nowIso.slice(0, 10);
    const devices = new Map(summary.devices.map((device) => [device.mac, device]));
    const newAlerts: AlertRecord[] = [];

    for (const incoming of parsed.devices) {
      const previous = devices.get(incoming.mac);
      const sameDay = previous?.daily_date === day;
      const next: UsageDevice = {
        mac: incoming.mac,
        name: incoming.name ?? previous?.name ?? incoming.mac,
        bytes: (previous?.bytes ?? 0) + incoming.bytes,
        received_bytes: (previous?.received_bytes ?? 0) + incoming.received_bytes,
        transmitted_bytes: (previous?.transmitted_bytes ?? 0) + incoming.transmitted_bytes,
        daily_bytes: (sameDay ? previous?.daily_bytes ?? 0 : 0) + incoming.bytes,
        daily_received_bytes: (sameDay ? previous?.daily_received_bytes ?? 0 : 0)
          + incoming.received_bytes,
        daily_transmitted_bytes: (sameDay ? previous?.daily_transmitted_bytes ?? 0 : 0)
          + incoming.transmitted_bytes,
        daily_date: day,
        alerted: sameDay ? previous?.alerted ?? false : false,
        updated_at: nowIso,
      };

      if (!next.alerted && next.daily_bytes >= DAILY_ALERT_LIMIT_BYTES) {
        next.alerted = true;
        newAlerts.push({
          id: `usage-limit:${next.mac}:${day}`,
          event_type: "usage_limit",
          mac: next.mac,
          name: next.name,
          bytes: next.daily_bytes,
          at: nowIso,
        });
      }
      devices.set(next.mac, next);
    }

    if (parsed.eventType === "spike_alert" && parsed.spikeMac && parsed.spikeBytes !== undefined) {
      const device = devices.get(parsed.spikeMac);
      newAlerts.push({
        id: `spike:${parsed.eventId}`,
        event_type: "spike_alert",
        mac: parsed.spikeMac,
        name: device?.name ?? parsed.spikeMac,
        bytes: parsed.spikeBytes,
        at: nowIso,
        push_delivered: false,
      });
    }

    const nextSummary: UsageSummary = {
      devices: [...devices.values()].sort((left, right) => left.mac.localeCompare(right.mac)),
      event_ids: [...summary.event_ids, parsed.eventId].slice(-256),
    };
    const nextAlerts = [...alerts, ...newAlerts];
    await writeJson(USAGE_SUMMARY_PATH, nextSummary);
    if (newAlerts.length > 0) await writeJson(ALERTS_LOG_PATH, nextAlerts);

    if (parsed.eventType === "spike_alert" && parsed.spikeMac && parsed.spikeBytes !== undefined) {
      await sendPushNotification(
        "Wi-Fi usage spike",
        `${devices.get(parsed.spikeMac)?.name ?? parsed.spikeMac} exceeded the 5-second traffic limit.`,
        { mac: parsed.spikeMac, bytes: parsed.spikeBytes },
      );
      const spikeAlert = nextAlerts.find((alert) => alert.id === `spike:${parsed.eventId}`);
      if (spikeAlert) {
        spikeAlert.push_delivered = true;
        await writeJson(ALERTS_LOG_PATH, nextAlerts);
      }
    }
    return res.status(200).json({ accepted: true });
  } catch (error) {
    console.error("[wifi-stats] Failed to store or deliver Wi-Fi stats", error);
    return res.status(502).json({ error: "Wi-Fi stats could not be stored or delivered" });
  }
}
