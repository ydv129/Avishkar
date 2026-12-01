import { get, put } from "@vercel/blob";

const CONTROL_PATH = "control.json";

type MonitorStatus = "START" | "STOP";

interface ControlRecord {
  status: MonitorStatus;
  updatedAt?: string;
  observedStatus?: MonitorStatus | null;
  observedAt?: string | null;
}

interface ApiRequest {
  method?: string;
  headers: Record<string, string | string[] | undefined>;
  body?: unknown;
}

interface ApiResponse {
  setHeader(name: string, value: string): void;
  status(code: number): ApiResponse;
  json(body: unknown): ApiResponse;
  end(): ApiResponse;
}

function cors(res: ApiResponse): void {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "x-api-key, Content-Type");
}

function blobStorageConfigured(): boolean {
  return Boolean(
    process.env.BLOB_READ_WRITE_TOKEN
    || (process.env.VERCEL_OIDC_TOKEN && process.env.BLOB_STORE_ID),
  );
}

function isStatus(value: unknown): value is MonitorStatus {
  return value === "START" || value === "STOP";
}

function isControlRecord(value: unknown): value is ControlRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return isStatus(record.status)
    && (record.updatedAt === undefined || typeof record.updatedAt === "string")
    && (record.observedStatus === undefined || record.observedStatus === null || isStatus(record.observedStatus))
    && (record.observedAt === undefined || record.observedAt === null || typeof record.observedAt === "string");
}

async function readControl(): Promise<ControlRecord | null> {
  const result = await get(CONTROL_PATH, { access: "private", useCache: false });
  if (!result) return null;
  if (result.statusCode !== 200 || !result.stream) {
    throw new Error("Control data could not be read");
  }
  const value: unknown = await new Response(result.stream).json();
  if (!isControlRecord(value)) throw new Error("Stored control data has an invalid format");
  return value;
}

async function writeControl(control: ControlRecord): Promise<void> {
  await put(CONTROL_PATH, JSON.stringify(control), {
    access: "private",
    addRandomSuffix: false,
    allowOverwrite: true,
    contentType: "application/json",
    cacheControlMaxAge: 0,
  });
}

function isAuthorized(req: ApiRequest): boolean {
  return Boolean(
    process.env.NETGUARD_API_KEY
    && req.headers["x-api-key"] === process.env.NETGUARD_API_KEY,
  );
}

export default async function handler(req: ApiRequest, res: ApiResponse): Promise<ApiResponse> {
  cors(res);
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "GET" && req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }
  if (!isAuthorized(req)) return res.status(401).json({ error: "Unauthorized" });
  if (!blobStorageConfigured()) {
    return res.status(503).json({ error: "Private Blob storage is not configured" });
  }

  try {
    const current = await readControl();
    if (req.method === "GET") {
      return res.status(200).json(current ?? { status: "START" });
    }

    if (typeof req.body !== "object" || req.body === null || Array.isArray(req.body)) {
      return res.status(400).json({ error: "Invalid control request" });
    }
    const body = req.body as Record<string, unknown>;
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
      const acknowledged: ControlRecord = {
        status: desired,
        updatedAt: current?.updatedAt ?? now,
        observedStatus: body.observedStatus,
        observedAt: body.observedStatus === null ? null : now,
      };
      await writeControl(acknowledged);
      return res.status(200).json(acknowledged);
    }

    const saved: ControlRecord = {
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
