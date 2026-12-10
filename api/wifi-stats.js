import { BlobNotFoundError, get, put } from "@vercel/blob";
import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
const USAGE_SUMMARY_PATH = "netguard/usage-summary.json";
const ALERTS_LOG_PATH = "netguard/alerts-log.json";
const MAC_PATTERN = /^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/;
const DAILY_ALERT_LIMIT_BYTES = 2 * 1024 ** 3;

function isBlobNotFoundError(error) {
    if (error instanceof BlobNotFoundError) {
        return true;
    }
    if (typeof error !== "object" || error === null) {
        return false;
    }
    const candidate = error;
    return candidate.code === "NotFound"
        || candidate.code === "NOT_FOUND"
        || candidate.code === "not_found"
        || candidate.status === 404
        || candidate.statusCode === 404;
}

async function sendPushBestEffort(title, body, data) {
    try {
        const { sendPushNotification } = await import("../src/cloud/push");
        await sendPushNotification(title, body, data);
        return true;
    }
    catch (error) {
        console.warn("[wifi-stats] Push notification failed; continuing without push", error);
        return false;
    }
}

function cors(res) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "x-api-key, Content-Type");
}
function blobStorageConfigured() {
    return Boolean(process.env.BLOB_READ_WRITE_TOKEN
        || (process.env.VERCEL_OIDC_TOKEN && process.env.BLOB_STORE_ID));
}
async function readJson(path, validate, emptyValue) {
    let result;
    try {
        result = await get(path, { access: "private", useCache: false });
    }
    catch (error) {
        if (isBlobNotFoundError(error)) {
            return emptyValue;
        }
        throw error;
    }
    if (!result)
        return emptyValue;
    if (result.statusCode !== 200 || !result.stream) {
        throw new Error(`Private Blob object ${path} could not be read`);
    }
    const value = await new Response(result.stream).json();
    if (!validate(value))
        throw new Error(`Private Blob object ${path} has an invalid format`);
    return value;
}
function isUsageDevice(value) {
    if (typeof value !== "object" || value === null || Array.isArray(value))
        return false;
    const device = value;
    return typeof device.mac === "string"
        && typeof device.name === "string"
        && safeBytes(device.bytes)
        && safeBytes(device.received_bytes)
        && safeBytes(device.transmitted_bytes)
        && safeBytes(device.daily_bytes)
        && safeBytes(device.daily_received_bytes)
        && safeBytes(device.daily_transmitted_bytes)
        && typeof device.daily_date === "string"
        && typeof device.alerted === "boolean"
        && typeof device.updated_at === "string"
        && (device.ip_address === undefined
            || (typeof device.ip_address === "string" && isIP(device.ip_address) === 4))
        && (device.reachable === undefined || typeof device.reachable === "boolean")
        && (device.first_seen === undefined || typeof device.first_seen === "string")
        && (device.last_seen === undefined || typeof device.last_seen === "string");
}
const isSummary = (value) => {
    if (typeof value !== "object" || value === null || Array.isArray(value))
        return false;
    const summary = value;
    return Array.isArray(summary.devices)
        && summary.devices.every(isUsageDevice)
        && Array.isArray(summary.event_ids)
        && summary.event_ids.every((eventId) => typeof eventId === "string");
};
const isAlertLog = (value) => Array.isArray(value)
    && value.every((alert) => typeof alert === "object"
        && alert !== null
        && typeof alert.id === "string"
        && typeof alert.event_type === "string"
        && typeof alert.mac === "string"
        && typeof alert.name === "string"
        && typeof alert.bytes === "number"
        && Number.isSafeInteger(alert.bytes)
        && alert.bytes >= 0
        && typeof alert.at === "string"
        && (alert.push_delivered === undefined || typeof alert.push_delivered === "boolean"));
