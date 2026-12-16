"use client";

import { cn } from "@vercel/geistdocs/utils";
import { type JSX, useState } from "react";
import { codeModeLifecycleScenarios } from "@/lib/geistdocs/code-mode-diagrams";
import { CodeModeSnippet, type SnippetAnnotation } from "./code-mode-syntax";

const FOCUS_RING =
  "focus-visible:outline-2 focus-visible:outline-blue-700 focus-visible:outline-offset-2";

function Mono({ children }: { children: string }): JSX.Element {
  return (
    <code className="bg-transparent! p-0! font-mono text-[11px] text-gray-1000">{children}</code>
  );
}

const ANNOTATIONS: Record<string, Readonly<Record<number, SnippetAnnotation>>> = {
  "batched-approval": {
    1: {
      label: "Runs inline",
      detail: (
        <>
          Finishes before the <Mono>Promise.all</Mono> batch starts.
        </>
      ),
      kind: "inline",
    },
    6: {
      label: "Runs first",
      detail: "Un-gated subagent completes before opening approval prompts.",
      kind: "inline",
    },
    7: {
      label: "Parks, no compute held",
      detail: (
        <>
          <Mono>gated_deploy</Mono> and <Mono>rotate_webhook_secret</Mono> pause in one batched
          approval prompt; VM state is saved up to 365 days.
        </>
      ),
      kind: "parked",
    },
    8: {
      label: "Resumes here",
      detail: (
        <>
          Restores the VM without re-running lines 1 or 6. Denying one tool rejects only its promise
          so <Mono>.catch()</Mono> handles it.
        </>
      ),
      kind: "inline",
    },
  },
  "oauth-signin": {
    1: {
      label: "Runs inline",
      detail: (
        <>
          <Mono>repo</Mono> is stored in JavaScript memory.
        </>
      ),
      kind: "inline",
    },
    2: {
      label: "Parks, no compute held",
      detail: (
        <>
          Prompts for Linear OAuth, saves <Mono>repo</Mono> with the VM state, then retries line 2
          once signed in (tokens stay in the app runtime).
        </>
      ),
      kind: "parked",
    },
    4: {
      label: "Resumes here",
      detail: (
        <>
          Filters issues in memory with <Mono>repo</Mono> intact and returns only urgent titles.
        </>
      ),
      kind: "inline",
    },
  },
  "crash-replay": {
    1: {
      label: "Replayed",
      detail: "Output was recorded before the crash and is not called again on recovery.",
      kind: "replayed",
    },
    4: {
      label: "Crashed in flight",
      detail: (
        <>
          Throws <Mono>ToolError</Mono> on recovery instead of retrying, so the reminder is not sent
          twice.
        </>
      ),
      kind: "crashed",
    },
    9: {
      label: "Finishes once",
      detail: (
        <>
          <Mono>catch</Mono> records the error, <Mono>audit__record</Mono> runs once, and the turn
          finishes with 0 extra model calls.
        </>
      ),
      kind: "inline",
    },
  },
  steering: {
    1: {
      label: "Runs inline",
      detail: "Recorded as completed before the deploy gate.",
      kind: "inline",
    },
    5: {
      label: "Parked, then steered",
      detail:
        'Waiting on approval when the user sends "Hold off until tomorrow." eve cancels the prompt and stops the program early.',
      kind: "steered",
    },
    6: {
      label: "Skipped",
      detail: (
        <>
          Control returns to the model with the new message and{" "}
          <Mono>calls: &#123; completed: 1, rejected: 1 &#125;</Mono>.
        </>
      ),
      kind: "skipped",
    },
  },
};

/**
 * Annotated code diagram showing where eve code mode parks, replays, and stops
 * across batched approvals, mid-program OAuth sign-ins, worker crashes, and user steering.
 */
export function CodeModeLifecycleExplorer(): JSX.Element {
  const [scenarioIndex, setScenarioIndex] = useState(0);
  const scenario = codeModeLifecycleScenarios[scenarioIndex] ?? codeModeLifecycleScenarios[0];
  const annotations = ANNOTATIONS[scenario.id] ?? ANNOTATIONS["batched-approval"];

  return (
    <figure
      aria-label="How eve code mode handles pauses, OAuth sign-ins, crash replay, and user steering"
      className="not-prose my-8 w-full min-w-0 overflow-hidden rounded-xl border border-gray-alpha-400 bg-background-100 text-sm leading-normal"
    >
      {/* Top scenario tab bar (matching CodeModeLoopCompare) */}
      <div
        aria-label="Runtime scenarios"
        className="flex flex-wrap gap-x-5 border-gray-alpha-400 border-b bg-background-200 px-4"
        role="group"
      >
        {codeModeLifecycleScenarios.map((item, index) => {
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

      {/* Inline-annotated program */}
      <CodeModeSnippet
        annotations={annotations}
        codeLines={scenario.codeLines}
        subtitle='workflow({ mode: "execute", tools: true })'
        title="program.js"
      />
    </figure>
  );
}
