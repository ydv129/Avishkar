import { getNeon } from "../src/server/neon.js";

function cors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "x-api-key, Content-Type");
}

function isStatus(value) {
  return value === "START" || value === "STOP";
}

function toDatabaseStatus(status) {
  return status === "STOP" ? "STOPPED" : "START";
}

function toApiStatus(status) {
  return status === "STOPPED" ? "STOP" : "START";
}

function isAuthorized(req) {
  return Boolean(
    process.env.NETGUARD_API_KEY
    && req.headers["x-api-key"] === process.env.NETGUARD_API_KEY,
  );
}

function formatControl(row) {
  return {
    status: toApiStatus(row.status),
    ...(row.updated_at ? { updatedAt: new Date(row.updated_at).toISOString() } : {}),
    observedStatus: row.observed_status ? toApiStatus(row.observed_status) : null,
    observedAt: row.observed_at ? new Date(row.observed_at).toISOString() : null,
  };
}

async function readControl(sql) {
  const rows = await sql`
    SELECT status, updated_at, observed_status, observed_at
    FROM control
    WHERE id = 1
    LIMIT 1
  `;
  return rows[0] ?? null;
}

export default async function handler(req, res) {
  try {
    cors(res);
    if (req.method === "OPTIONS") return res.status(200).end();
    if (req.method !== "GET" && req.method !== "POST") {
      return res.status(405).json({ error: "Method not allowed" });
    }
    if (!isAuthorized(req)) return res.status(401).json({ error: "Unauthorized" });
    if (!process.env.DATABASE_URL) {
      return res.status(503).json({ error: "DATABASE_URL is not configured" });
    }

    const sql = getNeon();
    const current = await readControl(sql);
    if (req.method === "GET") {
      return res.status(200).json(current ? formatControl(current) : { status: "START" });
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

      const currentStatus = current?.status ?? "START";
      if (body.observedStatus === null) {
        const observedToClear = toDatabaseStatus(body.status);
        if (current?.observed_status !== observedToClear) {
          return res.status(409).json({ error: "Observed status does not match the stored status" });
        }
        const rows = await sql`
          UPDATE control
          SET observed_status = NULL, observed_at = NULL
          WHERE id = 1 AND observed_status = ${observedToClear}
          RETURNING status, updated_at, observed_status, observed_at
        `;
        return rows[0]
          ? res.status(200).json(formatControl(rows[0]))
          : res.status(409).json({ error: "Control state changed while acknowledging status" });
      }

      const observedStatus = toDatabaseStatus(body.observedStatus);
      if (
        toDatabaseStatus(body.status) !== currentStatus
        || observedStatus !== currentStatus
      ) {
        return res.status(409).json({ error: "Observed status does not match requested status" });
      }
      const now = new Date().toISOString();
      const rows = await sql`
        UPDATE control
        SET observed_status = ${observedStatus}, observed_at = ${now}::timestamptz
        WHERE id = 1 AND status = ${currentStatus}
        RETURNING status, updated_at, observed_status, observed_at
      `;
      return rows[0]
        ? res.status(200).json(formatControl(rows[0]))
        : res.status(409).json({ error: "Control state changed while acknowledging status" });
    }

    const databaseStatus = toDatabaseStatus(body.status);
    const now = new Date().toISOString();
    const rows = await sql`
      INSERT INTO control (id, status, updated_at, observed_status, observed_at)
      VALUES (1, ${databaseStatus}, ${now}::timestamptz, NULL, NULL)
      ON CONFLICT (id) DO UPDATE SET
        status = EXCLUDED.status,
        updated_at = EXCLUDED.updated_at,
        observed_status = NULL,
        observed_at = NULL
      RETURNING status, updated_at, observed_status, observed_at
    `;
    return res.status(200).json(formatControl(rows[0]));
  } catch (error) {
    console.error("[control] Control state request failed", error);
    return res.status(502).json({ error: "Control state is unavailable" });
  }
}
