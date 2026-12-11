FROM python:3.12-slim-bookworm

RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/*
RUN pip install --no-cache-dir mcp==1.12.4 pydantic==2.11.7 numpy==2.2.6 pandas==3.1.2

# LOCA-bench (MIT), pinned. Task data is generated from this commit when the container starts.
ARG LOCA_COMMIT=8b6fac49d9edd92922593e703b74ea255357c3ec
RUN git init -q /opt/loca-bench \
    && git -C /opt/loca-bench remote add origin https://github.com/hkust-nlp/LOCA-bench.git \
    && git -C /opt/loca-bench fetch -q --depth 1 origin "$LOCA_COMMIT" \
    && git -C /opt/loca-bench checkout -q FETCH_HEAD \
    && rm -rf /opt/loca-bench/.git
# Importing gem.utils.* must not run gem/__init__.py, which pulls in the whole RL stack.
RUN mkdir -p /opt/shim/gem && echo "__path__ = ['/opt/loca-bench/gem']" > /opt/shim/gem/__init__.py
ENV PYTHONPATH=/opt/shim:/opt/loca-bench

# The agent's workspace is committed next to the Dockerfile; fail the build if the upstream one drifts from it.
# The store, mailbox and BigQuery data are not generated here: every order date is relative to the
# time of generation and the task asks about the past 7 days, so serve.sh generates them at start.
COPY workspace /expected-workspace
RUN mkdir -p /task/agent_workspace \
    && cp -r /opt/loca-bench/gem/envs/woocommerce_new_welcome_s2l/initial_workspace /task/initial_workspace \
    && diff -r /task/initial_workspace /expected-workspace

COPY loca/bridge.py loca/serve.sh /opt/
ENV WOOCOMMERCE_DATA_DIR=/task/local_db/woocommerce GOOGLE_CLOUD_DATA_DIR=/task/local_db/google_cloud \
    EMAIL_DATA_DIR=/task/local_db/emails LOCA_QUIET=1
EXPOSE 8001 8002 8003
ENTRYPOINT ["bash", "/opt/serve.sh"]
