"use client";

import {
  IconAgents,
  IconCheck,
  IconClock,
  IconCode,
  IconLinked,
  IconLogs,
  IconRefreshCounterClockwise,
  IconShieldCheck,
  IconWarning,
  IconWorkflow,
  IconWrench,
} from "@vercel/geistdocs/assets/icons";
import { cn } from "@vercel/geistdocs/utils";
import { type JSX, useRef, useState } from "react";
import {
  codeModeLifecycleScenarios,
  type LifecycleScenario,
  type LifecycleStateNode,
  type LifecycleTraceSpan,
  type TraceSpanStatus,
} from "@/lib/geistdocs/code-mode-diagrams";
import { CodeModeSnippet } from "./code-mode-syntax";

const RUNTIME_BADGE_STYLES: Record<LifecycleStateNode["runtimeTone"], string> = {
  neutral: "border-gray-alpha-500 bg-gray-100 text-gray-1000",
  parked: "border-blue-400 bg-blue-100 text-blue-900",
  success: "border-green-400 bg-green-100 text-green-900",
  warning: "border-amber-400 bg-amber-100 text-amber-900",
  error: "border-red-400 bg-red-100 text-red-900",
};

const SPAN_STATUS_STYLES: Record<TraceSpanStatus, { dot: string; text: string }> = {
  pending: { dot: "bg-gray-500", text: "text-gray-900" },
  running: { dot: "bg-blue-700", text: "text-blue-900" },
  parked: { dot: "bg-blue-700", text: "text-blue-900" },
  completed: { dot: "bg-green-700", text: "text-green-900" },
  replayed: { dot: "bg-blue-700", text: "text-blue-900" },
  abandoned: { dot: "bg-red-700", text: "text-red-900" },
  rejected: { dot: "bg-amber-700", text: "text-amber-900" },
  interrupted: { dot: "bg-amber-700", text: "text-amber-900" },
};

function spanKindIcon(kind: LifecycleTraceSpan["kind"]): JSX.Element {
  switch (kind) {
    case "workflow":
      return <IconWorkflow aria-hidden size={13} />;
    case "connection":
      return <IconLinked aria-hidden size={13} />;
    case "agent":
      return <IconAgents aria-hidden size={13} />;
    case "tool":
      return <IconWrench aria-hidden size={13} />;
  }
}

function runtimeToneIcon(tone: LifecycleStateNode["runtimeTone"]): JSX.Element {
  switch (tone) {
    case "parked":
      return <IconClock aria-hidden size={13} />;
    case "success":
      return <IconCheck aria-hidden size={13} />;
    case "warning":
    case "error":
      return <IconWarning aria-hidden size={13} />;
    case "neutral":
      return <IconCode aria-hidden size={13} />;
  }
}

/**
 * Interactive full-width runtime walkthrough of eve code mode pauses,
 * OAuth sign-ins, crash replay, steering, and nested Agent Runs traces.
 */
