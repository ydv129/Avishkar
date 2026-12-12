from __future__ import annotations

import json
import os
import re
import signal
import subprocess
import sys
import time
import uuid
from collections import defaultdict, deque
from dataclasses import asdict
from http.client import HTTPException
from pathlib import Path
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
MONITOR_IFACE = os.environ.get("MONITOR_IFACE", "mon0").strip() or "mon0"
CON_MODE_PATH = Path("/sys/module/wlan/parameters/con_mode")
WIFI_CONNECTION = os.environ.get("WIFI_CONNECTION", "").strip()
_remembered_connection: str | None = None
_capture_iface = WIFI_IFACE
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


def _channel_width_args(info_stdout: str, frequency: str) -> tuple[str, ...]:
    match = re.search(
        r"^\s*channel\s+\d+\s*\((\d+(?:\.\d+)?)\s*MHz\),\s*width:\s*([^,\r\n]+)(?:,\s*center1:\s*(\d+(?:\.\d+)?)\s*MHz)?",
        info_stdout,
        re.MULTILINE,
    )
    if match is None:
        return (frequency,)
    parsed_freq = str(int(float(match.group(1))))
    raw_width = match.group(2).strip().lower()
    center1 = str(int(float(match.group(3)))) if match.group(3) else None
    if "no ht" in raw_width:
        return (parsed_freq, "NOHT")
    if "20 mhz" in raw_width:
        return (parsed_freq, "HT20")
    if "40 mhz" in raw_width and center1 is not None:
        width_flag = "HT40+" if int(center1) >= int(parsed_freq) else "HT40-"
        return (parsed_freq, width_flag)
    if "80 mhz" in raw_width and center1 is not None:
        return (parsed_freq, "80MHz", center1)
    if "160 mhz" in raw_width and center1 is not None:
        return (parsed_freq, "160MHz", center1)
    return (parsed_freq,)


def _connected_channel_args() -> tuple[str, ...]:
    frequency = _connected_frequency()
    try:
        info = _run("iw", "dev", WIFI_IFACE, "info", check=False)
        if info.returncode == 0:
            return _channel_width_args(info.stdout, frequency)
    except (OSError, RuntimeError, subprocess.SubprocessError):
        pass
    return (frequency,)


def _wireless_type(iface: str = WIFI_IFACE) -> str:
    result = _run("iw", "dev", iface, "info")
    match = re.search(r"^\s*type\s+([a-z]+)\s*$", result.stdout, re.MULTILINE)
    if match is None:
        raise RuntimeError(f"Unable to determine {iface} wireless type")
    return match.group(1).lower()


def _link_type(iface: str) -> str:
    try:
        result = _run("ip", "link", "show", iface, check=False)
        if result.returncode == 0:
            match = re.search(r"\blink/([a-z0-9_.-]+)", result.stdout)
            if match is not None:
                return match.group(1).lower()
    except (OSError, RuntimeError, subprocess.SubprocessError):
        pass
    return "unknown"


def _has_ipv4_address(iface: str) -> bool:
    try:
        result = _run("ip", "-4", "addr", "show", "dev", iface, check=False)
        return result.returncode == 0 and bool(re.search(r"\binet\s+\d+\.\d+\.\d+\.\d+/", result.stdout))
    except (OSError, RuntimeError, subprocess.SubprocessError):
        return False


def _set_con_mode(mode: str) -> bool:
    try:
        if CON_MODE_PATH.is_file():
            CON_MODE_PATH.write_text(f"{mode}\n", encoding="ascii")
            return True
    except OSError:
        pass
    return False


def _create_monitor_vif() -> str | None:
    if MONITOR_IFACE == WIFI_IFACE:
        return None
    _run("iw", "dev", MONITOR_IFACE, "del", check=False)
    flag_variants: tuple[tuple[str, ...], ...] = (
        ("flags", "otherbss"),
        ("flags", "none"),
        (),
    )
    for flags in flag_variants:
        try:
            _run("iw", "dev", WIFI_IFACE, "interface", "add", MONITOR_IFACE, "type", "monitor", *flags)
            if _wireless_type(MONITOR_IFACE) == "monitor":
                _run("ip", "link", "set", MONITOR_IFACE, "promisc", "on", check=False)
                _run("ip", "link", "set", MONITOR_IFACE, "up")
                return MONITOR_IFACE
        except (OSError, RuntimeError, subprocess.SubprocessError):
            pass
        _run("iw", "dev", MONITOR_IFACE, "del", check=False)
    return None


