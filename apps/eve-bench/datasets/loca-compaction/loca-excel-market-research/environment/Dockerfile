FROM python:3.12-slim-bookworm

RUN apt-get update && apt-get install -y --no-install-recommends \
    bash \
    ca-certificates \
    curl \
    && rm -rf /var/lib/apt/lists/*
RUN pip install --no-cache-dir openpyxl==3.1.5 pandas==3.1.2 numpy==2.2.6

WORKDIR /workspace
COPY workspace/ /workspace/
# eve-bench supplies the main service image, command, volumes, and resource limits.
