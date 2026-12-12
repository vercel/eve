# Datasets

`datasets/` contains the benchmark dataset locks and embedded task packages:

- `swe-lean.json`: 23 pinned non-saturated Terminal-Bench 2.1 tasks plus 3 MCP orchestration tasks under `datasets/data-o11n/`.
- `deepswe-lean.json`: 35 pinned non-saturated DeepSWE v1.1 tasks with separate verifiers (`deepswe-lean.md`).
- `authoring.json`: 14 eve authoring tasks under `datasets/authoring/` (features, projects, extensions, and full agents) graded with deterministic Vitest suites.
- `loca-compaction.json`: 14 LOCA-bench 64K long-horizon tasks under `datasets/loca-compaction/`, each with sidecar MCP servers, for comparing eve's compaction strategies (`--compaction`).
- `mem2act-unichat.json`: 30 multi-turn Mem2ActBench tasks under `datasets/mem2act-unichat/` that act on facts from earlier turns of a conversation.
- `terminal-bench-2.0.json`: Full Terminal-Bench 2.0 lock.
- `cohorts/`: Named subsets (`smoke.json`, `terminal-small.json`).
