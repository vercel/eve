import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  BENCHMARK_DATASETS,
  BENCHMARK_HARNESSES,
  BENCHMARK_MODEL_FAMILIES,
  COMPACTION_STRATEGIES,
  DEFAULT_DATASET,
  DEFAULT_HARNESSES,
  DEFAULT_MODEL_FAMILY,
  SCHEDULES,
  resolveBenchmarkRequest,
} from "./resolve-benchmark-request.mjs";
import { COMPACTION_STRATEGIES as BENCH_COMPACTION_STRATEGIES } from "../../apps/eve-bench/src/core/harness.ts";

const models = {
  anthropic: "anthropic/claude-sonnet-5.5",
  openai: "openai/gpt-6.2-sol",
  google: "google/gemini-helium",
  "anthropic-low": "anthropic/claude-haiku-5.5",
};
const anthropic = { family: "anthropic", model: models.anthropic };
const openai = { family: "openai", model: models.openai };
const google = { family: "google", model: models.google };
const noCompaction = { compaction: "", contextWindow: "", compactionThreshold: "" };
const sweLean = { dataset: "swe-lean", reasoning: "low", attempts: "3", eve: "", ...noCompaction };
const deepsweLean = {
  dataset: "deepswe-lean",
  reasoning: "high",
  attempts: "3",
  eve: "",
  ...noCompaction,
};
const authoring = { dataset: "authoring", reasoning: "high", attempts: "3", ...noCompaction };
const defaults = {
  harness: "eve,opencode,pi,fx",
  slug: "eve+opencode+pi+fx",
  agentSource: true,
  ...sweLean,
  models: [anthropic],
};
const workflow = () => readFile(new URL("../workflows/eve-benchmark.yml", import.meta.url), "utf8");

const sha = "a".repeat(40);
const pull = {
  number: 42,
  state: "open",
  head: { sha, repo: { full_name: "vercel/eve", fork: false } },
  base: { repo: { full_name: "vercel/eve" } },
};

function fixture({
  eventName = "issue_comment",
  body = "/benchmark",
  permission = "write",
  pr = pull,
} = {}) {
  const calls = [];
  const context = {
    eventName,
    repo: { owner: "vercel", repo: "eve" },
    sha: "b".repeat(40),
    payload:
      eventName === "issue_comment"
        ? {
            action: "created",
            issue: { number: 42, pull_request: {} },
            comment: { body, user: { login: "alice", type: "User" } },
          }
        : eventName === "pull_request" || eventName === "pull_request_review"
          ? { pull_request: pull }
          : eventName === "schedule"
            ? { schedule: "0 6 * * 1" }
            : { inputs: {} },
  };
  const github = {
    rest: {
      repos: {
        async getCollaboratorPermissionLevel(input) {
          calls.push(["permission", input]);
          return { data: { permission } };
        },
      },
      pulls: {
        async get(input) {
          calls.push(["pull", input]);
          return { data: pr };
        },
      },
    },
  };
  return { context, github, calls, models };
}

const resolve = (input) => resolveBenchmarkRequest(input);

test("automatic PR runs compare eve with opencode, pi, and fx at the exact current PR head", async () => {
  assert.deepEqual(DEFAULT_HARNESSES, ["eve", "opencode", "pi", "fx"]);
  assert.equal(DEFAULT_MODEL_FAMILY, "anthropic");
  const input = fixture({ eventName: "pull_request" });
  assert.deepEqual(await resolve(input), { ...defaults, sha, pr: "42" });
  assert.deepEqual(input.calls, [["pull", { owner: "vercel", repo: "eve", pull_number: 42 }]]);
});

test("a review runs the PR benchmark only on the reviewed revision", async () => {
  const input = fixture({ eventName: "pull_request_review" });
  assert.deepEqual(await resolve(input), { ...defaults, sha, pr: "42" });
  input.context.payload.pull_request = { ...pull, head: { ...pull.head, sha: "c".repeat(40) } };
  assert.equal(await resolve(input), null);
});

