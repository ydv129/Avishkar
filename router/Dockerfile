FROM python:3.11-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends bash dnsmasq hostapd iproute2 iptables iw procps \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY router.py .
COPY start_wifi.sh .
RUN chmod 0755 start_wifi.sh

CMD ["bash", "start_wifi.sh"]
