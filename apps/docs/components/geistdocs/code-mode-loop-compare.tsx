"use client";

import {
  IconCheck,
  IconClock,
  IconCode,
  IconPause,
  IconPlayFill,
  IconRefreshCounterClockwise,
  IconSparkles,
  IconWorkflow,
  IconWrench,
} from "@vercel/geistdocs/assets/icons";
import { type JSX, useEffect, useState } from "react";
import {
  codeModeLoopScenarios,
  type LoopScenario,
  type LoopTimelineStep,
} from "@/lib/geistdocs/code-mode-diagrams";
import { cn } from "@/lib/utils";
import { HighlightJsLine } from "./code-mode-syntax";

function stepKindIcon(kind: LoopTimelineStep["kind"]): JSX.Element {
  switch (kind) {
    case "model":
      return <IconSparkles aria-hidden size={14} />;
    case "tool":
      return <IconWrench aria-hidden size={14} />;
    case "runtime":
      return <IconCode aria-hidden size={14} />;
    case "park":
      return <IconClock aria-hidden size={14} />;
    case "result":
      return <IconCheck aria-hidden size={14} />;
  }
}

function formatKb(kb: number): string {
  if (kb === 0) return "0 KB";
  return kb < 10 ? `${kb.toFixed(1)} KB` : `${Math.round(kb)} KB`;
}

function visibleContextKb(steps: readonly LoopTimelineStep[], upToIndex: number): number {
  let total = 0;
  for (let index = 0; index <= Math.min(upToIndex, steps.length - 1); index += 1) {
    total += steps[index]?.contextDeltaKb ?? 0;
  }
  return total;
}

/**
 * Interactive simulator comparing a standard multi-turn tool loop against
 * eve's durable code mode (`workflow({ mode: "execute", tools: true })`),
 * sized cleanly for the docs reading column and mobile viewports.
 */