test("bare comment command reruns the default harnesses at the PR head, not default-branch github.sha", async () => {
  const input = fixture();
  assert.deepEqual(await resolve(input), { ...defaults, sha, pr: "42" });
  assert.deepEqual(input.calls[0], [
    "permission",
    { owner: "vercel", repo: "eve", username: "alice" },
  ]);
});

for (const harness of BENCHMARK_HARNESSES) {
  test(`a comment can select ${harness} independently`, async () => {
    assert.deepEqual(await resolve(fixture({ body: `/benchmark ${harness}` })), {
      harness,
      slug: harness,
      agentSource: harness === "eve",
      ...sweLean,
      models: [anthropic],
      sha,
      pr: "42",
    });
  });
}

test("a comment can select several harnesses, comma- or space-separated, deduplicated in order", async () => {
  for (const body of ["/benchmark pi,eve", "/benchmark pi eve", "/benchmark pi, eve,pi"]) {
    const result = await resolve(fixture({ body }));
    assert.equal(result.harness, "pi,eve");
    assert.equal(result.slug, "pi+eve");
  }
});

function dispatchInput(source, name) {
  const input = new RegExp(`\\n {6}${name}:\\n(?: {8}.*\\n)+`, "u").exec(source)?.[0] ?? "";
  return {
    options: /^ {8}options: \[(.*)\]$/mu.exec(input)?.[1].split(/, */u),
    default: /^ {8}default: (\S+)$/mu.exec(input)?.[1],
  };
}

test("manual dispatch offers exactly the datasets and models the resolver accepts", async () => {
  const source = await workflow();
  assert.deepEqual(dispatchInput(source, "dataset"), {
    options: Object.keys(BENCHMARK_DATASETS),
    default: DEFAULT_DATASET,
  });
  assert.deepEqual(dispatchInput(source, "model"), {
    options: ["all", ...BENCHMARK_MODEL_FAMILIES],
    default: "all",
  });
});

test("a comment can select a dataset, with the default harnesses or its own list", async () => {
  assert.deepEqual(await resolve(fixture({ body: "/benchmark deepswe-lean" })), {
    ...defaults,
    ...deepsweLean,
    sha,
    pr: "42",
  });
  for (const body of [
    "/benchmark deepswe-lean eve,pi",
    "/benchmark eve pi deepswe-lean",
    "/benchmark eve, deepswe-lean, pi",
  ]) {
    const result = await resolve(fixture({ body }));
    assert.deepEqual(
      [result.dataset, result.reasoning, result.attempts, result.harness, result.slug],
      ["deepswe-lean", "high", "3", "eve,pi", "eve+pi"],
    );
  }
  assert.equal((await resolve(fixture({ body: "/benchmark swe-lean pi" }))).dataset, "swe-lean");
});

test("a comment cannot name two datasets", async () => {
  await assert.rejects(
    resolve(fixture({ body: "/benchmark swe-lean deepswe-lean" })),
    /at most one benchmark dataset/u,
  );
});

test("a comment can run one other model family, anywhere in the command", async () => {
  assert.deepEqual(await resolve(fixture({ body: "/benchmark model=openai" })), {
    ...defaults,
    models: [openai],
    sha,
    pr: "42",
  });
  assert.deepEqual(await resolve(fixture({ body: "/benchmark model=google" })), {
    ...defaults,
    models: [google],
    sha,
    pr: "42",
  });
  for (const body of [
    "/benchmark deepswe-lean model=openai pi",
    "/benchmark pi, model=openai, deepswe-lean",
  ]) {
    const result = await resolve(fixture({ body }));
    assert.deepEqual(
      [result.dataset, result.harness, result.models],
      ["deepswe-lean", "pi", [openai]],
    );
  }
});

test("a comment runs exactly one model family, since both would share one PR comment", async () => {
  for (const body of [
    "/benchmark model=anthropic,openai",
    "/benchmark model=openai model=anthropic",
    "/benchmark model=all",
    "/benchmark model=gemini",
    "/benchmark model=",
    "/benchmark openai",
    "/benchmark google",
  ]) {
    await assert.rejects(resolve(fixture({ body })), {
      message:
        "A comment runs one model family: name one of model=anthropic, model=openai, model=google.",
    });
  }
});

