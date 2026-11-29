#!/bin/bash
set -euo pipefail

SSID="${WIFI_SSID:-UNO-NetGuard}"
PASSWORD="${WIFI_PASSWORD:-}"
WIFI_IFACE="${WIFI_IFACE:-wlan0}"
WAN_IFACE="${WAN_IFACE:-eth0}"
CHANNEL="${WIFI_CHANNEL:-6}"
COUNTRY_CODE="${WIFI_COUNTRY_CODE:-}"
GATEWAY_IP="${WIFI_GATEWAY_IP:-10.77.0.1}"
SUBNET="${WIFI_SUBNET:-10.77.0.0/24}"
LEASE_FILE="${DHCP_LEASE_FILE:-/run/netguard/dnsmasq.leases}"
DHCP_RANGE_CONFIG="$(python3 - "$GATEWAY_IP" "$SUBNET" <<'PY'
import ipaddress
import sys

gateway = ipaddress.ip_address(sys.argv[1])
network = ipaddress.ip_network(sys.argv[2], strict=False)
if not isinstance(network, ipaddress.IPv4Network) or network.prefixlen != 24:
    raise SystemExit("WIFI_SUBNET must be an IPv4 /24 network")
if gateway not in network or gateway in (network.network_address, network.broadcast_address):
    raise SystemExit("WIFI_GATEWAY_IP must be inside WIFI_SUBNET")

first = int(network.network_address) + 20
last = int(network.network_address) + 250
gateway_value = int(gateway)
ranges = []
if gateway_value > first:
    ranges.append((first, min(last, gateway_value - 1)))
if gateway_value < last:
    ranges.append((max(first, gateway_value + 1), last))
for start, end in ranges:
    print(
        "dhcp-range="
        f"{ipaddress.IPv4Address(start)},{ipaddress.IPv4Address(end)},"
        "255.255.255.0,12h"
    )
PY
)"

