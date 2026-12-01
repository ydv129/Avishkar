FROM python:3.11-slim

WORKDIR /app
RUN apt-get update \
    && apt-get install -y --no-install-recommends iw iproute2 network-manager \
    && pip install --no-cache-dir scapy \
    && rm -rf /var/lib/apt/lists/*
COPY spike_detector.py sync.py ./
VOLUME ["/data"]

CMD ["python", "-u", "spike_detector.py"]
