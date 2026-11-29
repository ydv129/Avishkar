import { get, put } from "@vercel/blob";
import { isIP } from "node:net";

const TELEMETRY_PATH = "netguard/router-telemetry.json";
const SAMPLE_LIMIT = 20;

function cors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "x-api-key, Content-Type");
}

function parseCounter(value) {
  const parsed = typeof value === "number"
    ? value
    : typeof value === "string" && /^\d+$/.test(value)
      ? Number(value)
      : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error("Gateway returned an invalid interface counter");
  }
  return parsed;
}

function parseInterface(value) {
  if (typeof value === "string") {
    const name = value.match(/(?:interface|name)='([^']+)'/)?.[1];
    const received = value.match(/(?:received_bytes|rx_bytes)=(\d+)/)?.[1];
    const transmitted = value.match(/(?:transmitted_bytes|sent_bytes|tx_bytes)=(\d+)/)?.[1];
    if (!name || received === undefined || transmitted === undefined) {
      throw new Error("Gateway returned an invalid interface record");
    }
    return {
      interface: name,
      received_bytes: parseCounter(received),
      transmitted_bytes: parseCounter(transmitted),
    };
  }

  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Gateway returned an invalid interface record");
  }
  const entry = value;
  const name = entry.interface ?? entry.name ?? entry.iface;
  const received = entry.received_bytes ?? entry.rx_bytes;
  const transmitted = entry.transmitted_bytes ?? entry.sent_bytes ?? entry.tx_bytes;
  if (typeof name !== "string" || !name.trim()) {
    throw new Error("Gateway returned an interface without a name");
  }
  return {
    interface: name.trim(),
    received_bytes: parseCounter(received),
    transmitted_bytes: parseCounter(transmitted),
  };
}

function blobStorageConfigured() {
  return Boolean(
    process.env.BLOB_READ_WRITE_TOKEN
    || (process.env.VERCEL_OIDC_TOKEN && process.env.BLOB_STORE_ID),
  );
}

async function readTelemetry() {
  const result = await get(TELEMETRY_PATH, { access: "private", useCache: false });
  if (!result) return null;
  if (result.statusCode !== 200 || !result.stream) {
    throw new Error("Router telemetry blob could not be read");
  }
  const body = await new Response(result.stream).json();
  if (typeof body !== "object" || body === null || !Array.isArray(body.devices)) {
    throw new Error("Stored router telemetry is invalid");
  }
  return body;
}

function normalizeDevice(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Invalid router device record");
  }
  const mac = typeof value.mac === "string" ? value.mac.trim().toLowerCase() : "";
  const ip = typeof value.ip === "string" ? value.ip.trim() : "";
  const hostname = typeof value.hostname === "string" ? value.hostname.trim() : "";
  const bytesTotal = value.bytes_total;
  const dailyBytes = value.daily_bytes;
  const liveKbps = value.live_kbps;
  if (!/^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(mac)) {
    throw new Error("Router device has an invalid MAC address");
  }
  if (!isIP(ip)) {
    throw new Error("Router device has an invalid IP address");
  }
  if (
    !Number.isSafeInteger(bytesTotal) || bytesTotal < 0
    || !Number.isSafeInteger(dailyBytes) || dailyBytes < 0
  ) {
    throw new Error("Router device has an invalid byte counter");
  }
  if (typeof liveKbps !== "number" || !Number.isFinite(liveKbps) || liveKbps < 0) {
    throw new Error("Router device has an invalid live rate");
  }
  if (typeof value.warn !== "boolean" || typeof value.online !== "boolean") {
    throw new Error("Router device is missing status fields");
  }
  if (
    typeof value.first_seen !== "string"
    || (value.first_seen && Number.isNaN(Date.parse(value.first_seen)))
    || typeof value.last_seen !== "string"
    || (value.last_seen && Number.isNaN(Date.parse(value.last_seen)))
  ) {
    throw new Error("Router device has invalid seen timestamps");
  }
  return {
    mac,
    ip,
    hostname,
    bytes_total: bytesTotal,
    daily_bytes: dailyBytes,
    live_kbps: liveKbps,
    warn: value.warn,
    online: value.online,
    first_seen: value.first_seen,
    last_seen: value.last_seen,
  };
}

function normalizeBatch(body) {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new Error("Telemetry body must be an object");
  }
  if (body.source !== "uno-wifi" || !Array.isArray(body.devices) || body.devices.length > 512) {
    throw new Error("Telemetry source or device list is invalid");
  }
  const sampledAt = body.sampled_at;
  if (typeof sampledAt !== "string" || Number.isNaN(Date.parse(sampledAt))) {
    throw new Error("Telemetry sample time is invalid");
  }
  const devices = body.devices.map(normalizeDevice);
  if (new Set(devices.map((device) => device.mac)).size !== devices.length) {
    throw new Error("Telemetry contains duplicate MAC addresses");
  }
  return { sampledAt, devices };
}

