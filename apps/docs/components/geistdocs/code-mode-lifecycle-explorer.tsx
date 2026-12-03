"use client";

import { IconRefreshCounterClockwise } from "@vercel/geistdocs/assets/icons";
import { cn } from "@vercel/geistdocs/utils";
import { type JSX, useRef, useState } from "react";
import {
  codeModeLifecycleScenarios,
  type LifecycleScenario,
  type LifecycleStateNode,
  type TraceSpanStatus,
} from "@/lib/geistdocs/code-mode-diagrams";
import { CodeModeSnippet } from "./code-mode-syntax";

const FOCUS_RING =
  "focus-visible:outline-2 focus-visible:outline-blue-700 focus-visible:outline-offset-2";

const RUNTIME_MARKERS: Record<LifecycleStateNode["runtimeTone"], string> = {
  neutral: "●",
  parked: "○",
  success: "✓",
  warning: "×",
  error: "!",
};

const SPAN_STATUS_MARKERS: Record<TraceSpanStatus, { glyph: string; emphasized: boolean }> = {
  pending: { glyph: "○", emphasized: false },
  running: { glyph: "●", emphasized: true },
  parked: { glyph: "○", emphasized: false },
  completed: { glyph: "✓", emphasized: true },
  replayed: { glyph: "↺", emphasized: true },
  abandoned: { glyph: "!", emphasized: true },
  rejected: { glyph: "×", emphasized: false },
  interrupted: { glyph: "×", emphasized: false },
};