def _detect_wifi_connection() -> str | None:
    try:
        active = _run("nmcli", "-g", "GENERAL.CONNECTION", "device", "show", WIFI_IFACE, check=False)
        if active.returncode == 0:
            name = active.stdout.strip()
            if name and name != "--":
                return name
        saved = _run("nmcli", "-t", "-f", "NAME,TYPE", "connection", "show", check=False)
        if saved.returncode == 0:
            for line in saved.stdout.splitlines():
                name, _, conn_type = line.rpartition(":")
                if conn_type.strip() == "802-11-wireless" and name.strip():
                    return name.strip()
    except (OSError, RuntimeError, subprocess.SubprocessError):
        pass
    return None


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
    global _remembered_connection, _capture_iface
    try:
        current_type = _wireless_type()
        if current_type not in ("managed", "monitor"):
            raise RuntimeError(f"Unsupported {WIFI_IFACE} wireless type: {current_type}")
        channel_args = _connected_channel_args() if current_type == "managed" else None
        detected_connection = _detect_wifi_connection() if current_type == "managed" else None
        if detected_connection:
            _remembered_connection = detected_connection

        vif = _create_monitor_vif() if current_type == "managed" else None
        if vif is not None:
            _run("iw", "dev", WIFI_IFACE, "set", "power_save", "off", check=False)
            _capture_iface = vif
            print(
                f"[monitor] monitor mode active on {_capture_iface} (concurrent with {WIFI_IFACE}) "
                f"link={_link_type(_capture_iface)} freq_args={channel_args}",
                flush=True,
            )
            return True

        _run("nmcli", "device", "set", WIFI_IFACE, "managed", "no")
        _disconnect_wifi()
        _run("ip", "link", "set", WIFI_IFACE, "down")
        _capture_iface = WIFI_IFACE
        type_error: Exception | None = None
        if _wireless_type() != "monitor":
            try:
                _run("iw", "dev", WIFI_IFACE, "set", "type", "monitor")
            except (OSError, RuntimeError, subprocess.SubprocessError) as error:
                type_error = error
        try:
            _run("iw", "dev", WIFI_IFACE, "set", "monitor", "otherbss")
        except (OSError, RuntimeError, subprocess.SubprocessError):
            pass
        _run("ip", "link", "set", WIFI_IFACE, "up")
        if _wireless_type() != "monitor":
            time.sleep(2)
            _run("ip", "link", "set", WIFI_IFACE, "down")
            if _wireless_type() != "monitor":
                try:
                    _run("iw", "dev", WIFI_IFACE, "set", "type", "monitor")
                except (OSError, RuntimeError, subprocess.SubprocessError) as error:
                    type_error = error
            try:
                _run("iw", "dev", WIFI_IFACE, "set", "monitor", "otherbss")
            except (OSError, RuntimeError, subprocess.SubprocessError):
                pass
            _run("ip", "link", "set", WIFI_IFACE, "up")
        current_type = _wireless_type()
        if current_type != "monitor":
            detail = f": {type_error}" if type_error is not None else ""
            raise RuntimeError(f"{WIFI_IFACE} remained {current_type} after one monitor-mode retry{detail}")

        if _link_type(_capture_iface) == "ether" and CON_MODE_PATH.is_file():
            _run("ip", "link", "set", _capture_iface, "down", check=False)
            _set_con_mode("4")
            _run("ip", "link", "set", _capture_iface, "up", check=False)

        if channel_args is not None:
            try:
                _run("iw", "dev", _capture_iface, "set", "freq", *channel_args)
            except (OSError, RuntimeError, subprocess.SubprocessError) as freq_error:
                if len(channel_args) > 1:
                    try:
                        _run("iw", "dev", _capture_iface, "set", "freq", channel_args[0])
                    except (OSError, RuntimeError, subprocess.SubprocessError) as fallback_error:
                        print(f"[monitor] unable to set monitor freq {channel_args[0]}; continuing: {fallback_error}", flush=True)
                else:
                    print(f"[monitor] unable to set monitor freq {channel_args[0]}; continuing: {freq_error}", flush=True)
        print(
            f"[monitor] monitor mode active on {_capture_iface} "
            f"link={_link_type(_capture_iface)} freq_args={channel_args}",
            flush=True,
        )
        return True
    except (OSError, RuntimeError, subprocess.SubprocessError) as error:
        print(f"[monitor] unable to enter monitor mode; skipping capture cycle: {error}", flush=True)
        try:
            leave_monitor_mode()
        except (OSError, RuntimeError, subprocess.SubprocessError) as restore_error:
            print(f"[monitor] managed Wi-Fi restore failed: {restore_error}", flush=True)
        return False


