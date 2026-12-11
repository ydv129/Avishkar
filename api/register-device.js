function cors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "x-api-key, Content-Type");
}

async function handleRegisterDevice(req, res) {
  cors(res);
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  if (!process.env.NETGUARD_API_KEY) {
    return res.status(503).json({ error: "API authentication is not configured" });
  }
  if (req.headers["x-api-key"] !== process.env.NETGUARD_API_KEY) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  if (!process.env.DATABASE_URL) {
    return res.status(503).json({ error: "Database is not configured" });
  }
  if (
    typeof req.body !== "object"
    || req.body === null
    || Array.isArray(req.body)
    || !("token" in req.body)
    || typeof req.body.token !== "string"
    || req.body.token.length === 0
    || req.body.token.length > 1024
  ) {
    return res.status(400).json({ error: "A valid push token is required" });
  }

  const { registerPushToken } = await import("../src/server/push.js");
  const registered = await registerPushToken(req.body.token);
  return res.status(200).json({ registered });
}

export default async function handler(req, res) {
  try {
    return await handleRegisterDevice(req, res);
  } catch (error) {
    console.error("[register-device] Push token storage failed", error);
    return res.status(502).json({ error: "Push token could not be stored" });
  }
}
