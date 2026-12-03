"use client";

import { IconChevronRight } from "@vercel/geistdocs/assets/icons";
import { cn } from "@vercel/geistdocs/utils";
import { type JSX, useId, useState } from "react";
import {
  codeModeHarnessComparison,
  type HarnessComparisonRow,
  type MatrixCategory,
} from "@/lib/geistdocs/code-mode-diagrams";

const FOCUS_RING =
  "focus-visible:outline-2 focus-visible:outline-blue-700 focus-visible:outline-offset-2";

const CATEGORIES: readonly { readonly id: MatrixCategory; readonly label: string }[] = [
  { id: "all", label: "All" },
  { id: "pauses", label: "Pauses & recovery" },
  { id: "composition", label: "Composition" },
  { id: "safety", label: "Safety & traces" },
];

function rowsForCategory(category: MatrixCategory): readonly HarnessComparisonRow[] {
  return category === "all"
    ? codeModeHarnessComparison
    : codeModeHarnessComparison.filter((row) => row.category === category);
}

/**
 * Tufte-inspired monochrome comparison table matching eve.dev/benchmarks:
 * underline filters, hairline rules, bold emphasis on eve code mode, and expandable details.
 */
export function CodeModeHarnessMatrix(): JSX.Element {
  const baseId = useId();
  const [category, setCategory] = useState<MatrixCategory>("all");
  const [expandedId, setExpandedId] = useState<string | null>("parallel-approvals");

  const rows = rowsForCategory(category);

  const selectCategory = (next: MatrixCategory) => {
    const nextRows = rowsForCategory(next);
    setCategory(next);
    if (expandedId !== null && !nextRows.some((row) => row.id === expandedId)) {
      setExpandedId(nextRows[0]?.id ?? null);
    }
  };

  const toggleRow = (id: string) => {
    setExpandedId((current) => (current === id ? null : id));
  };

  return (
    <figure
      aria-label="Comparison of standard tool loops, stateless code runners, and eve code mode"
      className="not-prose my-8 w-full min-w-0 text-sm leading-normal"
    >
      {/* Underline category switcher */}
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-2">
        <div
          aria-label="Filter features"
          className="inline-flex flex-wrap items-center gap-x-4 gap-y-1 text-xs"
          role="group"
        >
          {CATEGORIES.map((item) => {
            const active = item.id === category;
            const count = rowsForCategory(item.id).length;
            return (
              <button
                aria-pressed={active}
                className={cn(
                  "inline-flex cursor-pointer items-baseline gap-1 border-b py-1.5 transition-colors",
                  FOCUS_RING,
                  active
                    ? "border-gray-1000 font-medium text-gray-1000"
                    : "border-transparent text-gray-900 hover:text-gray-1000",
                )}
                key={item.id}
                onClick={() => selectCategory(item.id)}
                type="button"
              >
                <span>{item.label}</span>
                <span className="font-mono text-[11px] text-gray-900 tabular-nums">{count}</span>
              </button>
            );
          })}
        </div>
        <span aria-live="polite" className="font-mono text-[11px] text-gray-900 tabular-nums">
          Select a row for details ({rows.length})
        </span>
      </div>

      {/* Desktop column header (open Tufte table rules) */}
      <div className="hidden grid-cols-[16px_minmax(0,1.05fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.15fr)] gap-3 border-gray-1000/30 border-t border-b border-b-gray-400 py-2 font-medium text-gray-900 text-xs lg:grid">
        <span aria-hidden />
        <span>Feature</span>
        <span>Standard loop</span>
        <span>Stateless runner</span>
        <span className="font-semibold text-gray-1000">eve code mode</span>
      </div>

      {/* Rows */}
      <div className="divide-y divide-gray-200 border-gray-300 border-t border-b border-b-gray-400 lg:border-t-0">
        {rows.map((row) => {
          const isOpen = expandedId === row.id;
          const panelId = `${baseId}-${row.id}`;
          return (
            <div className="min-w-0" key={row.id}>
              <button
                aria-controls={panelId}
                aria-expanded={isOpen}
                className={cn(
                  "flex w-full min-w-0 cursor-pointer flex-col gap-2 py-3 text-left transition-colors hover:bg-gray-100/50 lg:grid lg:grid-cols-[16px_minmax(0,1.05fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.15fr)] lg:items-baseline lg:gap-3 lg:py-2.5",
                  FOCUS_RING,
                )}
                onClick={() => toggleRow(row.id)}
                type="button"
              >
                <span className="hidden pt-0.5 text-gray-900 lg:inline-flex">
                  <IconChevronRight
                    aria-hidden
                    className={cn(
                      "transition-transform motion-reduce:transition-none",
                      isOpen ? "rotate-90" : "",
                    )}
                    size={13}
                  />
                </span>

                <div className="flex w-full items-center gap-2 lg:block">
                  <IconChevronRight
                    aria-hidden
                    className={cn(
                      "shrink-0 text-gray-900 transition-transform motion-reduce:transition-none lg:hidden",
                      isOpen ? "rotate-90" : "",
                    )}
                    size={13}
                  />
                  <span className="font-medium text-gray-1000 text-xs leading-5">
                    {row.feature}
                  </span>
                </div>

                <div className="flex flex-col gap-0.5 pl-5 text-gray-900 text-xs leading-5 lg:pl-0">
                  <span className="font-mono text-[11px] text-gray-900 lg:sr-only">
                    Standard loop:{" "}
                  </span>
                  <span>{row.standardLoop}</span>
                </div>

                <div className="flex flex-col gap-0.5 pl-5 text-gray-900 text-xs leading-5 lg:pl-0">
                  <span className="font-mono text-[11px] text-gray-900 lg:sr-only">
                    Stateless runner:{" "}
                  </span>
                  <span>{row.statelessRunner}</span>
                </div>

                <div className="flex flex-col gap-0.5 pl-5 font-semibold text-gray-1000 text-xs leading-5 lg:pl-0">
                  <span className="font-mono font-normal text-[11px] text-gray-900 lg:sr-only">
                    eve code mode:{" "}
                  </span>
                  <span>{row.eveCodeMode}</span>
                </div>
              </button>

              {isOpen ? (
                <div
                  className="border-gray-200/80 border-t bg-gray-100/40 px-3 py-2.5 pl-5 text-gray-900 text-xs leading-5 lg:pl-7"
                  id={panelId}
                >
                  <span className="font-medium text-gray-1000">How eve guarantees this: </span>
                  {row.eveDetail}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>

      <figcaption className="mt-2.5 text-gray-900 text-xs leading-5">
        Bold entries mark behaviors enforced directly by eve&apos;s turn runtime.
      </figcaption>
    </figure>
  );
}
