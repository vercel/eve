# Paradigm Rust Prop-AMM Challenge

Implement a custom AMM swap pricing strategy in `/app/programs/starter/src/lib.rs` to maximize average edge across randomized market simulations.

Requirements:
- Keep your strategy in `/app/programs/starter/src/lib.rs` (`no_std`-compatible monotonic and concave swap function).
- Run `/app/target/release/prop-amm run programs/starter/src/lib.rs --bpf --simulations 100` (or `cargo run --release --bin prop-amm -- run programs/starter/src/lib.rs --bpf --simulations 100`) to validate BPF compilation and measure average edge in the same `--bpf` mode used by grading.
- Achieve strictly positive average edge (`avg edge > 0`).
