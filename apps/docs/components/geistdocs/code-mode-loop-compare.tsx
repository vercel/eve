"use client";

import {
  IconChevronRight,
  IconMessage,
  IconWorkflow,
  IconWrench,
} from "@vercel/geistdocs/assets/icons";
import { cn } from "@vercel/geistdocs/utils";
import { type JSX, useState } from "react";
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

function splitStepLabel(label: string): { prefix: string | null; title: string } {
  const separator = " · ";
  const index = label.indexOf(separator);
  if (index === -1) return { prefix: null, title: label };
  return {
    prefix: label.slice(0, index),
    title: label.slice(index + separator.length),
  };
}

function StepRow({
  step,
  isLast,
  accent,
}: {
  step: LoopTimelineStep;
  isLast: boolean;
  accent: "standard" | "codemode";
}): JSX.Element {
  const { prefix, title } = splitStepLabel(step.label);
  const isModelCall = prefix?.startsWith("Model call ") ?? false;

  return (
    <li className="relative flex gap-3 pb-4 last:pb-0">
      {!isLast ? (
        <span
          aria-hidden="true"
          className="absolute top-3.5 bottom-0 left-[4.5px] w-px bg-gray-alpha-400"
        />
      ) : null}
      <span
        aria-hidden="true"
        className={cn(
          "relative mt-1.5 size-2.5 shrink-0 rounded-full border",
          isModelCall
            ? accent === "codemode"
              ? "border-gray-1000 bg-gray-1000"
              : "border-gray-700 bg-gray-700"
            : "border-gray-alpha-600 bg-background-100",
        )}
      />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex items-baseline justify-between gap-2 text-xs leading-4">
          <span className={cn(isModelCall ? "font-medium text-gray-1000" : "text-gray-900")}>
            {prefix ?? step.shortLabel}
          </span>
          {step.contextDeltaKb ? (
            <span
              className={cn(
                "shrink-0 tabular-nums",
                accent === "codemode" ? "font-medium text-gray-1000" : "text-gray-900",
              )}
            >
              +{formatKb(step.contextDeltaKb)} to model
            </span>
          ) : step.memoryNote ? (
            <span className="shrink-0 text-gray-900">Kept in VM</span>
          ) : null}
        </div>
        <span className="font-medium text-gray-1000 text-xs leading-5">{title}</span>
        <p className="m-0 text-gray-900 text-xs leading-5">{step.detail}</p>
      </div>
    </li>
  );
}

/**
 * Side-by-side comparison of a standard multi-turn tool loop against
 * eve code mode (`workflow({ mode: "execute", tools: true })`).
 */
