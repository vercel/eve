FROM python:3.12-slim-bookworm

RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates bash \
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

# 64K setting of LOCA-bench's final_64k_set_config.json, seed 42. This is the environment class's
# generate_config and reset steps: generate the course data, build the Canvas database and update the
# due dates and the expected CSV files (which are relative to the build date), then submit Ryan's
# assignments. PYTHONHASHSEED pins set ordering. The starting workspace is Ryan's memory notes and the
# two header-only CSV templates.
RUN mkdir -p /task/agent_workspace \
    && cd /opt/loca-bench/gem/envs/canvas_list_test_s2l \
    && PYTHONHASHSEED=0 LOCA_QUIET=1 python generate_task_config.py --output-dir /task --num-courses 36 \
       --submission-prob 0.3 --exemption-prob 0.1 --exemption-meet-prob 0.5 --seed 42 > /tmp/generate.log \
    && PYTHONHASHSEED=0 LOCA_QUIET=1 python -c "import sys; \
from gem.envs.canvas_list_test_s2l.main_simplified import run_with_args; \
kwargs = ({'delete': True}, {}, {'submit_assignments': True}); \
sys.exit(not all(run_with_args(agent_workspace='/task/agent_workspace', task_dir='/task', **k) for k in kwargs))" >> /tmp/generate.log \
    && cp initial_workspace/*.csv /task/agent_workspace/

# The agent's workspace is committed next to the Dockerfile; fail the build if generation drifts from it.
COPY workspace /expected-workspace
RUN diff -r /task/agent_workspace /expected-workspace

COPY loca/bridge.py loca/serve.sh /opt/
ENV CANVAS_DATA_DIR=/task/local_db/canvas LOCA_QUIET=1
EXPOSE 8001
ENTRYPOINT ["bash", "/opt/serve.sh"]
