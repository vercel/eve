# Datasets

`datasets/` contains the benchmark dataset locks and embedded task packages:

- `swe-lean.json`: 23 pinned non-saturated Terminal-Bench 2.1 tasks plus 3 MCP orchestration tasks under `datasets/data-o11n/`.
- `deepswe-lean.json`: 35 pinned non-saturated DeepSWE v1.1 tasks with separate verifiers (`deepswe-lean.md`).
- `authoring.json`: 14 eve authoring tasks under `datasets/authoring/` (features, projects, extensions, and full agents) graded with deterministic Vitest suites.
- `authoring-diagnostics.json`: authoring tasks that measure how agents work with eve (for example, whether they start from `eve init`) rather than model quality. The benchmark workflow never runs or publishes them; run them by name.
- `terminal-bench-2.0.json`: Full Terminal-Bench 2.0 lock.
- `cohorts/`: Named subsets (`smoke.json`, `terminal-small.json`).
