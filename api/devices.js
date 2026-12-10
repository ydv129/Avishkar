import { getNeon } from "../src/server/neon.js";

const DEVICE_ONLINE_WINDOW_MS = 3 * 60 * 1000;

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
    return res.status(503).json({ error: "DATABASE_URL is not configured" });
  }

  try {
    const sql = getNeon();
    const rows = await sql`
      SELECT mac, name, ip_address, reachable, first_seen, last_seen
      FROM devices
      ORDER BY mac
    `;
    const now = Date.now();
    return res.status(200).json({
      devices: rows.map((device) => {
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
        };
      }),
    });
  } catch (error) {
    console.error("[devices] Wi-Fi device request failed", error);
    return res.status(502).json({ error: "Wi-Fi device data is unavailable" });
  }
}
