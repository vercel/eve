export const BENCHMARK_HARNESSES = [
  "eve",
  "codex",
  "opencode",
  "claude-code",
  "pi",
  "hermes",
  "fx",
  "oracle",
];

/** Harnesses compared on every automatic run; eve against opencode, pi, and fx. */
export const DEFAULT_HARNESSES = ["eve", "opencode", "pi", "fx"];

/**
 * eve-bench datasets a benchmark can run, with the settings each was calibrated for.
 * Both swe-lean@v4 (26 non-saturated tasks, 78 trials/harness) and deepswe-lean@v2
 * (35 non-saturated tasks, 105 trials/harness) use three attempts per task.
 * deepswe-lean resolves almost nothing at low reasoning. eve-bench compares only
 * whole-dataset results with matching attempts, so changing either count needs fresh
 * baselines for every harness. loca-compaction (14 long-horizon tasks) runs at high
 * reasoning; mem2act-unichat (30 multi-turn tool-calling tasks) at low, like swe-lean.
 */
export const BENCHMARK_DATASETS = {
  "swe-lean": { reasoning: "low", attempts: "3" },
  "deepswe-lean": { reasoning: "high", attempts: "3" },
  authoring: { reasoning: "high", attempts: "3" },
  "loca-compaction": { reasoning: "high", attempts: "3" },
  "mem2act-unichat": { reasoning: "low", attempts: "3" },
};

/**
 * Datasets only some harnesses can run. mem2act-unichat's `turns.json` is replayed turn by
 * turn only by eve's runner; every other harness sees the first message alone and scores 0.
 */
const DATASET_HARNESSES = { "mem2act-unichat": ["eve"] };

/** Compaction strategies of eve's `--compaction`; src/core/harness.ts holds the same list. */
export const COMPACTION_STRATEGIES = ["default", "text", "text-bottom", "reference", "native"];

/** The dataset of every automatic run and of a request that names none. */
export const DEFAULT_DATASET = "swe-lean";

/**
 * A daily run of one compaction strategy on a compaction dataset, eve alone. The window is
 * small enough that the dataset's tasks reach the compaction threshold. Each run has its own
 * cron, hours from the others, because Vercel Sandbox limits how fast vCPUs can be allocated.
 * Native compaction is OpenAI's server-side compaction and throws on any other provider, so
 * a native run covers only OpenAI.
 */
function compactionRun(dataset, compaction, contextWindow) {
  return {
    dataset,
    harnesses: ["eve"],
    families: compaction === "native" ? ["openai"] : ["anthropic", "openai"],
    compaction: { compaction, contextWindow, compactionThreshold: "" },
  };
}

/**
 * Each cron in the workflow's `schedule` trigger and the run it starts on main. The Monday
 * run refreshes the default harnesses' deepswe-lean baselines on every model family. The
 * daily run benchmarks how well a coding agent authors eve projects on the commit:
 * Claude Code on the low-tier Anthropic model, as the nightly run of the retired
 * authoring-benchmark.yml did. The Tuesday to Sunday runs compare eve's compaction strategies on
 * loca-compaction (a 32K window) and mem2act-unichat (an 8K window), on Anthropic and OpenAI,
 * except the native runs, which cover only OpenAI.
 */
export const SCHEDULES = {
  "0 6 * * 1": { dataset: "deepswe-lean", harnesses: DEFAULT_HARNESSES },
  "41 12 * * *": {
    dataset: "authoring",
    harnesses: ["claude-code"],
    families: ["anthropic-low"],
  },
  "23 0 * * 0,2-6": compactionRun("loca-compaction", "default", "32000"),
  "23 4 * * 0,2-6": compactionRun("loca-compaction", "text", "32000"),
  "23 8 * * 0,2-6": compactionRun("loca-compaction", "native", "32000"),
  "23 15 * * 0,2-6": compactionRun("mem2act-unichat", "default", "8000"),
  "23 17 * * 0,2-6": compactionRun("mem2act-unichat", "text", "8000"),
  "23 19 * * 0,2-6": compactionRun("mem2act-unichat", "native", "8000"),
};

/**
 * Model families a benchmark can run; the workflow maps each to a model ID. The first is
 * the default. eve-bench stores results per model, so families are never compared with
 * each other. Only scheduled and dispatched runs cover every family: Vercel Sandbox
 * limits how fast vCPUs can be allocated. A PR comment runs one family, because
 * eve-bench keys its PR comment by harness and dataset only.
 */
export const BENCHMARK_MODEL_FAMILIES = ["anthropic", "openai", "google"];

