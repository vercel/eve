# Notice

The tasks in this directory are adapted from LOCA-bench, a benchmark of long-running, context-heavy
agent tasks that need context management (compaction).

- Paper: "LOCA-bench", arXiv 2602.07962 (https://arxiv.org/abs/2602.07962)
- Repository: https://github.com/hkust-nlp/LOCA-bench, pinned at commit
  `8b6fac49d9edd92922593e703b74ea255357c3ec`
- License: MIT. The upstream copyright notice and license text are in the repository's `LICENSE` file at that commit.

## What was adapted

| Task here               | LOCA-bench task        | MCP servers (sidecars) |
| ----------------------- | ---------------------- | ---------------------- |
| `loca-ab-testing`       | `ab_testing_s2l`       | `google-cloud`         |
| `loca-set-conf-cr-ddl`  | `set_conf_cr_ddl_s2l`  | `email`, `calendar`    |
| `loca-academic-warning` | `academic_warning_s2l` | `google-cloud`         |

All three use the 64K setting from LOCA-bench's `task-configs/final_64k_set_config.json` with seed 42.

- Task prompts are LOCA-bench's `TASK_INSTRUCTION` text, with one added line naming the workspace path.
- No LOCA-bench data is committed here except each task's starting workspace file and the
  solution's expected output. The mailbox, calendar and BigQuery data are generated when the sidecar image
  is built, by running LOCA-bench's own generator at the pinned commit. The build fails if the generated
  workspace differs from the committed one.
- LOCA-bench's MCP servers run unmodified in sidecar containers behind `environment/loca/bridge.py`,
  which serves them over streamable HTTP and exposes LOCA-bench's evaluator as `/evaluate`.
- The agent's own filesystem, shell and `claim_done` tools replace LOCA-bench's filesystem, python and
  `claim_done` MCP servers.
