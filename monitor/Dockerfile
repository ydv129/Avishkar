FROM python:3.11-slim

WORKDIR /app
COPY collector.py .
RUN mkdir -p /data && chown 1000:1000 /data
VOLUME ["/data"]
USER 1000:1000

CMD ["python", "-u", "collector.py"]