export const DEFAULT_MODEL_FAMILY = BENCHMARK_MODEL_FAMILIES[0];

const NO_COMPACTION = { compaction: "", contextWindow: "", compactionThreshold: "" };

function parseDataset(value) {
  if (!Object.hasOwn(BENCHMARK_DATASETS, value)) {
    throw new Error(`Supported benchmark datasets: ${Object.keys(BENCHMARK_DATASETS).join(", ")}.`);
  }
  return value;
}

/**
 * Compaction inputs of a manual dispatch as the strings the action takes ("" when unset),
 * under the rules of eve-bench's `--compaction`, `--context-window`, and
 * `--compaction-threshold` flags.
 */
function parseCompaction(
  { compaction = "", contextWindow = "", compactionThreshold = "" },
  harnesses,
) {
  if (!compaction) {
    if (contextWindow || compactionThreshold)
      throw new Error("context-window and compaction-threshold require compaction.");
    return { compaction, contextWindow, compactionThreshold };
  }
  if (!COMPACTION_STRATEGIES.includes(compaction))
    throw new Error(`compaction must be one of ${COMPACTION_STRATEGIES.join(", ")}.`);
  if (!harnesses.includes("eve")) throw new Error("compaction only applies to eve.");
  if (contextWindow && !/^[1-9]\d*$/u.test(contextWindow))
    throw new Error("context-window must be a positive integer.");
  const threshold = Number(compactionThreshold);
  if (compactionThreshold && !(threshold > 0 && threshold <= 1))
    throw new Error("compaction-threshold must be greater than 0 and at most 1.");
  return { compaction, contextWindow, compactionThreshold };
}

function parseFamily(value) {
  if (!BENCHMARK_MODEL_FAMILIES.includes(value)) {
    throw new Error(`Supported benchmark models: ${BENCHMARK_MODEL_FAMILIES.join(", ")}.`);
  }
  return value;
}

function splitNames(value) {
  return value.split(/[ ,]+/u).filter(Boolean);
}

function parseHarnesses(names) {
  const harnesses = [...new Set(names)];
  const unknown = harnesses.filter((harness) => !BENCHMARK_HARNESSES.includes(harness));
  if (!harnesses.length || unknown.length) {
    throw new Error(`Supported benchmark harnesses: ${BENCHMARK_HARNESSES.join(", ")}.`);
  }
  return harnesses;
}

/** The harnesses a dataset runs: those named, else its own default, and never one that cannot run it. */
function datasetHarnesses(dataset, named) {
  const allowed = DATASET_HARNESSES[dataset];
  if (!named?.length) return allowed ?? DEFAULT_HARNESSES;
  if (allowed && named.some((harness) => !allowed.includes(harness)))
    throw new Error(`${dataset} runs only on ${allowed.join(", ")}.`);
  return named;
}

/** `[<dataset>] [model=<family>] [<harness>...]`, in any order; each part may be omitted. */
function parseSelection(value) {
  const names = splitNames(value);
  const datasets = names.filter((name) => Object.hasOwn(BENCHMARK_DATASETS, name));
  if (datasets.length > 1) throw new Error("Name at most one benchmark dataset.");
  const models = names.filter((name) => name.startsWith("model="));
  const family = models[0]?.slice("model=".length) ?? DEFAULT_MODEL_FAMILY;
  // `model=anthropic,openai` splits into a model and a bare family name.
  if (
    models.length > 1 ||
    !BENCHMARK_MODEL_FAMILIES.includes(family) ||
    names.some((name) => BENCHMARK_MODEL_FAMILIES.includes(name))
  ) {
    throw new Error(
      `A comment runs one model family: name one of ${BENCHMARK_MODEL_FAMILIES.map((name) => `model=${name}`).join(", ")}.`,
    );
  }
  const harnesses = names.filter((name) => !datasets.includes(name) && !models.includes(name));
  const dataset = datasets[0] ?? DEFAULT_DATASET;
  return {
    dataset,
    harnesses: datasetHarnesses(dataset, harnesses.length ? parseHarnesses(harnesses) : []),
    families: [family],
    compaction: NO_COMPACTION,
  };
}

