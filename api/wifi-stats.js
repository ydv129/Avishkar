import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import {
    getPendingSpikeAlert,
    markAlertDelivered,
    storeWifiStats,
} from "../src/server/neon.js";
const MAC_PATTERN = /^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/;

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

async function deliverSpikeAlert(alert) {
    const pushDelivered = await sendPushBestEffort(
        "Wi-Fi usage spike",
        `${alert.name} exceeded the 5-second traffic limit.`,
        { mac: alert.mac, bytes: Number(alert.bytes) },
    );
    if (!pushDelivered) return;
    try {
        await markAlertDelivered(alert.id);
    }
    catch (error) {
        console.warn("[wifi-stats] Could not record push delivery; it may be retried", error);
    }
}

function cors(res) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "x-api-key, Content-Type");
}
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
    if (!process.env.DATABASE_URL) {
        return res.status(503).json({ error: "DATABASE_URL is not configured" });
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
        if (parsed.eventType === "routine_report"
            && parsed.devices.every((device) => device.bytes === 0)) {
            return res.status(200).json({
                accepted: true,
                skipped: true,
                reason: "No captured traffic",
            });
        }
        const payload = {
            event_id: parsed.eventId,
            event_type: parsed.eventType,
            devices: parsed.devices,
            ...(parsed.eventType === "spike_alert"
                ? { mac: parsed.spikeMac, bytes: parsed.spikeBytes }
                : {}),
        };
        const result = await storeWifiStats(payload);
        if (!result.inserted) {
            if (parsed.eventType === "spike_alert") {
                const pendingAlert = await getPendingSpikeAlert(parsed.eventId);
                if (pendingAlert) await deliverSpikeAlert(pendingAlert);
            }
            return res.status(200).json({ accepted: true, duplicate: true });
        }
        if (parsed.eventType === "spike_alert") {
            const spikeAlert = result.alerts.find((alert) => alert.event_type === "spike_alert");
            if (spikeAlert) await deliverSpikeAlert(spikeAlert);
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
