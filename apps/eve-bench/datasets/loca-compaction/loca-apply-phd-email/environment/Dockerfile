FROM python:3.12-slim-bookworm

RUN apt-get update && apt-get install -y --no-install-recommends \
    bash \
    ca-certificates \
    curl \
    unzip \
    zip \
    && rm -rf /var/lib/apt/lists/*
RUN pip install --no-cache-dir pypdf==7.2.0

WORKDIR /workspace
COPY workspace/ /workspace/
# eve-bench supplies the main service image, command, volumes, and resource limits.
