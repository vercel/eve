#!/usr/bin/env bash
# Per-boot Sandbox setup: delegate cgroup v2 controllers before dockerd starts.
#
# Runs as root in EVERY Sandbox (template and each trial) because the cgroup
# filesystem is runtime state that a snapshot does not retain.
#
# The microVM boots with every process in the root cgroup and nothing in
# cgroup.subtree_control. cgroup v2 forbids enabling domain controllers on a
# cgroup that has its own processes ("Device or resource busy"), so
# `docker run --cpus/--memory` fails with "cannot enter cgroupv2 ... invalid
# state". Move the boot processes into a leaf cgroup, then delegate controllers.
#
# Right after creation the Sandbox agent is still spawning processes, so the
# move is retried until the root cgroup is empty instead of assumed to succeed.
set -euo pipefail

root=/sys/fs/cgroup
[ -f "$root/cgroup.controllers" ] || exit 0
if [ -n "$(cat "$root/cgroup.subtree_control")" ]; then
  exit 0 # already delegated (e.g. a re-run inside the same Sandbox)
fi

mkdir -p "$root/init"
for attempt in $(seq 1 20); do
  for pid in $(cat "$root/cgroup.procs"); do
    echo "$pid" > "$root/init/cgroup.procs" 2>/dev/null || true
  done
  [ -z "$(cat "$root/cgroup.procs")" ] && break
  sleep 0.5
done

for controller in $(cat "$root/cgroup.controllers"); do
  if ! echo "+$controller" > "$root/cgroup.subtree_control" 2>/dev/null; then
    echo "warning: could not delegate cgroup controller $controller" >&2
  fi
done

for required in cpu memory; do
  if ! grep -qw "$required" "$root/cgroup.subtree_control"; then
    echo "cgroup controller '$required' is not delegated below $root; Docker resource limits would fail" >&2
    echo "processes still in the root cgroup: $(tr '\n' ' ' < "$root/cgroup.procs")" >&2
    exit 1
  fi
done