for (const permission of ["read", "triage", "none"]) {
  test(`${permission} permission cannot launch a benchmark`, async () => {
    const input = fixture({ permission });
    assert.equal(await resolve(input), null);
    assert.equal(input.calls.length, 1);
  });
}

for (const permission of ["write", "maintain", "admin"]) {
  test(`${permission} permission can request a benchmark`, async () => {
    assert.equal((await resolve(fixture({ permission }))).harness, defaults.harness);
  });
}

test("permission lookup errors fail closed", async () => {
  const input = fixture();
  input.github.rest.repos.getCollaboratorPermissionLevel = async () => {
    throw new Error("permission unavailable");
  };
  await assert.rejects(resolve(input), /permission unavailable/u);
  assert.equal(input.calls.length, 0);
});

test("unrelated comments, bots, edited comments and ordinary issues are ignored", async () => {
  for (const change of [
    (payload) => {
      payload.comment.body = "Looks good";
    },
    (payload) => {
      payload.comment.user.type = "Bot";
    },
    (payload) => {
      payload.action = "edited";
    },
    (payload) => {
      delete payload.issue.pull_request;
    },
  ]) {
    const input = fixture();
    change(input.context.payload);
    assert.equal(await resolve(input), null);
    assert.deepEqual(input.calls, []);
  }
});

test("invalid or injected commands never become action inputs", async () => {
  const usage = /^Use \/benchmark \[<dataset>\] \[model=<family>\]/u;
  const harnesses = /^Supported benchmark harnesses: /u;
  for (const [body, message] of [
    ["/benchmark missing", harnesses],
    ["/benchmark codex; echo nope", usage],
    ["/benchmark codex\necho nope", usage],
    ["/benchmark codex extra", harnesses],
    ["/benchmark codex,", usage],
    ["/benchmark codex;pi", usage],
    ["/benchmark harness=pi", harnesses],
  ]) {
    await assert.rejects(resolve(fixture({ body })), { message }, body);
  }
});

test("closed, forked and cross-repository PRs are not executed", async () => {
  for (const change of [
    (pr) => {
      pr.state = "closed";
    },
    (pr) => {
      pr.head.repo.fork = true;
    },
    (pr) => {
      pr.head.repo.full_name = "alice/eve";
    },
    (pr) => {
      pr.head.repo = null;
    },
    (pr) => {
      pr.base.repo.full_name = "another/repository";
    },
  ]) {
    const pr = structuredClone(pull);
    change(pr);
    assert.equal(await resolve(fixture({ pr })), null);
  }
});

test("a superseded pull_request event cannot run or cancel the current benchmark", async () => {
  const input = fixture({ eventName: "pull_request" });
  input.context.payload = {
    pull_request: { ...pull, head: { ...pull.head, sha: "c".repeat(40) } },
  };
  assert.equal(await resolve(input), null);
});

test("manual dispatch defaults to the default harnesses and validates an explicit list", async () => {
  const input = fixture({ eventName: "workflow_dispatch" });
  assert.deepEqual(await resolve(input), {
    ...defaults,
    models: [anthropic, openai, google],
    sha: input.context.sha,
    pr: "",
  });
  input.context.payload.inputs.harness = "codex";
  assert.equal((await resolve(input)).harness, "codex");
  input.context.payload.inputs.harness = "codex, pi";
  assert.equal((await resolve(input)).harness, "codex,pi");
  input.context.payload.inputs.harness = "missing";
  await assert.rejects(resolve(input), /Supported benchmark harnesses/u);
});

test("manual dispatch can publish a deepswe-lean result and rejects unknown datasets", async () => {
  const input = fixture({ eventName: "workflow_dispatch" });
  input.context.payload.inputs = { harness: "", dataset: "deepswe-lean" };
  assert.deepEqual(await resolve(input), {
    ...defaults,
    ...deepsweLean,
    models: [anthropic, openai, google],
    sha: input.context.sha,
    pr: "",
  });
  input.context.payload.inputs.dataset = "terminal-bench";
  await assert.rejects(
    resolve(input),
    /Supported benchmark datasets: swe-lean, deepswe-lean, authoring, loca-compaction, mem2act-unichat/u,
  );
});

