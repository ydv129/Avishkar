import { get } from "@vercel/blob";

const USAGE_SUMMARY_PATH = "netguard/usage-summary.json";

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
    const result = await get(USAGE_SUMMARY_PATH, { access: "private", useCache: false });
    if (!result) return res.status(200).json({ devices: [] });
    if (result.statusCode !== 200 || !result.stream) {
      return res.status(502).json({ error: "Wi-Fi device data could not be read" });
    }
    const summary = await new Response(result.stream).json();
    if (typeof summary !== "object" || summary === null || !Array.isArray(summary.devices)) {
      return res.status(502).json({ error: "Stored Wi-Fi device data is invalid" });
    }
    return res.status(200).json({
      devices: summary.devices.map((device) => ({
        id: device.mac,
        mac: device.mac,
        mac_address: device.mac,
        name: device.name,
        hostname: device.name,
      })),
    });
  } catch (error) {
    console.error("[devices] Wi-Fi device request failed", error);
    return res.status(502).json({ error: "Wi-Fi device data is unavailable" });
  }
}