function safeBytes(value) {
    return Number.isSafeInteger(value) && value >= 0;
}
function parseDevice(value) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw new Error("Invalid device record");
    }
    const candidate = value;
    const mac = typeof candidate.mac === "string" ? candidate.mac.toLowerCase() : "";
    const bytes = candidate.bytes;
    const receivedBytes = candidate.received_bytes ?? bytes;
    const transmittedBytes = candidate.transmitted_bytes ?? 0;
    if (!MAC_PATTERN.test(mac))
        throw new Error("Invalid device MAC address");
    if (!safeBytes(bytes)
        || !safeBytes(receivedBytes)
        || !safeBytes(transmittedBytes)
        || receivedBytes + transmittedBytes !== bytes) {
        throw new Error("Invalid per-device byte counts");
    }
    if (candidate.name !== undefined && typeof candidate.name !== "string") {
        throw new Error("Invalid device name");
    }
    if (candidate.ip_address !== undefined
        && (typeof candidate.ip_address !== "string" || isIP(candidate.ip_address) !== 4)) {
        throw new Error("Invalid device IP address");
    }
    if (candidate.reachable !== undefined && typeof candidate.reachable !== "boolean") {
        throw new Error("Invalid device reachability");
    }
    return {
        mac,
        bytes,
        received_bytes: receivedBytes,
        transmitted_bytes: transmittedBytes,
        ...(typeof candidate.name === "string" && candidate.name.trim()
            ? { name: candidate.name.trim().slice(0, 128) }
            : {}),
        ...(candidate.ip_address === undefined ? {} : { ip_address: candidate.ip_address }),
        ...(candidate.reachable === undefined ? {} : { reachable: candidate.reachable }),
    };
}
function parsePayload(body) {
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
        throw new Error("Request body must be an object");
    }
    const candidate = body;
    const eventId = candidate.event_id ?? randomUUID();
    const eventType = candidate.event_type;
    if (typeof eventId !== "string" || eventId.length === 0 || eventId.length > 128) {
        throw new Error("Invalid event ID");
    }
    if (eventType !== "routine_report"
        && eventType !== "spike_alert"
        && eventType !== "device_discovery") {
        throw new Error("Invalid event type");
    }
    let devices;
    if (Array.isArray(candidate.devices)) {
        if (candidate.devices.length > 512)
            throw new Error("Too many device records");
        devices = candidate.devices.map(parseDevice);
    }
    else if (typeof candidate.mac === "string" && "bytes" in candidate) {
        devices = [parseDevice({
                mac: candidate.mac,
                bytes: candidate.bytes,
                received_bytes: candidate.received_bytes ?? candidate.bytes,
                transmitted_bytes: candidate.transmitted_bytes ?? 0,
            })];
    }
    else {
        throw new Error("A device list or MAC byte record is required");
    }
    if (new Set(devices.map((device) => device.mac)).size !== devices.length) {
        throw new Error("Duplicate MAC addresses are not allowed");
    }
    if (eventType === "device_discovery"
        && (devices.length === 0
            || devices.some((device) =>
                typeof device.ip_address !== "string" || typeof device.reachable !== "boolean"))) {
        throw new Error("Device discovery requires IP addresses and reachability for every device");
    }
    if (eventType === "spike_alert") {
        const spikeMac = typeof candidate.mac === "string" ? candidate.mac.toLowerCase() : "";
        if (!MAC_PATTERN.test(spikeMac) || !safeBytes(candidate.bytes)) {
            throw new Error("Spike alert requires a valid MAC and byte count");
        }
        return { eventId, eventType, devices, spikeMac, spikeBytes: candidate.bytes };
    }
    return { eventId, eventType, devices };
}
async function writeJson(path, value) {
    await put(path, JSON.stringify(value), {
        access: "private",
        addRandomSuffix: false,
        allowOverwrite: true,
        contentType: "application/json",
        cacheControlMaxAge: 0,
    });
}
function corsAuth(req) {
    return Boolean(process.env.NETGUARD_INGEST_API_KEY
        && req.headers["x-api-key"] === process.env.NETGUARD_INGEST_API_KEY);
}
async function handleWifiStats(req, res) {
    cors(res);
    if (req.method === "OPTIONS")
        return res.status(200).end();
    if (req.method !== "POST")
        return res.status(405).json({ error: "Method not allowed" });
    if (!process.env.NETGUARD_INGEST_API_KEY) {
        return res.status(503).json({ error: "Telemetry ingestion authentication is not configured" });
    }
    if (!corsAuth(req))
        return res.status(401).json({ error: "Unauthorized" });
    if (!blobStorageConfigured()) {
        return res.status(503).json({ error: "Private Blob storage is not configured" });
    }
    let parsed;
    try {
        parsed = parsePayload(req.body);
    }
    catch (error) {
        return res.status(400).json({
            error: error instanceof Error ? error.message : "Invalid Wi-Fi stats payload",
        });
    }
    try {
        const summary = await readJson(USAGE_SUMMARY_PATH, isSummary, { devices: [], event_ids: [] });
        const alerts = await readJson(ALERTS_LOG_PATH, isAlertLog, []);
        if (summary.event_ids.includes(parsed.eventId)) {
            if (parsed.eventType === "spike_alert") {
                const savedAlert = alerts.find((alert) => alert.id === `spike:${parsed.eventId}`);
                if (savedAlert && savedAlert.push_delivered !== true) {
                    const pushDelivered = await sendPushBestEffort(
                        "Wi-Fi usage spike",
                        `${savedAlert.name} exceeded the 5-second traffic limit.`,
                        { mac: savedAlert.mac, bytes: savedAlert.bytes },
                    );
                    if (pushDelivered) {
                        savedAlert.push_delivered = true;
                        await writeJson(ALERTS_LOG_PATH, alerts);
                    }
                }
            }

            return res.status(200).json({ accepted: true, duplicate: true });
        }
        const now = new Date();
        const nowIso = now.toISOString();
        const day = nowIso.slice(0, 10);
        const devices = new Map(summary.devices.map((device) => [device.mac, device]));
        const newAlerts = [];
        for (const incoming of parsed.devices) {
            const previous = devices.get(incoming.mac);
            if (parsed.eventType === "device_discovery") {
                devices.set(incoming.mac, {
                    ...(previous ?? {}),
                    mac: incoming.mac,
                    name: incoming.name ?? previous?.name ?? incoming.mac,
                    bytes: previous?.bytes ?? 0,
                    received_bytes: previous?.received_bytes ?? 0,
                    transmitted_bytes: previous?.transmitted_bytes ?? 0,
                    daily_bytes: previous?.daily_bytes ?? 0,
                    daily_received_bytes: previous?.daily_received_bytes ?? 0,
                    daily_transmitted_bytes: previous?.daily_transmitted_bytes ?? 0,
                    daily_date: previous?.daily_date ?? day,
                    alerted: previous?.alerted ?? false,
                    first_seen: previous?.first_seen ?? nowIso,
                    ip_address: incoming.ip_address,
                    reachable: incoming.reachable,
                    last_seen: nowIso,
                    updated_at: nowIso,
                });
                continue;
            }
            const sameDay = previous?.daily_date === day;
            const next = {
                ...(previous ?? {}),
                mac: incoming.mac,
                name: incoming.name ?? previous?.name ?? incoming.mac,
                bytes: (previous?.bytes ?? 0) + incoming.bytes,
                received_bytes: (previous?.received_bytes ?? 0) + incoming.received_bytes,
                transmitted_bytes: (previous?.transmitted_bytes ?? 0) + incoming.transmitted_bytes,
                daily_bytes: (sameDay ? previous?.daily_bytes ?? 0 : 0) + incoming.bytes,
                daily_received_bytes: (sameDay ? previous?.daily_received_bytes ?? 0 : 0)
                    + incoming.received_bytes,
                daily_transmitted_bytes: (sameDay ? previous?.daily_transmitted_bytes ?? 0 : 0)
                    + incoming.transmitted_bytes,
                daily_date: day,
                alerted: sameDay ? previous?.alerted ?? false : false,
                updated_at: nowIso,
            };
            if (!next.alerted && next.daily_bytes >= DAILY_ALERT_LIMIT_BYTES) {
                next.alerted = true;
                newAlerts.push({
                    id: `usage-limit:${next.mac}:${day}`,
                    event_type: "usage_limit",
                    mac: next.mac,
                    name: next.name,
                    bytes: next.daily_bytes,
                    at: nowIso,
                });
            }
            devices.set(next.mac, next);
        }
        if (parsed.eventType === "spike_alert" && parsed.spikeMac && parsed.spikeBytes !== undefined) {
            const device = devices.get(parsed.spikeMac);
            newAlerts.push({
                id: `spike:${parsed.eventId}`,
                event_type: "spike_alert",
                mac: parsed.spikeMac,
                name: device?.name ?? parsed.spikeMac,
                bytes: parsed.spikeBytes,
                at: nowIso,
                push_delivered: false,
            });
        }
        const nextSummary = {
            devices: [...devices.values()].sort((left, right) => left.mac.localeCompare(right.mac)),
            event_ids: [...summary.event_ids, parsed.eventId].slice(-256),
        };
        const nextAlerts = [...alerts, ...newAlerts];
        await writeJson(USAGE_SUMMARY_PATH, nextSummary);
        if (newAlerts.length > 0)
            await writeJson(ALERTS_LOG_PATH, nextAlerts);
        if (parsed.eventType === "spike_alert" && parsed.spikeMac && parsed.spikeBytes !== undefined) {
            const pushDelivered = await sendPushBestEffort(
                "Wi-Fi usage spike",
                `${devices.get(parsed.spikeMac)?.name ?? parsed.spikeMac} exceeded the 5-second traffic limit.`,
                { mac: parsed.spikeMac, bytes: parsed.spikeBytes },
            );
            const spikeAlert = nextAlerts.find((alert) => alert.id === `spike:${parsed.eventId}`);
            if (spikeAlert && pushDelivered) {
                spikeAlert.push_delivered = true;
                await writeJson(ALERTS_LOG_PATH, nextAlerts);
            }
        }

        return res.status(200).json({ accepted: true });
    }
    catch (error) {
        console.error("[wifi-stats] Failed to store or deliver Wi-Fi stats", error);
        return res.status(502).json({ error: "Wi-Fi stats could not be stored or delivered" });
    }
}

export default async function handler(req, res) {
    try {
        return await handleWifiStats(req, res);
    }
    catch (error) {
        console.error("[wifi-stats] Failed to store or deliver Wi-Fi stats", error);
        return res.status(502).json({ error: "Wi-Fi stats could not be stored or delivered" });
    }
}
