"use client";

import { useState } from "react";

import { isReferenceHarness, rankedHarnesses } from "@/lib/evals/eve-format";
import type { EveHarnessScore, EveModelResults } from "@/lib/evals/eve-results";
import {
  HARNESS_METRIC_KEYS,
  HARNESS_METRICS,
  type HarnessMetric,
  type HarnessMetricKey,
  niceCeiling,
} from "@/lib/evals/harness-metrics";

const FOCUS_RING =
  "focus-visible:outline-2 focus-visible:outline-blue-700 focus-visible:outline-offset-2";

const HarnessLabel = ({
  score,
  isReference,
  className,
}: {
  score: EveHarnessScore;
  isReference: boolean;
  className?: string;
}) => (
  <span className={`flex min-w-0 items-center gap-2 font-mono ${className ?? "text-xs"}`}>
    <span
      className={`size-2 shrink-0 rounded-full ${isReference ? "bg-gray-1000" : "bg-gray-500"}`}
    />
    <span className={`truncate ${isReference ? "font-semibold text-gray-1000" : "text-gray-900"}`}>
      {score.runUrl ? (
        <a
          className={`rounded-xs hover:text-gray-1000 hover:underline ${FOCUS_RING}`}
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
);

const MetricTrack = ({
  score,
  metric,
  value,
  range,
  isReference,
  ticks,
  position,
  className,
}: {
  score: EveHarnessScore;
  metric: HarnessMetric;
  value: number | null;
  range: [number, number] | null | undefined;
  isReference: boolean;
  ticks: number[];
  position: (value: number) => string;
  className?: string;
}) => (
  <div className={`relative h-5 ${className ?? ""}`}>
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
);

export const MetricComparisonPlot = ({ modelResults }: { modelResults: EveModelResults }) => {
  const [metricKey, setMetricKey] = useState<HarnessMetricKey>("correctness");
  const metric = HARNESS_METRICS[metricKey];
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
  const mobileTicks = [0, 0.5, 1].map((fraction) => fraction * max);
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

  const renderValue = (score: EveHarnessScore, value: number | null) =>
    value == null ? (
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
    );

  const renderDelta = (isReference: boolean, value: number | null) =>
    isReference || referenceValue == null || value == null
      ? isReference
        ? "ref"
        : "—"
      : metric.delta(value, referenceValue);

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-2">
        <h2 className="font-semibold text-gray-1000 text-lg tracking-tight" id="metric-comparison">
          Metric Comparison
        </h2>

        <div
          aria-label="Metric"
          className="inline-flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs sm:gap-x-4"
          role="group"
        >
          {HARNESS_METRIC_KEYS.map((key) => {
            const selected = key === metricKey;
            return (
              <button
                aria-pressed={selected}
                className={`border-b py-1.5 transition-colors ${FOCUS_RING} ${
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

      <figure className="m-0">
        <div className="md:hidden">
          <div className="flex items-baseline justify-between gap-2 border-gray-400 border-b pb-2 text-gray-900 text-xs">
            <span className="font-medium">Harness</span>
            <span className="font-medium">{metric.label} · vs eve</span>
          </div>
          <div className="relative mt-2 h-4 font-mono text-[11px] text-gray-900 tabular-nums">
            {mobileTicks.map((tick, index) => {
              const alignClass =
                index === 0
                  ? "translate-x-0"
                  : index === mobileTicks.length - 1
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
          <div className="mt-1 divide-y divide-gray-200 border-gray-300 border-y">
            {sorted.map((score) => {
              const value = metric.value(score);
              const isReference = isReferenceHarness(score.harness);
              const range = metric.range?.(score);
              const effect = metric.effectKey ? score.effectsVsEve?.[metric.effectKey] : undefined;
              const isSignificant = effect != null && effect.verdict !== "inconclusive";
              const isBest = value != null && best != null && value === best;

              return (
                <div className="py-3" key={score.harness}>
                  <div className="flex items-baseline justify-between gap-2">
                    <HarnessLabel isReference={isReference} score={score} />

                    <div className="flex shrink-0 items-baseline gap-2.5 font-mono text-xs tabular-nums">
                      <span
                        className={
                          isBest || isReference ? "font-semibold text-gray-1000" : "text-gray-900"
                        }
                      >
                        {renderValue(score, value)}
                      </span>
                      <span
                        className={`min-w-[3rem] text-right ${
                          isReference
                            ? "text-gray-900"
                            : isSignificant
                              ? "font-semibold text-gray-1000"
                              : "text-gray-900"
                        }`}
                      >
                        {renderDelta(isReference, value)}
                      </span>
                    </div>
                  </div>

                  <MetricTrack
                    className="mt-2"
                    isReference={isReference}
                    metric={metric}
                    position={position}
                    range={range}
                    score={score}
                    ticks={ticks}
                    value={value}
                  />
                </div>
              );
            })}
          </div>
        </div>

        <div className="hidden overflow-x-auto md:block">
          <div className="min-w-[680px]">
            <div className="grid grid-cols-[9.5rem_1fr_7rem_4.25rem] items-end gap-x-3 border-gray-400 border-b pb-2 text-gray-900 text-xs lg:grid-cols-[10.5rem_1fr_7.5rem_4.75rem] lg:gap-x-4">
              <span className="font-medium">Harness</span>
              <div className="relative h-4 font-mono text-[11px] tabular-nums">
                {ticks.map((tick, index) => {
                  const alignClass =
                    index === 0
                      ? "translate-x-0"
                      : index === ticks.length - 1
                        ? "-translate-x-full"
                        : "-translate-x-1/2";
                  const hideIntermediateAtMd = index === 1 || index === 3 ? "hidden lg:inline" : "";
                  return (
                    <span
                      className={`absolute whitespace-nowrap ${alignClass} ${hideIntermediateAtMd}`}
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
                const effect = metric.effectKey
                  ? score.effectsVsEve?.[metric.effectKey]
                  : undefined;
                const isSignificant = effect != null && effect.verdict !== "inconclusive";
                const isBest = value != null && best != null && value === best;

                return (
                  <div
                    className="grid grid-cols-[9.5rem_1fr_7rem_4.25rem] items-center gap-x-3 py-2.5 text-sm transition-colors hover:bg-gray-100/50 lg:grid-cols-[10.5rem_1fr_7.5rem_4.75rem] lg:gap-x-4"
                    key={score.harness}
                  >
                    <HarnessLabel
                      className="text-xs sm:text-sm"
                      isReference={isReference}
                      score={score}
                    />

                    <MetricTrack
                      isReference={isReference}
                      metric={metric}
                      position={position}
                      range={range}
                      score={score}
                      ticks={ticks}
                      value={value}
                    />

                    <span
                      className={`text-right font-mono text-xs tabular-nums sm:text-sm ${
                        isBest || isReference ? "font-semibold text-gray-1000" : "text-gray-900"
                      }`}
                    >
                      {renderValue(score, value)}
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
                      {renderDelta(isReference, value)}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        </div>

        <figcaption className="mt-2.5 text-gray-900 text-xs leading-5">
          {metric.footnote}
          {hasSignificantDiff ? " Bold deltas are statistically significant." : ""}{" "}
          {metric.higherIsBetter ? "Higher is better." : "Lower is better."}
        </figcaption>
      </figure>
    </div>
  );
};