def leave_monitor_mode() -> None:
    global _capture_iface
    _capture_iface = WIFI_IFACE
    try:
        _run("iw", "dev", MONITOR_IFACE, "del", check=False)
    except (OSError, RuntimeError, subprocess.SubprocessError):
        pass
    try:
        if _wireless_type(WIFI_IFACE) == "managed" and _has_ipv4_address(WIFI_IFACE):
            return
    except (OSError, RuntimeError, subprocess.SubprocessError):
        pass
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
    global _remembered_connection
    if not WIFI_CONNECTION and not _remembered_connection:
        detected = _detect_wifi_connection()
        if detected:
            _remembered_connection = detected
    _run("ip", "link", "set", WIFI_IFACE, "down")
    _set_con_mode("0")
    if _wireless_type() != "managed":
        _run("iw", "dev", WIFI_IFACE, "set", "type", "managed")
    _run("ip", "link", "set", WIFI_IFACE, "up")
    _run("nmcli", "device", "set", WIFI_IFACE, "managed", "yes")
    target_connection = WIFI_CONNECTION or _remembered_connection or _detect_wifi_connection()
    for attempt in range(WIFI_CONNECT_ATTEMPTS):
        try:
            if target_connection:
                _run("nmcli", "con", "up", target_connection)
            else:
                _run("nmcli", "device", "connect", WIFI_IFACE)
                target_connection = _detect_wifi_connection()
            _run("iw", "dev", WIFI_IFACE, "set", "power_save", "off", check=False)
            return
        except (OSError, RuntimeError, subprocess.SubprocessError):
            if attempt == WIFI_CONNECT_ATTEMPTS - 1:
                raise
            if not target_connection:
                target_connection = WIFI_CONNECTION or _remembered_connection or _detect_wifi_connection()
            time.sleep(WIFI_CONNECT_RETRY_DELAY_S)


def _extract_radiotap_dot11(raw_bytes: bytes) -> tuple[int, str | None, str | None] | None:
    if len(raw_bytes) < 10 or raw_bytes[0] != 0:
        return None
    rt_len = int.from_bytes(raw_bytes[2:4], "little")
    if rt_len < 8 or rt_len + 2 > len(raw_bytes):
        return None
    dot11 = raw_bytes[rt_len:]
    frame_type = (dot11[0] >> 2) & 0x3
    if frame_type != 2 or len(dot11) < 16:
        return frame_type, None, None
    flags = dot11[1]
    to_ds = bool(flags & 0x1)
    from_ds = bool(flags & 0x2)
    if from_ds and not to_ds:
        mac = ":".join(f"{octet:02x}" for octet in dot11[4:10])
        return frame_type, mac, "received_bytes"
    mac = ":".join(f"{octet:02x}" for octet in dot11[10:16])
    return frame_type, mac, "transmitted_bytes"


def _extract_ethernet_frame(raw_bytes: bytes) -> tuple[str, str, int] | None:
    if len(raw_bytes) < 14:
        return None
    dst = ":".join(f"{octet:02x}" for octet in raw_bytes[0:6])
    src = ":".join(f"{octet:02x}" for octet in raw_bytes[6:12])
    ethertype = int.from_bytes(raw_bytes[12:14], "big")
    if ethertype > 1500 and ethertype < 0x0600:
        return None
    return src, dst, ethertype


def _packet_bytes(packet: Any) -> bytes | None:
    try:
        return bytes(packet)
    except (TypeError, ValueError):
        return None


def _record_packet(packet: Any, state: CaptureState, dot11_type: type[Any]) -> bool:
    if packet.haslayer(dot11_type):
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

    raw_bytes = _packet_bytes(packet)
    if raw_bytes is not None:
        parsed = _extract_radiotap_dot11(raw_bytes)
        if parsed is not None:
            frame_type, mac, direction = parsed
            if frame_type == 2 and mac is not None and direction is not None:
                return state.add(mac, len(raw_bytes), direction, time.monotonic())
            return False

    ether_type = getattr(sys.modules.get("scapy.all"), "Ether", None)
    if ether_type is not None and packet.haslayer(ether_type):
        ether = packet.getlayer(ether_type)
        src = getattr(ether, "src", None)
        dst = getattr(ether, "dst", None)
        now = time.monotonic()
        spiked = False
        if isinstance(src, str):
            spiked = state.add(src.lower(), len(packet), "transmitted_bytes", now) or spiked
        if isinstance(dst, str):
            spiked = state.add(dst.lower(), len(packet), "received_bytes", now) or spiked
        return spiked

    if raw_bytes is not None:
        ether_frame = _extract_ethernet_frame(raw_bytes)
        if ether_frame is not None:
            src, dst, _ = ether_frame
            now = time.monotonic()
            spiked = state.add(src, len(raw_bytes), "transmitted_bytes", now)
            spiked = state.add(dst, len(raw_bytes), "received_bytes", now) or spiked
            return spiked
    return False


