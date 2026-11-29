import hmac
import ipaddress
import json
import os
import re
import shlex
import subprocess
import threading
import time
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

SECRET = os.environ.get("API_SECRET", "").encode()
WIFI_IFACE = os.environ.get("WIFI_IFACE", "wlan0")
WAN_IFACE = os.environ.get("WAN_IFACE", "eth0")
LEASE_FILES = (
    Path(os.environ.get("DHCP_LEASE_FILE", "/run/netguard/dnsmasq.leases")),
    Path("/var/lib/misc/dnsmasq.leases"),
    Path("/var/lib/dnsmasq/dnsmasq.leases"),
)
MAC_PATTERN = re.compile(r"^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$")
previous_counts: dict[str, tuple[int, float]] = {}
seen: dict[str, tuple[str, str]] = {}
state_lock = threading.Lock()


def run_command(*args: str, check: bool = True) -> subprocess.CompletedProcess[str]:
    result = subprocess.run(args, capture_output=True, text=True, timeout=5, check=False)
    if check and result.returncode != 0:
        raise RuntimeError(result.stderr.strip() or f"Command failed: {args[0]}")
    return result


def read_leases() -> dict[str, dict[str, str]]:
    now = int(time.time())
    for path in LEASE_FILES:
        if not path.is_file():
            continue
        devices: dict[str, dict[str, str]] = {}
        for line in path.read_text(encoding="utf-8").splitlines():
            fields = line.split()
            if len(fields) < 4:
                continue
            expires, mac, ip, hostname = fields[:4]
            mac = mac.lower()
            if not MAC_PATTERN.fullmatch(mac):
                continue
            try:
                if int(expires) not in (0, 0xFFFFFFFF) and int(expires) <= now:
                    continue
                if ipaddress.ip_address(ip).version != 4:
                    continue
            except ValueError:
                continue
            devices[mac] = {
                "mac": mac,
                "ip": ip,
                "hostname": "" if hostname == "*" else hostname,
            }
        return devices
    return {}


def read_neighbors() -> dict[str, dict[str, str]]:
    output = run_command("ip", "-4", "neigh", "show", "dev", WIFI_IFACE).stdout
    devices: dict[str, dict[str, str]] = {}
    for line in output.splitlines():
        fields = line.split()
        if len(fields) < 4 or "lladdr" not in fields or "FAILED" in fields:
            continue
        try:
            ip = str(ipaddress.IPv4Address(fields[0]))
        except ipaddress.AddressValueError:
            continue
        mac_index = fields.index("lladdr") + 1
        if mac_index >= len(fields):
            continue
        mac = fields[mac_index].lower()
        if not MAC_PATTERN.fullmatch(mac):
            continue
        devices[mac] = {"mac": mac, "ip": ip, "hostname": ""}
    return devices


def associated_macs() -> set[str]:
    output = run_command("iw", "dev", WIFI_IFACE, "station", "dump").stdout
    return {
        line.split()[1].lower()
        for line in output.splitlines()
        if line.startswith("Station ")
        and len(line.split()) > 1
        and MAC_PATTERN.fullmatch(line.split()[1].lower())
    }


def chain_name(mac: str) -> str:
    if not MAC_PATTERN.fullmatch(mac):
        raise ValueError("Invalid MAC address")
    return f"NG_{mac.replace(':', '')}"


def ensure_accounting_chain(mac: str, ip: str) -> str:
    chain = chain_name(mac)
    ipaddress.ip_address(ip)
    if run_command("iptables", "-S", chain, check=False).returncode != 0:
        run_command("iptables", "-N", chain)
    chain_rules = run_command("iptables", "-S", chain).stdout
    if f"-A {chain} -j RETURN" not in chain_rules:
        run_command("iptables", "-A", chain, "-j", "RETURN")

    desired = {
        ("-i", WIFI_IFACE, "-o", WAN_IFACE, "-s", ip, "-j", chain),
        ("-i", WAN_IFACE, "-o", WIFI_IFACE, "-d", ip, "-j", chain),
    }
    current_rules = run_command("iptables", "-S", "FORWARD").stdout.splitlines()
    for line in current_rules:
        tokens = shlex.split(line)
        if len(tokens) < 4 or tokens[:2] != ["-A", "FORWARD"] or tokens[-1] != chain:
            continue
        rule = tuple(tokens[2:])
        if rule not in desired:
            run_command("iptables", "-D", "FORWARD", *tokens[2:])

    for rule in desired:
        check = run_command("iptables", "-C", "FORWARD", *rule, check=False)
        if check.returncode != 0:
            run_command("iptables", "-I", "FORWARD", "1", *rule)
    return chain


