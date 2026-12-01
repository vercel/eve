#!/bin/bash
set -eu

setup_dir=$(dirname "$0")
mapfile -t args < "$setup_dir/setup.args"
exec node "$setup_dir/_shared/bootstrap.mjs" "${args[@]}"
