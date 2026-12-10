import { get } from "@vercel/blob";

const USAGE_SUMMARY_PATH = "netguard/usage-summary.json";
const ALERTS_LOG_PATH = "netguard/alerts-log.json";

function cors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "x-api-key, Content-Type");
}

function blobStorageConfigured() {
  return Boolean(
    process.env.BLOB_READ_WRITE_TOKEN
    || (process.env.VERCEL_OIDC_TOKEN && process.env.BLOB_STORE_ID),
  );
}

async function readJson(path, validate) {
  const result = await get(path, { access: "private", useCache: false });
  if (!result) return null;
  if (result.statusCode !== 200 || !result.stream) {
    throw new Error(`Private Blob object ${path} could not be read`);
  }
  const body = await new Response(result.stream).json();
  if (!validate(body)) throw new Error(`Private Blob object ${path} has an invalid format`);
  return body;
}

export default async function handler(req, res) {
  cors(res);
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "GET") return res.status(405).json({ error: "Method not allowed" });
  if (!process.env.NETGUARD_API_KEY) {
    return res.status(503).json({ error: "API authentication is not configured" });
  }
  if (req.headers["x-api-key"] !== process.env.NETGUARD_API_KEY) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  if (!blobStorageConfigured()) {
    return res.status(503).json({ error: "Private Blob storage is not configured" });
  }

  try {
    const summary = await readJson(
      USAGE_SUMMARY_PATH,
      (value) => typeof value === "object" && value !== null && Array.isArray(value.devices),
    );
    const alerts = await readJson(ALERTS_LOG_PATH, Array.isArray);
    const devices = (summary?.devices ?? []).map((device) => ({
      id: device.mac,
      mac: device.mac,
      mac_address: device.mac,
      name: device.name,
      hostname: device.name,
      ip_address: typeof device.ip_address === "string" ? device.ip_address : "",
      reachable: typeof device.reachable === "boolean" ? device.reachable : null,
      first_seen: typeof device.first_seen === "string" ? device.first_seen : null,
      last_seen: typeof device.last_seen === "string" ? device.last_seen : null,
      bytes: device.daily_bytes,
      bytes_total: device.bytes,
      daily_bytes: device.daily_bytes,
      received_bytes: device.received_bytes,
      transmitted_bytes: device.transmitted_bytes,
      daily_received_bytes: device.daily_received_bytes,
      daily_transmitted_bytes: device.daily_transmitted_bytes,
    }));
    const received = (summary?.devices ?? []).reduce(
      (total, device) => total + device.received_bytes,
      0,
    );
    const transmitted = (summary?.devices ?? []).reduce(
      (total, device) => total + device.transmitted_bytes,
      0,
    );
    return res.status(200).json({
      devices,
      alerts: alerts ?? [],
      source: summary ? "uno-wifi" : null,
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
