import { notApplicable, unavailable } from "./measurements/events.mjs";

export const measured = (value) => ({ status: "measured", value });
export const mapFields = (fields, fn) =>
  Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, fn(field, key)]));

export function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

const sampled = (samples) => ({
  ...measured(median(samples)),
  count: samples.length,
  samples,
});

// Each sample series declares its occurrence and why an empty series is not applicable.
export const server = {
  "overhead.pre_model_ms": ["turn", "no-model-steps"],
  "overhead.model_start_ms": ["step", "no-model-steps"],
  "overhead.tool_hop_ms": ["batch", "no-tool-hops"],
  "overhead.finalize_ms": ["turn", "no-finished-turns"],
  "overhead.agent_start_ms": ["call", "no-agent-starts"],
};
const clientOverhead = {
  "overhead.first_output_ms": ["turn", "no-sent-turns"],
  "overhead.turn_ms": ["turn", "no-sent-turns"],
  "overhead.tool_call_ms": ["batch", "no-tool-hops"],
};
export const slack = { "overhead.slack_new_thread_ms": ["session", "no-slack-new-thread"] };
const sessions = {
  "session.not_ready_ms": ["send", "no-message-sends"],
  "session.create_ms": ["session", "no-created-sessions"],
};
export const client = { ...clientOverhead, ...sessions };

export function collectSamples(series, collect) {
  const bins = mapFields(series, () => []);
  const failure = collect(bins);
  return mapFields(series, ([, empty], key) => {
    const bin = bins[key];
    if (failure || !Array.isArray(bin)) return failure ?? bin;
    return bin.length ? sampled(bin) : notApplicable(empty);
  });
}

const model = (unit, direction = "lower") => ({ unit, direction, scope: "model" });
const framework = (unit, pooled, per) => ({
  unit,
  direction: "lower",
  scope: "framework",
  ...(per === undefined ? {} : { per }),
  pooled,
});
// The numerator and observation count for each durable-work ratio.
export const durable = {
  "durability.workflow_steps_per_turn": ["ratio", "steps", "turns"],
  "durability.step_input_bytes_per_turn": ["bytes", "input", "turns"],
  "durability.step_output_bytes_per_turn": ["bytes", "result", "turns"],
  "durability.workflow_steps_per_model_step": ["ratio", "steps", "modelSteps"],
};
export const attribution = {
  "attribution.model_ms": "steps",
  "attribution.tool_ms": "actions",
  "attribution.task_ms": "tasks",
  "attribution.human_wait_ms": "human",
  "attribution.compaction_ms": "compactions",
  "attribution.framework_ms": "framework",
};

const amount = (value) => Number.isFinite(value) && value >= 0;
const MISSING_USAGE = "missing-rolled-up-usage";
const rolled =
  (field, reason = MISSING_USAGE) =>
  ({ usage }) =>
    amount(usage?.[field]) ? measured(usage[field]) : unavailable(reason);
function cacheRatio({ usage }) {
  if (!amount(usage?.inputTokens) || !amount(usage?.cacheReadTokens))
    return unavailable(MISSING_USAGE);
  return usage.inputTokens
    ? measured(usage.cacheReadTokens / usage.inputTokens)
    : notApplicable("no-input-tokens");
}
function peakContext({ steps }) {
  let peak;
  for (const run of steps) {
    if (run.settled?.data?.outcome !== "completed") continue;
    const inputs = run.usage.map((e) => e.data?.usage?.inputTokens);
    if (!inputs.length || !inputs.every(amount)) return unavailable("missing-step-input-tokens");
    peak = Math.max(
      peak ?? 0,
      inputs.reduce((a, b) => a + b, 0),
    );
  }
  return peak === undefined ? notApplicable("no-model-steps") : measured(peak);
}
const scalar = (unit, read, direction) => ({ meta: model(unit, direction), read });
const count = (field, match, direction) =>
  scalar(
    "count",
    (facts) => {
      const records = facts[field];
      return measured(match ? records.filter(match).length : records.length);
    },
    direction,
  );
const completedCompaction = (e) =>
  e.type === "context.settled" && e.data?.kind === "compaction" && e.data?.outcome === "completed";
const scalars = {
  "cost.total_usd": scalar("usd", rolled("costUsd", "missing-rolled-up-cost")),
  "tokens.input": scalar("tokens", rolled("inputTokens")),
  "tokens.output": scalar("tokens", rolled("outputTokens")),
  "tokens.cache_hit_ratio": scalar("ratio", cacheRatio, "higher"),
  "tokens.peak_context": scalar("tokens", peakContext),
  "counts.steps": count("steps"),
  "counts.tool_calls": count(
    "calls",
    (c) => ["tool", "control"].includes(c.capability?.kind),
    "neutral",
  ),
  "counts.compactions": count("events", completedCompaction),
  "reliability.turn_failures": count("failures", (f) => f.type === "turn.failed"),
  "reliability.session_failures": count("failures", (f) => f.type === "session.failed"),
  "reliability.truncations": count(
    "allSteps",
    (run) => run.settled?.data?.finishReason === "length",
  ),
};
export const readScalars = (facts) => mapFields(scalars, ({ read }) => read(facts));

export const STANDARD_METRICS = Object.freeze({
  "latency.eval_wall_ms": model("ms"),
  "latency.turn_ms": model("ms"),
  "latency.ttft_ms_p50": model("ms"),
  ...mapFields(attribution, (family) =>
    family === "framework"
      ? framework("ms", false)
      : model("ms", family === "human" ? "neutral" : "lower"),
  ),
  ...mapFields({ ...server, ...clientOverhead, ...slack, ...sessions }, ([per]) =>
    framework("ms", true, per),
  ),
  ...mapFields(durable, ([unit]) => framework(unit, true)),
  ...mapFields(scalars, ({ meta }) => meta),
});
