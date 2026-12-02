from __future__ import annotations

import json
import os
import re
import subprocess
import threading
import time
import uuid
from collections import defaultdict, deque
from dataclasses import asdict
from http.client import HTTPException
from typing import Any, Callable
from urllib.error import URLError
from urllib.parse import urlsplit
from urllib.request import Request, urlopen

ROUTINE_WINDOW_S = 300
BUCKET_S = 5
SPIKE_LIMIT_BYTES = 10 * 1024 * 1024
COOLDOWN_S = 60
MONITOR_WINDOW_S = 60
MANAGED_WINDOW_S = 20
CONTROL_POLL_INTERVAL_S = 5
SHARED_SCAN_INTERVAL_S = 30
WIFI_CONNECT_ATTEMPTS = 3
WIFI_IFACE = "wlan0"
API_BASE_URL = os.environ.get("EXPO_PUBLIC_API_BASE_URL", "").rstrip("/")
API_KEY = os.environ.get("NETGUARD_API_KEY") or os.environ.get("EXPO_PUBLIC_NETGUARD_API_KEY", "")
MAC_PATTERN = re.compile(r"^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$")
SHARED_SCAN_LOCK = threading.Lock()
SHARED_LAST_SCAN_AT: float | None = None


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
    _ensure_managed_wifi()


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


def _get_control_status() -> tuple[str | None, str | None]:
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
        print("[monitor] control check failed; remaining in managed mode", flush=True)
        return None, None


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
    _run("ip", "link", "set", WIFI_IFACE, "down")
    _run("iw", "dev", WIFI_IFACE, "set", "type", "managed")
    _run("ip", "link", "set", WIFI_IFACE, "up")
    _run("nmcli", "device", "set", WIFI_IFACE, "managed", "yes")
    for attempt in range(WIFI_CONNECT_ATTEMPTS):
        try:
            _run("nmcli", "dev", "connect", WIFI_IFACE)
            return
        except (OSError, RuntimeError, subprocess.SubprocessError):
            if attempt == WIFI_CONNECT_ATTEMPTS - 1:
                raise
            time.sleep(2)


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


def capture_window(save_payload: Callable[[dict[str, Any]], None]) -> dict[str, Any]:
    from scapy.all import Dot11, sniff

    enter_monitor_mode()
    state = CaptureState()
    started = time.monotonic()
    event_type = "routine_report"
    payload: dict[str, Any]
    try:
        while time.monotonic() - started < MONITOR_WINDOW_S:
            timeout = min(1.0, MONITOR_WINDOW_S - (time.monotonic() - started))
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
        try:
            payload = state.report(event_type)
            save_payload(payload)
        finally:
            leave_monitor_mode()
    return payload


def _handle_control_status(status: str | None, observed_status: str | None) -> None:
    if status == "STOP" and observed_status != "STOP":
        _acknowledge_control("STOP")
    elif status == "START" and observed_status == "STOP":
        _clear_control_acknowledgement("STOP")


def _managed_window(duration: int, flush_pending: Callable[[], bool]) -> bool:
    delivered = flush_pending()
    deadline = time.monotonic() + duration
    while True:
        status, observed_status = _get_control_status()
        _handle_control_status(status, observed_status)
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return delivered
        time.sleep(min(CONTROL_POLL_INTERVAL_S, remaining))


def _scan_shared_devices() -> None:
    from device_tracker import discover_devices
    from sync import queue_payload

    result = discover_devices()
    print(
        f"[monitor] shared-mode ARP discovery: {json.dumps(asdict(result), sort_keys=True)}",
        flush=True,
    )
    devices = {
        device.mac_address.lower(): {
            "mac": device.mac_address.lower(),
            "bytes": 0,
            "received_bytes": 0,
            "transmitted_bytes": 0,
            "ip_address": device.ip_address,
            "reachable": device.reachable,
        }
        for device in result.devices
        if MAC_PATTERN.fullmatch(device.mac_address.lower())
    }
    if not devices:
        return
    payload = {
        "event_id": str(uuid.uuid4()),
        "event_type": "device_discovery",
        "devices": sorted(devices.values(), key=lambda device: device["mac"]),
    }
    queue_payload(payload)
    print(f"[monitor] shared-mode inventory queued: {len(devices)} devices", flush=True)


def _start_shared_device_scan() -> None:
    global SHARED_LAST_SCAN_AT
    now = time.monotonic()
    if SHARED_LAST_SCAN_AT is not None and now - SHARED_LAST_SCAN_AT < SHARED_SCAN_INTERVAL_S:
        return
    if not SHARED_SCAN_LOCK.acquire(blocking=False):
        return
    SHARED_LAST_SCAN_AT = now

    def scan() -> None:
        try:
            _scan_shared_devices()
        except (ImportError, OSError, RuntimeError, ValueError, subprocess.SubprocessError) as error:
            print(f"[monitor] shared-mode ARP discovery failed: {error}", flush=True)
        finally:
            SHARED_SCAN_LOCK.release()

    worker = threading.Thread(target=scan, name="shared-device-discovery", daemon=True)
    try:
        worker.start()
    except RuntimeError:
        SHARED_SCAN_LOCK.release()
        raise


def _wait_for_shared_device_scan() -> None:
    SHARED_SCAN_LOCK.acquire()
    SHARED_SCAN_LOCK.release()


def main() -> None:
    from sync import flush_pending, queue_payload

    while True:
        try:
            _ensure_managed_wifi()
        except (OSError, RuntimeError, subprocess.SubprocessError) as error:
            print(f"[monitor] unable to enter managed Wi-Fi: {error}", flush=True)
            time.sleep(CONTROL_POLL_INTERVAL_S)
            continue
        break

    while True:
        status, observed_status = _get_control_status()
        _handle_control_status(status, observed_status)
        if status == "STOP":
            print("[monitor] STOPPED via App - staying in managed mode", flush=True)
            _start_shared_device_scan()
            _managed_window(MANAGED_WINDOW_S, flush_pending)
            flush_pending()
            continue
        if status != "START":
            time.sleep(CONTROL_POLL_INTERVAL_S)
            continue

        _wait_for_shared_device_scan()
        flush_pending()
        payload = capture_window(queue_payload)
        print(
            f"[monitor] captured {len(payload['devices'])} MAC counters "
            f"({payload['event_type']})",
            flush=True,
        )
        delivered = _managed_window(MANAGED_WINDOW_S, flush_pending)
        if delivered and payload["event_type"] == "spike_alert":
            _managed_window(COOLDOWN_S, flush_pending)


if __name__ == "__main__":
    main()
