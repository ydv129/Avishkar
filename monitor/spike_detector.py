from __future__ import annotations

import json
import os
import re
import subprocess
import time
import uuid
from collections import defaultdict, deque
from dataclasses import asdict
from http.client import HTTPException
from typing import Any, Callable
from urllib.error import URLError
from urllib.parse import urlsplit
from urllib.request import Request, urlopen

BUCKET_S = 5
SPIKE_LIMIT_BYTES = 10 * 1024 * 1024
COOLDOWN_S = 60
MONITOR_WINDOW_S = 120
MANAGED_WINDOW_S = 60
CONTROL_POLL_INTERVAL_S = MONITOR_WINDOW_S + MANAGED_WINDOW_S
STOPPED_CONTROL_POLL_INTERVAL_S = 10
RETRY_INTERVAL_S = 5
MONITOR_BATCH_WRITE_INTERVAL_S = 5
DISCOVERY_START_S = 5
UPLOAD_CONTROL_START_S = 10
WIFI_CONNECT_ATTEMPTS = 3
WIFI_CONNECT_RETRY_DELAY_S = 5
WIFI_IFACE = os.environ.get("WIFI_IFACE", "wlan0")
WIFI_CONNECTION = os.environ.get("WIFI_CONNECTION", "Nick Lappy")
API_BASE_URL = (
    os.environ.get("EXPO_PUBLIC_API_BASE_URL")
    or os.environ.get("EXPO_PUBLIC_API_BASE")
    or ""
).rstrip("/")
STATS_ENDPOINT = os.environ.get("NETGUARD_STATS_ENDPOINT", "").rstrip("/")
API_KEY = (
    os.environ.get("NETGUARD_API_KEY")
    or os.environ.get("EXPO_PUBLIC_NETGUARD_API_KEY")
    or os.environ.get("EXPO_PUBLIC_CONTROL_API_KEY")
    or os.environ.get("EXPO_PUBLIC_API_KEY")
    or ""
)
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

    def drain_report(self) -> dict[str, Any] | None:
        if not self.devices:
            return None
        payload = self.report("routine_report")
        self.devices = defaultdict(
            lambda: {"bytes": 0, "received_bytes": 0, "transmitted_bytes": 0}
        )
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


def _wireless_type() -> str:
    result = _run("iw", "dev", WIFI_IFACE, "info")
    match = re.search(r"^\s*type\s+([a-z]+)\s*$", result.stdout, re.MULTILINE)
    if match is None:
        raise RuntimeError(f"Unable to determine {WIFI_IFACE} wireless type")
    return match.group(1).lower()


def _disconnect_wifi() -> None:
    result = _run("nmcli", "device", "disconnect", WIFI_IFACE, check=False)
    if result.returncode == 0:
        return
    message = (result.stderr or result.stdout).strip()
    lowered_message = message.lower()
    if "not active" in lowered_message or "not connected" in lowered_message:
        return
    raise RuntimeError(message or f"Unable to disconnect {WIFI_IFACE}")


def enter_monitor_mode() -> bool:
    try:
        current_type = _wireless_type()
        if current_type not in ("managed", "monitor"):
            raise RuntimeError(f"Unsupported {WIFI_IFACE} wireless type: {current_type}")
        frequency = _connected_frequency() if current_type == "managed" else None

        _run("nmcli", "device", "set", WIFI_IFACE, "managed", "no")
        _disconnect_wifi()
        _run("ip", "link", "set", WIFI_IFACE, "down")
        type_error: Exception | None = None
        if _wireless_type() != "monitor":
            try:
                _run("iw", "dev", WIFI_IFACE, "set", "type", "monitor")
            except (OSError, RuntimeError, subprocess.SubprocessError) as error:
                type_error = error
        _run("ip", "link", "set", WIFI_IFACE, "up")
        if _wireless_type() != "monitor":
            time.sleep(2)
            _run("ip", "link", "set", WIFI_IFACE, "down")
            if _wireless_type() != "monitor":
                try:
                    _run("iw", "dev", WIFI_IFACE, "set", "type", "monitor")
                except (OSError, RuntimeError, subprocess.SubprocessError) as error:
                    type_error = error
            _run("ip", "link", "set", WIFI_IFACE, "up")
        current_type = _wireless_type()
        if current_type != "monitor":
            detail = f": {type_error}" if type_error is not None else ""
            raise RuntimeError(f"{WIFI_IFACE} remained {current_type} after one monitor-mode retry{detail}")
        if frequency is not None:
            try:
                _run("iw", "dev", WIFI_IFACE, "set", "freq", frequency)
            except (OSError, RuntimeError, subprocess.SubprocessError) as freq_error:
                print(f"[monitor] unable to set monitor freq {frequency}; continuing: {freq_error}", flush=True)
        return True
    except (OSError, RuntimeError, subprocess.SubprocessError) as error:
        print(f"[monitor] unable to enter monitor mode; skipping capture cycle: {error}", flush=True)
        try:
            leave_monitor_mode()
        except (OSError, RuntimeError, subprocess.SubprocessError) as restore_error:
            print(f"[monitor] managed Wi-Fi restore failed: {restore_error}", flush=True)
        return False


def leave_monitor_mode() -> None:
    _ensure_managed_wifi()


