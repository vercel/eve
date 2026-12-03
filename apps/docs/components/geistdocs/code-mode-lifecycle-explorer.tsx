"use client";

import {
  IconAgents,
  IconCheck,
  IconClock,
  IconCode,
  IconLinked,
  IconLogs,
  IconMagnifyingGlass,
  IconRefreshCounterClockwise,
  IconShieldCheck,
  IconWarning,
  IconWorkflow,
  IconWrench,
} from "@vercel/geistdocs/assets/icons";
import { type JSX, useState } from "react";
import {
  codeModeLifecycleScenarios,
  type LifecycleScenario,
  type LifecycleStateNode,
  type LifecycleTraceSpan,
  type TraceSpanStatus,
} from "@/lib/geistdocs/code-mode-diagrams";
import { cn } from "@/lib/utils";
import { HighlightJsLine } from "./code-mode-syntax";

const RUNTIME_BADGE_STYLES: Record<LifecycleStateNode["runtimeTone"], string> = {
  neutral: "border-gray-alpha-500 bg-gray-100 text-gray-1000",
  parked: "border-blue-400 bg-blue-100 text-blue-900",
  success: "border-green-400 bg-green-100 text-green-900",
  warning: "border-amber-400 bg-amber-100 text-amber-900",
  error: "border-red-400 bg-red-100 text-red-900",
};

const LINE_BADGE_STYLES: Record<
  "completed" | "parked" | "replayed" | "abandoned" | "rejected" | "steered",
  string