def capture_window(save_payload: Callable[[dict[str, Any]], None]) -> dict[str, Any] | None:
    global _capture_iface
    import scapy.all as scapy_all
    from scapy.all import Dot11, sniff

    if not enter_monitor_mode():
        return None
    ifaces = getattr(getattr(scapy_all, "conf", None), "ifaces", None)
    reload_ifaces = getattr(ifaces, "reload", None)
    if callable(reload_ifaces):
        reload_ifaces()
    state = CaptureState()
    started = time.monotonic()
    last_batch_at = started
    event_type = "routine_report"
    raw_packets_seen = 0
    mgmt_frames = 0
    ctrl_frames = 0
    data_frames = 0
    ether_frames = 0
    unknown_logged = 0
    window_bytes_total = 0
    window_macs: set[str] = set()
    payload: dict[str, Any]
    try:
        while time.monotonic() - started < MONITOR_WINDOW_S:
            timeout = min(1.0, MONITOR_WINDOW_S - (time.monotonic() - started))
            packets_seen_spike = False

            def stop_on_spike(packet: Any) -> bool:
                nonlocal packets_seen_spike, raw_packets_seen, mgmt_frames, ctrl_frames, data_frames, ether_frames, unknown_logged
                raw_packets_seen += 1
                haslayer = getattr(packet, "haslayer", None)
                if callable(haslayer):
                    if haslayer(Dot11):
                        frame_type = getattr(packet.getlayer(Dot11), "type", None)
                        if frame_type == 0:
                            mgmt_frames += 1
                        elif frame_type == 1:
                            ctrl_frames += 1
                        elif frame_type == 2:
                            data_frames += 1
                    else:
                        raw_bytes = _packet_bytes(packet)
                        parsed_rt = _extract_radiotap_dot11(raw_bytes) if raw_bytes is not None else None
                        if parsed_rt is not None:
                            frame_type = parsed_rt[0]
                            if frame_type == 0:
                                mgmt_frames += 1
                            elif frame_type == 1:
                                ctrl_frames += 1
                            elif frame_type == 2:
                                data_frames += 1
                        else:
                            ether_type = getattr(sys.modules.get("scapy.all"), "Ether", None)
                            if (ether_type is not None and haslayer(ether_type)) or (
                                raw_bytes is not None and _extract_ethernet_frame(raw_bytes) is not None
                            ):
                                ether_frames += 1
                            elif unknown_logged < 5:
                                unknown_logged += 1
                                summary_fn = getattr(packet, "summary", None)
                                summary = summary_fn() if callable(summary_fn) else type(packet).__name__
                                hex_head = raw_bytes[:24].hex() if raw_bytes is not None else ""
                                print(f"[monitor] sample non-Dot11 packet: {summary} hex={hex_head}", flush=True)
                packets_seen_spike = _record_packet(packet, state, Dot11)
                return packets_seen_spike

            sniff(
                iface=_capture_iface,
                timeout=timeout,
                store=False,
                promisc=True,
                stop_filter=stop_on_spike,
            )
            if packets_seen_spike:
                event_type = "spike_alert"
                break
            now = time.monotonic()
            if (
                _capture_iface != WIFI_IFACE
                and raw_packets_seen == 0
                and now - started >= 15.0
            ):
                print(f"[monitor] {_capture_iface} captured 0 packets in 15s; switching to {WIFI_IFACE}", flush=True)
                _run("iw", "dev", MONITOR_IFACE, "del", check=False)
                _capture_iface = WIFI_IFACE
                _run("ip", "link", "set", WIFI_IFACE, "promisc", "on", check=False)
                if callable(reload_ifaces):
                    reload_ifaces()
            if now - last_batch_at >= MONITOR_BATCH_WRITE_INTERVAL_S:
                batch = state.drain_report()
                if batch is not None:
                    for dev in batch["devices"]:
                        window_macs.add(dev["mac"])
                        window_bytes_total += dev["bytes"]
                    save_payload(batch)
                last_batch_at = now
    finally:
        try:
            payload = state.report(event_type)
            for dev in payload["devices"]:
                window_macs.add(dev["mac"])
                window_bytes_total += dev["bytes"]
            print(
                f"[monitor] capture summary ({event_type}): raw_packets={raw_packets_seen} "
                f"mgmt={mgmt_frames} ctrl={ctrl_frames} data={data_frames} ether={ether_frames} "
                f"macs={len(window_macs)} bytes={window_bytes_total}",
                flush=True,
            )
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

    def _raise_system_exit(_signum: int, _frame: Any) -> None:
        raise SystemExit(0)

    signal.signal(signal.SIGTERM, _raise_system_exit)
    signal.signal(signal.SIGINT, _raise_system_exit)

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

        if observed_status != "START":
            _acknowledge_control("START")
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
            _clear_control_acknowledgement("START")
            continue
        if payload is None:
            _clear_control_acknowledgement("START")
            _managed_window(MANAGED_WINDOW_S, flush_pending)
            continue
        if payload["devices"]:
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
