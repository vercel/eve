FROM python:3.12-slim-bookworm

RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates bash \
    && rm -rf /var/lib/apt/lists/*
# openpyxl is imported by this task's generator and by its evaluator.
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

# 64K setting of LOCA-bench's final_64k_set_config.json, seed 42; the other generator parameters are
# the environment class's defaults. PYTHONHASHSEED pins set ordering. The environment class runs
# main.run_preprocessing, which writes the Canvas and email databases next to the workspace. The
# starting workspace is the exam_schedule.xlsx template; LOCA-bench's memory-server notes are not part of it.
RUN mkdir -p /task \
    && cd /opt/loca-bench/gem/envs/canvas_arrange_exam_s2l \
    && PYTHONHASHSEED=0 LOCA_QUIET=1 \
       python -c "import sys, main; sys.exit(not main.run_preprocessing( \
           agent_workspace='/task/agent_workspace', task_dir='/task', seed=42, num_courses=35, \
           canvas_exam_rate=0.8, email_exam_rate=0.2, no_exam_rate=0.1, tbd_rate=0.0, exemption_rate=0.0, \
           past_exam_rate=0.0, distraction_emails=3, distraction_announcements=2, difficulty='medium'))" > /tmp/generate.log \
    && rm -r /task/agent_workspace/memory

# The agent's workspace is committed next to the Dockerfile; fail the build if generation drifts from it.
COPY workspace /expected-workspace
RUN diff -r /task/agent_workspace /expected-workspace

COPY loca/bridge.py loca/serve.sh /opt/
ENV CANVAS_DATA_DIR=/task/local_db/canvas EMAIL_DATA_DIR=/task/local_db/emails LOCA_QUIET=1
EXPOSE 8001 8002
ENTRYPOINT ["bash", "/opt/serve.sh"]
