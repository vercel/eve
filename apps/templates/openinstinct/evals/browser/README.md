# Browser benchmarks

The benchmark grades the user's end goal with an independent LLM judge. Tool
choice and click sequences are diagnostic data, never pass conditions.

Run a smaller smoke slice of the real-site suite against the dev server:

```sh
BROWSER_BENCH_LABEL=baseline BROWSER_BENCH_SUITE=smoke pnpm bench:browser
```

Use repeated trials when making a speed decision (the default is one to avoid
surprise spend):

```sh
BROWSER_BENCH_LABEL=baseline BROWSER_BENCH_REPETITIONS=3 pnpm bench:browser
```

The live suite contains real public booking and purchase-boundary tasks across
movie tickets, restaurants, rail, hotels, retail, and vertical search. Every
task stops before the irreversible confirmation or before an unrelated
authentication, challenge, traveler-information, or payment prerequisite:

```sh
BROWSER_BENCH_SUITE=live pnpm bench:browser
```

Login- and CAPTCHA-required outcomes are intentionally out of scope. The `all`
suite runs every enabled real-site task, while `smoke` runs a smaller subset.

Target a deployment with the same suite:

```sh
BROWSER_BENCH_LABEL=baseline pnpm bench:browser --url https://your-deployment.example
```

The terminal table reports each completed task's success, agent duration, LLM
cost, and terminal message. Full results are written to
`.eve/browser-benchmarks/`; `latest.json` always points to the newest run.

Edit `evals/browser/tasks.ts` to add a small number of stable,
intent-level tasks. Every case declares the user's prompt and a goal-level
success rubric. The judge sees the task, worker result, and coordinator response;
a plausible but incomplete answer does not count. Agent time is measured from durable
`message.received` to the terminal `message.completed` event. LLM cost sums
`usage.costUsd` from every completed model step; a `~` prefix means at least one
step did not report cost.
