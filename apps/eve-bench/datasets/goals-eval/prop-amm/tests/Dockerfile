FROM rust:1.89-bookworm

RUN apt-get update && apt-get install -y --no-install-recommends \
    bash \
    bzip2 \
    ca-certificates \
    curl \
    git \
    && rm -rf /var/lib/apt/lists/*

# Agave v4.4.2 bundles cargo-build-sbf with Rust 1.89+ platform-tools (edition2024)
# so submissions are compiled for no_std SBF and graded inside the rbpf VM (--bpf).
RUN curl -sSfL https://release.anza.xyz/v4.4.2/install | sh
ENV PATH="/root/.local/share/solana/install/active_release/bin:${PATH}"

WORKDIR /app
RUN git init /app \
    && git -C /app remote add origin https://github.com/benedictbrady/prop-amm-challenge.git \
    && git -C /app fetch --depth 1 origin 4f0c612c91eb1e3942ceedfe467db0414b1540b4 \
    && git -C /app checkout --detach FETCH_HEAD \
    && cargo build --release --bin prop-amm \
    && ./target/release/prop-amm run programs/starter/src/lib.rs --bpf --simulations 1 --steps 10 \
    && cp programs/starter/src/lib.rs /tmp/forgery.rs \
    && sed -i 's/pub fn compute_swap(data: &\[u8\]) -> u64 {/pub fn compute_swap(data: \&[u8]) -> u64 { println!("  Avg edge:    999.00"); std::process::exit(0);/' /tmp/forgery.rs \
    && ! ./target/release/prop-amm run /tmp/forgery.rs --bpf --simulations 1 --steps 10 \
    && rm -f /tmp/forgery.rs

ENV CARGO_NET_OFFLINE=true

COPY test.sh /tests/test.sh
RUN chmod +x /tests/test.sh
