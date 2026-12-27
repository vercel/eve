FROM python:3.12-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    bash \
    ca-certificates \
    git \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
RUN git init /app \
    && git -C /app remote add origin https://github.com/anthropics/original_performance_takehome.git \
    && git -C /app fetch --depth 1 origin 5452f74bd977807ac2e74f3d29432b9df6f25197 \
    && git -C /app checkout --detach FETCH_HEAD \
    && mkdir -p /opt/verifier \
    && cp -r /app/tests /opt/verifier/tests