if [[ -z "${API_SECRET:-}" || ${#API_SECRET} -lt 32 ]]; then
  echo "[router] API_SECRET must be configured with at least 32 characters" >&2
  exit 1
fi
if [[ ! "$SSID" =~ ^[A-Za-z0-9_-]{1,32}$ ]]; then
  echo "[router] WIFI_SSID must be 1-32 letters, numbers, underscores, or hyphens" >&2
  exit 1
fi
if [[ ! "$PASSWORD" =~ ^[A-Za-z0-9_-]{8,63}$ ]]; then
  echo "[router] WIFI_PASSWORD must be configured with 8-63 letters, numbers, underscores, or hyphens" >&2
  exit 1
fi
if [[ ! "$CHANNEL" =~ ^([1-9]|1[0-3])$ ]]; then
  echo "[router] WIFI_CHANNEL must be a 2.4 GHz channel from 1 to 13" >&2
  exit 1
fi
if [[ -n "$COUNTRY_CODE" && ! "$COUNTRY_CODE" =~ ^[A-Z]{2}$ ]]; then
  echo "[router] WIFI_COUNTRY_CODE must be a two-letter uppercase country code" >&2
  exit 1
fi
if [[ "$WIFI_IFACE" == "$WAN_IFACE" ]]; then
  echo "[router] WIFI_IFACE and WAN_IFACE must be different interfaces" >&2
  exit 1
fi
if ! ip link show "$WIFI_IFACE" >/dev/null 2>&1; then
  echo "[router] Wi-Fi interface '$WIFI_IFACE' is not available on the host" >&2
  exit 1
fi
if ! ip link show "$WAN_IFACE" >/dev/null 2>&1; then
  echo "[router] WAN interface '$WAN_IFACE' is not available on the host" >&2
  exit 1
fi
if ! iw list 2>/dev/null | grep -q 'AP'; then
  echo "[router] Wi-Fi hardware does not report access-point mode support" >&2
  exit 1
fi

mkdir -p /run/netguard
chmod 0700 /run/netguard
ORIGINAL_FORWARDING="$(sysctl -n net.ipv4.ip_forward)"
HOSTAPD_PID=""
DNSMASQ_PID=""
API_PID=""
ADDED_NAT_RULE=0
ADDED_OUTBOUND_RULE=0
ADDED_INBOUND_RULE=0

cleanup() {
  [[ -n "$API_PID" ]] && kill "$API_PID" 2>/dev/null || true
  [[ -n "$DNSMASQ_PID" ]] && kill "$DNSMASQ_PID" 2>/dev/null || true
  [[ -n "$HOSTAPD_PID" ]] && kill "$HOSTAPD_PID" 2>/dev/null || true
  if [[ "$ADDED_NAT_RULE" == "1" ]]; then
    iptables -t nat -D POSTROUTING -s "$SUBNET" -o "$WAN_IFACE" -j MASQUERADE 2>/dev/null || true
  fi
  if [[ "$ADDED_OUTBOUND_RULE" == "1" ]]; then
    iptables -D FORWARD -i "$WIFI_IFACE" -o "$WAN_IFACE" -s "$SUBNET" -j ACCEPT 2>/dev/null || true
  fi
  if [[ "$ADDED_INBOUND_RULE" == "1" ]]; then
    iptables -D FORWARD -i "$WAN_IFACE" -o "$WIFI_IFACE" -d "$SUBNET" -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT 2>/dev/null || true
  fi
  sysctl -w "net.ipv4.ip_forward=$ORIGINAL_FORWARDING" >/dev/null 2>&1 || true
  ip address del "${GATEWAY_IP}/24" dev "$WIFI_IFACE" 2>/dev/null || true
}
trap cleanup EXIT TERM INT

ip link set "$WIFI_IFACE" up
ip address replace "${GATEWAY_IP}/24" dev "$WIFI_IFACE"

cat > /run/netguard/hostapd.conf <<EOF
interface=$WIFI_IFACE
driver=nl80211
ssid=$SSID
hw_mode=g
channel=$CHANNEL
auth_algs=1
wpa=2
wpa_key_mgmt=WPA-PSK
rsn_pairwise=CCMP
wpa_passphrase=$PASSWORD
EOF
if [[ -n "$COUNTRY_CODE" ]]; then
  sed -i "1i country_code=$COUNTRY_CODE" /run/netguard/hostapd.conf
fi
chmod 0600 /run/netguard/hostapd.conf

cat > /run/netguard/dnsmasq.conf <<EOF
interface=$WIFI_IFACE
bind-interfaces
listen-address=$GATEWAY_IP
$DHCP_RANGE_CONFIG
dhcp-option=3,$GATEWAY_IP
dhcp-option=6,$GATEWAY_IP
dhcp-leasefile=$LEASE_FILE
no-resolv
server=1.1.1.1
server=9.9.9.9
EOF

hostapd /run/netguard/hostapd.conf &
HOSTAPD_PID=$!
sleep 2
if ! kill -0 "$HOSTAPD_PID" 2>/dev/null; then
  echo "[router] hostapd exited before the access point became ready" >&2
  exit 1
fi
if ! iw dev "$WIFI_IFACE" info | grep -q 'type AP'; then
  echo "[router] hostapd did not bring up '$WIFI_IFACE' as an access point" >&2
  exit 1
fi

dnsmasq --conf-file=/run/netguard/dnsmasq.conf --keep-in-foreground &
DNSMASQ_PID=$!
sleep 1
if ! kill -0 "$DNSMASQ_PID" 2>/dev/null; then
  echo "[router] dnsmasq exited before DHCP became available" >&2
  exit 1
fi

sysctl -w net.ipv4.ip_forward=1
if ! iptables -t nat -C POSTROUTING -s "$SUBNET" -o "$WAN_IFACE" -j MASQUERADE 2>/dev/null; then
  iptables -t nat -A POSTROUTING -s "$SUBNET" -o "$WAN_IFACE" -j MASQUERADE
  ADDED_NAT_RULE=1
fi
if ! iptables -C FORWARD -i "$WIFI_IFACE" -o "$WAN_IFACE" -s "$SUBNET" -j ACCEPT 2>/dev/null; then
  iptables -I FORWARD 1 -i "$WIFI_IFACE" -o "$WAN_IFACE" -s "$SUBNET" -j ACCEPT
  ADDED_OUTBOUND_RULE=1
fi
if ! iptables -C FORWARD -i "$WAN_IFACE" -o "$WIFI_IFACE" -d "$SUBNET" -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT 2>/dev/null; then
  iptables -I FORWARD 1 -i "$WAN_IFACE" -o "$WIFI_IFACE" -d "$SUBNET" -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT
  ADDED_INBOUND_RULE=1
fi

echo "[router] access point '$SSID' ready on $WIFI_IFACE; WAN is $WAN_IFACE"
python3 router.py &
API_PID=$!
wait "$API_PID"