function mergeTelemetry(current, sampledAt, incomingDevices) {
  const existing = new Map(
    (Array.isArray(current?.devices) ? current.devices : [])
      .filter((device) => typeof device?.mac === "string")
      .map((device) => [device.mac.toLowerCase(), device]),
  );
  const incomingMacs = new Set(incomingDevices.map((device) => device.mac));

  for (const device of incomingDevices) {
    const previous = existing.get(device.mac);
    const samples = Array.isArray(previous?.samples) ? previous.samples : [];
    const nextSample = {
      at: sampledAt,
      bytes_total: device.bytes_total,
      daily_bytes: device.daily_bytes,
      live_kbps: device.live_kbps,
      online: device.online,
    };
    const nextSamples = [
      ...samples.filter((sample) => sample?.at !== sampledAt),
      nextSample,
    ].sort((left, right) => Date.parse(left.at) - Date.parse(right.at)).slice(-SAMPLE_LIMIT);
    existing.set(device.mac, {
      ...previous,
      ...device,
      samples: nextSamples,
    });
  }

  for (const [mac, device] of existing) {
    if (!incomingMacs.has(mac)) {
      existing.set(mac, { ...device, online: false, live_kbps: 0 });
    }
  }

  return {
    source: "uno-wifi",
    sampled_at: sampledAt,
    devices: [...existing.values()].sort((left, right) => left.mac.localeCompare(right.mac)),
  };
}

async function writeTelemetry(telemetry) {
  await put(TELEMETRY_PATH, JSON.stringify(telemetry), {
    access: "private",
    addRandomSuffix: false,
    allowOverwrite: true,
    contentType: "application/json",
    cacheControlMaxAge: 60,
  });
}

async function legacyUsage(res) {
  const gatewayUrl = process.env.NETGUARD_GATEWAY_URL;
  if (!gatewayUrl || !process.env.NETGUARD_GATEWAY_TOKEN) {
    return res.status(200).json({
      devices: [],
      message: "No devices on UNO-NetGuard yet",
      source: "unavailable",
      interfaces: [],
      measurementScope: "unavailable",
    });
  }
  const response = await fetch(new URL(`${gatewayUrl.replace(/\/+$/, "")}/status`), {
    headers: { "x-api-key": process.env.NETGUARD_GATEWAY_TOKEN },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    return res.status(502).json({ error: "Gateway usage source returned an error" });
  }
  const data = await response.json();
  const interfaces = data?.bandwidth?.interfaces;
  if (!Array.isArray(interfaces)) {
    return res.status(502).json({ error: "Gateway interface counters are unavailable" });
  }
  const parsedInterfaces = interfaces.map(parseInterface);
  if (parsedInterfaces.length === 0) {
    return res.status(502).json({ error: "Gateway returned no interface counters" });
  }
  return res.status(200).json({
    interfaces: parsedInterfaces.map((item) => ({
      ...item,
      received: item.received_bytes,
      transmitted: item.transmitted_bytes,
    })),
    measurementScope: "uno-interface",
    perDeviceUsage: {
      available: false,
      reason: "This Uno client only measures its own interface; router telemetry is required for per-device totals.",
    },
  });
}

export default async function handler(req, res) {
  cors(res);
  if (req.method === "OPTIONS") return res.status(200).end();
  if (!["GET", "POST"].includes(req.method)) return res.status(405).json({ error: "Method not allowed" });

  if (req.method === "POST") {
    if (!process.env.NETGUARD_INGEST_API_KEY) {
      return res.status(503).json({ error: "Telemetry ingestion authentication is not configured" });
    }
    if (req.headers["x-api-key"] !== process.env.NETGUARD_INGEST_API_KEY) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    if (!blobStorageConfigured()) {
      return res.status(503).json({ error: "Vercel Blob telemetry storage is not configured" });
    }
    let batch;
    try {
      batch = normalizeBatch(req.body);
    } catch (error) {
      return res.status(400).json({
        error: error instanceof Error ? error.message : "Invalid router telemetry",
      });
    }
    try {
      const { sampledAt, devices } = batch;
      const current = await readTelemetry();
      const telemetry = mergeTelemetry(current, sampledAt, devices);
      await writeTelemetry(telemetry);
      return res.status(202).json({
        accepted: true,
        devices: devices.length,
        sampled_at: sampledAt,
        source: "uno-wifi",
      });
    } catch {
      return res.status(502).json({ error: "Router telemetry could not be stored" });
    }
  }

  if (!process.env.NETGUARD_API_KEY) {
    return res.status(503).json({ error: "API authentication is not configured" });
  }
  if (req.headers["x-api-key"] !== process.env.NETGUARD_API_KEY) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  try {
    if (blobStorageConfigured()) {
      const telemetry = await readTelemetry();
      if (telemetry) {
        const totalBytes = telemetry.devices.reduce(
          (total, device) => total + (Number.isSafeInteger(device.bytes_total) ? device.bytes_total : 0),
          0,
        );
        const liveKbps = telemetry.devices.reduce(
          (total, device) => total + (typeof device.live_kbps === "number" ? device.live_kbps : 0),
          0,
        );
        return res.status(200).json({
          ...telemetry,
          total_bytes: totalBytes,
          live_kbps: liveKbps,
          online_devices: telemetry.devices.filter((device) => device.online === true).length,
          measurementScope: "router-per-device",
        });
      }
    }
    return await legacyUsage(res);
  } catch {
    return res.status(502).json({ error: "Router usage telemetry is unavailable" });
  }
}
