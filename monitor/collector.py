import hashlib
import hmac
import json
import os
import re
import sqlite3
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.error import URLError
from urllib.request import Request, urlopen

API_SECRET = os.environ.get("API_SECRET", "")
ROUTER_URL = os.environ.get("ROUTER_TELEMETRY_URL", "http://127.0.0.1:8080/telemetry")
VERCEL_URL = os.environ.get("VERCEL_URL", "")
VERCEL_API_KEY = os.environ.get("VERCEL_API_KEY", "")
TELEGRAM_TOKEN = os.environ.get("TELEGRAM_BOT_TOKEN", "")
TELEGRAM_CHAT_ID = os.environ.get("TELEGRAM_CHAT_ID", "")
DATABASE_PATH = Path(os.environ.get("DATABASE_PATH", "/data/usage.db"))
POLL_SECONDS = 30
SAMPLE_LIMIT = 20
MAC_PATTERN = re.compile(r"^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$")
LIMIT_BYTES = 2 * 1024**3


def request_json(url: str, headers: dict[str, str], body: dict[str, Any] | None = None, timeout: int = 5) -> Any:
    data = json.dumps(body).encode() if body is not None else None
    request_headers = dict(headers)
    if data is not None:
        request_headers["Content-Type"] = "application/json"
    request = Request(url, data=data, headers=request_headers)
    with urlopen(request, timeout=timeout) as response:
        return json.load(response)


def post_json(url: str, headers: dict[str, str], body: dict[str, Any], timeout: int = 5) -> None:
    data = json.dumps(body).encode()
    request_headers = {**headers, "Content-Type": "application/json"}
    request = Request(url, data=data, headers=request_headers, method="POST")
    with urlopen(request, timeout=timeout):
        pass


def open_database() -> sqlite3.Connection:
    DATABASE_PATH.parent.mkdir(parents=True, exist_ok=True)
    connection = sqlite3.connect(DATABASE_PATH, timeout=10)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA journal_mode=WAL")
    connection.executescript(
        """
        CREATE TABLE IF NOT EXISTS usage (
            mac TEXT PRIMARY KEY,
            ip TEXT NOT NULL,
            hostname TEXT NOT NULL,
            bytes INTEGER NOT NULL,
            alerted INTEGER NOT NULL,
            daily_date TEXT NOT NULL,
            daily_bytes INTEGER NOT NULL,
            online INTEGER NOT NULL,
            live_kbps REAL NOT NULL,
            first_seen TEXT NOT NULL,
            last_seen TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS usage_samples (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            mac TEXT NOT NULL,
            sampled_at TEXT NOT NULL,
            bytes_total INTEGER NOT NULL,
            daily_bytes INTEGER NOT NULL,
            live_kbps REAL NOT NULL,
            online INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS usage_samples_mac_time
            ON usage_samples(mac, sampled_at);
        """
    )
    return connection


def valid_device(value: Any) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise ValueError("Router returned an invalid device record")
    mac = value.get("mac")
    ip = value.get("ip", "")
    hostname = value.get("hostname", "")
    total = value.get("bytes_total")
    live_kbps = value.get("live_kbps", 0)
    if not isinstance(mac, str) or not MAC_PATTERN.fullmatch(mac.lower()):
        raise ValueError("Router returned an invalid MAC address")
    if not isinstance(ip, str) or not isinstance(hostname, str):
        raise ValueError("Router returned invalid device text fields")
    if not isinstance(total, int) or isinstance(total, bool) or total < 0:
        raise ValueError("Router returned an invalid byte counter")
    if not isinstance(live_kbps, (int, float)) or isinstance(live_kbps, bool) or live_kbps < 0:
        raise ValueError("Router returned an invalid live rate")
    return {
        "mac": mac.lower(),
        "ip": ip,
        "hostname": hostname,
        "bytes_total": total,
        "live_kbps": float(live_kbps),
        "online": value.get("online") is True,
        "first_seen": value.get("first_seen") if isinstance(value.get("first_seen"), str) else "",
        "last_seen": value.get("last_seen") if isinstance(value.get("last_seen"), str) else "",
    }


def alert_message(device: dict[str, Any], daily_bytes: int) -> str:
    label = device["hostname"] or "DEVICE"
    gigabytes = daily_bytes / (1024 ** 3)
    return f"{label} {device['ip']} ({device['mac']}) ne {gigabytes:.2f} GB use kar liya - Usage jyada hai!"


def send_alert(message: str) -> None:
    print(f"[ALERT] {message}", flush=True)
    try:
        with open("/dev/ttyRPMSG0", "w", encoding="utf-8") as device:
            device.write(f"SCROLL:{message}\n")
    except OSError:
        print(f"[LED] {message}", flush=True)

    if not TELEGRAM_TOKEN or not TELEGRAM_CHAT_ID:
        print("[telegram] alert destination is not configured", flush=True)
        return
    try:
        post_json(
            f"https://api.telegram.org/bot{TELEGRAM_TOKEN}/sendMessage",
            {},
            {"chat_id": TELEGRAM_CHAT_ID, "text": message},
        )
    except (URLError, TimeoutError):
        print("[telegram] delivery failed", flush=True)


