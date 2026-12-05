# Notice

The tasks in this directory are adapted from LOCA-bench, a benchmark of long-running, context-heavy
agent tasks that need context management (compaction).

- Paper: "LOCA-bench", arXiv 2602.07962 (https://arxiv.org/abs/2602.07962)
- Repository: https://github.com/hkust-nlp/LOCA-bench, pinned at commit
  `8b6fac49d9edd92922593e703b74ea255357c3ec`
- License: MIT. The upstream copyright notice and license text are in the repository's `LICENSE` file at that commit.

## What was adapted

| Task here                        | LOCA-bench task                 | MCP servers (sidecars)                               |
| -------------------------------- | ------------------------------- | ---------------------------------------------------- |
| `loca-set-conf-cr-ddl`           | `set_conf_cr_ddl_s2l`           | `email`, `calendar`                                  |
| `loca-academic-warning`          | `academic_warning_s2l`          | `google-cloud`                                       |
| `loca-nhl-b2b-analysis`          | `nhl_b2b_analysis_s2l`          | `google-sheet`                                       |
| `loca-woocommerce-stock-alert`   | `woocommerce_stock_alert_s2l`   | `woocommerce`, `google-sheet`, `email` (one sidecar) |
| `loca-payable-invoice-checker`   | `payable_invoice_checker_s2l`   | `snowflake`, `email` (one sidecar)                   |
| `loca-update-material-inventory` | `update_material_inventory_s2l` | `google-sheet`, `woocommerce` (one sidecar)          |

All six use the 64K setting from LOCA-bench's `task-configs/final_64k_set_config.json` with seed 42.

- Task prompts are LOCA-bench's `TASK_INSTRUCTION` text, with one added line naming the workspace path.
- No LOCA-bench data is committed here except each task's starting workspace files (`loca-nhl-b2b-analysis` and
  `loca-update-material-inventory` start with an empty workspace) and the solution's expected output. The mailbox, calendar and BigQuery data are generated when the sidecar image
  is built, by running LOCA-bench's own generator at the pinned commit. The build fails if the generated
  workspace differs from the committed one.
- LOCA-bench's MCP servers run unmodified in sidecar containers behind `environment/loca/bridge.py`,
  which serves them over streamable HTTP and exposes LOCA-bench's evaluator as `/evaluate`.
- The agent's own filesystem, shell and `claim_done` tools replace LOCA-bench's filesystem, python and
  `claim_done` MCP servers.

## Trust boundary

The agent container can reach the sidecar's `/evaluate` endpoint, which LOCA-bench's evaluator serves behind an `--eval-token` shared with `tests/test.sh`. The token is a fixed string in the sidecar image and in `tests/test.sh`, which the agent does not see during its run. A task that finds it can run the evaluator early and can write the files `/evaluate` reads (for example `bad_student.csv`). The final score comes from `tests/test.sh` against the sidecar's state, and the agent already has write access to the workspace it is graded on. So this benchmark measures compaction strategies against each other under the same conditions. It is not a defense against an agent that tries to cheat.

## Scope

This is a starter slice: 6 LOCA tasks, dispatched manually. The 64K-token LOCA set is larger.