> = {
  completed: "bg-green-100 text-green-900",
  parked: "bg-blue-100 text-blue-900",
  replayed: "bg-blue-100 text-blue-900",
  abandoned: "bg-red-100 text-red-900",
  rejected: "bg-amber-100 text-amber-900",
  steered: "bg-amber-100 text-amber-900",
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
    case "search":
      return <IconMagnifyingGlass aria-hidden size={13} />;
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
 * Interactive full-width runtime walkthrough of eve's durable code-mode behavior:
 * batched Promise.all approvals, mid-program OAuth sign-ins, crash replay, and steering.
 */
export function CodeModeLifecycleExplorer(): JSX.Element {
  const [scenarioIndex, setScenarioIndex] = useState(0);
  const scenario: LifecycleScenario = codeModeLifecycleScenarios[scenarioIndex]!;
  const [stateId, setStateId] = useState(scenario.initialStateId);

  const current: LifecycleStateNode =
    scenario.states[stateId] ?? scenario.states[scenario.initialStateId]!;
  const activeLines = new Set(current.activeLines);

  const selectScenario = (index: number) => {
    const next = codeModeLifecycleScenarios[index]!;
    setScenarioIndex(index);
    setStateId(next.initialStateId);
  };

  return (
    <figure
      aria-label="Interactive walkthrough of eve Code Mode durable pauses, crash replay, and steering"
      className="not-prose my-8 w-full min-w-0 overflow-hidden rounded-xl border border-gray-alpha-400 bg-background-100"
    >
      {/* Tier 1: Scenario selector */}
      <div className="flex flex-col gap-2.5 border-b border-gray-alpha-400 bg-background-200 p-4">
        <div
          aria-label="Durable runtime scenarios"
          className="flex flex-wrap gap-1.5"
          role="tablist"
        >
          {codeModeLifecycleScenarios.map((item, index) => {
            const selected = index === scenarioIndex;
            return (
              <button
                aria-selected={selected}
                className={cn(
                  "cursor-pointer rounded-lg px-2.5 py-1 font-medium text-label-13 transition-colors focus-visible:outline-2 focus-visible:outline-blue-700 focus-visible:outline-offset-2",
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
        <p className="m-0 text-copy-13 text-gray-900">{scenario.shortGoal}</p>
      </div>

      {/* Tier 2: Action-first interactive runtime controller */}
      <div className="flex flex-col gap-3 border-b border-gray-alpha-400 bg-background-100 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span
            className={cn(
              "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-mono text-[11px] font-medium",
              RUNTIME_BADGE_STYLES[current.runtimeTone],
            )}
          >
            {runtimeToneIcon(current.runtimeTone)}
            {current.runtimeBadge}
          </span>
          {stateId !== scenario.initialStateId ? (
            <button
              className="inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 font-mono text-[11px] text-gray-900 hover:bg-gray-100 hover:text-gray-1000 focus-visible:outline-2 focus-visible:outline-blue-700 focus-visible:outline-offset-2"
              onClick={() => setStateId(scenario.initialStateId)}
              type="button"
            >
              <IconRefreshCounterClockwise aria-hidden size={12} />
              Restart
            </button>
          ) : null}
        </div>

        <div className="flex flex-col gap-1">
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
                onClick={() => setStateId(action.nextStateId)}
                type="button"
              >
                {action.label}
              </button>
            ))}
          </div>
        ) : null}
      </div>

      {/* Tier 3: Full-width JavaScript program with visible status pills */}
      <div className="border-b border-gray-alpha-400 bg-background-100">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-gray-alpha-400 bg-background-200/70 px-4 py-1.5 font-mono text-[11px] text-gray-900">
          <span>program.js</span>
          <span>workflow(&#123; mode: &quot;execute&quot;, tools: true &#125;)</span>
        </div>
        <div className="overflow-x-auto py-2.5">
          <div className="font-mono text-[12px] leading-6">
            {scenario.codeLines.map((line, index) => {
              const lineNumber = index + 1;
              const isActive = activeLines.has(lineNumber);
              const badge = current.lineBadges?.[lineNumber];
              return (
                <div
                  className={cn(
                    "flex min-w-max items-center justify-between gap-4 px-4 transition-colors",
                    isActive ? "bg-blue-100/70 shadow-[inset_2px_0_0_0_var(--ds-blue-800)]" : "",
                  )}
                  key={lineNumber}
                >
                  <div className="flex items-baseline">
                    <span className="w-6 shrink-0 select-none pr-3 text-right text-gray-700 tabular-nums">
                      {lineNumber}
                    </span>
                    <span className="whitespace-pre">
                      <HighlightJsLine line={line} />
                    </span>
                  </div>
                  {badge ? (
                    <span
                      className={cn(
                        "shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] leading-4",
                        LINE_BADGE_STYLES[badge.tone],
                      )}
                    >
                      {badge.label}
                    </span>
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* Tier 4: Full-width nested trace tree + returned JSON */}
      <div className="flex flex-col gap-3 bg-background-200/40 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-mono font-medium text-[11px] text-gray-900 uppercase tracking-[0.06em]">
            Nested trace · Agent Runs &amp; eve traces
          </span>
          <span className="font-mono text-[11px] text-gray-800">Parented via ownerCallId</span>
        </div>

        <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
          {current.traceSpans.map((span, index) => {
            const isRoot = index === 0;
            const statusStyle = SPAN_STATUS_STYLES[span.status];
            return (
              <li
                className={cn(
                  "flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-md border px-3 py-1.5 font-mono text-[12px]",
                  isRoot
                    ? "border-gray-alpha-500 bg-background-200 font-medium text-gray-1000"
                    : "ml-4 border-gray-alpha-400 bg-background-100 text-gray-1000 sm:ml-6",
                )}
                key={span.id}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <span className="shrink-0 text-gray-900">{spanKindIcon(span.kind)}</span>
                  <span className="break-all">{span.label}</span>
                  <span className="hidden text-[11px] text-gray-800 sm:inline">({span.id})</span>
                </span>
                <span className="flex shrink-0 items-center gap-1.5 text-[11px]">
                  {span.note ? <span className="text-gray-900">{span.note} ·</span> : null}
                  <span className={cn("size-1.5 rounded-full", statusStyle.dot)} />
                  <span className={statusStyle.text}>{span.status}</span>
                </span>
              </li>
            );
          })}
        </ul>

        {current.outputJson ? (
          <div className="mt-1 flex flex-col gap-1.5">
            <div className="flex items-center gap-1.5 font-mono text-[11px] text-gray-900 uppercase tracking-[0.06em]">
              <IconLogs aria-hidden size={12} />
              Tool result returned to the model
            </div>
            <div className="overflow-x-auto rounded-lg border border-gray-alpha-400 bg-background-100 p-3 font-mono text-[12px] leading-5 whitespace-pre text-gray-1000">
              {current.outputJson}
            </div>
          </div>
        ) : null}
      </div>
    </figure>
  );
}