function request({ dataset, harnesses, families, compaction }, models, sha, pr) {
  const agentSource = harnesses.includes("eve");
  return {
    harness: harnesses.join(","),
    slug: [
      ...harnesses,
      ...(compaction.compaction
        ? [
            compaction.compaction,
            ...(compaction.contextWindow ? [`w${compaction.contextWindow}`] : []),
            ...(compaction.compactionThreshold ? [`t${compaction.compactionThreshold}`] : []),
          ]
        : []),
    ].join("+"),
    // Only eve checks out and builds agent-paths; peer-only runs still pass
    // agent-repository and agent-ref so eve-bench publishes and compares
    // against stored baselines.
    agentSource,
    // Authoring tasks with eve pack packages/eve from the tested commit's checkout;
    // standalone peer-harness runs pin the commit's immutable pkg.eve.dev tarball
    // (the workflow falls back to main's resolved commit SHA when eve-pkg skipped it).
    eve: dataset === "authoring" && !agentSource ? `https://pkg.eve.dev/${sha}/eve.tgz` : "",
    dataset,
    ...BENCHMARK_DATASETS[dataset],
    ...compaction,
    models: families.map((family) => {
      const model = models?.[family];
      if (typeof model !== "string" || !model) throw new Error(`No model is set for ${family}.`);
      return { family, model };
    }),
    sha,
    pr,
  };
}

/**
 * Resolves the triggering event into benchmark inputs, or null when it must not run.
 * `models` maps every family in BENCHMARK_MODEL_FAMILIES, and every family a schedule
 * names, to a model ID.
 */
export async function resolveBenchmarkRequest({ github, context, models }) {
  const { payload, eventName, repo, sha } = context;
  const isPullRequest = eventName === "pull_request" || eventName === "pull_request_review";
  let selection = {
    dataset: DEFAULT_DATASET,
    harnesses: DEFAULT_HARNESSES,
    families: BENCHMARK_MODEL_FAMILIES,
    compaction: NO_COMPACTION,
  };
  let number = payload.pull_request?.number;

  if (eventName === "issue_comment") {
    if (payload.action !== "created" || !payload.issue?.pull_request) return null;
    const body = payload.comment?.body?.trim() ?? "";
    if (!body.startsWith("/benchmark") || payload.comment?.user?.type !== "User") return null;
    const { data } = await github.rest.repos.getCollaboratorPermissionLevel({
      ...repo,
      username: payload.comment.user.login,
    });
    if (!["admin", "maintain", "write"].includes(data.permission)) return null;
    const command = /^\/benchmark(?: +([a-z0-9=-]+(?:[ ,]+[a-z0-9=-]+)*))?$/u.exec(body);
    if (!command) {
      throw new Error("Use /benchmark [<dataset>] [model=<family>] [<harness>[,<harness>...]].");
    }
    selection = command[1]
      ? parseSelection(command[1])
      : { ...selection, families: [DEFAULT_MODEL_FAMILY] };
    number = payload.issue.number;
  } else if (isPullRequest || eventName === "push") {
    selection.families = [DEFAULT_MODEL_FAMILY];
  } else if (eventName === "workflow_dispatch") {
    const model = payload.inputs?.model || "all";
    const dataset = parseDataset(payload.inputs?.dataset || DEFAULT_DATASET);
    const harnesses = datasetHarnesses(
      dataset,
      payload.inputs?.harness ? parseHarnesses(splitNames(payload.inputs.harness)) : [],
    );
    selection = {
      dataset,
      harnesses,
      families: model === "all" ? BENCHMARK_MODEL_FAMILIES : [parseFamily(model)],
      compaction: parseCompaction(
        {
          compaction: payload.inputs?.compaction,
          contextWindow: payload.inputs?.["context-window"],
          compactionThreshold: payload.inputs?.["compaction-threshold"],
        },
        harnesses,
      ),
    };
  } else if (eventName === "schedule") {
    const scheduled = SCHEDULES[payload.schedule];
    if (!scheduled) throw new Error(`No benchmark is configured for schedule ${payload.schedule}.`);
    selection = { ...selection, ...scheduled };
  } else {
    return null;
  }

  if (!number) {
    if (!/^[a-f0-9]{40}$/u.test(sha)) throw new Error("Benchmark source must be an exact commit.");
    return request(selection, models, sha, "");
  }

  const { data: pull } = await github.rest.pulls.get({ ...repo, pull_number: number });
  const repository = `${repo.owner}/${repo.repo}`;
  if (
    pull.state !== "open" ||
    pull.head.repo?.fork !== false ||
    pull.head.repo.full_name !== repository ||
    pull.base.repo.full_name !== repository
  )
    return null;
  if (isPullRequest && pull.head.sha !== payload.pull_request.head.sha) return null;
  if (!/^[a-f0-9]{40}$/u.test(pull.head.sha)) throw new Error("PR head must be an exact commit.");
  return request(selection, models, pull.head.sha, String(number));
}
