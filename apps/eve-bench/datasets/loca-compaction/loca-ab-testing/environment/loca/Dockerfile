FROM python:3.12-slim-bookworm

RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/*
RUN pip install --no-cache-dir mcp==1.12.4 pydantic==2.11.7 numpy==2.2.6 pandas==3.1.2

# LOCA-bench (MIT), pinned. Tasks are generated at build time from this commit.
ARG LOCA_COMMIT=8b6fac49d9edd92922593e703b74ea255357c3ec
RUN git init -q /opt/loca-bench \
    && git -C /opt/loca-bench remote add origin https://github.com/hkust-nlp/LOCA-bench.git \
    && git -C /opt/loca-bench fetch -q --depth 1 origin "$LOCA_COMMIT" \
    && git -C /opt/loca-bench checkout -q FETCH_HEAD \
    && rm -rf /opt/loca-bench/.git
# Importing gem.utils.* must not run gem/__init__.py, which pulls in the whole RL stack.
RUN mkdir -p /opt/shim/gem && echo "__path__ = ['/opt/loca-bench/gem']" > /opt/shim/gem/__init__.py
ENV PYTHONPATH=/opt/shim:/opt/loca-bench

# 64K setting of LOCA-bench's final_64k_set_config.json, seed 42.
RUN mkdir -p /task/agent_workspace \
    && cd /opt/loca-bench/gem/envs/ab_testing_s2l \
    && python preprocess/main.py --agent_workspace /task/agent_workspace \
        --num-scenarios 120 --num-days 64 --difficulty medium --seed 42 > /tmp/generate.log \
    && cp initial_workspace/record.csv /task/agent_workspace/ \
    && rm -rf /task/files

# The agent's workspace is committed next to the Dockerfile; fail the build if generation drifts from it.
COPY workspace /expected-workspace
RUN diff -r /task/agent_workspace /expected-workspace

COPY loca/bridge.py /opt/bridge.py
ENV GOOGLE_CLOUD_DATA_DIR=/task/local_db/google_cloud LOCA_QUIET=1
EXPOSE 8000
CMD ["python", "/opt/bridge.py", \
     "--server", "/opt/loca-bench/mcp_convert/mcps/google_cloud/server.py:GoogleCloudMCPServer", \
     "--task-root", "/task", "--workspace", "/task/agent_workspace", \
     "--eval-cmd", "python /opt/loca-bench/gem/envs/ab_testing_s2l/evaluation/main.py --agent_workspace /task/agent_workspace --groundtruth_workspace /task/groundtruth_workspace --res_log_file /tmp/res.log", \
     "--eval-file", "record.csv", "--eval-token", "loca-eval"]
