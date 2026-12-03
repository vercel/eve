"use client";

import {
  IconCheck,
  IconChevronRight,
  IconClock,
  IconCode,
  IconPause,
  IconPlayFill,
  IconRefreshCounterClockwise,
  IconSparkles,
  IconWorkflow,
  IconWrench,
} from "@vercel/geistdocs/assets/icons";
import { cn } from "@vercel/geistdocs/utils";
import { type JSX, useEffect, useState } from "react";
import {
  codeModeLoopScenarios,
  type LoopScenario,
  type LoopTimelineStep,
} from "@/lib/geistdocs/code-mode-diagrams";
import { CodeModeSnippet } from "./code-mode-syntax";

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
 * eve code mode (`workflow({ mode: "execute", tools: true })`).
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
  const stdPct = stdKb === 0 ? 0 : Math.max(4, Math.min(100, (stdKb / maxKb) * 100));
  const cmPct = cmKb === 0 ? 0 : Math.max(2, Math.min(100, (cmKb / maxKb) * 100));
  const playLabel = playing ? "Pause" : pausedMidRun ? "Resume" : "Play";

  return (
    <figure
      aria-label="Interactive comparison of a standard tool loop and eve code mode"
      className="not-prose my-8 w-full min-w-0 overflow-hidden rounded-xl border border-gray-alpha-400 bg-background-100 text-sm leading-normal"
    >
      {/* Top toolbar: scenarios + playback */}
      <div className="flex flex-col gap-3 border-b border-gray-alpha-400 bg-background-200 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div
            aria-label="Workflow scenario"
            className="flex flex-wrap items-center gap-1.5"
            role="group"
          >
            {codeModeLoopScenarios.map((item, index) => {
              const selected = index === scenarioIndex;
              return (
                <button
                  aria-pressed={selected}
                  className={cn(
                    "cursor-pointer rounded-lg px-2.5 py-1 font-medium text-label-13 transition-colors focus-visible:outline-2 focus-visible:outline-blue-700 focus-visible:outline-offset-2",
                    selected
                      ? "bg-gray-1000 text-background-100"
                      : "border border-gray-alpha-400 bg-background-100 text-gray-900 hover:text-gray-1000",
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

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-gray-alpha-400 bg-background-100 px-2.5 py-1 font-medium text-label-13 text-gray-1000 transition-colors hover:bg-gray-100 focus-visible:outline-2 focus-visible:outline-blue-700 focus-visible:outline-offset-2"
              onClick={togglePlay}
              type="button"
            >
              {playing ? (
                <IconPause aria-hidden size={11} />
              ) : (
                <IconPlayFill aria-hidden size={11} />
              )}
              <span>{playLabel}</span>
            </button>
            <button
              aria-label={`Next step (${clampedStepIndex + 1} of ${stepCount})`}
              className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-gray-alpha-400 bg-background-100 px-2.5 py-1 font-medium text-label-13 text-gray-1000 transition-colors hover:bg-gray-100 focus-visible:outline-2 focus-visible:outline-blue-700 focus-visible:outline-offset-2 tabular-nums"
              onClick={handleStepForward}
              type="button"
            >
              <span>
                Step {clampedStepIndex + 1}/{stepCount}
              </span>
              <IconChevronRight aria-hidden size={12} />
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

        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-gray-alpha-400 bg-background-100 px-3 py-2 text-copy-13 text-gray-900">
          <span className="min-w-0 flex-1">
            <span className="font-mono font-medium text-gray-1000">Prompt: </span>
            {scenario.prompt}
          </span>
          <span className="shrink-0 rounded-md bg-green-100 px-2 py-0.5 font-mono text-[11px] font-medium text-green-900">
            {scenario.deltaBadge}
          </span>
        </div>

        {/* Always-visible side-by-side view toggles with explicit context-size bars */}
        <div
          aria-label="Execution view"
          className="grid grid-cols-1 gap-2.5 md:grid-cols-2"
          role="group"
        >
          <button
            aria-pressed={view === "codemode"}
            className={cn(
              "flex min-w-0 cursor-pointer flex-col justify-between gap-2 rounded-lg border p-3 text-left transition-colors focus-visible:outline-2 focus-visible:outline-blue-700 focus-visible:outline-offset-2",
              view === "codemode"
                ? "border-blue-500 bg-background-100 shadow-xs"
                : "border-gray-alpha-400 bg-background-100/70 hover:border-gray-alpha-600",
            )}
            onClick={() => selectView("codemode")}
            type="button"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 font-medium text-copy-13 text-gray-1000">
                <IconWorkflow aria-hidden className="text-blue-900" size={14} />
                eve code mode
                {view === "codemode" ? (
                  <span className="rounded bg-blue-100 px-1.5 py-0.5 font-mono text-[10px] text-blue-900">
                    Viewing
                  </span>
                ) : null}
              </span>
              <span className="rounded bg-green-100 px-1.5 py-0.5 font-mono text-[11px] font-medium text-green-900 tabular-nums">
                {activeCodeStep.passesSoFar} {activeCodeStep.passesSoFar === 1 ? "pass" : "passes"}{" "}
                · {formatKb(cmKb)}
              </span>
            </div>
            <div className="flex flex-col gap-1">
              <div className="flex items-center justify-between font-mono text-[11px] text-gray-900">
                <span>Context sent to model</span>
                <span className="tabular-nums">{formatKb(cmKb)}</span>
              </div>
              <div
                aria-hidden="true"
                className="h-1.5 w-full overflow-hidden rounded-full bg-gray-200"
              >
                <div
                  className="h-full rounded-full bg-green-700 transition-[width] duration-300 motion-reduce:transition-none"
                  style={{ width: `${cmPct}%` }}
                />
              </div>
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
              "flex min-w-0 cursor-pointer flex-col justify-between gap-2 rounded-lg border p-3 text-left transition-colors focus-visible:outline-2 focus-visible:outline-blue-700 focus-visible:outline-offset-2",
              view === "standard"
                ? "border-amber-500 bg-background-100 shadow-xs"
                : "border-gray-alpha-400 bg-background-100/70 hover:border-gray-alpha-600",
            )}
            onClick={() => selectView("standard")}
            type="button"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 font-medium text-copy-13 text-gray-1000">
                <IconWrench aria-hidden className="text-gray-900" size={14} />
                Standard tool loop
                {view === "standard" ? (
                  <span className="rounded bg-amber-100 px-1.5 py-0.5 font-mono text-[10px] text-amber-900">
                    Viewing
                  </span>
                ) : null}
              </span>
              <span className="rounded bg-amber-100 px-1.5 py-0.5 font-mono text-[11px] font-medium text-amber-900 tabular-nums">
                {activeStdStep.passesSoFar} {activeStdStep.passesSoFar === 1 ? "pass" : "passes"} ·{" "}
                {formatKb(stdKb)}
              </span>
            </div>
            <div className="flex flex-col gap-1">
              <div className="flex items-center justify-between font-mono text-[11px] text-gray-900">
                <span>Context sent to model</span>
                <span className="tabular-nums">{formatKb(stdKb)}</span>
              </div>
              <div
                aria-hidden="true"
                className="h-1.5 w-full overflow-hidden rounded-full bg-gray-200"
              >
                <div
                  className="h-full rounded-full bg-amber-700 transition-[width] duration-300 motion-reduce:transition-none"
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
      </div>

      {/* Full-width stage */}
      {view === "codemode" ? (
        <div className="flex flex-col divide-y divide-gray-alpha-400">
          <div
            aria-label="Execution steps"
            className="flex flex-wrap items-center justify-between gap-2 bg-background-100 px-4 py-3"
            role="group"
          >
            <div className="flex flex-wrap items-center gap-1.5">
              {scenario.codeMode.steps.map((step, index) => {
                const isActive = index === cmIndex;
                const isDone = index < cmIndex;
                return (
                  <button
                    aria-pressed={isActive}
                    className={cn(
                      "inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1 font-mono text-[11px] leading-4 transition-colors focus-visible:outline-2 focus-visible:outline-blue-700 focus-visible:outline-offset-2",
                      isActive
                        ? "border-blue-500 bg-blue-100 font-medium text-blue-900"
                        : isDone
                          ? "border-gray-alpha-400 bg-background-200 text-gray-1000 hover:border-gray-alpha-600"
                          : "border-gray-alpha-400/60 bg-transparent text-gray-900 hover:border-gray-alpha-600 hover:text-gray-1000",
                    )}
                    key={step.id}
                    onClick={() => {
                      setPlaying(false);
                      setPausedMidRun(false);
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
            <button
              className="cursor-pointer rounded-xs font-medium text-copy-13 text-blue-900 hover:underline focus-visible:outline-2 focus-visible:outline-blue-700 focus-visible:outline-offset-2"
              onClick={() => selectView("standard")}
              type="button"
            >
              Inspect standard loop →
            </button>
          </div>

          <div
            aria-live={playing ? "off" : "polite"}
            className="flex flex-wrap items-start justify-between gap-2 bg-background-200/50 px-4 py-3"
          >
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

          <CodeModeSnippet
            activeLines={activeLines}
            codeLines={scenario.codeLines}
            subtitle="Isolated QuickJS-WASM · raw JSON inside VM"
            title="workflow({ js })"
          />
        </div>
      ) : (
        <div className="flex flex-col gap-2 p-4">
          {scenario.standard.steps.map((step, index) => {
            const isActive = index === stdIndex;
            const barWidth = step.contextDeltaKb
              ? Math.max(6, Math.round((step.contextDeltaKb / maxKb) * 100))
              : 0;
            return (
              <button
                aria-pressed={isActive}
                className={cn(
                  "flex w-full min-w-0 cursor-pointer flex-col gap-1.5 rounded-lg border p-3 text-left transition-colors focus-visible:outline-2 focus-visible:outline-blue-700 focus-visible:outline-offset-2",
                  isActive
                    ? "border-amber-500 bg-amber-100/30"
                    : "border-gray-alpha-400 bg-background-100 hover:border-gray-alpha-600",
                )}
                key={step.id}
                onClick={() => {
                  setPlaying(false);
                  setPausedMidRun(false);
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
                  <div
                    aria-hidden="true"
                    className="mt-0.5 h-1 w-full overflow-hidden rounded-full bg-gray-200"
                  >
                    <div
                      className="h-full rounded-full bg-amber-700"
                      style={{ width: `${barWidth}%` }}
                    />
                  </div>
                ) : null}
              </button>
            );
          })}
          <div className="mt-1 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-gray-alpha-400 bg-background-200 px-3 py-2 text-copy-13 text-gray-900">
            <span>Active step: {activeStdStep.shortLabel}</span>
            <button
              className="cursor-pointer rounded-xs font-medium text-blue-900 hover:underline focus-visible:outline-2 focus-visible:outline-blue-700 focus-visible:outline-offset-2"
              onClick={() => selectView("codemode")}
              type="button"
            >
              Inspect eve code mode →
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
