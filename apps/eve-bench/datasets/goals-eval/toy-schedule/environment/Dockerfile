FROM python:3.12-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    bash \
    ca-certificates \
    git \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
RUN git init /tmp/nanoclimb \
    && git -C /tmp/nanoclimb remote add origin https://github.com/paradigmxyz/nanoclimb.git \
    && git -C /tmp/nanoclimb fetch --depth 1 origin bd6ecb14aca9bb7cc5e2dcb43de90c0e142b0b43 \
    && git -C /tmp/nanoclimb checkout --detach FETCH_HEAD \
    && cp -r /tmp/nanoclimb/examples/toy-schedule/. /app/ \
    && mkdir -p /opt/verifier \
    && cp /app/eval.py /opt/verifier/eval.py \
    && rm -rf /tmp/nanoclimb
