import { getNeon } from "../src/server/neon.js";

function cors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "x-api-key, Content-Type");
}

function isStatus(value) {
  return value === "START" || value === "STOPPED";
}

function isAuthorized(req) {
  return Boolean(
    process.env.NETGUARD_API_KEY
    && req.headers["x-api-key"] === process.env.NETGUARD_API_KEY,
  );
}

function formatControl(row) {
  return {
    status: row.status,
    ...(row.updated_at ? { updatedAt: new Date(row.updated_at).toISOString() } : {}),
    observedStatus: row.observed_status ?? null,
    observedAt: row.observed_at ? new Date(row.observed_at).toISOString() : null,
  };
}

async function ensureControlTable(sql) {
  await sql`
    CREATE TABLE IF NOT EXISTS control (
      id integer PRIMARY KEY CHECK (id = 1),
      status text NOT NULL CHECK (status IN ('START', 'STOPPED')),
      "updatedAt" timestamptz NOT NULL DEFAULT now(),
      "observedStatus" text CHECK ("observedStatus" IN ('START', 'STOPPED')),
      "observedAt" timestamptz
    )
  `;
  await sql`ALTER TABLE control ADD COLUMN IF NOT EXISTS "updatedAt" timestamptz NOT NULL DEFAULT now()`;
  await sql`ALTER TABLE control ADD COLUMN IF NOT EXISTS "observedStatus" text`;
  await sql`ALTER TABLE control ADD COLUMN IF NOT EXISTS "observedAt" timestamptz`;
}

async function queryControlRow(sql) {
  const rows = await sql`
    SELECT
      status,
      "updatedAt" AS updated_at,
      "observedStatus" AS observed_status,
      "observedAt" AS observed_at
    FROM control
    WHERE id = 1
    LIMIT 1
  `;
  return rows[0] ?? null;
}

async function readControl(sql) {
  try {
    return await queryControlRow(sql);
  } catch (error) {
    const code = error && typeof error === "object" ? error.code : undefined;
    if (code === "42P01" || code === "42703") {
      await ensureControlTable(sql);
      return await queryControlRow(sql);
    }
    throw error;
  }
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
      return res.status(503).json({ error: "Database is not configured" });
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
      return res.status(400).json({ error: "status must be START or STOPPED" });
    }

    if (body.observedStatus !== undefined) {
      if (body.observedStatus !== null && !isStatus(body.observedStatus)) {
        return res.status(400).json({ error: "observedStatus must be START, STOPPED, or null" });
      }

      const currentStatus = current?.status ?? "START";
      if (body.observedStatus === null) {
        const observedToClear = body.status;
        if (current?.observed_status !== observedToClear) {
          return res.status(409).json({ error: "Observed status does not match the stored status" });
        }
        const rows = await sql`
          UPDATE control
          SET "observedStatus" = NULL, "observedAt" = NULL
          WHERE id = 1 AND "observedStatus" = ${observedToClear}
          RETURNING
            status,
            "updatedAt" AS updated_at,
            "observedStatus" AS observed_status,
            "observedAt" AS observed_at
        `;
        return rows[0]
          ? res.status(200).json(formatControl(rows[0]))
          : res.status(409).json({ error: "Control state changed while acknowledging status" });
      }

      const observedStatus = body.observedStatus;
      if (
        body.status !== currentStatus
        || observedStatus !== currentStatus
      ) {
        return res.status(409).json({ error: "Observed status does not match requested status" });
      }
      const now = new Date().toISOString();
      const rows = await sql`
        UPDATE control
        SET "observedStatus" = ${observedStatus}, "observedAt" = ${now}::timestamptz
        WHERE id = 1 AND status = ${currentStatus}
        RETURNING
          status,
          "updatedAt" AS updated_at,
          "observedStatus" AS observed_status,
          "observedAt" AS observed_at
      `;
      return rows[0]
        ? res.status(200).json(formatControl(rows[0]))
        : res.status(409).json({ error: "Control state changed while acknowledging status" });
    }

    const now = new Date().toISOString();
    const rows = await sql`
      INSERT INTO control (id, status, "updatedAt", "observedStatus", "observedAt")
      VALUES (1, ${body.status}, ${now}::timestamptz, NULL, NULL)
      ON CONFLICT (id) DO UPDATE SET
        status = EXCLUDED.status,
        "updatedAt" = EXCLUDED."updatedAt",
        "observedStatus" = NULL,
        "observedAt" = NULL
      RETURNING
        status,
        "updatedAt" AS updated_at,
        "observedStatus" AS observed_status,
        "observedAt" AS observed_at
    `;
    return res.status(200).json(formatControl(rows[0]));
  } catch (error) {
    console.error("[control] Control state request failed", error);
    return res.status(502).json({ error: "Control state is unavailable" });
  }
}