export function CodeModeLifecycleExplorer(): JSX.Element {
  const [scenarioIndex, setScenarioIndex] = useState(0);
  const scenario: LifecycleScenario =
    codeModeLifecycleScenarios[scenarioIndex] ?? codeModeLifecycleScenarios[0];
  const [stateId, setStateId] = useState(scenario.initialStateId);
  const [hoveredLine, setHoveredLine] = useState<number | null>(null);
  const [pinnedLine, setPinnedLine] = useState<number | null>(null);
  const statusRegionRef = useRef<HTMLDivElement>(null);

  const current: LifecycleStateNode =
    scenario.states[stateId] ?? scenario.states[scenario.initialStateId]!;
  const activeLines = new Set(current.activeLines);
  const linkedLine = hoveredLine ?? pinnedLine;

  const selectScenario = (index: number) => {
    const next = codeModeLifecycleScenarios[index] ?? codeModeLifecycleScenarios[0];
    setScenarioIndex(index);
    setStateId(next.initialStateId);
    setHoveredLine(null);
    setPinnedLine(null);
  };

  const transitionTo = (nextStateId: string) => {
    setStateId(nextStateId);
    setHoveredLine(null);
    setPinnedLine(null);
    window.requestAnimationFrame(() => {
      statusRegionRef.current?.focus();
    });
  };

  return (
    <figure
      aria-label="Interactive walkthrough of eve code mode pauses, crash replay, and steering"
      className="not-prose my-8 w-full min-w-0 overflow-hidden rounded-xl border border-gray-alpha-400 bg-background-100 text-sm leading-normal"
    >
      {/* Tier 1: Scenario selector */}
      <div className="flex flex-col gap-2.5 border-b border-gray-alpha-400 bg-background-200 p-4">
        <div aria-label="Runtime scenarios" className="flex flex-wrap gap-1.5" role="group">
          {codeModeLifecycleScenarios.map((item, index) => {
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
        <p className="m-0 text-copy-13 text-gray-900">{scenario.shortGoal}</p>
      </div>

      {/* Tier 2: Action-first interactive runtime controller */}
      <div className="flex flex-col gap-3 border-b border-gray-alpha-400 bg-background-100 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span
            className={cn(
              "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-mono text-[11px] leading-4 font-medium",
              RUNTIME_BADGE_STYLES[current.runtimeTone],
            )}
          >
            {runtimeToneIcon(current.runtimeTone)}
            {current.runtimeBadge}
          </span>
          {current.id !== scenario.initialStateId ? (
            <button
              className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-gray-alpha-400 bg-background-100 px-2.5 py-1 font-medium text-label-13 text-gray-900 transition-colors hover:bg-gray-100 hover:text-gray-1000 focus-visible:outline-2 focus-visible:outline-blue-700 focus-visible:outline-offset-2"
              onClick={() => transitionTo(scenario.initialStateId)}
              type="button"
            >
              <IconRefreshCounterClockwise aria-hidden size={12} />
              Restart
            </button>
          ) : null}
        </div>

        <div
          aria-atomic="true"
          aria-live="polite"
          className="flex flex-col gap-1 focus:outline-none"
          ref={statusRegionRef}
          tabIndex={-1}
        >
          <span className="font-medium text-copy-14 text-gray-1000">{current.phaseTitle}</span>
          <p className="m-0 text-copy-13 text-gray-900">{current.explanation}</p>
        </div>

        {current.continuationNote ? (
          <div className="flex items-start gap-2 rounded-lg border border-gray-alpha-400 bg-background-200 px-3 py-2 text-copy-13 text-gray-900">
            <IconShieldCheck aria-hidden className="mt-0.5 shrink-0 text-gray-1000" size={14} />
            <span>{current.continuationNote}</span>
          </div>
        ) : null}

        {current.actions && current.actions.length > 0 ? (
          <div className="flex flex-wrap gap-2">
            {current.actions.map((action) => (
              <button
                className={cn(
                  "cursor-pointer rounded-lg px-3 py-1.5 font-medium text-label-13 transition-colors focus-visible:outline-2 focus-visible:outline-blue-700 focus-visible:outline-offset-2",
                  action.primary
                    ? "bg-gray-1000 text-background-100 hover:opacity-90"
                    : "border border-gray-alpha-500 bg-background-100 text-gray-1000 hover:bg-gray-100",
                )}
                key={action.label}
                onClick={() => transitionTo(action.nextStateId)}
                type="button"
              >
                {action.label}
              </button>
            ))}
          </div>
        ) : null}
      </div>

      {/* Tier 3: Full-width JavaScript program */}
      <div className="border-b border-gray-alpha-400">
        <CodeModeSnippet
          activeLines={activeLines}
          codeLines={scenario.codeLines}
          lineBadges={current.lineBadges}
          linkedLine={linkedLine}
          onHoverLine={setHoveredLine}
          subtitle='workflow({ mode: "execute", tools: true })'
          title="program.js"
        />
      </div>

      {/* Tier 4: Full-width nested trace tree with interactive code linkage */}
      <div className="flex flex-col gap-3 bg-background-200/40 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-mono font-medium text-[11px] leading-4 text-gray-900 uppercase tracking-[0.06em]">
            Nested trace · Agent Runs &amp; eve traces
          </span>
          <span className="font-mono text-[11px] leading-4 text-gray-900">
            Nested under the workflow call · hover or select a span to highlight its line
          </span>
        </div>

        <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
          {current.traceSpans.map((span, index) => {
            const isRoot = index === 0;
            const statusStyle = SPAN_STATUS_STYLES[span.status];
            const isPinned = span.line !== undefined && pinnedLine === span.line;
            const isLinked = span.line !== undefined && linkedLine === span.line;
            return (
              <li
                className={cn(
                  "flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-md border px-3 py-1.5 font-mono text-[12px] leading-5 transition-colors motion-reduce:transition-none",
                  isRoot
                    ? "border-gray-alpha-500 bg-background-200 font-medium text-gray-1000"
                    : isLinked
                      ? "ml-4 border-blue-500 bg-blue-100/60 text-gray-1000 md:ml-6"
                      : "ml-4 border-gray-alpha-400 bg-background-100 text-gray-1000 hover:border-gray-alpha-600 md:ml-6",
                )}
                key={span.id}
                onMouseEnter={span.line ? () => setHoveredLine(span.line!) : undefined}
                onMouseLeave={span.line ? () => setHoveredLine(null) : undefined}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <span className="shrink-0 text-gray-900">{spanKindIcon(span.kind)}</span>
                  <span className="break-all">{span.label}</span>
                  <span className="hidden text-[11px] text-gray-900 md:inline">({span.id})</span>
                  {span.line ? (
                    <button
                      aria-label={`Pin line ${span.line} for ${span.label}`}
                      aria-pressed={isPinned}
                      className={cn(
                        "cursor-pointer rounded px-1.5 py-0.5 text-[10px] leading-4 transition-colors focus-visible:outline-2 focus-visible:outline-blue-700 focus-visible:outline-offset-2 tabular-nums",
                        isPinned
                          ? "bg-blue-700 font-medium text-white"
                          : "bg-background-200 text-gray-900 hover:text-gray-1000",
                      )}
                      onClick={() =>
                        setPinnedLine((prev) => (prev === span.line ? null : span.line!))
                      }
                      type="button"
                    >
                      L{span.line}
                    </button>
                  ) : null}
                </span>
                <span className="flex shrink-0 items-center gap-1.5 text-[11px]">
                  {span.note ? <span className="text-gray-900">{span.note} ·</span> : null}
                  <span
                    aria-hidden="true"
                    className={cn("size-1.5 rounded-full", statusStyle.dot)}
                  />
                  <span className={statusStyle.text}>{span.status}</span>
                </span>
              </li>
            );
          })}
        </ul>

        {current.outputJson ? (
          <div className="mt-1 flex flex-col gap-1.5">
            <div className="flex items-center gap-1.5 font-mono text-[11px] leading-4 text-gray-900 uppercase tracking-[0.06em]">
              <IconLogs aria-hidden size={12} />
              Tool result returned to the model
            </div>
            <pre className="m-0 overflow-x-auto rounded-lg border border-gray-alpha-400 bg-background-100 p-3 font-mono text-[12px] leading-5 text-gray-1000">
              <code className="bg-transparent! p-0! text-gray-1000!">{current.outputJson}</code>
            </pre>
          </div>
        ) : null}
      </div>
    </figure>
  );
}
