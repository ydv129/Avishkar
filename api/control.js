import { get, put } from "@vercel/blob";

const CONTROL_PATH = "control.json";

function cors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "x-api-key, Content-Type");
}

function blobStorageConfigured() {
  return Boolean(
    process.env.BLOB_READ_WRITE_TOKEN
    || (process.env.VERCEL_OIDC_TOKEN && process.env.BLOB_STORE_ID),
  );
}

function isStatus(value) {
  return value === "START" || value === "STOP";
}

function isControlRecord(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  return isStatus(value.status)
    && (value.updatedAt === undefined || typeof value.updatedAt === "string")
    && (value.observedStatus === undefined || value.observedStatus === null || isStatus(value.observedStatus))
    && (value.observedAt === undefined || value.observedAt === null || typeof value.observedAt === "string");
}

async function readControl() {
  let result;
  try {
    result = await get(CONTROL_PATH, { access: "private", useCache: false });
  } catch (error) {
    if (
      typeof error === "object"
      && error !== null
      && (
        error.name === "BlobNotFound"
        || error.name === "BlobNotFoundError"
        || error.code === "NOT_FOUND"
        || error.code === "BlobNotFound"
        || error.code === "BlobNotFoundError"
        || error.code === "BLOB_NOT_FOUND"
        || error.status === 404
        || error.statusCode === 404
        || (
          typeof error.message === "string"
          && (
            error.message.toLowerCase().includes("not found")
            || error.message.toLowerCase().includes("no such")
          )
        )
      )
    ) {
      return null;
    }
    throw error;
  }
  if (!result) return null;
  if (result.statusCode === 404) return null;
  if (result.statusCode !== 200 || !result.stream) {
    throw new Error("Control data could not be read");
  }
  let value;
  try {
    const text = await new Response(result.stream).text();
    value = JSON.parse(text);
  } catch (error) {
    throw new Error("Stored control data has an invalid format", { cause: error });
  }
  if (!isControlRecord(value)) throw new Error("Stored control data has an invalid format");
  return value;
}

async function writeControl(control) {
  await put(CONTROL_PATH, JSON.stringify(control), {
    access: "private",
    addRandomSuffix: false,
    allowOverwrite: true,
    contentType: "application/json",
    cacheControlMaxAge: 0,
  });
}

function isAuthorized(req) {
  return Boolean(
    process.env.NETGUARD_API_KEY
    && req.headers["x-api-key"] === process.env.NETGUARD_API_KEY,
  );
}

export default async function handler(req, res) {
  try {
    cors(res);
    if (req.method === "OPTIONS") return res.status(200).end();
    if (req.method !== "GET" && req.method !== "POST") {
      return res.status(405).json({ error: "Method not allowed" });
    }
    if (!isAuthorized(req)) return res.status(401).json({ error: "Unauthorized" });
    if (!blobStorageConfigured()) {
      return res.status(503).json({ error: "Private Blob storage is not configured" });
    }

    const current = await readControl();
    if (req.method === "GET") {
      return res.status(200).json(current ?? { status: "START" });
    }

    if (typeof req.body !== "object" || req.body === null || Array.isArray(req.body)) {
      return res.status(400).json({ error: "Invalid control request" });
    }
    const body = req.body;
    if (!isStatus(body.status)) {
      return res.status(400).json({ error: "status must be START or STOP" });
    }

    if (body.observedStatus !== undefined) {
      if (body.observedStatus !== null && !isStatus(body.observedStatus)) {
        return res.status(400).json({ error: "observedStatus must be START, STOP, or null" });
      }
      const desired = current?.status ?? "START";
      if (
        body.status !== desired
        || (body.observedStatus !== null && body.observedStatus !== desired)
      ) {
        return res.status(409).json({ error: "Observed status does not match requested status" });
      }
      const now = new Date().toISOString();
      const acknowledged = {
        status: desired,
        updatedAt: current?.updatedAt ?? now,
        observedStatus: body.observedStatus,
        observedAt: body.observedStatus === null ? null : now,
      };
      await writeControl(acknowledged);
      return res.status(200).json(acknowledged);
    }

    const saved = {
      status: body.status,
      updatedAt: new Date().toISOString(),
      observedStatus: null,
      observedAt: null,
    };
    await writeControl(saved);
    return res.status(200).json(saved);
  } catch (error) {
    console.error("[control] Control state request failed", error);
    return res.status(502).json({ error: "Control state is unavailable" });
  }
}
