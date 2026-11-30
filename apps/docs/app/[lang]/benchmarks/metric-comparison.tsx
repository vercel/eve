"use client";

import { useState } from "react";

import {
  formatDurationMs,
  formatMedianCount,
  formatPercent,
  formatSignedDelta,
  formatTokens,
  isReferenceHarness,
  rankedHarnesses,
} from "@/lib/evals/eve-format";
import type { EveHarnessScore, EveModelResults } from "@/lib/evals/eve-results";

type MetricKey = "correctness" | "latency" | "input tokens" | "output tokens" | "tool calls";

interface Metric {
  label: string;
  effectKey?: string;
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

const METRICS: Record<MetricKey, Metric> = {
  correctness: {
    label: "resolved",
    effectKey: "resolveRate",
    higherIsBetter: true,
    value: (score) => score.resolveRate.estimate,
    range: (score) => [score.resolveRate.low, score.resolveRate.high],
    format: (value) => formatPercent(value),
    delta: (value, reference) => formatSignedDelta((value - reference) * 100, " pp"),
    max: 1,
    footnote: "Lines show 95% confidence ranges. Overlapping ranges are a statistical tie.",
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
    effectKey: "outputTokens",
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

const METRIC_KEYS = Object.keys(METRICS) as MetricKey[];

function niceCeiling(value: number): number {
  if (value <= 0) return 1;
  const magnitude = 10 ** Math.floor(Math.log10(value));
  const scaled = value / magnitude;
  for (const step of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) {
    if (scaled <= step) return step * magnitude;
  }
  return 10 * magnitude;
}

export const MetricComparisonPlot = ({ modelResults }: { modelResults: EveModelResults }) => {
  const [metricKey, setMetricKey] = useState<MetricKey>("correctness");
  const metric = METRICS[metricKey];
  const rows = rankedHarnesses(modelResults);
  const reference = rows.find((score) => isReferenceHarness(score.harness));

  const numericValues = rows
    .map((score) => metric.value(score))
    .filter((value): value is number => value != null);
  const rangePeaks = rows
    .map((score) => metric.range?.(score)?.[1] ?? metric.value(score))
    .filter((value): value is number => value != null);
  const max = metric.max ?? (rangePeaks.length > 0 ? niceCeiling(Math.max(...rangePeaks)) : 1);
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((fraction) => fraction * max);
  const best =
    numericValues.length > 0
      ? (metric.higherIsBetter ? Math.max : Math.min)(...numericValues)
      : null;
  const position = (value: number) => `${Math.min(100, Math.max(0, (value / max) * 100))}%`;
  const sorted = [...rows].sort((left, right) => {
    const lv = metric.value(left);
    const rv = metric.value(right);
    if (lv == null && rv == null) return 0;
    if (lv == null) return 1;
    if (rv == null) return -1;
    return metric.higherIsBetter ? rv - lv : lv - rv;
  });

  const referenceValue = reference ? metric.value(reference) : null;
  const hasSignificantDiff = sorted.some((score) => {
    const effect = metric.effectKey ? score.effectsVsEve?.[metric.effectKey] : undefined;
    return effect != null && effect.verdict !== "inconclusive";
  });

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-baseline justify-between gap-3">
        <div>
          <h2
            className="font-semibold text-gray-1000 text-lg tracking-tight"
            id="metric-comparison"
          >
            Metric Comparison
          </h2>
          <p className="mt-0.5 text-gray-900 text-xs">
            {metric.higherIsBetter ? "Higher is better" : "Lower is better"}
          </p>
        </div>

        <div
          aria-label="Metric"
          className="inline-flex flex-wrap items-center gap-x-4 gap-y-1 text-xs"
          role="group"
        >
          {METRIC_KEYS.map((key) => {
            const selected = key === metricKey;
            return (
              <button
                aria-pressed={selected}
                className={`border-b pb-1 transition-colors focus-visible:outline-2 focus-visible:outline-blue-700 focus-visible:outline-offset-2 ${
                  selected
                    ? "border-gray-1000 font-medium text-gray-1000"
                    : "border-transparent text-gray-900 hover:text-gray-1000"
                }`}
                key={key}
                onClick={() => setMetricKey(key)}
                type="button"
              >
                {key}
              </button>
            );
          })}
        </div>
      </div>

      <figure className="m-0 overflow-x-auto">
        <div className="min-w-[560px]">
          <div className="grid grid-cols-[10.5rem_1fr_7.5rem_4.75rem] items-end gap-x-4 border-gray-400 border-b pb-2 text-gray-900 text-xs">
            <span className="font-medium">Harness</span>
            <div className="relative h-4 font-mono text-[11px] tabular-nums">
              {ticks.map((tick, index) => {
                const alignClass =
                  index === 0
                    ? "translate-x-0"
                    : index === ticks.length - 1
                      ? "-translate-x-full"
                      : "-translate-x-1/2";
                return (
                  <span
                    className={`absolute whitespace-nowrap ${alignClass}`}
                    key={tick}
                    style={{ left: position(tick) }}
                  >
                    {metric.format(tick)}
                  </span>
                );
              })}
            </div>
            <span className="text-right font-medium">{metric.label}</span>
            <span className="text-right font-medium">vs eve</span>
          </div>

          <div className="divide-y divide-gray-200 border-gray-300 border-b">
            {sorted.map((score) => {
              const value = metric.value(score);
              const isReference = isReferenceHarness(score.harness);
              const range = metric.range?.(score);
              const effect = metric.effectKey ? score.effectsVsEve?.[metric.effectKey] : undefined;
              const isSignificant = effect != null && effect.verdict !== "inconclusive";
              const isBest = value != null && best != null && value === best;

              return (
                <div
                  className="grid grid-cols-[10.5rem_1fr_7.5rem_4.75rem] items-center gap-x-4 py-2.5 text-sm transition-colors hover:bg-gray-100/50"
                  key={score.harness}
                >
                  <span className="flex min-w-0 items-center gap-2 font-mono text-xs sm:text-sm">
                    <span
                      className={`size-2 shrink-0 rounded-full ${
                        isReference ? "bg-gray-1000" : "bg-gray-500"
                      }`}
                    />
                    <span
                      className={`truncate ${
                        isReference ? "font-semibold text-gray-1000" : "text-gray-900"
                      }`}
                    >
                      {score.runUrl ? (
                        <a
                          className="rounded-xs hover:text-gray-1000 hover:underline focus-visible:outline-2 focus-visible:outline-blue-700 focus-visible:outline-offset-2"
                          href={score.runUrl}
                          rel="noreferrer"
                          target="_blank"
                          title="Open the GitHub Actions run"
                        >
                          {score.harness}
                          {score.version ? `@${score.version}` : ""}
                        </a>
                      ) : (
                        `${score.harness}${score.version ? `@${score.version}` : ""}`
                      )}
                    </span>
                  </span>

                  <div className="relative h-5">
                    {ticks.map((tick) => (
                      <span
                        className="absolute inset-y-0.5 w-px bg-gray-200/70"
                        key={tick}
                        style={{ left: position(tick) }}
                      />
                    ))}
                    {range ? (
                      <span
                        className={`absolute top-1/2 h-[1.5px] -translate-y-1/2 ${
                          isReference ? "bg-gray-1000" : "bg-gray-500"
                        }`}
                        style={{
                          left: position(range[0]),
                          width: `calc(${position(range[1])} - ${position(range[0])})`,
                        }}
                      />
                    ) : value != null ? (
                      <span
                        className={`absolute top-1/2 h-[1.5px] -translate-y-1/2 ${
                          isReference ? "bg-gray-1000/60" : "bg-gray-400"
                        }`}
                        style={{
                          left: "0%",
                          width: position(value),
                        }}
                      />
                    ) : null}
                    {value != null ? (
                      <span
                        aria-label={`${score.harness}: ${metric.format(value)}${range ? `, interval ${metric.format(range[0])} to ${metric.format(range[1])}` : ""}`}
                        className={`absolute top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full ring-2 ring-background-100 transition-[left] duration-300 ${
                          isReference ? "size-3 bg-gray-1000" : "size-2.5 bg-gray-600"
                        }`}
                        role="img"
                        style={{ left: position(value) }}
                      />
                    ) : null}
                  </div>

                  <span
                    className={`text-right font-mono text-xs tabular-nums sm:text-sm ${
                      isBest || isReference ? "font-semibold text-gray-1000" : "text-gray-900"
                    }`}
                  >
                    {value == null ? (
                      "—"
                    ) : metricKey === "correctness" ? (
                      <>
                        {metric.format(value)}{" "}
                        <span className="font-normal text-gray-900 text-xs">
                          ({score.resolved}/{score.attempts})
                        </span>
                      </>
                    ) : (
                      metric.format(value)
                    )}
                  </span>

                  <span
                    className={`text-right font-mono text-xs tabular-nums ${
                      isReference
                        ? "text-gray-900"
                        : isSignificant
                          ? "font-semibold text-gray-1000"
                          : "text-gray-900"
                    }`}
                    title={
                      effect
                        ? `${score.harness} vs eve: ${effect.better} tasks better, ${effect.worse} tasks worse (${effect.verdict})`
                        : undefined
                    }
                  >
                    {isReference || referenceValue == null || value == null
                      ? isReference
                        ? "ref"
                        : "—"
                      : metric.delta(value, referenceValue)}
                  </span>
                </div>
              );
            })}
          </div>
        </div>

        <figcaption className="mt-2.5 text-gray-900 text-xs leading-5">
          {metric.footnote}
          {hasSignificantDiff ? " Bold deltas are statistically significant." : ""}
        </figcaption>
      </figure>
    </div>
  );
};