/**
 * Tufte-inspired monochrome runtime walkthrough of eve code mode pauses,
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
      className="not-prose my-8 w-full min-w-0 text-sm leading-normal"
    >
      {/* Top bar: underline scenario switcher + restart */}
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-gray-300 border-b pb-2">
        <div
          aria-label="Runtime scenarios"
          className="inline-flex flex-wrap items-center gap-x-4 gap-y-1 text-xs"
          role="group"
        >
          {codeModeLifecycleScenarios.map((item, index) => {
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

        {current.id !== scenario.initialStateId ? (
          <button
            className={cn(
              "inline-flex h-7 cursor-pointer items-center gap-1 rounded-md border border-gray-300 bg-background-100 px-2.5 font-mono text-xs text-gray-900 transition-colors hover:border-gray-500 hover:text-gray-1000",
              FOCUS_RING,
            )}
            onClick={() => transitionTo(scenario.initialStateId)}
            type="button"
          >
            <IconRefreshCounterClockwise aria-hidden size={11} />
            Restart
          </button>
        ) : null}
      </div>

      {/* Interactive runtime state & decision controls */}
      <div className="flex flex-col gap-2.5 py-3.5">
        <div
          aria-atomic="true"
          aria-live="polite"
          className="flex flex-col gap-1 focus:outline-none"
          ref={statusRegionRef}
          tabIndex={-1}
        >
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
            <span className="font-semibold text-gray-1000 text-sm">{current.phaseTitle}</span>
            <span className="font-mono text-xs text-gray-1000">
              <span aria-hidden="true" className="mr-1.5">
                {RUNTIME_MARKERS[current.runtimeTone]}
              </span>
              {current.runtimeBadge}
            </span>
          </div>
          <p className="m-0 text-gray-900 text-xs leading-5">{current.explanation}</p>
        </div>

        {current.continuationNote ? (
          <p className="m-0 border-gray-400 border-l-2 pl-2.5 font-mono text-[11px] leading-4 text-gray-900">
            {current.continuationNote}
          </p>
        ) : null}

        {current.actions && current.actions.length > 0 ? (
          <div className="flex flex-wrap gap-2 pt-0.5">
            {current.actions.map((action) => (
              <button
                className={cn(
                  "cursor-pointer rounded-md px-3 py-1.5 font-medium text-xs transition-colors",
                  FOCUS_RING,
                  action.primary
                    ? "bg-gray-1000 text-background-100 hover:opacity-90"
                    : "border border-gray-400 bg-background-100 text-gray-1000 hover:bg-gray-100/60",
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

      {/* Full-width program specimen */}
      <CodeModeSnippet
        activeLines={activeLines}
        codeLines={scenario.codeLines}
        lineBadges={current.lineBadges}
        linkedLine={linkedLine}
        onHoverLine={setHoveredLine}
        subtitle='workflow({ mode: "execute", tools: true })'
        title="program.js"
      />

      {/* Full-width Tufte nested trace table */}
      <div className="pt-3.5">
        <div className="flex flex-wrap items-baseline justify-between gap-2 border-gray-400 border-b pb-1.5 font-mono text-[11px] leading-4 text-gray-900">
          <span className="font-medium text-gray-1000 uppercase tracking-wider">
            Nested trace · Agent Runs &amp; eve traces
          </span>
          <span>Hover or pin a span to inspect its line</span>
        </div>

        <ul className="m-0 list-none divide-y divide-gray-200 border-gray-400 border-b p-0">
          {current.traceSpans.map((span, index) => {
            const isRoot = index === 0;
            const statusMarker = SPAN_STATUS_MARKERS[span.status];
            const isPinned = span.line !== undefined && pinnedLine === span.line;
            const isLinked = span.line !== undefined && linkedLine === span.line;
            return (
              <li
                className={cn(
                  "flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-1 py-2 font-mono text-xs transition-colors motion-reduce:transition-none",
                  isRoot
                    ? "px-1 font-semibold text-gray-1000"
                    : isLinked
                      ? "bg-gray-100/80 pr-1 pl-4 text-gray-1000 md:pl-6"
                      : "pr-1 pl-4 text-gray-1000 hover:bg-gray-100/40 md:pl-6",
                )}
                key={span.id}
                onMouseEnter={span.line ? () => setHoveredLine(span.line!) : undefined}
                onMouseLeave={span.line ? () => setHoveredLine(null) : undefined}
              >
                <span className="flex min-w-0 items-baseline gap-2">
                  {!isRoot ? (
                    <span aria-hidden="true" className="select-none text-gray-500">
                      └
                    </span>
                  ) : null}
                  <span className="break-all">{span.label}</span>
                  <span className="hidden text-[11px] font-normal text-gray-900 md:inline">
                    {span.id}
                  </span>
                  {span.line ? (
                    <button
                      aria-label={`Pin line ${span.line} for ${span.label}`}
                      aria-pressed={isPinned}
                      className={cn(
                        "cursor-pointer rounded-xs border px-1 py-0 text-[10px] leading-4 transition-colors tabular-nums",
                        FOCUS_RING,
                        isPinned
                          ? "border-gray-1000 bg-gray-1000 font-medium text-background-100"
                          : "border-gray-300 bg-background-100 text-gray-900 hover:border-gray-500 hover:text-gray-1000",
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
                <span className="flex shrink-0 items-baseline gap-1.5 text-[11px]">
                  {span.note ? (
                    <span className="font-normal text-gray-900">{span.note} ·</span>
                  ) : null}
                  <span
                    className={
                      statusMarker.emphasized ? "font-semibold text-gray-1000" : "text-gray-900"
                    }
                  >
                    <span aria-hidden="true" className="mr-1">
                      {statusMarker.glyph}
                    </span>
                    {span.status}
                  </span>
                </span>
              </li>
            );
          })}
        </ul>

        {current.outputJson ? (
          <div className="pt-3">
            <div className="pb-1 font-mono text-[11px] leading-4 font-medium text-gray-900 uppercase tracking-wider">
              Tool result returned to the model
            </div>
            <pre className="m-0 overflow-x-auto border-gray-300 border-y bg-gray-100/30 px-2 py-2.5 font-mono text-[12px] leading-5 text-gray-1000">
              <code className="bg-transparent! p-0! text-gray-1000!">{current.outputJson}</code>
            </pre>
          </div>
        ) : null}
      </div>

      <figcaption className="mt-2.5 text-gray-900 text-xs leading-5">
        {scenario.shortGoal}
      </figcaption>
    </figure>
  );
}
