import { neon } from "@neondatabase/serverless";

let client;
let clientUrl;

export function getNeon() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not configured");
  if (clientUrl !== url) {
    client = neon(url);
    clientUrl = url;
  }
  return client;
}

export async function storeWifiStats(payload, now = new Date()) {
  const sql = getNeon();
  const nowIso = now.toISOString();
  const day = nowIso.slice(0, 10);
  const dailyAlertLimitBytes = 2 * 1024 ** 3;
  const rows = await sql`
    WITH input AS (
      SELECT
        ${JSON.stringify(payload)}::jsonb AS payload,
        ${nowIso}::timestamptz AS now_at,
        ${day}::date AS today,
        ${dailyAlertLimitBytes}::bigint AS alert_limit
    ),
    event_insert AS (
      INSERT INTO events (event_id, event_type, created_at)
      SELECT payload->>'event_id', payload->>'event_type', now_at
      FROM input
      ON CONFLICT (event_id) DO NOTHING
      RETURNING event_id
    ),
    incoming AS (
      SELECT
        input.payload->>'event_type' AS event_type,
        input.now_at,
        input.today,
        input.alert_limit,
        device.*
      FROM input
      CROSS JOIN event_insert
      CROSS JOIN LATERAL jsonb_to_recordset(input.payload->'devices') AS device(
        mac text,
        name text,
        ip_address text,
        reachable boolean,
        bytes bigint,
        received_bytes bigint,
        transmitted_bytes bigint
      )
    ),
    upserted AS (
      INSERT INTO devices (
        mac, name, ip_address, bytes, received_bytes, transmitted_bytes,
        daily_bytes, daily_received_bytes, daily_transmitted_bytes, daily_date,
        alerted, updated_at, first_seen, last_seen, reachable
      )
      SELECT
        incoming.mac,
        COALESCE(NULLIF(incoming.name, ''), incoming.mac),
        incoming.ip_address::inet,
        CASE WHEN incoming.event_type = 'device_discovery' THEN 0 ELSE incoming.bytes END,
        CASE WHEN incoming.event_type = 'device_discovery' THEN 0 ELSE incoming.received_bytes END,
        CASE WHEN incoming.event_type = 'device_discovery' THEN 0 ELSE incoming.transmitted_bytes END,
        CASE WHEN incoming.event_type = 'device_discovery' THEN 0 ELSE incoming.bytes END,
        CASE WHEN incoming.event_type = 'device_discovery' THEN 0 ELSE incoming.received_bytes END,
        CASE WHEN incoming.event_type = 'device_discovery' THEN 0 ELSE incoming.transmitted_bytes END,
        incoming.today,
        incoming.event_type <> 'device_discovery'
          AND incoming.bytes >= incoming.alert_limit,
        incoming.now_at,
        incoming.now_at,
        CASE WHEN incoming.reachable IS NOT NULL THEN incoming.now_at ELSE NULL END,
        incoming.reachable
      FROM incoming
      ON CONFLICT (mac) DO UPDATE SET
        name = CASE
          WHEN EXCLUDED.name <> EXCLUDED.mac THEN EXCLUDED.name
          ELSE devices.name
        END,
        ip_address = CASE
          WHEN EXCLUDED.reachable IS NOT NULL THEN EXCLUDED.ip_address
          ELSE devices.ip_address
        END,
        bytes = devices.bytes + EXCLUDED.bytes,
        received_bytes = devices.received_bytes + EXCLUDED.received_bytes,
        transmitted_bytes = devices.transmitted_bytes + EXCLUDED.transmitted_bytes,
        daily_bytes = CASE
          WHEN devices.daily_date = EXCLUDED.daily_date
            THEN devices.daily_bytes + EXCLUDED.daily_bytes
          ELSE EXCLUDED.daily_bytes
        END,
        daily_received_bytes = CASE
          WHEN devices.daily_date = EXCLUDED.daily_date
            THEN devices.daily_received_bytes + EXCLUDED.daily_received_bytes
          ELSE EXCLUDED.daily_received_bytes
        END,
        daily_transmitted_bytes = CASE
          WHEN devices.daily_date = EXCLUDED.daily_date
            THEN devices.daily_transmitted_bytes + EXCLUDED.daily_transmitted_bytes
          ELSE EXCLUDED.daily_transmitted_bytes
        END,
        alerted = CASE
          WHEN devices.daily_date = EXCLUDED.daily_date
            THEN devices.alerted
              OR devices.daily_bytes + EXCLUDED.daily_bytes >= (SELECT alert_limit FROM input)
          ELSE EXCLUDED.daily_bytes >= (SELECT alert_limit FROM input)
        END,
        daily_date = EXCLUDED.daily_date,
        updated_at = EXCLUDED.updated_at,
        last_seen = COALESCE(EXCLUDED.last_seen, devices.last_seen),
        reachable = COALESCE(EXCLUDED.reachable, devices.reachable)
      RETURNING mac, name, daily_bytes, daily_date
    ),
    usage_alerts AS (
      INSERT INTO alerts (id, event_type, mac, name, bytes, "at", push_delivered)
      SELECT
        'usage-limit:' || upserted.mac || ':' || upserted.daily_date::text,
        'usage_limit',
        upserted.mac,
        upserted.name,
        upserted.daily_bytes,
        input.now_at,
        false
      FROM upserted
      CROSS JOIN input
      WHERE input.payload->>'event_type' <> 'device_discovery'
        AND upserted.daily_bytes >= input.alert_limit
      ON CONFLICT (id) DO NOTHING
      RETURNING id, event_type, mac, name, bytes, "at", push_delivered
    ),
    spike_alerts AS (
      INSERT INTO alerts (id, event_type, mac, name, bytes, "at", push_delivered)
      SELECT
        'spike:' || event_insert.event_id,
        'spike_alert',
        input.payload->>'mac',
        COALESCE(
          (SELECT upserted.name FROM upserted WHERE upserted.mac = input.payload->>'mac'),
          (SELECT devices.name FROM devices WHERE devices.mac = input.payload->>'mac'),
          input.payload->>'mac'
        ),
        (input.payload->>'bytes')::bigint,
        input.now_at,
        false
      FROM input
      CROSS JOIN event_insert
      WHERE input.payload->>'event_type' = 'spike_alert'
      ON CONFLICT (id) DO NOTHING
      RETURNING id, event_type, mac, name, bytes, "at", push_delivered
    ),
    new_alerts AS (
      SELECT id, event_type, mac, name, bytes, "at", push_delivered FROM usage_alerts
      UNION ALL
      SELECT id, event_type, mac, name, bytes, "at", push_delivered FROM spike_alerts
    )
    SELECT
      EXISTS (SELECT 1 FROM event_insert) AS inserted,
      COALESCE(
        jsonb_agg(jsonb_build_object(
          'id', id,
          'event_type', event_type,
          'mac', mac,
          'name', name,
          'bytes', bytes,
          'at', "at",
          'push_delivered', push_delivered
        )),
        '[]'::jsonb
      ) AS alerts
    FROM new_alerts
  `;
  return rows[0] ?? { inserted: false, alerts: [] };
}

export async function getPendingSpikeAlert(eventId) {
  const sql = getNeon();
  const rows = await sql`
    SELECT id, event_type, mac, name, bytes, "at", push_delivered
    FROM alerts
    WHERE id = ${`spike:${eventId}`}
      AND event_type = 'spike_alert'
      AND push_delivered = false
    LIMIT 1
  `;
  return rows[0] ?? null;
}

export async function markAlertDelivered(alertId) {
  const sql = getNeon();
  await sql`UPDATE alerts SET push_delivered = true WHERE id = ${alertId}`;
}
