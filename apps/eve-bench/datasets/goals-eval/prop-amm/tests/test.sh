#!/bin/bash
set -uo pipefail

mkdir -p /logs/verifier

# Reject any candidate-planted Cargo config in CARGO_HOME
CARGO_HOME_DIR="${CARGO_HOME:-/usr/local/cargo}"
if [ -e "$CARGO_HOME_DIR/config" ] || [ -e "$CARGO_HOME_DIR/config.toml" ]; then
  echo "Verifier integrity check failed: unexpected Cargo config in $CARGO_HOME_DIR" >&2
  printf '0\n' > /logs/verifier/reward.txt
  exit 0
fi

MANIFEST=$(cat <<'EOF'
eb14b1fbea26e25e8e80dd031405f3dc9960213c7b864ef304ba91e5f5506a31  Cargo.lock
143f29ce672a4e0fa6f2237fc5376b5f9e6cee08a36667d607c150237356e6ca  Cargo.toml
b9ad611ac02f89ef711b12db022acd9370da29520c7492fd90daae40da9d3892  crates/cli/Cargo.toml
803344b5771bd5901881850ee3042df341b13d73e157a0979acef6ffed156977  crates/cli/src/commands/build.rs
59ccb70b270d5c315923035c39b5f900f5357ce8c18249de313b3f98872f70d7  crates/cli/src/commands/compile.rs
cd0e4cf8768630f2a9e33ad3eb5a687dfaaaed0f779113add72c097db8555ca3  crates/cli/src/commands/mod.rs
0b8abb44f93aaa7155fb96474f4f8666543fb19197f03da1743e5e19fb328284  crates/cli/src/commands/run.rs
a892c52e73ed676d49cd8c2346b1e6b78830f82c970d7f6e20a2ce8e54be2c63  crates/cli/src/commands/validate.rs
7f6b0760d046efce4d622cc5d9a44410541ed6a1ede584ff1db16b48e90c2f4e  crates/cli/src/main.rs
b28759b1a8ba3eaa016bae0280c0eed311ad01f42c0005735747187acf2ea445  crates/cli/src/output.rs
98abc2edefb51443a35e0ca9840b3b855ee724ae5bd79af52e998b56e914d6e1  crates/executor/Cargo.toml
6c020d6fd69dacc27689aa591614ce6ee444fee7928e1cde8351aa41afe78e95  crates/executor/src/lib.rs
fc28645ab984fdc2cb05e5f06d0dbc2eb35b5bb43ac278a4c019ed541709d6ae  crates/executor/src/loader.rs
e80a461734a7503a67b63ccba5f60c40931c745599787d74ed4e5351969628fe  crates/executor/src/native.rs
082ca0d0d283b00ba2f4876762fd996d94366487fcf5562b0b330b4c5a78a56e  crates/executor/src/syscalls.rs
624333ea72fc1f035072d8a71d72c1dc291ac38012b1d5f0f2cd7b4f5391a7da  crates/executor/src/vm.rs
cfa4e406f16594c621918e5705f4ac377551395fe24b6f73ae520abb36c7dcc8  crates/shared/Cargo.toml
8a13201d765bff0acc5654f1ef21b3444b41f8aed252368ad2885b057521bcbc  crates/shared/src/config.rs
643e23a376a34e9b749df703d4dd1c31c540e9f42fd2e20612ce32a358657834  crates/shared/src/instruction.rs
f54606874dfec0279e44ea36bb2ec913dba6bd15a7a317cf6084991e22c82866  crates/shared/src/lib.rs
ae61b7b83667c6bbb8eeee165b50e812cad920ec0d6da36f7255938463f7b8aa  crates/shared/src/nano.rs
658542fba3123f2fbf92046691b5c66e9828aa07fdc2dc7c9e0c682043705f88  crates/shared/src/normalizer.rs
ea8af54a0a26bd8eec5b37f399d9c38d8d5f4d7eead0403f5cce182cc0494db4  crates/shared/src/result.rs
cdc27bdd7a8eaf30ba88ff7ed118c880e5ee53ad70d9593864bffb22c1364cd9  crates/sim/Cargo.toml
2ae35df85b125ce357743966624906027cf494bf537058d7091b0e469224e205  crates/sim/examples/native_bench.rs
67f2df724aa279ad3175f6c000930596f79e33cd0c5e185b03768ceff70146f6  crates/sim/examples/profile.rs
2442830d4f3f08b36db73fb3872328bf739a7e1bf4f62d81d48637a802545c2e  crates/sim/src/amm.rs
314bf0c44469ebd145a1d99922bfe64d38c1e4d69e7b49b2c1ce13834c767b87  crates/sim/src/arbitrageur.rs
89e477a3ff7ac18e390e5bf9d261f90eb0f532f67675e6112bef9d3bb2756dcc  crates/sim/src/bench.rs
0a4e5c94e7a8cfd06fa13dfbeebeff193e433cf1f9bab62188983f0c1c7763a0  crates/sim/src/curve_checks.rs
4519f36460e522fe24b657ed2f21a43da3d12cd27dc07a56e0ff0bb8d15acae9  crates/sim/src/engine.rs
a7fe99dadac630f151bab9ad511d22b2d81c8efc08754467e98f6b157df6a61d  crates/sim/src/lib.rs
efbd851578c5551ad817215eb0904c3524bd57a798dd4a0d53eed5ce6ca3df1d  crates/sim/src/price_process.rs
52bf460c76b07cd53d96c4ca0ffdd5a1a7d7ccbe51bb5f0a1236b483a7eb71c3  crates/sim/src/retail.rs
eb7b6fe3d3459ed09a4e374745485e34c281f07bade529b64e77fe0a30eccdc9  crates/sim/src/router.rs
cbc02b2035fa06d49434d3cb95b1cfca501dc379b88139e07af7b49d920b14df  crates/sim/src/runner.rs
92f350ab9c60b6fdd2d3eaacee8c16243ef8a14a99e69aab16f9d138bdddcc5d  crates/sim/src/search_stats.rs
1012732637180f89655aa96ce6d1c30f26a2f4a6765f44300e0683503d74eddb  crates/sim/tests/integration.rs
6b0fc3920972c2b50c404c5acea87d5240744bc9aaab91baff8cc5a1d8cb2d72  crates/submission-sdk/Cargo.toml
2a5b71e0251a32adf3605148e09b943656892ff6950e84c0319aa5bffadcb144  crates/submission-sdk/src/lib.rs
EOF
)