def chain_total(chain: str) -> int:
    output = run_command("iptables", "-L", chain, "-v", "-n", "-x").stdout
    for line in output.splitlines():
        fields = line.split()
        if len(fields) >= 3 and fields[2] == "RETURN" and fields[1].isdigit():
            return int(fields[1])
    return 0


def cleanup_stale_accounting_rules(active_macs: set[str]) -> None:
    rules = run_command("iptables", "-S", "FORWARD").stdout.splitlines()
    stale_chains: set[str] = set()
    for line in rules:
        tokens = shlex.split(line)
        if len(tokens) < 4 or tokens[:2] != ["-A", "FORWARD"]:
            continue
        chain = tokens[-1]
        if not re.fullmatch(r"NG_[0-9a-f]{12}", chain):
            continue
        mac = ":".join(chain[3 + index:5 + index] for index in range(0, 12, 2))
        if mac in active_macs:
            continue
        run_command("iptables", "-D", "FORWARD", *tokens[2:])
        stale_chains.add(chain)

    for chain in stale_chains:
        run_command("iptables", "-F", chain)
        run_command("iptables", "-X", chain)


def telemetry_devices() -> list[dict[str, object]]:
    if not SECRET:
        raise RuntimeError("API_SECRET is not configured")
    if run_command("ip", "link", "show", WIFI_IFACE, check=False).returncode != 0:
        raise RuntimeError(f"Wi-Fi interface '{WIFI_IFACE}' is unavailable")

    leases = read_leases()
    for mac, neighbor in read_neighbors().items():
        if mac not in leases:
            leases[mac] = neighbor
    cleanup_stale_accounting_rules(set(leases))
    stations = associated_macs()

    now = datetime.now(timezone.utc).isoformat()
    monotonic_now = time.monotonic()
    records: list[dict[str, object]] = []
    with state_lock:
        for mac, device in sorted(leases.items()):
            online = mac in stations
            ip = device["ip"]
            if ip:
                chain = ensure_accounting_chain(mac, ip)
                total = chain_total(chain)
            else:
                total = 0

            previous = previous_counts.get(mac)
            elapsed = monotonic_now - previous[1] if previous else 0
            delta = max(0, total - previous[0]) if previous else 0
            live_kbps = (delta * 8 / elapsed / 1000) if elapsed > 0 else 0.0
            previous_counts[mac] = (total, monotonic_now)

            if online:
                first_seen, last_seen = seen.get(mac, (now, now))
                last_seen = now
                seen[mac] = (first_seen, last_seen)
            else:
                first_seen, last_seen = seen.get(mac, ("", ""))
            records.append({
                "mac": mac,
                "ip": ip,
                "hostname": device["hostname"],
                "bytes_total": total,
                "live_kbps": round(live_kbps, 3),
                "online": online,
                "first_seen": first_seen,
                "last_seen": last_seen,
            })
    return records


class TelemetryHandler(BaseHTTPRequestHandler):
    def send_json(self, status: int, body: dict[str, object]) -> None:
        encoded = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(encoded)))
        self.end_headers()
        self.wfile.write(encoded)

    def do_GET(self) -> None:
        if self.path != "/telemetry":
            self.send_json(404, {"error": "Not found"})
            return
        if not SECRET:
            self.send_json(503, {"error": "Router telemetry authentication is not configured"})
            return
        expected = hmac.new(SECRET, b"uno-handshake", "sha256").hexdigest()
        token = self.headers.get("X-Token", "")
        if not token or not hmac.compare_digest(expected, token):
            self.send_json(401, {"error": "Unauthorized"})
            return
        try:
            self.send_json(200, {
                "devices": telemetry_devices(),
                "source": "uno-wifi",
                "sampled_at": datetime.now(timezone.utc).isoformat(),
            })
        except (OSError, RuntimeError, subprocess.SubprocessError, ValueError) as error:
            self.send_json(502, {"error": f"Router telemetry unavailable: {error}"})

    def log_message(self, format: str, *args: object) -> None:
        return


if __name__ == "__main__":
    HTTPServer(("127.0.0.1", 8080), TelemetryHandler).serve_forever()
