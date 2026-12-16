# deepswe-lean

Thirty-five [DeepSWE](https://github.com/datacurve-ai/deep-swe) v1.1 tasks, pinned to commit
`0b9fabbb63b9104d678fe965e1632f2dd9eaa2ea`. DeepSWE tasks are original, long-horizon changes to
active open-source repositories, graded by purpose-written functional tests plus each repository's
own regression tests.

| Task                                      | Signal                                                                                      | Language   | v1.1 |
| ----------------------------------------- | ------------------------------------------------------------------------------------------- | ---------- | ---: |
| `participle-grammar-conflict-analysis`    | Detects static grammar ambiguities behind a `//go:build analyze` build tag                  | Go         |  29% |
| `helm-array-merge-strategies`             | Adds configurable append and key-merge strategies to Helm value coalescing                  | Go         |  36% |
| `onedump-dump-encryption-pipeline`        | Streams chunked AES-256-GCM encryption through `io.WriteCloser` in dump jobs                | Go         |  39% |
| `go-critic-doc-link-checker`              | Validates Go doc-comment `[Symbol]` links using AST and type-checker resolution             | Go         |  50% |
| `go-git-worktree-merge-conflicts`         | Implements fast-forward and 3-way worktree merges with conflict staging                     | Go         |  50% |
| `opa-rego-rule-profiling`                 | Adds opt-in per-rule evaluation and success profiling to Rego evaluation                    | Go         |  53% |
| `prometheus-typed-label-sorting`          | Fixes existing multi-domain typed total ordering in PromQL label sorting (`bugfix`)         | Go         |  53% |
| `yaegi-go-embed-directives`               | Parses and evaluates `//go:embed` directives inside the Go interpreter                      | Go         |  58% |
| `goreleaser-retry-publish-auditing`       | Adds resilient retries and deterministic publish-attempt auditing across publishers         | Go         |  64% |
| `kcp-go-multiplexed-kcp-streams`          | Multiplexes ordered sub-streams with per-stream flow control and priority scheduling        | Go         |  67% |
| `tengo-callable-instance-isolation`       | Fixes isolated Go-side invocation of script-defined functions and closures (`bugfix`)       | Go         |  67% |
| `kombu-virtual-queue-dead-lettering`      | Implements dead-letter exchange routing, TTL expiry, and max-length overflow                | Python     |  22% |
| `langchain-request-coalescing`            | Deduplicates concurrent identical sync/async `Runnable` calls via `with_coalesce`           | Python     |  25% |
| `python-statemachine-state-data-scoping`  | Scopes state-owned data initialization, transitions, and teardown lifecycles                | Python     |  25% |
| `httpx-streaming-json-iteration`          | Streams parsed JSON values incrementally across sync and async HTTP responses               | Python     |  28% |
| `dateutil-rfc5545-timezone-interop`       | Completes a change across parallel APIs (`rrule` and `rruleset`: serialize, parse, compare) | Python     |  36% |
| `ipython-session-bundle-replay`           | Records and replays IPython sessions via `%session_bundle` with redaction controls          | Python     |  39% |
| `textual-kitty-key-phases`                | Decodes Kitty keyboard press/repeat/release phases and alternate-key bindings               | Python     |  47% |
| `mobly-grouped-test-barriers`             | Coordinates grouped test phases and reusable rendezvous barriers across controllers         | Python     |  61% |
| `sqlite-utils-safe-import-checkpoints`    | Keeps transactional invariants, rollback, and savepoints during bulk imports                | Python     |  61% |
| `bandit-incremental-cache-control`        | Invalidates an incremental analysis cache safely across dependency cycles                   | Python     |  64% |
| `mnamer-daemon-watch-lifecycle`           | Manages a long-running filesystem watch daemon lifecycle and graceful shutdown              | Python     |  67% |
| `effect-sse-httpapi-streaming`            | Adds typed Server-Sent Events streaming endpoints to `HttpApi` and OpenAPI                  | TypeScript |  25% |
| `obsidian-linter-link-format-conversion`  | Converts wikilinks and markdown links while respecting escapes and code blocks              | TypeScript |  28% |
| `awilix-async-container-initialization`   | Coordinates async DI container registration initialization in dependency order              | TypeScript |  31% |
| `cliffy-config-file-parsing`              | Wires configuration discovery, precedence, and merging across formats                       | TypeScript |  31% |
| `superjson-error-stack-serialization`     | Adds configurable `errorStack` serialization with normalization and line limits             | TypeScript |  32% |
| `optique-conditional-option-dependencies` | Enforces single and compound (`anyOf`/`allOf`) conditional CLI option dependencies          | TypeScript |  36% |
| `arktype-json-schema-refs-dependencies`   | Compiles JSON Schema `$ref`/`$defs` and `dependentRequired`/`dependentSchemas` rules        | TypeScript |  42% |
| `koota-composite-trait-aspects`           | Unifies multi-trait ECS operations and overlap checks via `createAspect`                    | TypeScript |  42% |
| `kea-atomic-signal-selectors`             | Adds fine-grained dependency-tracked atomic signal selectors to reactive state              | TypeScript |  55% |
| `query-persist-restored-query-state`      | Preserves full observable query state across core and adapter persister restores            | TypeScript |  64% |
| `ts-pattern-match-each`                   | Adds non-short-circuiting `matchEach` preserving clause order and type inference            | TypeScript |  67% |
| `fd-deterministic-multi-key-sorting`      | Implements repeatable `--sort` multi-key comparators with deterministic tie-breaking        | Rust       |  44% |
| `csstree-shorthand-expansion-compression` | Implements grammar-aware CSS shorthand expansion and compression in the lexer               | JavaScript |  33% |

## Selection (`v2`)

`v1` had 12 tasks calibrated on older models (`gpt-6-luna`), and 6–8 of those 12 tasks saturated at
92–100% on `claude-sonnet-5.5` and `gpt-6.2-sol`, leaving only 4–6 active tasks and ~8 pp pairwise
rerun SE.

`v2` expands the set to 35 distinct repositories (11 Go, 11 Python, 11 TypeScript, 1 Rust with
pre-warmed Cargo cache, 1 JavaScript) drawn from DeepSWE v1.1's published per-task pass rates:

- Strictly **22%–67%** v1.1 pass rate (median `43%`, mean `45%`), retiring the 6 tasks from `v1`
  that hit ceiling (`anko-typed-variable-bindings`, `go-genai-streamed-function-args`,
  `returns-validated-error-accumulation`, `sql-formatter-bigquery-pipe-formatting`,
  `tengo-destructuring-bindings`, and `testem-per-launcher-reports`).
- At most one task per upstream repository.
- Excludes tasks requiring external daemons (`mongod`) or oversized full-suite verifiers (>2,500
  pass-to-pass tests or 900s K8s builds).

DeepSWE covers feature work almost exclusively, so these tasks do not measure bug localization
from a symptom, refactoring, or small precise edits.

## Corrections

The verifiers, collect hooks, and `reward.json` run as upstream, in eve-bench's separate verifier
mode. `task.toml` is corrected for benchmark policy only, by
[`release/verifiers/deepswe/generate.mjs`](../release/verifiers/deepswe/generate.mjs):

- The agent budget is 20 minutes instead of three hours.
- Every harness gets the same git identity (`eve-bench <eve-bench@localhost>`). The images
  configure none and the prompt asks for a commit, so without one the score measured whether a
  harness invents an author.

Only committed work is graded. A crashed grader writes a reward of `-1`, which counts as a
measured, unresolved trial, as in Harbor.