test("manual dispatch runs the compaction datasets with their calibrated settings", async () => {
  for (const [dataset, reasoning] of [
    ["loca-compaction", "high"],
    ["mem2act-unichat", "low"],
  ]) {
    const input = fixture({ eventName: "workflow_dispatch" });
    input.context.payload.inputs = { dataset };
    const result = await resolve(input);
    assert.equal(result.dataset, dataset);
    assert.equal(result.reasoning, reasoning);
    assert.equal(result.attempts, "3");
  }
});

test("mem2act-unichat runs only on eve, which alone replays its turns", async () => {
  const dispatched = fixture({ eventName: "workflow_dispatch" });
  dispatched.context.payload.inputs = { dataset: "mem2act-unichat" };
  assert.equal((await resolve(dispatched)).harness, "eve");
  assert.equal((await resolve(fixture({ body: "/benchmark mem2act-unichat" }))).harness, "eve");
  assert.equal((await resolve(fixture({ body: "/benchmark mem2act-unichat eve" }))).harness, "eve");
  const rejected = fixture({ eventName: "workflow_dispatch" });
  rejected.context.payload.inputs = { dataset: "mem2act-unichat", harness: "eve,pi" };
  await assert.rejects(resolve(rejected), /mem2act-unichat runs only on eve/u);
  await assert.rejects(
    resolve(fixture({ body: "/benchmark mem2act-unichat opencode" })),
    /mem2act-unichat runs only on eve/u,
  );
});

test("manual dispatch passes compaction inputs to eve runs and rejects the combinations eve-bench rejects", async () => {
  const dispatch = async (inputs) => {
    const input = fixture({ eventName: "workflow_dispatch" });
    input.context.payload.inputs = inputs;
    return resolve(input);
  };
  const result = await dispatch({
    dataset: "loca-compaction",
    compaction: "text-bottom",
    "context-window": "64000",
    "compaction-threshold": "0.75",
  });
  assert.deepEqual(
    [result.compaction, result.contextWindow, result.compactionThreshold],
    ["text-bottom", "64000", "0.75"],
  );
  assert.equal(result.slug, "eve+opencode+pi+fx+text-bottom+w64000+t0.75");
  assert.deepEqual(COMPACTION_STRATEGIES, BENCH_COMPACTION_STRATEGIES);
  for (const [inputs, message] of [
    [
      { compaction: "bogus" },
      /compaction must be one of default, text, text-bottom, reference, native/u,
    ],
    [{ "context-window": "1000" }, /require compaction/u],
    [{ "compaction-threshold": "0.5" }, /require compaction/u],
    [{ compaction: "text", "context-window": "0" }, /context-window must be a positive integer/u],
    [{ compaction: "text", "compaction-threshold": "1.5" }, /greater than 0 and at most 1/u],
    [{ compaction: "text", harness: "pi,opencode" }, /compaction only applies to eve/u],
  ])
    await assert.rejects(dispatch(inputs), message, JSON.stringify(inputs));
});

test("the docs snapshot is never refreshed from a run with a compaction override", async () => {
  const source = await workflow();
  const job =
    /\n {2}docs-snapshot:\n(?: {4}.*\n|\n)+?(?= {4}concurrency:)/u.exec(source)?.[0] ?? "";
  assert.match(job, /needs\.request\.outputs\.dataset == 'deepswe-lean' &&/u);
  assert.match(job, /needs\.request\.outputs\.compaction == ''/u);
});

test("manual dispatch offers the compaction inputs the request job forwards to the action", async () => {
  const source = await workflow();
  for (const name of ["compaction", "context-window", "compaction-threshold"]) {
    assert.match(source, new RegExp(`\\n {6}${name}:\\n {8}description:`, "u"), name);
    assert.match(
      source,
      new RegExp(`\\n {10}${name}: \\$\\{\\{ needs\\.request\\.outputs\\.${name} \\}\\}`, "u"),
      name,
    );
  }
});