export function CodeModeLoopCompare(): JSX.Element {
  const [scenarioIndex, setScenarioIndex] = useState(0);
  const scenario: LoopScenario = codeModeLoopScenarios[scenarioIndex] ?? codeModeLoopScenarios[0];
  const maxKb = scenario.standard.contextPayloadKb;
  const cmPct = Math.max(2, Math.min(100, (scenario.codeMode.contextPayloadKb / maxKb) * 100));

  return (
    <figure
      aria-label="Side-by-side comparison of a standard tool loop and eve code mode"
      className="not-prose my-8 w-full min-w-0 overflow-hidden rounded-xl border border-gray-alpha-400 bg-background-100 text-sm leading-normal"
    >
      {/* Top scenario tab bar */}
      <div
        aria-label="Workflow scenario"
        className="flex flex-wrap gap-x-5 border-gray-alpha-400 border-b bg-background-200 px-4"
        role="group"
      >
        {codeModeLoopScenarios.map((item, index) => {
          const selected = index === scenarioIndex;
          return (
            <button
              aria-pressed={selected}
              className={cn(
                "relative cursor-pointer py-2.5 text-xs transition-colors sm:text-sm",
                FOCUS_RING,
                selected
                  ? "font-medium text-gray-1000 after:absolute after:inset-x-0 after:bottom-0 after:h-0.5 after:bg-gray-1000"
                  : "text-gray-900 hover:text-gray-1000",
              )}
              key={item.id}
              onClick={() => setScenarioIndex(index)}
              type="button"
            >
              {item.label}
            </button>
          );
        })}
      </div>

      {/* Prominent user prompt band */}
      <div className="flex flex-col gap-1.5 border-gray-alpha-400 border-b bg-background-100 px-4 py-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
          <span className="inline-flex items-center gap-1.5 font-medium text-gray-900">
            <IconMessage aria-hidden size={13} />
            User prompt
          </span>
          <span className="font-medium text-gray-1000 tabular-nums">{scenario.deltaBadge}</span>
        </div>
        <p className="m-0 text-gray-1000 text-sm leading-6 sm:text-[15px]">{scenario.prompt}</p>
      </div>

      {/* Side-by-side execution flows */}
      <div className="grid grid-cols-1 divide-y divide-gray-alpha-400 md:grid-cols-2 md:divide-x md:divide-y-0">
        {/* Left: Standard tool loop */}
        <section className="flex min-w-0 flex-col gap-4 p-4">
          <div className="flex flex-col gap-2 border-gray-alpha-400 border-b pb-3.5">
            <div className="flex items-baseline justify-between gap-2 text-xs">
              <span className="flex items-center gap-1.5 font-medium text-gray-1000">
                <IconWrench aria-hidden className="text-gray-900" size={14} />
                Standard tool loop
              </span>
              <span className="text-gray-900 tabular-nums">
                {scenario.standard.roundTrips} model calls
              </span>
            </div>
            <div className="flex flex-col gap-1.5">
              <div className="flex items-baseline justify-between gap-2 text-gray-900 text-xs tabular-nums">
                <span>Context sent to model</span>
                <span className="font-medium text-gray-1000">{formatKb(maxKb)}</span>
              </div>
              <div aria-hidden="true" className="h-1.5 w-full bg-gray-200">
                <div className="h-full w-full bg-gray-500" />
              </div>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-1 text-gray-900 text-xs">
              <span>{scenario.standard.upfrontSchemas}</span>
              <span>{scenario.standard.approvalsOrWaits}</span>
            </div>
          </div>

          <ol className="m-0 flex list-none flex-col p-0">
            {scenario.standard.steps.map((step, index) => (
              <StepRow
                accent="standard"
                isLast={index === scenario.standard.steps.length - 1}
                key={step.id}
                step={step}
              />
            ))}
          </ol>
        </section>

        {/* Right: eve code mode */}
        <section className="flex min-w-0 flex-col gap-4 bg-background-200/25 p-4">
          <div className="flex flex-col gap-2 border-gray-alpha-400 border-b pb-3.5">
            <div className="flex items-baseline justify-between gap-2 text-xs">
              <span className="flex items-center gap-1.5 font-medium text-gray-1000">
                <IconWorkflow aria-hidden className="text-gray-1000" size={14} />
                eve code mode
              </span>
              <span className="font-medium text-gray-1000 tabular-nums">
                {scenario.codeMode.roundTrips} model calls
              </span>
            </div>
            <div className="flex flex-col gap-1.5">
              <div className="flex items-baseline justify-between gap-2 text-gray-900 text-xs tabular-nums">
                <span>Context sent to model</span>
                <span className="font-medium text-gray-1000">
                  {formatKb(scenario.codeMode.contextPayloadKb)}
                </span>
              </div>
              <div aria-hidden="true" className="h-1.5 w-full bg-gray-200">
                <div className="h-full bg-gray-1000" style={{ width: `${cmPct}%` }} />
              </div>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-1 text-gray-900 text-xs tabular-nums">
              <span>{scenario.codeMode.upfrontSchemas}</span>
              <span className="text-gray-1000">
                {formatKb(scenario.codeMode.keptInMemoryKb)} kept in VM
              </span>
            </div>
          </div>

          <ol className="m-0 flex list-none flex-col p-0">
            {scenario.codeMode.steps.map((step, index) => (
              <StepRow
                accent="codemode"
                isLast={index === scenario.codeMode.steps.length - 1}
                key={step.id}
                step={step}
              />
            ))}
          </ol>
        </section>
      </div>

      {/* Collapsible generated program specimen */}
      <details
        className="group border-gray-alpha-400 border-t bg-background-100"
        key={scenario.id}
        open
      >
        <summary
          className={cn(
            "flex cursor-pointer list-none items-center justify-between gap-2 bg-background-200/50 px-4 py-2.5 text-xs transition-colors hover:bg-background-200 [&::-webkit-details-marker]:hidden",
            FOCUS_RING,
          )}
        >
          <span className="flex items-center gap-1.5 font-medium text-gray-1000">
            <IconChevronRight
              aria-hidden
              className="text-gray-900 transition-transform group-open:rotate-90 motion-reduce:transition-none"
              size={13}
            />
            <span>Generated program</span>
          </span>
          <span className="text-gray-900 tabular-nums">
            <code className="bg-transparent! p-0! font-mono text-[11px] text-gray-900">
              workflow({"{ js }"})
            </code>{" "}
            · {scenario.codeLines.length} lines
          </span>
        </summary>
        <div className="border-gray-alpha-400 border-t">
          <CodeModeSnippet codeLines={scenario.codeLines} />
        </div>
      </details>
    </figure>
  );
}
