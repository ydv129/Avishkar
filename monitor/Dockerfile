FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1

WORKDIR /app
RUN apt-get update \
    && apt-get install -y --no-install-recommends iw iproute2 iputils-ping network-manager \
    && pip install --no-cache-dir scapy \
    && rm -rf /var/lib/apt/lists/*

COPY monitor/spike_detector.py monitor/sync.py ./
COPY src/features/wifi-monitor/device_tracker.py ./

HEALTHCHECK --interval=60s --timeout=5s --start-period=30s --retries=3 \
    CMD python -c "import pathlib, sys; sys.exit(0 if any(b'spike_detector.py' in p.read_bytes() for p in pathlib.Path('/proc').glob('[0-9]*/cmdline')) else 1)"

CMD ["python", "-u", "spike_detector.py"]