export function CodeModeLoopCompare(): JSX.Element {
  const [scenarioIndex, setScenarioIndex] = useState(0);
  const scenario: LoopScenario = codeModeLoopScenarios[scenarioIndex]!;
  const maxSteps = Math.max(scenario.standard.steps.length, scenario.codeMode.steps.length);

  const [stepIndex, setStepIndex] = useState(maxSteps - 1);
  const [playing, setPlaying] = useState(false);
  const [view, setView] = useState<"codemode" | "standard">("codemode");

  useEffect(() => {
    if (!playing) return;
    const timer = window.setInterval(() => {
      setStepIndex((prev) => {
        if (prev + 1 >= maxSteps) {
          setPlaying(false);
          return maxSteps - 1;
        }
        return prev + 1;
      });
    }, 1700);
    return () => window.clearInterval(timer);
  }, [playing, maxSteps]);

  const selectScenario = (index: number) => {
    const nextScenario = codeModeLoopScenarios[index]!;
    const nextMax = Math.max(
      nextScenario.standard.steps.length,
      nextScenario.codeMode.steps.length,
    );
    setScenarioIndex(index);
    setPlaying(false);
    setStepIndex(nextMax - 1);
  };

  const togglePlay = () => {
    if (playing) {
      setPlaying(false);
      return;
    }
    if (stepIndex >= maxSteps - 1) {
      setStepIndex(0);
    }
    setPlaying(true);
  };

  const handleStepForward = () => {
    setPlaying(false);
    setStepIndex((prev) => (prev + 1 >= maxSteps ? 0 : prev + 1));
  };

  const handleReset = () => {
    setPlaying(false);
    setStepIndex(0);
  };

  const stdIndex = Math.min(stepIndex, scenario.standard.steps.length - 1);
  const cmIndex = Math.min(stepIndex, scenario.codeMode.steps.length - 1);
  const activeCodeStep = scenario.codeMode.steps[cmIndex]!;
  const activeStdStep = scenario.standard.steps[stdIndex]!;
  const activeLines = new Set(activeCodeStep.activeLines ?? []);
  const stdKb = visibleContextKb(scenario.standard.steps, stdIndex);
  const cmKb = visibleContextKb(scenario.codeMode.steps, cmIndex);
  const maxKb = scenario.standard.contextPayloadKb;
  const stdPct = Math.max(4, Math.min(100, (stdKb / maxKb) * 100));
  const cmPct = cmKb === 0 ? 0 : Math.max(2, Math.min(100, (cmKb / maxKb) * 100));

  return (
    <figure
      aria-label="Interactive comparison of a standard tool loop and eve Code Mode"
      className="not-prose my-8 w-full min-w-0 overflow-hidden rounded-xl border border-gray-alpha-400 bg-background-100"
    >
      {/* Top toolbar: scenarios + playback */}
      <div className="flex flex-col gap-3 border-b border-gray-alpha-400 bg-background-200 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div
            aria-label="Workflow scenario"
            className="flex flex-wrap items-center gap-1.5"
            role="tablist"
          >
            {codeModeLoopScenarios.map((item, index) => {
              const selected = index === scenarioIndex;
              return (
                <button
                  aria-selected={selected}
                  className={cn(
                    "cursor-pointer rounded-lg px-2.5 py-1 font-medium text-xs transition-colors focus-visible:outline-2 focus-visible:outline-blue-700 focus-visible:outline-offset-2",
                    selected
                      ? "bg-gray-1000 text-background-100"
                      : "border border-gray-alpha-400 bg-background-100 text-gray-900 hover:text-gray-1000",
                  )}
                  key={item.id}
                  onClick={() => selectScenario(index)}
                  role="tab"
                  type="button"
                >
                  {item.label}
                </button>
              );
            })}
          </div>

          <div className="flex items-center gap-1.5">
            <button
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-gray-alpha-400 bg-background-100 px-2.5 py-1 font-medium text-xs text-gray-1000 transition-colors hover:bg-gray-100 focus-visible:outline-2 focus-visible:outline-blue-700 focus-visible:outline-offset-2"
              onClick={togglePlay}
              type="button"
            >
              {playing ? (
                <>
                  <IconPause aria-hidden size={11} />
                  Pause
                </>
              ) : (
                <>
                  <IconPlayFill aria-hidden size={11} />
                  {stepIndex >= maxSteps - 1 ? "Play" : "Resume"}
                </>
              )}
            </button>
            <button
              className="inline-flex cursor-pointer items-center rounded-lg border border-gray-alpha-400 bg-background-100 px-2 py-1 font-mono text-xs text-gray-900 transition-colors hover:bg-gray-100 hover:text-gray-1000 focus-visible:outline-2 focus-visible:outline-blue-700 focus-visible:outline-offset-2 tabular-nums"
              onClick={handleStepForward}
              type="button"
            >
              {stepIndex + 1}/{maxSteps}
            </button>
            <button
              aria-label="Reset comparison to step 1"
              className="inline-flex cursor-pointer items-center justify-center rounded-lg border border-gray-alpha-400 bg-background-100 p-1.5 text-gray-900 transition-colors hover:bg-gray-100 hover:text-gray-1000 focus-visible:outline-2 focus-visible:outline-blue-700 focus-visible:outline-offset-2"
              onClick={handleReset}
              type="button"
            >
              <IconRefreshCounterClockwise aria-hidden size={12} />
            </button>
          </div>
        </div>

        <div className="rounded-lg border border-gray-alpha-400 bg-background-100 px-3 py-2 text-copy-13 text-gray-900">
          <span className="font-mono font-medium text-gray-1000">Prompt: </span>
          {scenario.prompt}
        </div>

        {/* Always-visible side-by-side visual gauge: Standard loop vs eve Code Mode */}
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <button
            aria-pressed={view === "codemode"}
            className={cn(
              "flex min-w-0 cursor-pointer flex-col gap-2 rounded-lg border p-3 text-left transition-colors focus-visible:outline-2 focus-visible:outline-blue-700 focus-visible:outline-offset-2",
              view === "codemode"
                ? "border-blue-500 bg-background-100 shadow-xs"
                : "border-gray-alpha-400 bg-background-100/70 hover:border-gray-alpha-600",
            )}
            onClick={() => setView("codemode")}
            type="button"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 font-medium text-copy-13 text-gray-1000">
                <IconWorkflow aria-hidden className="text-blue-900" size={14} />
                eve Code Mode
              </span>
              <span className="rounded bg-green-100 px-1.5 py-0.5 font-mono text-[11px] font-medium text-green-900 tabular-nums">
                {scenario.codeMode.roundTrips} passes · {formatKb(cmKb)}
              </span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-gray-200">
              <div
                className="h-full rounded-full bg-green-700 transition-[width] duration-300"
                style={{ width: `${cmPct}%` }}
              />
            </div>
            <div className="flex flex-wrap items-center justify-between gap-1 font-mono text-[11px] text-gray-900">
              <span>{scenario.codeMode.upfrontSchemas}</span>
              <span className="text-blue-900">
                {formatKb(scenario.codeMode.keptInMemoryKb)} kept in VM
              </span>
            </div>
          </button>

          <button
            aria-pressed={view === "standard"}
            className={cn(
              "flex min-w-0 cursor-pointer flex-col gap-2 rounded-lg border p-3 text-left transition-colors focus-visible:outline-2 focus-visible:outline-blue-700 focus-visible:outline-offset-2",
              view === "standard"
                ? "border-amber-500 bg-background-100 shadow-xs"
                : "border-gray-alpha-400 bg-background-100/70 hover:border-gray-alpha-600",
            )}
            onClick={() => setView("standard")}
            type="button"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 font-medium text-copy-13 text-gray-1000">
                <IconWrench aria-hidden className="text-gray-900" size={14} />
                Standard tool loop
              </span>
              <span className="rounded bg-amber-100 px-1.5 py-0.5 font-mono text-[11px] font-medium text-amber-900 tabular-nums">
                {scenario.standard.roundTrips} passes · {formatKb(stdKb)}
              </span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-gray-200">
              <div
                className="h-full rounded-full bg-amber-700 transition-[width] duration-300"
                style={{ width: `${stdPct}%` }}
              />
            </div>
            <div className="flex flex-wrap items-center justify-between gap-1 font-mono text-[11px] text-gray-900">
              <span>{scenario.standard.upfrontSchemas}</span>
              <span>{scenario.standard.approvalsOrWaits}</span>
            </div>
          </button>
        </div>
      </div>

      {/* Full-width stage: shows either eve Code Mode (program + step track) or Standard Loop */}
      {view === "codemode" ? (
        <div className="flex flex-col divide-y divide-gray-alpha-400">
          {/* Interactive step pills */}
          <div className="flex flex-wrap items-center gap-1.5 bg-background-100 px-4 py-3">
            {scenario.codeMode.steps.map((step, index) => {
              const isActive = index === cmIndex;
              const isDone = index < cmIndex;
              return (
                <button
                  aria-current={isActive ? "step" : undefined}
                  className={cn(
                    "inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1 font-mono text-[11px] transition-colors focus-visible:outline-2 focus-visible:outline-blue-700 focus-visible:outline-offset-2",
                    isActive
                      ? "border-blue-500 bg-blue-100 font-medium text-blue-900"
                      : isDone
                        ? "border-gray-alpha-400 bg-background-200 text-gray-1000 hover:border-gray-alpha-600"
                        : "border-transparent bg-transparent text-gray-900 opacity-60 hover:opacity-100",
                  )}
                  key={step.id}
                  onClick={() => {
                    setPlaying(false);
                    setStepIndex(index);
                  }}
                  type="button"
                >
                  <span className="tabular-nums">{index + 1}.</span>
                  <span>{step.shortLabel}</span>
                </button>
              );
            })}
          </div>

          {/* Active step callout */}
          <div className="flex flex-wrap items-start justify-between gap-2 bg-background-200/50 px-4 py-3">
            <div className="flex min-w-0 items-start gap-2">
              <span className="mt-0.5 shrink-0 text-blue-900">
                {stepKindIcon(activeCodeStep.kind)}
              </span>
              <div className="flex min-w-0 flex-col gap-0.5">
                <span className="font-medium text-copy-13 text-gray-1000">
                  {activeCodeStep.label}
                </span>
                <span className="text-copy-13 text-gray-900">{activeCodeStep.detail}</span>
              </div>
            </div>
            {activeCodeStep.memoryNote ? (
              <span className="shrink-0 rounded-md bg-blue-100 px-2 py-0.5 font-mono text-[11px] text-blue-900">
                {activeCodeStep.memoryNote}
              </span>
            ) : activeCodeStep.contextDeltaKb ? (
              <span className="shrink-0 rounded-md bg-green-100 px-2 py-0.5 font-mono text-[11px] text-green-900 tabular-nums">
                +{formatKb(activeCodeStep.contextDeltaKb)} to model
              </span>
            ) : null}
          </div>

          {/* Full-width JavaScript code preview */}
          <div className="bg-background-100">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-gray-alpha-400 bg-background-200/60 px-4 py-1.5 font-mono text-[11px] text-gray-900">
              <span>workflow(&#123; js &#125;)</span>
              <span>Isolated QuickJS-WASM · raw JSON inside VM</span>
            </div>
            <div className="overflow-x-auto py-2.5">
              <div className="font-mono text-[12px] leading-5.5">
                {scenario.codeLines.map((line, idx) => {
                  const lineNumber = idx + 1;
                  const isLineActive = activeLines.has(lineNumber);
                  return (
                    <div
                      className={cn(
                        "flex min-w-max items-baseline px-4 transition-colors",
                        isLineActive
                          ? "bg-blue-100/70 shadow-[inset_2px_0_0_0_var(--ds-blue-800)]"
                          : "",
                      )}
                      key={lineNumber}
                    >
                      <span className="w-6 shrink-0 select-none pr-3 text-right text-gray-700 tabular-nums">
                        {lineNumber}
                      </span>
                      <span className="whitespace-pre">
                        <HighlightJsLine line={line} />
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-2 p-4">
          {scenario.standard.steps.map((step, index) => {
            const isActive = index === stdIndex;
            const isUpcoming = index > stdIndex;
            const barWidth = step.contextDeltaKb
              ? Math.max(6, Math.round((step.contextDeltaKb / maxKb) * 100))
              : 0;
            return (
              <button
                aria-current={isActive ? "step" : undefined}
                className={cn(
                  "flex w-full min-w-0 cursor-pointer flex-col gap-1.5 rounded-lg border p-3 text-left transition-colors focus-visible:outline-2 focus-visible:outline-blue-700 focus-visible:outline-offset-2",
                  isActive
                    ? "border-amber-500 bg-amber-100/30"
                    : isUpcoming
                      ? "border-gray-alpha-400 opacity-50 hover:opacity-80"
                      : "border-gray-alpha-400 bg-background-100 hover:border-gray-alpha-600",
                )}
                key={step.id}
                onClick={() => {
                  setPlaying(false);
                  setStepIndex(index);
                }}
                type="button"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="flex min-w-0 items-center gap-2 font-medium text-copy-13 text-gray-1000">
                    <span className="shrink-0 text-gray-900">{stepKindIcon(step.kind)}</span>
                    <span className="break-words">{step.label}</span>
                  </span>
                  {step.contextDeltaKb ? (
                    <span className="shrink-0 rounded bg-amber-100 px-1.5 py-0.5 font-mono text-[11px] font-medium text-amber-900 tabular-nums">
                      +{formatKb(step.contextDeltaKb)} to model
                    </span>
                  ) : null}
                </div>
                <span className="text-copy-13 text-gray-900">{step.detail}</span>
                {barWidth > 0 ? (
                  <div className="mt-0.5 h-1 w-full overflow-hidden rounded-full bg-gray-200">
                    <div
                      className="h-full rounded-full bg-amber-700"
                      style={{ width: `${barWidth}%` }}
                    />
                  </div>
                ) : null}
              </button>
            );
          })}
          <div className="mt-1 flex items-center justify-between rounded-lg border border-gray-alpha-400 bg-background-200 px-3 py-2 text-copy-13 text-gray-900">
            <span>Active step: {activeStdStep.shortLabel}</span>
            <button
              className="cursor-pointer font-medium text-blue-900 hover:underline"
              onClick={() => setView("codemode")}
              type="button"
            >
              Compare with eve Code Mode →
            </button>
          </div>
        </div>
      )}

      {/* Footer note */}
      <figcaption className="flex flex-wrap items-center justify-between gap-2 border-t border-gray-alpha-400 bg-background-200 px-4 py-2.5 text-copy-13 text-gray-900">
        <span>{scenario.summary}</span>
        <span className="text-xs text-gray-900">Illustrative sizes for this workflow shape.</span>
      </figcaption>
    </figure>
  );
}
