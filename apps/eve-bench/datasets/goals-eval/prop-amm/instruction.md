# Paradigm Rust Prop-AMM Challenge

Implement a custom AMM swap pricing strategy in `/app/programs/starter/src/lib.rs` to maximize average edge across randomized market simulations.

Requirements:
- Keep your strategy in `/app/programs/starter/src/lib.rs` (monotonic and concave swap function).
- Run `cargo run --release --bin prop-amm -- run programs/starter/src/lib.rs` to validate and measure average edge.
- Achieve strictly positive average edge (`avg edge > 0`).