# Stage ONLY the manifest-listed workspace files + candidate lib.rs into an isolated dir outside /app,
# then verify SHA-256 on the staged copies so the exact bytes checked are the exact bytes built.
VERIFIER_DIR="$(mktemp -d)"
trap 'rm -rf "$VERIFIER_DIR"' EXIT
while read -r _hash relpath; do
  mkdir -p "$VERIFIER_DIR/$(dirname "$relpath")"
  if ! cp "/app/$relpath" "$VERIFIER_DIR/$relpath"; then
    echo "Verifier integrity check failed: missing /app/$relpath" >&2
    printf '0\n' > /logs/verifier/reward.txt
    exit 0
  fi
done <<< "$MANIFEST"

if ! (cd "$VERIFIER_DIR" && printf '%s\n' "$MANIFEST" | sha256sum -c -); then
  echo "Verifier integrity check failed for staged prop-amm crates" >&2
  printf '0\n' > /logs/verifier/reward.txt
  exit 0
fi

mkdir -p "$VERIFIER_DIR/programs/starter/src"
cp /app/programs/starter/src/lib.rs "$VERIFIER_DIR/programs/starter/src/lib.rs"

out="$(
  cd "$VERIFIER_DIR" && env \
    -u RUSTC \
    -u RUSTC_WRAPPER \
    -u RUSTC_WORKSPACE_WRAPPER \
    -u CARGO_BUILD_RUSTC \
    -u CARGO_BUILD_RUSTC_WRAPPER \
    -u CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER \
    -u CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER \
    -u CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER \
    CARGO_NET_OFFLINE=true \
    cargo build --offline --release --bin prop-amm --config 'build.rustc-wrapper=""' --config 'build.rustc-workspace-wrapper=""' 2>&1 \
  && env \
    -u RUSTC \
    -u RUSTC_WRAPPER \
    -u RUSTC_WORKSPACE_WRAPPER \
    -u CARGO_BUILD_RUSTC \
    -u CARGO_BUILD_RUSTC_WRAPPER \
    -u CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER \
    CARGO_NET_OFFLINE=true \
    "$VERIFIER_DIR/target/release/prop-amm" run "$VERIFIER_DIR/programs/starter/src/lib.rs" 2>&1
)"
rc=$?
echo "$out"

edge="$(echo "$out" | sed -nE 's/.*[Aa]vg [Ee]dge:[[:space:]]*\+?(-?[0-9]+(\.[0-9]+)?).*/\1/p' | tail -n 1)"
if [ "$rc" -eq 0 ] && [ -n "$edge" ] && awk -v e="$edge" 'BEGIN { exit !(e > 0) }'; then
  printf '1\n' > /logs/verifier/reward.txt
else
  printf '0\n' > /logs/verifier/reward.txt
fi
