from __future__ import annotations

import json
import os
import re
import subprocess
import time
import uuid
from collections import defaultdict, deque
from http.client import HTTPException
from typing import Any
from urllib.error import URLError
from urllib.parse import urlsplit
from urllib.request import Request, urlopen

ROUTINE_WINDOW_S = 300
BUCKET_S = 5
SPIKE_LIMIT_BYTES = 10 * 1024 * 1024
COOLDOWN_S = 60
WIFI_IFACE = "wlan0"
API_BASE_URL = os.environ.get("EXPO_PUBLIC_API_BASE_URL", "").rstrip("/")
API_KEY = os.environ.get("NETGUARD_API_KEY", "")
MAC_PATTERN = re.compile(r"^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$")


class CaptureState:
    def __init__(self) -> None:
        self.devices: dict[str, dict[str, int]] = defaultdict(
            lambda: {"bytes": 0, "received_bytes": 0, "transmitted_bytes": 0}
        )
        self.buckets: dict[str, deque[tuple[float, int]]] = defaultdict(deque)
        self.bucket_totals: dict[str, int] = defaultdict(int)
        self.spike_mac: str | None = None
        self.spike_bytes = 0

    def add(self, mac: str, octets: int, direction: str, now: float) -> bool:
        if not MAC_PATTERN.fullmatch(mac) or octets <= 0:
            return False
        mac_octets = bytes.fromhex(mac.replace(":", ""))
        if mac_octets[0] & 1 or not any(mac_octets):
            return False
        if direction not in ("received_bytes", "transmitted_bytes"):
            raise ValueError("Invalid packet direction")

        device = self.devices[mac]
        device["bytes"] += octets
        device[direction] += octets

        bucket = self.buckets[mac]
        bucket.append((now, octets))
        self.bucket_totals[mac] += octets
        cutoff = now - BUCKET_S
        while bucket and bucket[0][0] <= cutoff:
            _, expired_octets = bucket.popleft()
            self.bucket_totals[mac] -= expired_octets
        bucket_bytes = self.bucket_totals[mac]
        if bucket_bytes >= SPIKE_LIMIT_BYTES:
            self.spike_mac = mac
            self.spike_bytes = bucket_bytes
            return True
        return False

    def report(self, event_type: str) -> dict[str, Any]:
        devices = [
            {"mac": mac, **counts}
            for mac, counts in sorted(self.devices.items())
        ]
        payload: dict[str, Any] = {
            "event_id": str(uuid.uuid4()),
            "event_type": event_type,
            "devices": devices,
        }
        if self.spike_mac is not None:
            payload.update({"mac": self.spike_mac, "bytes": self.spike_bytes})
        return payload


def _run(*args: str, check: bool = True) -> subprocess.CompletedProcess[str]:
    result = subprocess.run(args, capture_output=True, text=True, timeout=15, check=False)
    if check and result.returncode != 0:
        raise RuntimeError(result.stderr.strip() or f"Command failed: {args[0]}")
    return result


def _connected_frequency() -> str:
    result = _run("iw", "dev", WIFI_IFACE, "link")
    match = re.search(r"^\s*freq:\s*(\d+(?:\.\d+)?)\s*$", result.stdout, re.MULTILINE)
    if match is None:
        raise RuntimeError(f"{WIFI_IFACE} must be connected to the home WiFi before capture")
    return str(int(float(match.group(1))))


def enter_monitor_mode() -> None:
    frequency = _connected_frequency()
    try:
        _run("nmcli", "device", "disconnect", WIFI_IFACE)
        _run("nmcli", "device", "set", WIFI_IFACE, "managed", "no")
        _run("ip", "addr", "flush", "dev", WIFI_IFACE)
        _run("ip", "link", "set", WIFI_IFACE, "down")
        _run("iw", "dev", WIFI_IFACE, "set", "type", "monitor")
        _run("iw", "dev", WIFI_IFACE, "set", "freq", frequency)
        _run("ip", "link", "set", WIFI_IFACE, "up")
    except (OSError, RuntimeError, subprocess.SubprocessError):
        leave_monitor_mode()
        raise


def leave_monitor_mode() -> None:
    _run("ip", "link", "set", WIFI_IFACE, "down")
    _run("iw", "dev", WIFI_IFACE, "set", "type", "managed")
    _run("ip", "link", "set", WIFI_IFACE, "up")
    _run("nmcli", "device", "set", WIFI_IFACE, "managed", "yes")
    _run("nmcli", "device", "connect", WIFI_IFACE)
    time.sleep(3)


def _control_url() -> str:
    parsed = urlsplit(API_BASE_URL)
    if parsed.scheme != "https" or not parsed.netloc or parsed.username or parsed.password:
        raise ValueError("EXPO_PUBLIC_API_BASE_URL must be an HTTPS URL without embedded credentials")
    if not API_KEY:
        raise ValueError("NETGUARD_API_KEY is not configured")
    return f"{API_BASE_URL}/api/control"


