FROM python:3.12-slim-bookworm

RUN apt-get update && apt-get install -y --no-install-recommends \
    bash \
    ca-certificates \
    curl \
    && rm -rf /var/lib/apt/lists/*

# The mail server attaches files from /task/agent_workspace, so the agent works at that path.
WORKDIR /task/agent_workspace
COPY workspace/ /task/agent_workspace/
