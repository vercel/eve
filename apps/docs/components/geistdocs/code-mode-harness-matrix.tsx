"use client";

import { IconCheck, IconChevronDown, IconWorkflow } from "@vercel/geistdocs/assets/icons";
import { cn } from "@vercel/geistdocs/utils";
import { type JSX, useId, useState } from "react";
import {
  codeModeHarnessComparison,
  type HarnessComparisonRow,
  type MatrixCategory,
} from "@/lib/geistdocs/code-mode-diagrams";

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
 * Interactive comparison matrix highlighting what eve code mode offers
 * compared with a standard tool-calling loop and stateless code runners.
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
      className="not-prose my-8 w-full min-w-0 overflow-hidden rounded-xl border border-gray-alpha-400 bg-background-100 text-sm leading-normal"
    >
      {/* Filter pills */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-gray-alpha-400 bg-background-200 px-4 py-3">
        <div aria-label="Filter features" className="flex flex-wrap gap-1.5" role="group">
          {CATEGORIES.map((item) => {
            const active = item.id === category;
            const count = rowsForCategory(item.id).length;
            return (
              <button
                aria-pressed={active}
                className={cn(
                  "inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-2.5 py-1 font-medium text-label-13 transition-colors focus-visible:outline-2 focus-visible:outline-blue-700 focus-visible:outline-offset-2",
                  active
                    ? "bg-gray-1000 text-background-100"
                    : "border border-gray-alpha-400 bg-background-100 text-gray-900 hover:text-gray-1000",
                )}
                key={item.id}
                onClick={() => selectCategory(item.id)}
                type="button"
              >
                <span>{item.label}</span>
                <span
                  className={cn(
                    "font-mono text-[11px] tabular-nums",
                    active ? "opacity-80" : "text-gray-900",
                  )}
                >
                  {count}
                </span>
              </button>
            );
          })}
        </div>
        <span aria-live="polite" className="font-mono text-[11px] leading-4 text-gray-900">
          Select a row for eve&apos;s guarantee ({rows.length})
        </span>
      </div>

      {/* Desktop column header */}
      <div className="hidden grid-cols-[minmax(0,1.05fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.15fr)_20px] gap-3 border-b border-gray-alpha-400 bg-background-200/60 px-4 py-2 font-mono text-[11px] leading-4 font-medium text-gray-900 uppercase tracking-[0.05em] lg:grid">
        <span>Feature</span>
        <span>Standard loop</span>
        <span>Stateless runner</span>
        <span className="flex items-center gap-1.5 text-gray-1000">
          <IconWorkflow aria-hidden className="text-blue-900" size={13} />
          eve code mode
        </span>
        <span aria-hidden />
      </div>

      {/* Rows */}
      <div className="divide-y divide-gray-alpha-400">
        {rows.map((row) => {
          const isOpen = expandedId === row.id;
          const panelId = `${baseId}-${row.id}`;
          return (
            <div className="min-w-0" key={row.id}>
              <button
                aria-controls={panelId}
                aria-expanded={isOpen}
                className={cn(
                  "flex w-full min-w-0 cursor-pointer flex-col gap-2 px-4 py-2.5 text-left transition-colors hover:bg-gray-100/60 focus-visible:outline-2 focus-visible:outline-blue-700 focus-visible:-outline-offset-2 lg:grid lg:grid-cols-[minmax(0,1.05fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.15fr)_20px] lg:items-start lg:gap-3",
                  isOpen ? "bg-gray-100/50" : "",
                )}
                onClick={() => toggleRow(row.id)}
                type="button"
              >
                <div className="flex w-full items-center justify-between gap-2 lg:block">
                  <span className="font-medium text-copy-13 leading-5 text-gray-1000">
                    {row.feature}
                  </span>
                  <IconChevronDown
                    aria-hidden
                    className={cn(
                      "shrink-0 text-gray-900 transition-transform motion-reduce:transition-none lg:hidden",
                      isOpen ? "rotate-180" : "",
                    )}
                    size={15}
                  />
                </div>

                <div className="flex flex-col gap-0.5 text-copy-13 leading-5 text-gray-900">
                  <span className="font-mono text-[11px] leading-4 text-gray-900 uppercase lg:sr-only">
                    Standard loop:{" "}
                  </span>
                  <span>{row.standardLoop}</span>
                </div>

                <div className="flex flex-col gap-0.5 text-copy-13 leading-5 text-gray-900">
                  <span className="font-mono text-[11px] leading-4 text-gray-900 uppercase lg:sr-only">
                    Stateless runner:{" "}
                  </span>
                  <span>{row.statelessRunner}</span>
                </div>

                <div className="flex flex-col gap-0.5 rounded-md text-copy-13 leading-5 text-gray-1000 lg:-my-1 lg:bg-blue-100/25 lg:px-2 lg:py-1">
                  <span className="font-mono text-[11px] leading-4 text-blue-900 uppercase lg:sr-only">
                    eve code mode:{" "}
                  </span>
                  <span className="flex items-start gap-1.5 font-medium">
                    <IconCheck aria-hidden className="mt-0.5 shrink-0 text-green-900" size={14} />
                    <span>{row.eveCodeMode}</span>
                  </span>
                </div>

                <span className="hidden justify-end pt-0.5 text-gray-900 lg:flex">
                  <IconChevronDown
                    aria-hidden
                    className={cn(
                      "transition-transform motion-reduce:transition-none",
                      isOpen ? "rotate-180" : "",
                    )}
                    size={14}
                  />
                </span>
              </button>

              {isOpen ? (
                <div
                  className="border-t border-gray-alpha-400 bg-background-200/80 px-4 py-2.5 text-copy-13 leading-5 text-gray-900"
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
    </figure>
  );
}