test("authoring runs use installed eve with agentSource and pin the commit tarball for peer-only runs", async () => {
  const withEve = fixture({ body: "/benchmark authoring" });
  assert.deepEqual(await resolve(withEve), {
    ...defaults,
    ...authoring,
    eve: "",
    sha,
    pr: "42",
  });
  const peerOnly = fixture({ body: "/benchmark authoring claude-code" });
  assert.deepEqual(await resolve(peerOnly), {
    harness: "claude-code",
    slug: "claude-code",
    agentSource: false,
    ...authoring,
    eve: `https://pkg.eve.dev/${sha}/eve.tgz`,
    models: [anthropic],
    sha,
    pr: "42",
  });
});

test("only a run with eve passes agent-paths; peer-only runs still identify the commit", async () => {
  const input = fixture({ eventName: "workflow_dispatch" });
  input.context.payload.inputs = { harness: "opencode", dataset: "deepswe-lean" };
  assert.equal((await resolve(input)).agentSource, false);
  input.context.payload.inputs.harness = "opencode,eve";
  assert.equal((await resolve(input)).agentSource, true);
});

test("manual dispatch can select one model family or all of them", async () => {
  const input = fixture({ eventName: "workflow_dispatch" });
  for (const [model, expected] of [
    ["all", [anthropic, openai, google]],
    ["openai", [openai]],
    ["google", [google]],
  ]) {
    input.context.payload.inputs = { model };
    assert.deepEqual((await resolve(input)).models, expected);
  }
  input.context.payload.inputs = { model: "gemini" };
  await assert.rejects(resolve(input), /Supported benchmark models/u);
});

test("pushes to main publish the default harnesses on the default model at the pushed commit", async () => {
  const input = fixture({ eventName: "push" });
  assert.deepEqual(await resolve(input), { ...defaults, sha: input.context.sha, pr: "" });
  assert.deepEqual(input.calls, []);
});

test("the weekly schedule publishes deepswe-lean for the default harnesses on every model", async () => {
  const input = fixture({ eventName: "schedule" });
  assert.deepEqual(await resolve(input), {
    ...defaults,
    ...deepsweLean,
    models: [anthropic, openai, google],
    sha: input.context.sha,
    pr: "",
  });
  assert.deepEqual(input.calls, []);
});

test("the daily schedule publishes authoring for Claude Code on Haiku with the commit's eve package", async () => {
  const input = fixture({ eventName: "schedule" });
  input.context.payload.schedule = "41 12 * * *";
  assert.deepEqual(await resolve(input), {
    harness: "claude-code",
    slug: "claude-code",
    agentSource: false,
    ...authoring,
    eve: `https://pkg.eve.dev/${input.context.sha}/eve.tgz`,
    models: [{ family: "anthropic-low", model: "anthropic/claude-haiku-5.5" }],
    sha: input.context.sha,
    pr: "",
  });
});

test("the Tuesday to Sunday schedules run each compaction strategy on the compaction datasets", async () => {
  const runs = Object.entries(SCHEDULES).filter(([cron]) => cron.endsWith(" * * 0,2-6"));
  assert.deepEqual(
    runs.map(([, run]) => [run.dataset, run.compaction.compaction, run.compaction.contextWindow]),
    [
      ["loca-compaction", "default", "32000"],
      ["loca-compaction", "text", "32000"],
      ["loca-compaction", "native", "32000"],
      ["mem2act-unichat", "default", "8000"],
      ["mem2act-unichat", "text", "8000"],
      ["mem2act-unichat", "native", "8000"],
    ],
  );
  const input = fixture({ eventName: "schedule" });
  input.context.payload.schedule = "23 8 * * 0,2-6";
  assert.deepEqual(await resolve(input), {
    harness: "eve",
    slug: "eve+native+w32000",
    agentSource: true,
    eve: "",
    dataset: "loca-compaction",
    reasoning: "high",
    attempts: "3",
    compaction: "native",
    contextWindow: "32000",
    compactionThreshold: "",
    models: [openai],
    sha: input.context.sha,
    pr: "",
  });
  input.context.payload.schedule = "23 4 * * 0,2-6";
  assert.deepEqual((await resolve(input)).models, [anthropic, openai]);
  input.context.payload.schedule = "23 19 * * 0,2-6";
  assert.deepEqual((await resolve(input)).models, [openai]);
});

