from __future__ import annotations

import json
import os
import sqlite3
from pathlib import Path
from typing import Any
from urllib.error import URLError
from urllib.parse import urlsplit
from urllib.request import Request, urlopen

API_BASE_URL = os.environ.get("EXPO_PUBLIC_API_BASE_URL", "").rstrip("/")
STATS_ENDPOINT = os.environ.get("NETGUARD_STATS_ENDPOINT") or (
    f"{API_BASE_URL}/api/wifi-stats" if API_BASE_URL else ""
)
INGEST_API_KEY = os.environ.get("NETGUARD_INGEST_API_KEY", "")
QUEUE_PATH = Path(os.environ.get("DATABASE_PATH", "/data/queue.db"))


def _post_payload(payload: dict[str, Any]) -> None:
    if not STATS_ENDPOINT or not INGEST_API_KEY:
        raise RuntimeError("NETGUARD_STATS_ENDPOINT and NETGUARD_INGEST_API_KEY must be configured")
    endpoint = urlsplit(STATS_ENDPOINT)
    if endpoint.scheme != "https" or not endpoint.netloc or endpoint.username or endpoint.password:
        raise ValueError("NETGUARD_STATS_ENDPOINT must be an HTTPS URL without embedded credentials")
    body = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    request = Request(
        STATS_ENDPOINT,
        data=body,
        headers={
            "Content-Type": "application/json",
            "x-api-key": INGEST_API_KEY,
        },
        method="POST",
    )
    with urlopen(request, timeout=10) as response:
        if not 200 <= response.status < 300:
            raise RuntimeError(f"Cloud stats endpoint returned HTTP {response.status}")


def _open_queue() -> sqlite3.Connection:
    QUEUE_PATH.parent.mkdir(parents=True, exist_ok=True)
    connection = sqlite3.connect(QUEUE_PATH, timeout=10)
    connection.execute(
        """
        CREATE TABLE IF NOT EXISTS pending_payloads (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            event_id TEXT NOT NULL UNIQUE,
            payload TEXT NOT NULL
        )
        """
    )
    return connection


def _enqueue(payload: dict[str, Any]) -> None:
    event_id = payload.get("event_id")
    if not isinstance(event_id, str) or not event_id:
        raise ValueError("Queued payload is missing its event ID")
    encoded = json.dumps(payload, separators=(",", ":"))
    with _open_queue() as connection:
        connection.execute(
            "INSERT OR IGNORE INTO pending_payloads (event_id, payload) VALUES (?, ?)",
            (event_id, encoded),
        )


def queue_payload(payload: dict[str, Any]) -> None:
    _enqueue(payload)


def _flush_pending() -> bool:
    if not QUEUE_PATH.is_file():
        return True
    with _open_queue() as connection:
        while True:
            row = connection.execute(
                "SELECT id, payload FROM pending_payloads ORDER BY id LIMIT 1"
            ).fetchone()
            if row is None:
                return True
            try:
                payload = json.loads(row[1])
                _post_payload(payload)
            except (URLError, TimeoutError, OSError, RuntimeError, ValueError) as error:
                print(f"[sync] queued payload retry failed: {error}", flush=True)
                return False
            connection.execute("DELETE FROM pending_payloads WHERE id = ?", (row[0],))


def flush_pending() -> bool:
    return _flush_pending()


def deliver_payload(payload: dict[str, Any]) -> bool:
    if not _flush_pending():
        _enqueue(payload)
        return False
    try:
        _post_payload(payload)
    except (URLError, TimeoutError, OSError, RuntimeError, ValueError) as error:
        print(f"[sync] cloud delivery failed; queueing payload: {error}", flush=True)
        _enqueue(payload)
        return False
    print(f"[sync] delivered event {payload.get('event_id', '')}", flush=True)
    return True
