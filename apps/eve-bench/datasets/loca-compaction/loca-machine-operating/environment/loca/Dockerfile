FROM python:3.12-slim-bookworm

RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/*
RUN pip install --no-cache-dir mcp==1.12.4 pydantic==2.11.7 numpy==2.2.6 pandas==3.1.2 openpyxl==3.1.5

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

# 64K setting of LOCA-bench's final_64k_set_config.json, seed 42. PYTHONHASHSEED pins set ordering.
# The environment class copies the generated initial_workspace into the agent workspace; the same is done here.
RUN mkdir -p /task/agent_workspace \
    && PYTHONHASHSEED=0 GOOGLE_CLOUD_DATA_DIR=/task/local_db/google_cloud LOCA_QUIET=1 \
       python /opt/loca-bench/gem/envs/machine_operating_s2l/preprocess/main.py \
        --agent_workspace /task/agent_workspace --hours 16 --interval 15 --anomaly-rate 0.15 \
        --difficulty easy --total-machines 6 --total-sensors 4 --seed 42 > /tmp/generate.log \
    && cp /task/initial_workspace/* /task/agent_workspace/

# The agent's workspace is committed next to the Dockerfile and shared with the agent's container, so
# the server can upload files from it. Fail the build if generation drifts from it. The workbook
# embeds its creation time, so it is compared cell by cell and the other files byte by byte.
COPY workspace /workspace
RUN diff -r -x '*.xlsx' /task/agent_workspace /workspace \
    && python -c "import openpyxl as o; r = lambda p: [[c.value for c in row] for ws in o.load_workbook(p, data_only=True) for row in ws.iter_rows()]; x = 'machine_operating_parameters.xlsx'; assert r('/task/agent_workspace/' + x) == r('/workspace/' + x)"

# LOCA-bench's evaluator also reads the run's message log, which only has to be a JSON object with a messages list.
RUN echo '{"messages": []}' > /task/res.log

COPY loca/bridge.py /opt/bridge.py
ENV GOOGLE_CLOUD_DATA_DIR=/task/local_db/google_cloud LOCA_QUIET=1
EXPOSE 8000
CMD ["python", "/opt/bridge.py", \
     "--server", "/opt/loca-bench/mcp_convert/mcps/google_cloud/server.py:GoogleCloudMCPServer", \
     "--task-root", "/task", "--workspace", "/task/agent_workspace", \
     "--eval-cmd", "python /opt/loca-bench/gem/envs/machine_operating_s2l/evaluation/main.py --agent_workspace /task/agent_workspace --groundtruth_workspace /task/groundtruth_workspace --res_log_file /task/res.log", \
     "--eval-token", "loca-eval"]
