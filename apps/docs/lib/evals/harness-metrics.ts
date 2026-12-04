import {
  formatDurationMs,
  formatMedianCount,
  formatPercent,
  formatSignedDelta,
  formatTokens,
} from "./eve-format";
import type { EveHarnessScore } from "./eve-results";

export type HarnessMetricKey =
  | "correctness"
  | "latency"
  | "input tokens"
  | "output tokens"
  | "tool calls";

export interface HarnessMetric {
  label: string;
  effectKey?: "resolveRate" | "latencyMs" | "inputTokens";
  higherIsBetter: boolean;
  value: (score: EveHarnessScore) => number | null;
  range?: (score: EveHarnessScore) => [number, number] | null;
  format: (value: number) => string;
  delta: (value: number, reference: number) => string;
  max?: number;
  footnote: string;
}

const relative = (value: number, reference: number) =>
  reference === 0 ? "—" : formatSignedDelta((value / reference - 1) * 100, "%");

export const HARNESS_METRICS: Record<HarnessMetricKey, HarnessMetric> = {
  correctness: {
    label: "resolved",
    effectKey: "resolveRate",
    higherIsBetter: true,
    value: (score) => score.resolveRate.estimate,
    range: (score) => [score.resolveRate.low, score.resolveRate.high],
    format: (value) => formatPercent(value),
    delta: (value, reference) => formatSignedDelta((value - reference) * 100, " pp"),
    max: 1,
    footnote: "Lines show 95% confidence intervals (see Scorecard tiers for statistical ties).",
  },
  latency: {
    label: "median",
    effectKey: "latencyMs",
    higherIsBetter: false,
    value: (score) => score.latencyP50Ms,
    range: (score) => [score.latencyP50Ms, score.latencyP90Ms],
    format: (value) => formatDurationMs(value),
    delta: relative,
    footnote: "Dot is median time; line extends to p90.",
  },
  "input tokens": {
    label: "input / att",
    effectKey: "inputTokens",
    higherIsBetter: false,
    value: (score) => (score.attempts > 0 ? score.inputTokens / score.attempts : null),
    format: (value) => formatTokens(value),
    delta: relative,
    footnote: "Average input tokens per attempt (including cache).",
  },
  "output tokens": {
    label: "output / att",
    higherIsBetter: false,
    value: (score) => (score.attempts > 0 ? score.outputTokens / score.attempts : null),
    format: (value) => formatTokens(value),
    delta: relative,
    footnote: "Average output tokens per attempt (including reasoning).",
  },
  "tool calls": {
    label: "tools / att",
    higherIsBetter: false,
    value: (score) => score.overhead?.toolCallsMedian ?? null,
    format: (value) => formatMedianCount(value),
    delta: relative,
    footnote: "Median tool calls per attempt.",
  },
};

export const HARNESS_METRIC_KEYS = Object.keys(HARNESS_METRICS) as HarnessMetricKey[];

/** Smallest 1/2/5 × 10ⁿ ceiling above `value`, so axis ticks stay readable. */
export function niceCeiling(value: number): number {
  if (value <= 0) return 1;
  const magnitude = 10 ** Math.floor(Math.log10(value));
  const scaled = value / magnitude;
  for (const step of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) {
    if (scaled <= step) return step * magnitude;
  }
  return 10 * magnitude;
}
