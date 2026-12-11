import { getNeon } from "../src/server/neon.js";

const DEVICE_ONLINE_WINDOW_MS = 5 * 60 * 1000;

function cors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "x-api-key, Content-Type");
}

function isAuthorized(req) {
  return Boolean(
    process.env.NETGUARD_API_KEY
    && req.headers["x-api-key"] === process.env.NETGUARD_API_KEY,
  );
}

function safeNumber(value, field) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0) {
    throw new Error(`Stored ${field} is outside the safe integer range`);
  }
  return number;
}

function asIsoString(value) {
  return value == null ? null : new Date(value).toISOString();
}

export default async function handler(req, res) {
  cors(res);
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "GET") return res.status(405).json({ error: "Method not allowed" });
  if (!process.env.NETGUARD_API_KEY) {
    return res.status(503).json({ error: "API authentication is not configured" });
  }
  if (!isAuthorized(req)) return res.status(401).json({ error: "Unauthorized" });
  if (!process.env.DATABASE_URL) {
    return res.status(503).json({ error: "Database is not configured" });
  }

  try {
    const sql = getNeon();
    const [deviceRows, alertRows] = await Promise.all([
      sql`
        SELECT
          mac, name, ip_address, reachable, first_seen, last_seen, updated_at,
          bytes, received_bytes, transmitted_bytes,
          daily_bytes
        FROM devices
        ORDER BY mac
      `,
      sql`
        SELECT id, event_type, mac, name, bytes, "at", push_delivered
        FROM alerts
        ORDER BY "at" DESC
      `,
    ]);
    const now = Date.now();
    const devices = deviceRows.map((device) => {
      const lastSeen = asIsoString(device.last_seen);
      const lastSeenAt = lastSeen === null ? Number.NaN : Date.parse(lastSeen);
      const age = now - lastSeenAt;
      const recentlySeen = Number.isFinite(age) && age >= -30_000 && age <= DEVICE_ONLINE_WINDOW_MS;
      return {
        id: device.mac,
        mac: device.mac,
        mac_address: device.mac,
        name: device.name,
        hostname: device.name,
        ip_address: device.ip_address ?? "",
        reachable: typeof device.reachable === "boolean"
          ? device.reachable && recentlySeen
          : null,
        first_seen: asIsoString(device.first_seen),
        last_seen: lastSeen,
        updated_at: asIsoString(device.updated_at),
        bytes: safeNumber(device.daily_bytes, "daily bytes"),
        bytes_total: safeNumber(device.bytes, "total bytes"),
        daily_bytes: safeNumber(device.daily_bytes, "daily bytes"),
        received_bytes: safeNumber(device.received_bytes, "received bytes"),
        transmitted_bytes: safeNumber(device.transmitted_bytes, "transmitted bytes"),
      };
    });
    const received = safeNumber(
      devices.reduce((total, device) => total + device.received_bytes, 0),
      "combined received bytes",
    );
    const transmitted = safeNumber(
      devices.reduce((total, device) => total + device.transmitted_bytes, 0),
      "combined transmitted bytes",
    );
    const alerts = alertRows.map((alert) => ({
      id: alert.id,
      event_type: alert.event_type,
      mac: alert.mac,
      name: alert.name,
      bytes: safeNumber(alert.bytes, "alert bytes"),
      at: asIsoString(alert.at),
      push_delivered: alert.push_delivered,
    }));
    return res.status(200).json({
      devices,
      alerts,
      source: deviceRows.length > 0 ? "uno-wifi" : null,
      interfaces: [{
        interface: "wlan0",
        received_bytes: received,
        transmitted_bytes: transmitted,
      }],
    });
  } catch (error) {
    console.error("[usage] Wi-Fi usage request failed", error);
    return res.status(502).json({ error: "Wi-Fi usage data is unavailable" });
  }
}
