FROM python:3.12-slim-bookworm

RUN apt-get update && apt-get install -y --no-install-recommends \
    bash \
    ca-certificates \
    curl \
    && rm -rf /var/lib/apt/lists/*

# The agent starts with an empty workspace: the schedule is in the google-sheet sidecar.
WORKDIR /workspace
# eve-bench supplies the main service image, command, volumes, and resource limits.
