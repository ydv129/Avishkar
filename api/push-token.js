import { registerPushToken } from "../src/server/push.js";

function cors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "x-api-key, Content-Type");
}

function isAuthorized(req) {
  return Boolean(
    process.env.NETGUARD_API_KEY
    && req.headers["x-api-key"] === process.env.NETGUARD_API_KEY,
  );
}

export default async function handler(req, res) {
  cors(res);
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  if (!process.env.NETGUARD_API_KEY) {
    return res.status(503).json({ error: "API authentication is not configured" });
  }
  if (!isAuthorized(req)) return res.status(401).json({ error: "Unauthorized" });
  if (!process.env.DATABASE_URL) {
    return res.status(503).json({ error: "Database is not configured" });
  }

  const token = typeof req.body === "object" && req.body !== null && !Array.isArray(req.body)
    ? req.body.token
    : null;
  if (typeof token !== "string" || token.trim().length === 0 || token.trim().length > 1024) {
    return res.status(400).json({ error: "Valid push token is required" });
  }

  try {
    const inserted = await registerPushToken(token.trim());
    return res.status(200).json({ registered: true, inserted });
  } catch (error) {
    console.error("[push-token] Failed to register push token", error);
    return res.status(502).json({ error: "Push token registration unavailable" });
  }
}
