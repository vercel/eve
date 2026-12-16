import type { AgentTelemetry } from "./agent-result.ts";
import type { StepResult, TrialResult } from "./result.ts";

type MeasurementFields = Pick<TrialResult, "reward" | "agent" | "usage" | "reachedModel">;

/**
 * Whether the harness completed at least one model call: the line between its failure and ours.
 * The harness's explicit `reachedModel` signal wins; otherwise recorded input tokens prove it.
 */
export function reachedModel(trial: Pick<TrialResult, "usage" | "reachedModel">): boolean {
  return trial.reachedModel === true || (trial.usage?.inputTokens ?? 0) > 0;
}

/**
 * A trial counts as a measurement when its agent ran and the verifier produced a finite reward,
 * which scores what the agent left behind. Zero scores, timeouts, and agent failures after a
 * model call are measurements; skipped agents, failures before any model call (our setup,
 * credentials, or adapter), benchmark-owned failures (recorded with a null reward), and missing
 * rewards are gaps. Every completeness check in eve-bench uses this one rule.
 */
export function isMeasured(trial: MeasurementFields): boolean {
  if (typeof trial.reward !== "number" || !Number.isFinite(trial.reward)) return false;
  if (trial.agent?.status === "skipped") return false;
  return trial.agent?.status !== "failed" || reachedModel(trial);
}

/**
 * Whether a trial's duration, tokens, and cost describe the harness doing the task: a measured
 * trial whose agent completed or ran out of time. A crash scores 0 for correctness but is fast
 * and cheap, so counting it toward efficiency would reward failing.
 */
export function isEfficiencySample(trial: MeasurementFields): boolean {
  return (
    isMeasured(trial) && (trial.agent?.status === "completed" || trial.agent?.status === "timeout")
  );
}

/** Failure types the benchmark owns (such as `benchmark.responder`): never the harness's loss. */
export function isBenchmarkFailure(type: string): boolean {
  return type.startsWith("benchmark.");
}

/**
 * Scores what the agent left behind, as SWE-bench and Harbor do: a harness that crashed, errored,
 * or timed out after reaching the model is measured by the verifier's reward. Only failures the
 * harness is not responsible for are gaps: runner or environment errors, a missing reward, a
 * failure the benchmark owns (`benchmark.*`), and an agent that failed before completing any model
 * call (credentials, adapter configuration, or launch). A runner error is kept and the agent's
 * failure appended, so neither hides the other. A benchmark-owned failure leaves the agent step as
 * the process reported it, since the failure is not the harness's.
 */
export function collectTrialMeasurement(input: {
  readonly agent: StepResult;
  readonly reward: number | null;
  readonly telemetry: AgentTelemetry;
  readonly forwardEnv: Readonly<Record<string, string>>;
  readonly error?: string;
}): Pick<
  TrialResult,
  | "agent"
  | "reward"
  | "usage"
  | "sessionMetrics"
  | "overhead"
  | "compaction"
  | "models"
  | "reachedModel"
  | "error"
> {
  const { status, failure, usage, sessionMetrics, overhead, compaction, models } = input.telemetry;
  const benchmarkFailed = failure !== undefined && isBenchmarkFailure(failure.type);
  const reportedFailure = status === "failed" || failure !== undefined;
  // The agent step records what the harness reported, not only its exit code: some CLIs exit 0
  // after a provider error, and a harness-reported deadline stop is a timeout however it exited.
  // A process timeout stays a timeout whatever partial telemetry a killed run left behind.
  let agent: StepResult = input.agent;
  if (agent.status !== "skipped" && failure?.type === "agent.timeout") {
    agent = { ...agent, status: "timeout" };
  } else if (agent.status === "completed" && reportedFailure && !benchmarkFailed) {
    agent = { ...agent, status: "failed" };
  }
  const agentFailed = agent.status === "failed";
  const ranModel = reachedModel({ usage, reachedModel: input.telemetry.reachedModel });
  let agentError: string | undefined;
  if (benchmarkFailed) {
    agentError = `Benchmark failed (${failure.type}): ${failure.message}; the failure is the benchmark's, so the trial is not a measurement`;
  } else if (agentFailed) {
    agentError = failure
      ? `Agent failed (${failure.type}): ${failure.message}`
      : input.agent.status === "failed"
        ? `Agent failed (exit code ${agent.exitCode ?? "unknown"})`
        : "Agent failed (reported status: failed)";
    if (!ranModel) agentError += "; no model call completed, so the trial is not a measurement";
  }
  const error = [input.error, agentError].filter(Boolean).join("; ");
  const measurement: {
    agent: StepResult;
    reward: number | null;
    usage?: TrialResult["usage"];
    sessionMetrics?: TrialResult["sessionMetrics"];
    overhead?: TrialResult["overhead"];
    compaction?: TrialResult["compaction"];
    models?: TrialResult["models"];
    reachedModel?: true;
    error?: string;
  } = {
    agent,
    reward: benchmarkFailed || (agentFailed && !ranModel) ? null : input.reward,
  };
  if (usage) measurement.usage = usage;
  if (sessionMetrics) measurement.sessionMetrics = sessionMetrics;
  if (overhead) measurement.overhead = overhead;
  if (compaction) measurement.compaction = compaction;
  if (models) measurement.models = models;
  if (input.telemetry.reachedModel) measurement.reachedModel = true;
  if (error) measurement.error = sanitizeDiagnostic(error, input.forwardEnv);
  return measurement;
}

/** Redacts forwarded secret values, flattens control characters, and caps the message at 2 KiB. */
export function sanitizeDiagnostic(
  message: string,
  forwardEnv: Readonly<Record<string, string>>,
): string {
  const secrets = Object.values(forwardEnv)
    .filter((value) => value.length > 0)
    .sort((a, b) => b.length - a.length);
  for (const secret of secrets) message = message.replaceAll(secret, "[REDACTED]");
  // oxlint-disable-next-line no-control-regex
  const bytes = Buffer.from(message.replace(/[\s\u0000-\u001f\u007f-\u009f]+/gu, " ").trim());
  const maxBytes = 2 * 1024;
  if (bytes.length <= maxBytes) return bytes.toString("utf8");
  let end = maxBytes - 3;
  while ((bytes[end]! & 0xc0) === 0x80) end -= 1;
  return `${bytes.subarray(0, end).toString("utf8")}...`;
}
