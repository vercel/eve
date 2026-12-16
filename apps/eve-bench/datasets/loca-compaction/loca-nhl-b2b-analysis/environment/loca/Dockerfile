FROM python:3.12-slim-bookworm

RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/*
RUN pip install --no-cache-dir mcp==1.12.4 pydantic==2.11.7 numpy==2.2.6 pandas==3.1.2 requests==2.32.4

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

# 64K setting of LOCA-bench's final_64k_set_config.json, seed 42. PYTHONHASHSEED pins hash ordering
# for a reproducible build. With --task_root the generator writes the sheet database, the
# groundtruth and the sheet id under /task and nothing next to its own code.
RUN mkdir -p /task/agent_workspace \
    && PYTHONHASHSEED=0 GOOGLE_SHEET_DATA_DIR=/task/local_db/google_sheets LOCA_QUIET=1 \
       python /opt/loca-bench/gem/envs/nhl_b2b_analysis_s2l/preprocess/main.py \
        --agent_workspace /task/agent_workspace --task_root /task \
        --num-games 1200 --num-teams 8 --start-date 2024-10-08 --seed 42 > /tmp/generate.log

# The agent starts with an empty workspace; fail the build if generation put files in it.
RUN test -z "$(ls -A /task/agent_workspace)"

COPY loca/bridge.py /opt/bridge.py
ENV GOOGLE_SHEET_DATA_DIR=/task/local_db/google_sheets LOCA_QUIET=1
EXPOSE 8000
CMD ["python", "/opt/bridge.py", \
     "--server", "/opt/loca-bench/mcp_convert/mcps/google_sheet/server.py:GoogleSheetMCPServer", \
     "--task-root", "/task", "--workspace", "/task/agent_workspace", \
     "--eval-cmd", "python /opt/loca-bench/gem/envs/nhl_b2b_analysis_s2l/evaluation/main.py --agent_workspace /task/agent_workspace --groundtruth_workspace /task/groundtruth_workspace --res_log_file /tmp/res.log", \
     "--eval-file", "nhl_b2b_analysis.csv", "--eval-token", "loca-eval"]
