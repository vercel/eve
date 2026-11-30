"use client";

import { useState } from "react";

import { isReferenceHarness, rankedHarnesses } from "@/lib/evals/eve-format";
import type { EveModelResults } from "@/lib/evals/eve-results";
import {
  HARNESS_METRIC_KEYS,
  HARNESS_METRICS,
  type HarnessMetricKey,
  niceCeiling,
} from "@/lib/evals/harness-metrics";

const FOCUS_RING =
  "focus-visible:outline-2 focus-visible:outline-blue-700 focus-visible:outline-offset-2";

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
        <div className="md:overflow-x-auto">
          <div className="md:min-w-[680px]">
            <div className="grid grid-cols-[minmax(0,1fr)_auto_3rem] items-end gap-x-2.5 gap-y-2 border-gray-400 border-b pb-2 text-gray-900 text-xs md:grid-cols-[9.5rem_1fr_7rem_4.25rem] md:gap-x-3 md:gap-y-0 lg:grid-cols-[10.5rem_1fr_7.5rem_4.75rem] lg:gap-x-4">
              <span className="font-medium md:col-start-1 md:row-start-1">Harness</span>
              <span className="text-right font-medium md:col-start-3 md:row-start-1">
                {metric.label}
              </span>
              <span className="text-right font-medium md:col-start-4 md:row-start-1">vs eve</span>
              <div className="relative col-span-3 row-start-2 h-5 border-gray-300 border-t pt-1 font-mono text-[11px] tabular-nums md:col-span-1 md:col-start-2 md:row-start-1 md:h-4 md:border-t-0 md:pt-0">
                {ticks.map((tick, index) => {
                  const alignClass =
                    index === 0
                      ? "translate-x-0"
                      : index === ticks.length - 1
                        ? "-translate-x-full"
                        : "-translate-x-1/2";
                  const hideIntermediate = index === 1 || index === 3 ? "hidden lg:inline" : "";
                  return (
                    <span
                      className={`absolute whitespace-nowrap ${alignClass} ${hideIntermediate}`}
                      key={tick}
                      style={{ left: position(tick) }}
                    >
                      {metric.format(tick)}
                    </span>
                  );
                })}
              </div>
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
                    className="grid grid-cols-[minmax(0,1fr)_auto_3rem] items-baseline gap-x-2.5 gap-y-2 py-3 text-xs transition-colors hover:bg-gray-100/50 md:grid-cols-[9.5rem_1fr_7rem_4.25rem] md:items-center md:gap-x-3 md:gap-y-0 md:py-2.5 md:text-sm lg:grid-cols-[10.5rem_1fr_7.5rem_4.75rem] lg:gap-x-4"
                    key={score.harness}
                  >
                    <span className="flex min-w-0 items-center gap-2 font-mono md:col-start-1 md:row-start-1">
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

                    <span
                      className={`text-right font-mono tabular-nums md:col-start-3 md:row-start-1 ${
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
                      className={`text-right font-mono text-xs tabular-nums md:col-start-4 md:row-start-1 ${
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

                    <div className="relative col-span-3 row-start-2 h-5 md:col-span-1 md:col-start-2 md:row-start-1">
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
