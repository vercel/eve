FROM rust:1.89-bookworm

RUN apt-get update && apt-get install -y --no-install-recommends \
    bash \
    bzip2 \
    ca-certificates \
    curl \
    git \
    && rm -rf /var/lib/apt/lists/*

# Install Agave/Solana SBF toolchain so submissions are graded inside the BPF VM (--bpf)
# rather than loaded as native cdylibs into the grader process.
RUN curl -sSfL https://release.anza.xyz/v2.1.21/install | sh
ENV PATH="/root/.local/share/solana/install/active_release/bin:${PATH}"

WORKDIR /app
RUN git init /app \
    && git -C /app remote add origin https://github.com/benedictbrady/prop-amm-challenge.git \
    && git -C /app fetch --depth 1 origin 4f0c612c91eb1e3942ceedfe467db0414b1540b4 \
    && git -C /app checkout --detach FETCH_HEAD \
    && cargo build --release --bin prop-amm \
    && ./target/release/prop-amm run programs/starter/src/lib.rs --bpf --simulations 1 --steps 10

ENV CARGO_NET_OFFLINE=true

COPY test.sh /tests/test.sh
RUN chmod +x /tests/test.sh