test("every workflow cron has a configured scheduled run, and an unknown one fails", async () => {
  const crons = [...(await workflow()).matchAll(/^ {4}- cron: "(.+)"$/gmu)].map(
    (match) => match[1],
  );
  assert.deepEqual(crons, Object.keys(SCHEDULES));
  const input = fixture({ eventName: "schedule" });
  input.context.payload.schedule = "0 0 * * *";
  await assert.rejects(resolve(input), /No benchmark is configured for schedule 0 0 \* \* \*/u);
});

test("a family without a configured model fails instead of running the wrong model", async () => {
  const input = fixture({ eventName: "schedule" });
  input.models = { anthropic: models.anthropic, openai: "", google: models.google };
  await assert.rejects(resolve(input), /No model is set for openai/u);
});

test("other events never run a benchmark", async () => {
  assert.equal(await resolve(fixture({ eventName: "workflow_run" })), null);
});

test("workflow names and concurrency preserve independent authorized harness runs", async () => {
  const workflow = await readFile(
    new URL("../workflows/eve-benchmark.yml", import.meta.url),
    "utf8",
  );
  assert.match(workflow, /^name: eve\n/u);
  assert.match(workflow, /issue_comment:\n\s+types: \[created\]/u);
  assert.match(
    workflow,
    /needs: request\n\s+if: \$\{\{ !cancelled\(\) && needs\.request\.result == 'success' && needs\.request\.outputs\.run == 'true' \}\}\n\s+concurrency:/u,
  );
  assert.match(workflow, /push:\n\s+branches: \[main\]/u);
  // Each dataset's attempts run in waves of the action's maximum of 16 sandboxes.
  assert.match(workflow, /attempts: \$\{\{ needs\.request\.outputs\.attempts \}\}/u);
  assert.match(workflow, /concurrency: "16"/u);
  assert.match(workflow, /agent-repository: vercel\/eve\n/u);
  assert.match(workflow, /agent-ref: \$\{\{ needs\.request\.outputs\.sha \}\}\n/u);
});

test("the consumer runs the in-repo eve-bench action and owns its model selection", async () => {
  const workflow = await readFile(
    new URL("../workflows/eve-benchmark.yml", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(workflow, /vercel-labs\/eve-bench/u);
  assert.doesNotMatch(workflow, /EVE_BENCH_SSH_KEY/u);
  assert.match(workflow, /uses: \$\/apps\/eve-bench/u);
  assert.match(workflow, /reasoning: \$\{\{ needs\.request\.outputs\.reasoning \}\}\n/u);
  assert.doesNotMatch(workflow, /runner-revision:/u);
  assert.match(workflow, /blob-token: \$\{\{ secrets\.EVE_BENCH_BLOB_READ_WRITE_TOKEN \}\}/u);
  assert.doesNotMatch(workflow, /artifact-id/u);
  assert.match(workflow, /dataset: \$\{\{ needs\.request\.outputs\.dataset \}\}\n/u);
  assert.match(
    workflow,
    /contenders: \$\{\{ needs\.request\.outputs\.agent-source == 'true' && 'eve@baseline,eve@head' \|\| '' \}\}\n/u,
  );
  assert.match(
    workflow,
    /agent-paths: \$\{\{ needs\.request\.outputs\.agent-source == 'true' && '\["apps\/bench-agent"\]' \|\| '' \}\}\n/u,
  );
  assert.doesNotMatch(workflow, /^\s+task:/mu);
  assert.equal((workflow.match(/uses: \$\/apps\/eve-bench/gu) ?? []).length, 1);
});
