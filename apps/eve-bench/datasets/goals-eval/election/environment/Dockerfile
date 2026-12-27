FROM python:3.12-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    bash \
    ca-certificates \
    git \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
RUN git init /app \
    && git -C /app remote add origin https://github.com/riteshroshann/nanoswarm.git \
    && git -C /app fetch --depth 1 origin da0110acbe9c1cd3e063f7a4a8bee3e15e2d222b \
    && git -C /app checkout --detach FETCH_HEAD \
    && rm -rf /app/plans/gold /app/.git \
    && mkdir -p /app/src
