"use client";

import {
  IconChevronRight,
  IconPause,
  IconPlayFill,
  IconRefreshCounterClockwise,
} from "@vercel/geistdocs/assets/icons";
import { cn } from "@vercel/geistdocs/utils";
import { type JSX, useEffect, useState } from "react";
import {
  codeModeLoopScenarios,
  type LoopScenario,
  type LoopTimelineStep,
} from "@/lib/geistdocs/code-mode-diagrams";
import { CodeModeSnippet } from "./code-mode-syntax";

const FOCUS_RING =
  "focus-visible:outline-2 focus-visible:outline-blue-700 focus-visible:outline-offset-2";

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
 * Tufte-inspired monochrome comparison of a standard multi-turn tool loop
 * against eve code mode (`workflow({ mode: "execute", tools: true })`).
 */
export function CodeModeLoopCompare(): JSX.Element {
  const [scenarioIndex, setScenarioIndex] = useState(0);
  const scenario: LoopScenario = codeModeLoopScenarios[scenarioIndex] ?? codeModeLoopScenarios[0];
  const [view, setView] = useState<"codemode" | "standard">("codemode");

  const activeSteps = view === "codemode" ? scenario.codeMode.steps : scenario.standard.steps;
  const stepCount = activeSteps.length;

  const [stepIndex, setStepIndex] = useState(scenario.codeMode.steps.length - 1);
  const [playing, setPlaying] = useState(false);
  const [pausedMidRun, setPausedMidRun] = useState(false);

  const clampedStepIndex = Math.min(stepIndex, stepCount - 1);

  useEffect(() => {
    if (!playing) return;
    if (clampedStepIndex >= stepCount - 1) {
      setPlaying(false);
      setPausedMidRun(false);
      return;
    }
    const timer = window.setTimeout(() => {
      const next = clampedStepIndex + 1;
      setStepIndex(next);
      if (next >= stepCount - 1) {
        setPlaying(false);
        setPausedMidRun(false);
      }
    }, 1600);
    return () => window.clearTimeout(timer);
  }, [playing, clampedStepIndex, stepCount]);

  const selectScenario = (index: number) => {
    const nextScenario = codeModeLoopScenarios[index] ?? codeModeLoopScenarios[0];
    const nextSteps =
      view === "codemode" ? nextScenario.codeMode.steps : nextScenario.standard.steps;
    setScenarioIndex(index);
    setPlaying(false);
    setPausedMidRun(false);
    setStepIndex(nextSteps.length - 1);
  };

  const selectView = (nextView: "codemode" | "standard") => {
    const nextSteps = nextView === "codemode" ? scenario.codeMode.steps : scenario.standard.steps;
    setView(nextView);
    setPlaying(false);
    setPausedMidRun(false);
    setStepIndex(Math.min(clampedStepIndex, nextSteps.length - 1));
  };

  const togglePlay = () => {
    if (playing) {
      setPlaying(false);
      setPausedMidRun(true);
      return;
    }
    if (clampedStepIndex >= stepCount - 1) {
      setStepIndex(0);
    }
    setPausedMidRun(false);
    setPlaying(true);
  };

  const handleStepForward = () => {
    setPlaying(false);
    setPausedMidRun(false);
    setStepIndex((prev) => (prev + 1 >= stepCount ? 0 : prev + 1));
  };

  const handleReset = () => {
    setPlaying(false);
    setPausedMidRun(false);
    setStepIndex(0);
  };

  const progressRatio = stepCount > 1 ? clampedStepIndex / (stepCount - 1) : 1;
  const cmIndex =
    view === "codemode"
      ? clampedStepIndex
      : Math.round(progressRatio * (scenario.codeMode.steps.length - 1));
  const stdIndex =
    view === "standard"
      ? clampedStepIndex
      : Math.round(progressRatio * (scenario.standard.steps.length - 1));

  const activeCodeStep = scenario.codeMode.steps[cmIndex] ?? scenario.codeMode.steps[0];
  const activeStdStep = scenario.standard.steps[stdIndex] ?? scenario.standard.steps[0];
  const activeLines = new Set(activeCodeStep.activeLines ?? []);
  const stdKb = visibleContextKb(scenario.standard.steps, stdIndex);
  const cmKb = visibleContextKb(scenario.codeMode.steps, cmIndex);
  const maxKb = scenario.standard.contextPayloadKb;
  const stdPct = stdKb === 0 ? 0 : Math.max(2, Math.min(100, (stdKb / maxKb) * 100));
  const cmPct = cmKb === 0 ? 0 : Math.max(2, Math.min(100, (cmKb / maxKb) * 100));
  const playLabel = playing ? "Pause" : pausedMidRun ? "Resume" : "Play";

  return (
    <figure
      aria-label="Interactive comparison of a standard tool loop and eve code mode"
      className="not-prose my-8 w-full min-w-0 text-sm leading-normal"
    >
      {/* Top bar: underline scenario tabs + minimal playback controls */}
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-gray-300 border-b pb-2">
        <div
          aria-label="Workflow scenario"
          className="inline-flex flex-wrap items-center gap-x-4 gap-y-1 text-xs"
          role="group"
        >
          {codeModeLoopScenarios.map((item, index) => {
            const selected = index === scenarioIndex;
            return (
              <button
                aria-pressed={selected}
                className={cn(
                  "cursor-pointer border-b py-1.5 transition-colors",
                  FOCUS_RING,
                  selected
                    ? "border-gray-1000 font-medium text-gray-1000"
                    : "border-transparent text-gray-900 hover:text-gray-1000",
                )}
                key={item.id}
                onClick={() => selectScenario(index)}
                type="button"
              >
                {item.label}
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <button
            className={cn(
              "inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border border-gray-300 bg-background-100 px-2.5 font-medium text-gray-1000 transition-colors hover:border-gray-500",
              FOCUS_RING,
            )}
            onClick={togglePlay}
            type="button"
          >
            {playing ? <IconPause aria-hidden size={10} /> : <IconPlayFill aria-hidden size={10} />}
            <span>{playLabel}</span>
          </button>
          <button
            aria-label={`Next step (${clampedStepIndex + 1} of ${stepCount})`}
            className={cn(
              "inline-flex h-7 cursor-pointer items-center gap-1 rounded-md border border-gray-300 bg-background-100 px-2 font-mono text-gray-1000 transition-colors hover:border-gray-500 tabular-nums",
              FOCUS_RING,
            )}
            onClick={handleStepForward}
            type="button"
          >
            <span>
              {clampedStepIndex + 1}/{stepCount}
            </span>
            <IconChevronRight aria-hidden size={11} />
          </button>
          <button
            aria-label="Reset comparison to step 1"
            className={cn(
              "inline-flex size-7 cursor-pointer items-center justify-center rounded-md border border-gray-300 bg-background-100 text-gray-900 transition-colors hover:border-gray-500 hover:text-gray-1000",
              FOCUS_RING,
            )}
            onClick={handleReset}
            type="button"
          >
            <IconRefreshCounterClockwise aria-hidden size={12} />
          </button>
        </div>
      </div>

      {/* Prompt & summary ratio */}
      <div className="flex flex-col gap-1.5 py-3 text-xs md:flex-row md:items-baseline md:justify-between md:gap-4">
        <p className="m-0 min-w-0 flex-1 text-gray-900 leading-5">
          <span className="font-mono font-medium text-gray-1000">Prompt: </span>
          {scenario.prompt}
        </p>
        <span className="shrink-0 font-mono font-semibold text-gray-1000 tabular-nums">
          {scenario.deltaBadge}
        </span>
      </div>

      {/* Tufte monochrome split comparison strip (matching benchmarks ModelOverviewCard) */}
      <div
        aria-label="Execution view"
        className="grid grid-cols-1 divide-y divide-gray-300 border-gray-300 border-y md:grid-cols-2 md:divide-x md:divide-y-0"
        role="group"
      >
        <button
          aria-pressed={view === "codemode"}
          className={cn(
            "relative flex min-w-0 cursor-pointer flex-col gap-2 py-3.5 text-left transition-colors md:pr-5",
            FOCUS_RING,
            view === "codemode" ? "" : "hover:bg-gray-100/30",
          )}
          onClick={() => selectView("codemode")}
          type="button"
        >
          <span
            aria-hidden="true"
            className={cn(
              "absolute inset-x-0 top-0 h-0.5 transition-opacity",
              view === "codemode" ? "bg-gray-1000 opacity-100" : "bg-transparent opacity-0",
            )}
          />
          <div className="flex items-baseline justify-between gap-2 text-xs">
            <span
              className={cn(
                "font-mono",
                view === "codemode" ? "font-semibold text-gray-1000" : "font-medium text-gray-900",
              )}
            >
              eve code mode
            </span>
            <span className="font-mono font-semibold text-gray-1000 tabular-nums">
              {activeCodeStep.passesSoFar} {activeCodeStep.passesSoFar === 1 ? "pass" : "passes"} ·{" "}
              {formatKb(cmKb)}
            </span>
          </div>
          <div className="flex flex-col gap-1">
            <div className="flex items-center justify-between font-mono text-[11px] text-gray-900 tabular-nums">
              <span>Context sent to model</span>
              <span className="font-semibold text-gray-1000">{formatKb(cmKb)}</span>
            </div>
            <div aria-hidden="true" className="flex h-2 items-center">
              <div
                className={cn(
                  "h-1 transition-[width] duration-300 motion-reduce:transition-none",
                  view === "codemode" ? "bg-gray-1000" : "bg-gray-700",
                )}
                style={{ width: `${cmPct}%` }}
              />
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-1 font-mono text-[11px] text-gray-900 tabular-nums">
            <span>{scenario.codeMode.upfrontSchemas}</span>
            <span className="text-gray-1000">
              {formatKb(scenario.codeMode.keptInMemoryKb)} kept in VM
            </span>
          </div>
        </button>

        <button
          aria-pressed={view === "standard"}
          className={cn(
            "relative flex min-w-0 cursor-pointer flex-col gap-2 py-3.5 text-left transition-colors md:pl-5",
            FOCUS_RING,
            view === "standard" ? "" : "hover:bg-gray-100/30",
          )}
          onClick={() => selectView("standard")}
          type="button"
        >
          <span
            aria-hidden="true"
            className={cn(
              "absolute inset-x-0 top-0 h-0.5 transition-opacity",
              view === "standard" ? "bg-gray-1000 opacity-100" : "bg-transparent opacity-0",
            )}
          />
          <div className="flex items-baseline justify-between gap-2 text-xs">
            <span
              className={cn(
                "font-mono",
                view === "standard" ? "font-semibold text-gray-1000" : "font-medium text-gray-900",
              )}
            >
              standard tool loop
            </span>
            <span className="font-mono text-gray-900 tabular-nums">
              {activeStdStep.passesSoFar} {activeStdStep.passesSoFar === 1 ? "pass" : "passes"} ·{" "}
              {formatKb(stdKb)}
            </span>
          </div>
          <div className="flex flex-col gap-1">
            <div className="flex items-center justify-between font-mono text-[11px] text-gray-900 tabular-nums">
              <span>Context sent to model</span>
              <span>{formatKb(stdKb)}</span>
            </div>
            <div aria-hidden="true" className="flex h-2 items-center">
              <div
                className={cn(
                  "h-1 transition-[width] duration-300 motion-reduce:transition-none",
                  view === "standard" ? "bg-gray-700" : "bg-gray-400",
                )}
                style={{ width: `${stdPct}%` }}
              />
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-1 font-mono text-[11px] text-gray-900">
            <span>{scenario.standard.upfrontSchemas}</span>
            <span>{scenario.standard.approvalsOrWaits}</span>
          </div>
        </button>
      </div>

      {/* Execution detail stage */}
      {view === "codemode" ? (
        <div className="pt-3">
          <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-2 pb-2.5 text-xs">
            <div
              aria-label="Execution steps"
              className="inline-flex flex-wrap items-center gap-x-3.5 gap-y-1 font-mono"
              role="group"
            >
              {scenario.codeMode.steps.map((step, index) => {
                const isActive = index === cmIndex;
                return (
                  <button
                    aria-pressed={isActive}
                    className={cn(
                      "cursor-pointer border-b py-1 transition-colors tabular-nums",
                      FOCUS_RING,
                      isActive
                        ? "border-gray-1000 font-semibold text-gray-1000"
                        : "border-transparent text-gray-900 hover:text-gray-1000",
                    )}
                    key={step.id}
                    onClick={() => {
                      setPlaying(false);
                      setPausedMidRun(false);
                      setStepIndex(index);
                    }}
                    type="button"
                  >
                    {index + 1}. {step.shortLabel}
                  </button>
                );
              })}
            </div>
            <button
              className={cn(
                "cursor-pointer rounded-xs font-mono text-[11px] text-gray-900 underline decoration-gray-500 underline-offset-2 hover:text-gray-1000 hover:decoration-gray-1000",
                FOCUS_RING,
              )}
              onClick={() => selectView("standard")}
              type="button"
            >
              Inspect standard loop →
            </button>
          </div>

          <div
            aria-live={playing ? "off" : "polite"}
            className="flex flex-col gap-1 pb-3 text-xs md:flex-row md:items-baseline md:justify-between md:gap-4"
          >
            <div className="min-w-0 flex-1">
              <span className="font-medium text-gray-1000">{activeCodeStep.label}</span>
              <span className="text-gray-900"> — {activeCodeStep.detail}</span>
            </div>
            {activeCodeStep.memoryNote ? (
              <span className="shrink-0 font-mono text-[11px] text-gray-1000">
                {activeCodeStep.memoryNote}
              </span>
            ) : activeCodeStep.contextDeltaKb ? (
              <span className="shrink-0 font-mono font-semibold text-[11px] text-gray-1000 tabular-nums">
                +{formatKb(activeCodeStep.contextDeltaKb)} to model
              </span>
            ) : null}
          </div>

          <CodeModeSnippet
            activeLines={activeLines}
            codeLines={scenario.codeLines}
            subtitle="QuickJS-WASM · raw JSON inside VM"
            title="workflow({ js })"
          />
        </div>
      ) : (
        <div className="pt-2">
          <div className="divide-y divide-gray-200 border-gray-300 border-b">
            {scenario.standard.steps.map((step, index) => {
              const isActive = index === stdIndex;
              const barWidth = step.contextDeltaKb
                ? Math.max(3, Math.round((step.contextDeltaKb / maxKb) * 100))
                : 0;
              return (
                <button
                  aria-pressed={isActive}
                  className={cn(
                    "flex w-full min-w-0 cursor-pointer flex-col gap-1.5 py-2.5 text-left transition-colors hover:bg-gray-100/50",
                    FOCUS_RING,
                    isActive ? "bg-gray-100/60 px-2" : "px-2",
                  )}
                  key={step.id}
                  onClick={() => {
                    setPlaying(false);
                    setPausedMidRun(false);
                    setStepIndex(index);
                  }}
                  type="button"
                >
                  <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
                    <span
                      className={cn(
                        "min-w-0 break-words",
                        isActive ? "font-semibold text-gray-1000" : "font-medium text-gray-900",
                      )}
                    >
                      {step.label}
                    </span>
                    {step.contextDeltaKb ? (
                      <span className="shrink-0 font-mono font-medium text-[11px] text-gray-1000 tabular-nums">
                        +{formatKb(step.contextDeltaKb)} to model
                      </span>
                    ) : null}
                  </div>
                  <span className="text-gray-900 text-xs leading-5">{step.detail}</span>
                  {barWidth > 0 ? (
                    <div aria-hidden="true" className="flex h-1.5 items-center">
                      <div
                        className={cn("h-1", isActive ? "bg-gray-1000" : "bg-gray-400")}
                        style={{ width: `${barWidth}%` }}
                      />
                    </div>
                  ) : null}
                </button>
              );
            })}
          </div>
          <div className="flex flex-wrap items-baseline justify-between gap-2 pt-2.5 text-xs text-gray-900">
            <span className="font-mono">Active step: {activeStdStep.shortLabel}</span>
            <button
              className={cn(
                "cursor-pointer rounded-xs font-mono text-[11px] text-gray-1000 underline decoration-gray-500 underline-offset-2 hover:decoration-gray-1000",
                FOCUS_RING,
              )}
              onClick={() => selectView("codemode")}
              type="button"
            >
              Inspect eve code mode →
            </button>
          </div>
        </div>
      )}

      <figcaption className="mt-2.5 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-gray-900 text-xs leading-5">
        <span>{scenario.summary}</span>
        <span>Illustrative sizes for this workflow shape.</span>
      </figcaption>
    </figure>
  );
}
