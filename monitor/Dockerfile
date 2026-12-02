FROM python:3.11-slim

WORKDIR /app
RUN apt-get update \
    && apt-get install -y --no-install-recommends iw iproute2 iputils-ping network-manager \
    && pip install --no-cache-dir scapy \
    && rm -rf /var/lib/apt/lists/*
COPY monitor/spike_detector.py monitor/sync.py ./
COPY src/features/wifi-monitor/device_tracker.py ./
VOLUME ["/data"]

CMD ["python", "-u", "spike_detector.py"]
