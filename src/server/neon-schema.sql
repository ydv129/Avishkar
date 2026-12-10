CREATE TABLE IF NOT EXISTS devices (
  mac text PRIMARY KEY,
  name text NOT NULL,
  ip_address inet,
  bytes bigint NOT NULL DEFAULT 0 CHECK (bytes >= 0),
  received_bytes bigint NOT NULL DEFAULT 0 CHECK (received_bytes >= 0),
  transmitted_bytes bigint NOT NULL DEFAULT 0 CHECK (transmitted_bytes >= 0),
  daily_bytes bigint NOT NULL DEFAULT 0 CHECK (daily_bytes >= 0),
  daily_received_bytes bigint NOT NULL DEFAULT 0 CHECK (daily_received_bytes >= 0),
  daily_transmitted_bytes bigint NOT NULL DEFAULT 0 CHECK (daily_transmitted_bytes >= 0),
  daily_date date NOT NULL DEFAULT CURRENT_DATE,
  alerted boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  first_seen timestamptz NOT NULL DEFAULT now(),
  last_seen timestamptz,
  reachable boolean
);

CREATE TABLE IF NOT EXISTS events (
  event_id text PRIMARY KEY,
  event_type text NOT NULL CHECK (event_type IN ('routine_report', 'spike_alert', 'device_discovery')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS alerts (
  id text PRIMARY KEY,
  event_type text NOT NULL,
  mac text NOT NULL,
  name text NOT NULL,
  bytes bigint NOT NULL CHECK (bytes >= 0),
  "at" timestamptz NOT NULL DEFAULT now(),
  push_delivered boolean NOT NULL DEFAULT false
);

CREATE TABLE IF NOT EXISTS control (
  id integer PRIMARY KEY CHECK (id = 1),
  status text NOT NULL CHECK (status IN ('START', 'STOPPED')),
  updated_at timestamptz NOT NULL DEFAULT now(),
  observed_status text CHECK (observed_status IN ('START', 'STOPPED')),
  observed_at timestamptz
);

INSERT INTO control (id, status, updated_at, observed_status, observed_at)
VALUES (1, 'START', now(), NULL, NULL)
ON CONFLICT (id) DO NOTHING;

CREATE INDEX IF NOT EXISTS alerts_at_idx ON alerts ("at" DESC);
CREATE INDEX IF NOT EXISTS devices_last_seen_idx ON devices (last_seen DESC);
