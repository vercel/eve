FROM python:3.12-slim-bookworm

RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/*
# PyPDF2 is optional in LOCA-bench's evaluator; with it installed the evaluator also checks the merged awards PDF.
RUN pip install --no-cache-dir mcp==1.12.4 pydantic==2.11.7 numpy==2.2.6 pandas==3.1.2 PyPDF2==3.0.1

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

# 64K setting of LOCA-bench's final_64k_set_config.json, seed 42, run the way the environment class's reset() does:
# preprocessing runs in a scratch directory, then its outputs are moved next to the agent workspace in /task.
# PYTHONHASHSEED pins set ordering so the generated workspace is byte-identical on every build.
ENV EMAIL_DATA_DIR=/task/local_db/emails LOCA_QUIET=1
RUN mkdir -p /task/agent_workspace /task/temp_preprocess \
    && cd /opt/loca-bench/gem/envs/apply_phd_email_s2l \
    && cp generate_task_config.py email_config.json /task/temp_preprocess/ \
    && cp -r initial_workspace groundtruth_workspace /task/temp_preprocess/ \
    && cp initial_workspace/* /task/agent_workspace/ \
    && cd /task/temp_preprocess \
    && PYTHONHASHSEED=0 python /opt/loca-bench/gem/envs/apply_phd_email_s2l/preprocess/main.py \
        --agent_workspace /task/agent_workspace --num-professors 180 --structure standard --receiver-idx 0 \
        --seed 42 --num-positive 16 --positive-weight 1.0 --research-assistant-weight 1.0 \
        --no-spots-weight 1.0 --no-response-weight 0.001 --task-root /task/temp_preprocess > /tmp/generate.log \
    && mv files groundtruth_workspace initial_workspace task_config_generated.json email_config.json /task/ \
    && cd /task && rm -rf temp_preprocess \
    && rm -f /task/agent_workspace/memory/.DS_Store

# The agent's workspace is committed next to the Dockerfile; fail the build if generation drifts from it.
COPY workspace /expected-workspace
RUN diff -r /task/agent_workspace /expected-workspace

COPY loca/bridge.py /opt/bridge.py
EXPOSE 8000
CMD ["python", "/opt/bridge.py", \
     "--server", "/opt/loca-bench/mcp_convert/mcps/email/server.py:EmailMCPServer", \
     "--server-kwargs", "{\"email\": \"maryc@mcp.com\", \"password\": \"castillo$m888\"}", \
     "--task-root", "/task", "--workspace", "/task/agent_workspace", \
     "--eval-cmd", "python /opt/loca-bench/gem/envs/apply_phd_email_s2l/evaluation/main.py --agent_workspace /task/agent_workspace --groundtruth_workspace /task/groundtruth_workspace --subject submit_material --task-root /task", \
     "--eval-token", "loca-eval"]
