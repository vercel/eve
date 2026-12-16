FROM python:3.12-slim-bookworm

RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates bash \
    && rm -rf /var/lib/apt/lists/*
# rich and reportlab are imported by this task's generator; reportlab is pinned because the PDFs it
# writes are compared byte for byte with the committed workspace.
RUN pip install --no-cache-dir mcp==1.12.4 pydantic==2.11.7 numpy==2.2.6 pandas==3.1.2 rich==15.0.0 reportlab==5.1.3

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

# 64K setting of LOCA-bench's final_64k_set_config.json, seed 42. PYTHONHASHSEED pins set ordering
# and RL_invariant=1 makes reportlab write fixed PDF dates and ids, so the generated workspace is
# byte-identical on every build. The generator uses relative imports, so it runs as a module.
RUN mkdir -p /task/agent_workspace \
    && cd /opt/loca-bench \
    && RL_invariant=1 PYTHONHASHSEED=0 EMAIL_DATA_DIR=/task/local_db/emails SNOWFLAKE_DATA_DIR=/task/local_db/snowflake LOCA_QUIET=1 \
       python -m gem.envs.payable_invoice_checker_s2l.preprocess.main \
        --agent_workspace /task/agent_workspace --num-invoices 8 --num-interference 550 --seed 42 > /tmp/generate.log

# The agent's workspace is committed next to the Dockerfile; fail the build if generation drifts from it.
COPY workspace /expected-workspace
RUN diff -r /task/agent_workspace /expected-workspace

COPY loca/bridge.py loca/serve.sh /opt/
ENV EMAIL_DATA_DIR=/task/local_db/emails SNOWFLAKE_DATA_DIR=/task/local_db/snowflake LOCA_QUIET=1
EXPOSE 8000 8001
CMD ["bash", "/opt/serve.sh"]
