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

# 64K setting of LOCA-bench's final_64k_set_config.json, seed 42. PYTHONHASHSEED pins set ordering
# so the generated workspace is byte-identical on every build. The environment class copies
# initial_workspace into the task root and runs preprocessing from temp_preprocess; the same is done
# here. Product dates are relative to the build time, and the evaluator reads the clock when it runs.
RUN mkdir -p /task/agent_workspace /task/temp_preprocess \
    && cp -r /opt/loca-bench/gem/envs/filter_low_selling_products_s2l/initial_workspace /task/initial_workspace \
    && cd /task/temp_preprocess \
    && PYTHONHASHSEED=0 WOOCOMMERCE_DATA_DIR=/task/local_db/woocommerce EMAIL_DATA_DIR=/task/local_db/emails \
       LOCA_QUIET=1 python /opt/loca-bench/gem/envs/filter_low_selling_products_s2l/preprocess/main.py \
        --agent_workspace /task/agent_workspace --num-low-selling 80 --num-normal-selling 160 \
        --num-subscribers 60 --seed 42 > /tmp/generate.log

# The agent's workspace is committed next to the Dockerfile; fail the build if generation drifts from it.
COPY workspace /expected-workspace
RUN diff -r /task/agent_workspace /expected-workspace

COPY loca/bridge.py loca/serve.sh /opt/
ENV WOOCOMMERCE_DATA_DIR=/task/local_db/woocommerce EMAIL_DATA_DIR=/task/local_db/emails LOCA_QUIET=1
EXPOSE 8001 8002
ENTRYPOINT ["bash", "/opt/serve.sh"]
