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

# 64K setting of LOCA-bench's final_64k_set_config.json, seed 42. PYTHONHASHSEED pins set ordering.
# The generator stores the store, the spreadsheet and the expected results under /task; the agent
# workspace stays empty, as upstream ships no initial_workspace for this task.
RUN mkdir -p /task/agent_workspace \
    && cd /opt/loca-bench/gem/envs/update_material_inventory_s2l \
    && PYTHONHASHSEED=0 WOOCOMMERCE_DATA_DIR=/task/local_db/woocommerce \
       GOOGLE_SHEET_DATA_DIR=/task/local_db/google_sheets LOCA_QUIET=1 \
       python preprocess/main.py --agent_workspace /task/agent_workspace \
        --num-products 4 --num-materials 10 --materials-per-product 4 --num-orders 120 --seed 42 > /tmp/generate.log \
    && test -z "$(ls -A /task/agent_workspace)"

COPY loca/bridge.py loca/serve.sh /opt/
ENV WOOCOMMERCE_DATA_DIR=/task/local_db/woocommerce GOOGLE_SHEET_DATA_DIR=/task/local_db/google_sheets LOCA_QUIET=1
EXPOSE 8001 8002
ENTRYPOINT ["bash", "/opt/serve.sh"]
