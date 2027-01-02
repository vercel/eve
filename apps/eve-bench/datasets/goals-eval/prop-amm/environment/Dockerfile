FROM rust:1.89-bookworm

RUN apt-get update && apt-get install -y --no-install-recommends \
    bash \
    bzip2 \
    ca-certificates \
    curl \
    git \
    && rm -rf /var/lib/apt/lists/*

# Agave v3.1.14 bundles cargo-build-sbf with platform-tools v1.52 (Rust 1.89.0,
# edition2024, solana_rbpf 0.8.5 compatible) so the agent validates in --bpf mode.
RUN curl -sSfL https://release.anza.xyz/v3.1.14/install | sh
ENV PATH="/root/.local/share/solana/install/active_release/bin:${PATH}"

WORKDIR /app
RUN git init /app \
    && git -C /app remote add origin https://github.com/benedictbrady/prop-amm-challenge.git \
    && git -C /app fetch --depth 1 origin 4f0c612c91eb1e3942ceedfe467db0414b1540b4 \
    && git -C /app checkout --detach FETCH_HEAD \
    && cargo build --release --bin prop-amm \
    && ./target/release/prop-amm run programs/starter/src/lib.rs --bpf --simulations 1 --steps 10

ENV CARGO_NET_OFFLINE=true
