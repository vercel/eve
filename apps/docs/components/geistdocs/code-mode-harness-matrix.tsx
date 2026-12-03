"use client";

import { IconCheck, IconChevronDown, IconWorkflow } from "@vercel/geistdocs/assets/icons";
import { type JSX, useState } from "react";
import {
  codeModeHarnessComparison,
  type HarnessComparisonRow,
  type MatrixCategory,
} from "@/lib/geistdocs/code-mode-diagrams";
import { cn } from "@/lib/utils";

const CATEGORIES: readonly { readonly id: MatrixCategory; readonly label: string }[] = [
  { id: "all", label: "All" },
  { id: "durability", label: "Durability" },
  { id: "composition", label: "Composition" },
  { id: "safety", label: "Safety & traces" },
];

/**
 * Interactive comparison matrix highlighting what eve's durable code mode offers
 * compared with a standard tool-calling loop and stateless code-mode runners.
 */
export function CodeModeHarnessMatrix(): JSX.Element {
  const [category, setCategory] = useState<MatrixCategory>("all");
  const [expandedId, setExpandedId] = useState<string | null>("parallel-approvals");

  const rows: readonly HarnessComparisonRow[] =
    category === "all"
      ? codeModeHarnessComparison
      : codeModeHarnessComparison.filter((row) => row.category === category);

  const toggleRow = (id: string) => {
    setExpandedId((current) => (current === id ? null : id));
  };

  return (
    <figure
      aria-label="Comparison of standard tool loops, stateless code runners, and eve Code Mode"
      className="not-prose my-8 w-full min-w-0 overflow-hidden rounded-xl border border-gray-alpha-400 bg-background-100"
    >
      {/* Filter pills */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-gray-alpha-400 bg-background-200 px-4 py-3">
        <div aria-label="Filter capabilities" className="flex flex-wrap gap-1.5" role="group">
          {CATEGORIES.map((item) => {
            const active = item.id === category;
            return (
              <button
                aria-pressed={active}
                className={cn(
                  "cursor-pointer rounded-lg px-2.5 py-1 font-medium text-label-13 transition-colors focus-visible:outline-2 focus-visible:outline-blue-700 focus-visible:outline-offset-2",
                  active
                    ? "bg-gray-1000 text-background-100"
                    : "border border-gray-alpha-400 bg-background-100 text-gray-900 hover:text-gray-1000",
                )}
                key={item.id}
                onClick={() => setCategory(item.id)}
                type="button"
              >
                {item.label}
              </button>
            );
          })}
        </div>
        <span className="font-mono text-[11px] text-gray-900">
          Click a row for eve&apos;s guarantee
        </span>
      </div>

      {/* Desktop column header */}
      <div className="hidden grid-cols-[minmax(0,1.05fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.15fr)_20px] gap-3 border-b border-gray-alpha-400 bg-background-200/60 px-4 py-2 font-mono text-[11px] font-medium text-gray-900 uppercase tracking-[0.05em] md:grid">
        <span>Capability</span>
        <span>Standard loop</span>
        <span>Stateless runner</span>
        <span className="flex items-center gap-1.5 text-gray-1000">
          <IconWorkflow aria-hidden size={13} />
          eve Code Mode
        </span>
        <span aria-hidden />
      </div>

      {/* Rows */}
      <div className="divide-y divide-gray-alpha-400">
        {rows.map((row) => {
          const isOpen = expandedId === row.id;
          return (
            <div className="min-w-0" key={row.id}>
              <button
                aria-expanded={isOpen}
                className={cn(
                  "flex w-full min-w-0 cursor-pointer flex-col gap-2 px-4 py-2.5 text-left transition-colors hover:bg-gray-100/60 focus-visible:outline-2 focus-visible:outline-blue-700 focus-visible:-outline-offset-2 md:grid md:grid-cols-[minmax(0,1.05fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.15fr)_20px] md:items-start md:gap-3",
                  isOpen ? "bg-gray-100/50" : "",
                )}
                onClick={() => toggleRow(row.id)}
                type="button"
              >
                <div className="flex w-full items-center justify-between gap-2 md:block">
                  <span className="font-medium text-copy-13 text-gray-1000">{row.capability}</span>
                  <IconChevronDown
                    aria-hidden
                    className={cn(
                      "shrink-0 text-gray-700 transition-transform md:hidden",
                      isOpen ? "rotate-180" : "",
                    )}
                    size={15}
                  />
                </div>

                <div className="flex flex-col gap-0.5 text-copy-13 text-gray-900">
                  <span className="font-mono text-[11px] text-gray-700 uppercase md:hidden">
                    Standard loop
                  </span>
                  <span>{row.standardLoop}</span>
                </div>

                <div className="flex flex-col gap-0.5 text-copy-13 text-gray-900">
                  <span className="font-mono text-[11px] text-gray-700 uppercase md:hidden">
                    Stateless runner
                  </span>
                  <span>{row.ephemeralCodeMode}</span>
                </div>

                <div className="flex flex-col gap-0.5 text-copy-13 text-gray-1000">
                  <span className="font-mono text-[11px] text-blue-900 uppercase md:hidden">
                    eve Code Mode
                  </span>
                  <span className="flex items-start gap-1.5 font-medium">
                    <IconCheck aria-hidden className="mt-0.5 shrink-0 text-green-900" size={14} />
                    <span>{row.eveCodeMode}</span>
                  </span>
                </div>

                <span className="hidden justify-end pt-0.5 text-gray-700 md:flex">
                  <IconChevronDown
                    aria-hidden
                    className={cn("transition-transform", isOpen ? "rotate-180" : "")}
                    size={14}
                  />
                </span>
              </button>

              {isOpen ? (
                <div className="border-t border-gray-alpha-400 bg-background-200/80 px-4 py-2.5 text-copy-13 text-gray-900">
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
