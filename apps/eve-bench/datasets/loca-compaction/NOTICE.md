# Notice

The tasks in this directory are adapted from LOCA-bench, a benchmark of long-running, context-heavy
agent tasks that need context management (compaction).

- Paper: "LOCA-bench", arXiv 2602.07962 (https://arxiv.org/abs/2602.07962)
- Repository: https://github.com/hkust-nlp/LOCA-bench, pinned at commit
  `8b6fac49d9edd92922593e703b74ea255357c3ec`
- License: MIT. The upstream copyright notice and license text are in the repository's `LICENSE` file at that commit.

## What was adapted

| Task here                          | LOCA-bench task                   | MCP servers (sidecars)                               |
| ---------------------------------- | --------------------------------- | ---------------------------------------------------- |
| `loca-set-conf-cr-ddl`             | `set_conf_cr_ddl_s2l`             | `email`, `calendar`                                  |
| `loca-academic-warning`            | `academic_warning_s2l`            | `google-cloud`                                       |
| `loca-nhl-b2b-analysis`            | `nhl_b2b_analysis_s2l`            | `google-sheet`                                       |
| `loca-woocommerce-stock-alert`     | `woocommerce_stock_alert_s2l`     | `woocommerce`, `google-sheet`, `email` (one sidecar) |
| `loca-payable-invoice-checker`     | `payable_invoice_checker_s2l`     | `snowflake`, `email` (one sidecar)                   |
| `loca-update-material-inventory`   | `update_material_inventory_s2l`   | `google-sheet`, `woocommerce` (one sidecar)          |
| `loca-canvas-arrange-exam`         | `canvas_arrange_exam_s2l`         | `canvas`, `email` (one sidecar)                      |
| `loca-canvas-list-test`            | `canvas_list_test_s2l`            | `canvas`                                             |
| `loca-course-assistant`            | `course_assistant_s2l`            | `email`                                              |
| `loca-machine-operating`           | `machine_operating_s2l`           | `google-cloud`                                       |
| `loca-apply-phd-email`             | `apply_phd_email_s2l`             | `email`                                              |
| `loca-excel-market-research`       | `excel_market_research_s2l`       | none (local checker)                                 |
| `loca-filter-low-selling-products` | `filter_low_selling_products_s2l` | `woocommerce`, `email` (one sidecar)                 |
| `loca-woocommerce-new-welcome`     | `woocommerce_new_welcome_s2l`     | `woocommerce`, `google-cloud`, `email` (one sidecar) |

All fourteen use the 64K setting from LOCA-bench's `task-configs/final_64k_set_config.json` with seed 42.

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

The 64K set has 15 environments. This dataset has 14 of them, each at seed 42. `ab_testing_s2l` is left out because it cannot be solved from the files and tables the agent gets: the generator writes 118 scenario rows but 117 files (three scenario names collide), and its expected pooled overall row comes from the in-memory data, so a correct agent misses the evaluator's 0.05% tolerance.

Some tasks differ from the build-time pattern of the first six:

- `loca-woocommerce-new-welcome` generates its store, mailbox and BigQuery data when the sidecar starts, because every order date is relative to the generation time and the task asks about the past 7 days.
- `loca-canvas-list-test` has deadlines relative to the build date, so it has no committed expected output. The evaluator computes it.
- `loca-excel-market-research` reads about 7.5K characters and `loca-machine-operating` about 20K to 25K tokens, so neither reliably fills a 32K window. They stay for completeness of the 64K set.
- `loca-excel-market-research/tests/check_local.py` is modified. Upstream skips years and columns that the agent's workbook lacks, so a workbook with one correct year passes. This copy counts every missing required cell as a miss. `release/loca_excel_market_research_test.py` covers it.
- LOCA-bench's memory server is replaced by a `memory/memory.json` file in the workspace where a task used it.
