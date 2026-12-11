FROM python:3.12-slim-bookworm

RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates bash \
    && rm -rf /var/lib/apt/lists/*
# openpyxl is imported by this task's evaluator.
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

# 64K setting of LOCA-bench's final_64k_set_config.json, seed 42; num_check is the environment class's
# default. This is the environment class's reset step: it generates the roster and the submission emails,
# fills the email database and writes the instructor's account into the workspace. PYTHONHASHSEED pins
# set ordering.
RUN mkdir -p /task \
    && cd /opt/loca-bench/gem/envs/course_assistant_s2l \
    && PYTHONHASHSEED=0 LOCA_QUIET=1 python preprocess/main.py --task-root /task --agent_workspace /task/agent_workspace \
       --num-students 150 --dropout-rate 0.2 --submission-rate 0.7 --num-check 2 --seed 42 > /tmp/generate.log

# The agent's workspace is committed next to the Dockerfile; fail the build if generation drifts from it.
# openpyxl stamps the current time into every workbook, so the roster is compared by its cells.
COPY workspace /expected-workspace
RUN diff -r --exclude=nlp_statistics.xlsx /task/agent_workspace /expected-workspace \
    && python -c "import sys; from openpyxl import load_workbook; \
rows = lambda path: [r for r in load_workbook(path).active.iter_rows(values_only=True)]; \
sys.exit(rows('/task/agent_workspace/nlp_statistics.xlsx') != rows('/expected-workspace/nlp_statistics.xlsx'))"

COPY loca/bridge.py loca/serve.sh /opt/
ENV EMAIL_DATA_DIR=/task/local_db/emails TASK_DIR=/task LOCA_QUIET=1
EXPOSE 8001
ENTRYPOINT ["bash", "/opt/serve.sh"]