def save_and_build_payload(
    connection: sqlite3.Connection,
    devices: list[dict[str, Any]],
    sampled_at: str,
) -> tuple[list[dict[str, Any]], list[str]]:
    day = datetime.now(timezone.utc).date().isoformat()
    current_macs = {device["mac"] for device in devices}
    alerts: list[str] = []
    with connection:
        for device in devices:
            mac = device["mac"]
            row = connection.execute(
                """
                SELECT bytes, alerted, daily_date, daily_bytes, first_seen, last_seen
                FROM usage WHERE mac = ?
                """,
                (mac,),
            ).fetchone()
            previous = row[0] if row else 0
            alerted = row[1] if row and row[2] == day else 0
            daily_bytes = row[3] if row and row[2] == day else 0
            delta = max(0, device["bytes_total"] - previous) if device["bytes_total"] >= previous else device["bytes_total"]
            daily_bytes += delta
            first_seen = (row[4] if row and row[4] else device["first_seen"]) or (sampled_at if device["online"] else "")
            last_seen = (
                device["last_seen"] or sampled_at
                if device["online"]
                else (row[5] if row else device["last_seen"])
            )
            warn = daily_bytes >= LIMIT_BYTES
            if warn and not alerted:
                alerts.append(alert_message(device, daily_bytes))
                alerted = 1

            connection.execute(
                """
                INSERT INTO usage (
                    mac, ip, hostname, bytes, alerted, daily_date, daily_bytes,
                    online, live_kbps, first_seen, last_seen
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(mac) DO UPDATE SET
                    ip = excluded.ip,
                    hostname = excluded.hostname,
                    bytes = excluded.bytes,
                    alerted = excluded.alerted,
                    daily_date = excluded.daily_date,
                    daily_bytes = excluded.daily_bytes,
                    online = excluded.online,
                    live_kbps = excluded.live_kbps,
                    first_seen = excluded.first_seen,
                    last_seen = excluded.last_seen
                """,
                (
                    mac, device["ip"], device["hostname"], device["bytes_total"], alerted,
                    day, daily_bytes, int(device["online"]), device["live_kbps"],
                    first_seen, last_seen,
                ),
            )
            connection.execute(
                """
                INSERT INTO usage_samples (
                    mac, sampled_at, bytes_total, daily_bytes, live_kbps, online
                ) VALUES (?, ?, ?, ?, ?, ?)
                """,
                (mac, sampled_at, device["bytes_total"], daily_bytes, device["live_kbps"], int(device["online"])),
            )
            connection.execute(
                """
                DELETE FROM usage_samples WHERE mac = ? AND id NOT IN (
                    SELECT id FROM usage_samples WHERE mac = ?
                    ORDER BY sampled_at DESC, id DESC LIMIT ?
                )
                """,
                (mac, mac, SAMPLE_LIMIT),
            )

        missing = connection.execute(
            "SELECT mac FROM usage WHERE online = 1"
        ).fetchall()
        for row in missing:
            if row["mac"] not in current_macs:
                connection.execute(
                    "UPDATE usage SET online = 0, live_kbps = 0 WHERE mac = ?",
                    (row["mac"],),
                )

    stored = connection.execute(
        """
        SELECT mac, ip, hostname, bytes, daily_bytes, online, live_kbps,
               first_seen, last_seen, alerted
        FROM usage ORDER BY mac
        """
    ).fetchall()
    payload_devices = []
    for row in stored:
        payload_devices.append({
            "mac": row["mac"],
            "ip": row["ip"],
            "hostname": row["hostname"],
            "bytes_total": row["bytes"],
            "daily_bytes": row["daily_bytes"],
            "live_kbps": row["live_kbps"],
            "warn": bool(row["alerted"]),
            "online": bool(row["online"]),
            "first_seen": row["first_seen"],
            "last_seen": row["last_seen"],
        })
    return payload_devices, alerts


def router_token() -> str:
    if not API_SECRET or len(API_SECRET) < 32:
        raise RuntimeError("API_SECRET must be configured with at least 32 characters")
    return hmac.new(API_SECRET.encode(), b"uno-handshake", hashlib.sha256).hexdigest()


def poll_once(connection: sqlite3.Connection) -> None:
    payload = request_json(
        ROUTER_URL,
        headers={"X-Token": router_token()},
        timeout=10,
    )
    if not isinstance(payload, dict) or payload.get("source") != "uno-wifi":
        raise ValueError("Router returned an unexpected telemetry document")
    raw_devices = payload.get("devices")
    if not isinstance(raw_devices, list):
        raise ValueError("Router telemetry does not contain a device list")
    devices = [valid_device(value) for value in raw_devices]
    sampled_at = datetime.now(timezone.utc).isoformat()
    payload_devices, alerts = save_and_build_payload(connection, devices, sampled_at)
    for message in alerts:
        send_alert(message)

    if not VERCEL_URL or not VERCEL_API_KEY:
        print("[vercel] telemetry destination is not configured", flush=True)
        return
    if not VERCEL_URL.startswith("https://"):
        print("[vercel] refusing to send the API key over a non-HTTPS URL", flush=True)
        return
    try:
        post_json(
            VERCEL_URL,
            headers={"x-api-key": VERCEL_API_KEY},
            body={"source": "uno-wifi", "sampled_at": sampled_at, "devices": payload_devices},
            timeout=5,
        )
        print(f"[vercel] posted {len(payload_devices)} router device records", flush=True)
    except (URLError, TimeoutError):
        print("[vercel] telemetry push failed", flush=True)


def main() -> None:
    if not API_SECRET or len(API_SECRET) < 32:
        raise RuntimeError("API_SECRET must be configured with at least 32 characters")
    connection = open_database()
    print(f"[monitor] polling {ROUTER_URL} every {POLL_SECONDS}s", flush=True)
    while True:
        started = time.monotonic()
        try:
            poll_once(connection)
        except (URLError, TimeoutError, ValueError, sqlite3.Error, RuntimeError) as error:
            print(f"[monitor] sample failed: {error}", flush=True)
        remaining = max(0.0, POLL_SECONDS - (time.monotonic() - started))
        time.sleep(remaining)


if __name__ == "__main__":
    main()