def _control_url() -> str:
    base_url = API_BASE_URL
    stats_suffix = "/api/wifi-stats"
    if not base_url and STATS_ENDPOINT.endswith(stats_suffix):
        base_url = STATS_ENDPOINT[:-len(stats_suffix)]
    parsed = urlsplit(base_url)
    if parsed.scheme != "https" or not parsed.netloc or parsed.username or parsed.password:
        raise ValueError(
            "EXPO_PUBLIC_API_BASE_URL or NETGUARD_STATS_ENDPOINT must identify an HTTPS URL"
        )
    if not API_KEY:
        raise ValueError("NETGUARD_API_KEY is not configured")
    return f"{base_url}/api/control"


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
        if status not in ("START", "STOPPED"):
            raise ValueError("Control API returned an invalid status")
        observed_status = payload.get("observedStatus")
        if observed_status not in ("START", "STOPPED"):
            observed_status = None
        return status, observed_status
    except (HTTPException, OSError, TimeoutError, URLError, ValueError, json.JSONDecodeError) as error:
        print(f"[monitor] control check failed; status unavailable: {error}", flush=True)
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
    if _wireless_type() != "managed":
        _run("iw", "dev", WIFI_IFACE, "set", "type", "managed")
    _run("ip", "link", "set", WIFI_IFACE, "up")
    _run("nmcli", "device", "set", WIFI_IFACE, "managed", "yes")
    for attempt in range(WIFI_CONNECT_ATTEMPTS):
        try:
            _run("nmcli", "con", "up", WIFI_CONNECTION)
            return
        except (OSError, RuntimeError, subprocess.SubprocessError):
            if attempt == WIFI_CONNECT_ATTEMPTS - 1:
                raise
            time.sleep(WIFI_CONNECT_RETRY_DELAY_S)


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


def capture_window(save_payload: Callable[[dict[str, Any]], None]) -> dict[str, Any] | None:
    from scapy.all import Dot11, sniff

    if not enter_monitor_mode():
        return None
    state = CaptureState()
    started = time.monotonic()
    last_batch_at = started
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
            now = time.monotonic()
            if now - last_batch_at >= MONITOR_BATCH_WRITE_INTERVAL_S:
                batch = state.drain_report()
                if batch is not None:
                    save_payload(batch)
                last_batch_at = now
    finally:
        try:
            payload = state.report(event_type)
            save_payload(payload)
        finally:
            leave_monitor_mode()
    return payload


def _handle_control_status(status: str | None, observed_status: str | None) -> None:
    if status == "STOPPED" and observed_status != "STOPPED":
        _acknowledge_control("STOPPED")
    elif status == "START" and observed_status == "STOPPED":
        _clear_control_acknowledgement("STOPPED")


def _managed_window(
    duration: int,
    flush_pending: Callable[[], bool],
    *,
    wait_for_start: bool = False,
) -> bool:
    started = time.monotonic()
    deadline = started + duration
    discovery_at = min(started + DISCOVERY_START_S, deadline)
    upload_at = min(started + UPLOAD_CONTROL_START_S, deadline)
    poll_interval = STOPPED_CONTROL_POLL_INTERVAL_S if wait_for_start else CONTROL_POLL_INTERVAL_S
    next_control_check = started + poll_interval
    discovered = False
    uploaded = False
    delivered = False
    while True:
        now = time.monotonic()
        if not discovered and now >= discovery_at:
            try:
                _scan_shared_devices()
            except (ImportError, OSError, RuntimeError, ValueError, subprocess.SubprocessError) as error:
                print(f"[monitor] managed-mode device discovery failed: {error}", flush=True)
            discovered = True
        if not uploaded and now >= upload_at:
            delivered = flush_pending() or delivered
            uploaded = True
        if now >= next_control_check:
            status, observed_status = _get_control_status()
            _handle_control_status(status, observed_status)
            if wait_for_start and status == "START":
                return delivered
            next_control_check = now + poll_interval
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return delivered
        next_event = min(deadline, discovery_at if not discovered else deadline)
        if next_control_check > now:
            next_event = min(next_event, next_control_check)
        if not uploaded and upload_at > now:
            next_event = min(next_event, upload_at)
        time.sleep(min(max(0.0, next_event - now), remaining))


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


def main() -> None:
    from sync import flush_pending, queue_payload

    while True:
        try:
            _ensure_managed_wifi()
        except (OSError, RuntimeError, subprocess.SubprocessError) as error:
            print(f"[monitor] unable to enter managed Wi-Fi: {error}", flush=True)
            time.sleep(RETRY_INTERVAL_S)
            continue
        break

    while True:
        status, observed_status = _get_control_status()
        _handle_control_status(status, observed_status)
        if status == "STOPPED":
            print("[monitor] STOPPED via App - staying in managed mode", flush=True)
            _managed_window(MANAGED_WINDOW_S, flush_pending, wait_for_start=True)
            continue
        if status != "START":
            _managed_window(MANAGED_WINDOW_S, flush_pending, wait_for_start=True)
            continue

        try:
            payload = capture_window(queue_payload)
        except (OSError, RuntimeError, subprocess.SubprocessError) as error:
            print(f"[monitor] monitor cycle failed: {error}", flush=True)
            while True:
                try:
                    _ensure_managed_wifi()
                    break
                except (OSError, RuntimeError, subprocess.SubprocessError) as reconnect_error:
                    print(
                        f"[monitor] managed Wi-Fi reconnect failed: {reconnect_error}",
                        flush=True,
                    )
                    time.sleep(RETRY_INTERVAL_S)
            continue
        if payload is None:
            _managed_window(MANAGED_WINDOW_S, flush_pending)
            continue
        print(
            f"[monitor] captured {len(payload['devices'])} MAC counters "
            f"({payload['event_type']})",
            flush=True,
        )
        managed_duration = (
            max(MANAGED_WINDOW_S, COOLDOWN_S)
            if payload["event_type"] == "spike_alert"
            else MANAGED_WINDOW_S
        )
        _managed_window(managed_duration, flush_pending)


if __name__ == "__main__":
    main()