def _control_request(method: str, body: dict[str, str | None] | None = None) -> dict[str, Any]:
    data = json.dumps(body).encode("utf-8") if body is not None else None
    headers = {"x-api-key": API_KEY}
    if data is not None:
        headers["Content-Type"] = "application/json"
    request = Request(_control_url(), data=data, headers=headers, method=method)
    with urlopen(request, timeout=5) as response:
        payload = json.loads(response.read().decode("utf-8"))
    if not isinstance(payload, dict):
        raise ValueError("Control API returned an invalid response")
    return payload


def _get_control_status() -> tuple[str, str | None]:
    try:
        payload = _control_request("GET")
        status = payload.get("status")
        if status not in ("START", "STOP"):
            raise ValueError("Control API returned an invalid status")
        observed_status = payload.get("observedStatus")
        if observed_status not in ("START", "STOP"):
            observed_status = None
        return status, observed_status
    except (HTTPException, OSError, TimeoutError, URLError, ValueError, json.JSONDecodeError):
        print("[monitor] control check failed, continuing as START", flush=True)
        return "START", None


def _acknowledge_control(status: str) -> None:
    try:
        _control_request("POST", {"status": status, "observedStatus": status})
    except (HTTPException, OSError, TimeoutError, URLError, ValueError, json.JSONDecodeError) as error:
        print(f"[monitor] control acknowledgement failed: {error}", flush=True)


def _clear_control_acknowledgement(status: str) -> None:
    try:
        _control_request("POST", {"status": status, "observedStatus": None})
    except (HTTPException, OSError, TimeoutError, URLError, ValueError, json.JSONDecodeError) as error:
        print(f"[monitor] control acknowledgement reset failed: {error}", flush=True)


def _ensure_managed_wifi() -> None:
    _run("nmcli", "device", "set", WIFI_IFACE, "managed", "yes")
    state = _run("nmcli", "-t", "-f", "GENERAL.STATE", "device", "show", WIFI_IFACE).stdout.strip()
    state = state.rsplit(":", 1)[-1].strip()
    if not re.match(r"^100(?:\s|$)", state):
        _run("nmcli", "device", "connect", WIFI_IFACE)


def _record_packet(packet: Any, state: CaptureState, dot11_type: type[Any]) -> bool:
    if not packet.haslayer(dot11_type):
        return False
    frame = packet.getlayer(dot11_type)
    if frame.type != 2:
        return False

    flags = int(frame.FCfield)
    to_ds = bool(flags & 0x1)
    from_ds = bool(flags & 0x2)
    if to_ds and not from_ds:
        mac, direction = frame.addr2, "transmitted_bytes"
    elif from_ds and not to_ds:
        mac, direction = frame.addr1, "received_bytes"
    elif not to_ds and not from_ds:
        mac, direction = frame.addr2, "transmitted_bytes"
    else:
        mac, direction = frame.addr2, "transmitted_bytes"
    if not isinstance(mac, str):
        return False
    return state.add(mac.lower(), len(packet), direction, time.monotonic())


def capture_window() -> dict[str, Any]:
    from scapy.all import Dot11, sniff

    enter_monitor_mode()
    state = CaptureState()
    started = time.monotonic()
    event_type = "routine_report"
    try:
        while time.monotonic() - started < ROUTINE_WINDOW_S:
            timeout = min(1.0, ROUTINE_WINDOW_S - (time.monotonic() - started))
            packets_seen_spike = False

            def stop_on_spike(packet: Any) -> bool:
                nonlocal packets_seen_spike
                packets_seen_spike = _record_packet(packet, state, Dot11)
                return packets_seen_spike

            sniff(
                iface=WIFI_IFACE,
                timeout=timeout,
                store=False,
                stop_filter=stop_on_spike,
            )
            if packets_seen_spike:
                event_type = "spike_alert"
                break
    finally:
        leave_monitor_mode()
    return state.report(event_type)


def main() -> None:
    from sync import deliver_payload

    while True:
        status, observed_status = _get_control_status()
        if status == "STOP":
            try:
                _ensure_managed_wifi()
                if observed_status != "STOP":
                    _acknowledge_control("STOP")
                print("[monitor] STOPPED via App - staying in managed mode", flush=True)
            except (OSError, RuntimeError, subprocess.SubprocessError) as error:
                _clear_control_acknowledgement("STOP")
                print(f"[monitor] unable to confirm managed Wi-Fi: {error}", flush=True)
            time.sleep(10)
            continue

        payload = capture_window()
        print(
            f"[monitor] captured {len(payload['devices'])} MAC counters "
            f"({payload['event_type']})",
            flush=True,
        )
        delivered = deliver_payload(payload)
        if delivered and payload["event_type"] == "spike_alert":
            time.sleep(COOLDOWN_S)


if __name__ == "__main__":
    main()
