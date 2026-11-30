"use client";

import { ArrowDownIcon, ArrowUpDownIcon, ArrowUpIcon, ChevronRightIcon } from "lucide-react";
import { Fragment, useId, useMemo, useState } from "react";

import type { BenchmarkRow } from "@/lib/evals/results";

type SortKey =
  | "modelDisplayName"
  | "harness"
  | "averageDurationMs"
  | "averageEstimatedListCostUsd"
  | "baselineSuccessRate"
  | "guidedSuccessRate";

type SortDirection = "ascending" | "descending";

interface SortState {
  key: SortKey;
  direction: SortDirection;
}

const FOCUS_RING =
  "focus-visible:outline-2 focus-visible:outline-blue-700 focus-visible:outline-offset-2";

function bestOf(
  values: ReadonlyArray<number | null | undefined>,
  mode: "min" | "max",
): number | null {
  const valid = values.filter((v): v is number => v != null && Number.isFinite(v));
  if (valid.length === 0) return null;
  return mode === "min" ? Math.min(...valid) : Math.max(...valid);
}

export const ResultsTable = ({
  rows,
  showMeasurementDate = false,
}: {
  rows: BenchmarkRow[];
  showMeasurementDate?: boolean;
}) => {
  const sortSelectId = useId();
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [sort, setSort] = useState<SortState>({
    key: "guidedSuccessRate",
    direction: "descending",
  });
  const sortedRows = useMemo(
    () => [...rows].sort((left, right) => compareRows(left, right, sort)),
    [rows, sort],
  );

  const bestDuration = bestOf(
    sortedRows.map((row) => row.averageDurationMs),
    "min",
  );
  const bestCost = bestOf(
    sortedRows.map((row) => row.averageEstimatedListCostUsd),
    "min",
  );
  const bestBaseline = bestOf(
    sortedRows.map((row) => row.baselineSuccessRate),
    "max",
  );
  const bestGuided = bestOf(
    sortedRows.map((row) => row.guidedSuccessRate),
    "max",
  );

  const toggleExpanded = (groupId: string) => {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      return next;
    });
  };

  const toggleSort = (key: SortKey) => {
    setSort((current) =>
      current.key === key
        ? {
            key,
            direction: current.direction === "ascending" ? "descending" : "ascending",
          }
        : {
            key,
            direction:
              key === "baselineSuccessRate" || key === "guidedSuccessRate"
                ? "descending"
                : "ascending",
          },
    );
  };

  const selectSortKey = (key: SortKey) => {
    setSort({
      key,
      direction:
        key === "baselineSuccessRate" || key === "guidedSuccessRate" ? "descending" : "ascending",
    });
  };

  const sortOptions: ReadonlyArray<{ key: SortKey; label: string }> = [
    { key: "guidedSuccessRate", label: "With AGENTS.md" },
    { key: "baselineSuccessRate", label: "Baseline" },
    { key: "averageDurationMs", label: "Duration" },
    { key: "averageEstimatedListCostUsd", label: "Cost" },
    { key: "modelDisplayName", label: "Model" },
    { key: "harness", label: "Harness" },
  ];

  return (
    <>
      <div className="md:hidden">
        <div className="mb-3 flex items-center justify-between gap-2 text-xs">
          <label className="flex items-center gap-2 text-gray-900" htmlFor={sortSelectId}>
            <span>Sort by</span>
            <select
              className={`h-8 rounded-md border border-gray-300 bg-background-100 px-2 font-medium text-gray-1000 text-xs ${FOCUS_RING}`}
              id={sortSelectId}
              onChange={(event) => selectSortKey(event.target.value as SortKey)}
              value={sort.key}
            >
              {sortOptions.map((option) => (
                <option key={option.key} value={option.key}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
          <button
            aria-label={`Sort ${sort.direction === "ascending" ? "descending" : "ascending"}`}
            className={`inline-flex h-8 items-center gap-1 rounded-md border border-gray-300 bg-background-100 px-2.5 font-medium text-gray-1000 text-xs ${FOCUS_RING}`}
            onClick={() => toggleSort(sort.key)}
            type="button"
          >
            {sort.direction === "ascending" ? (
              <>
                <ArrowUpIcon aria-hidden="true" className="size-3" />
                <span>Asc</span>
              </>
            ) : (
              <>
                <ArrowDownIcon aria-hidden="true" className="size-3" />
                <span>Desc</span>
              </>
            )}
          </button>
        </div>

        <div className="divide-y divide-gray-200 border-gray-300 border-y">
          {sortedRows.map((row) => {
            const isExpanded = expanded.has(row.groupId);
            return (
              <div key={row.groupId}>
                <button
                  aria-expanded={isExpanded}
                  className={`block w-full py-3.5 text-left transition-colors active:bg-gray-100/60 ${FOCUS_RING}`}
                  onClick={() => toggleExpanded(row.groupId)}
                  type="button"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex min-w-0 items-start gap-2">
                      <ChevronRightIcon
                        aria-hidden="true"
                        className={`mt-0.5 size-3.5 shrink-0 text-gray-900 transition-transform ${
                          isExpanded ? "rotate-90" : ""
                        }`}
                      />
                      <div className="min-w-0">
                        <div className="font-medium text-gray-1000 text-sm leading-5">
                          {row.modelDisplayName}
                        </div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 font-mono text-gray-900 text-xs">
                          <span>{row.harness}</span>
                          {showMeasurementDate && row.latestMeasuredAt !== null ? (
                            <span>· {formatDate(row.latestMeasuredAt)}</span>
                          ) : null}
                        </div>
                      </div>
                    </div>
                  </div>

                  <dl className="mt-2.5 grid grid-cols-4 gap-2 pl-5.5 text-xs tabular-nums">
                    <div>
                      <dt className="text-[11px] text-gray-900">Baseline</dt>
                      <dd
                        className={`mt-0.5 font-mono ${
                          row.baselineSuccessRate != null &&
                          row.baselineSuccessRate === bestBaseline
                            ? "font-semibold text-gray-1000"
                            : "text-gray-900"
                        }`}
                      >
                        {formatRate(row.baselineSuccessRate)}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-[11px] text-gray-900">AGENTS.md</dt>
                      <dd
                        className={`mt-0.5 font-mono ${
                          row.guidedSuccessRate != null && row.guidedSuccessRate === bestGuided
                            ? "font-semibold text-gray-1000"
                            : "text-gray-900"
                        }`}
                      >
                        {formatRate(row.guidedSuccessRate)}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-[11px] text-gray-900">Duration</dt>
                      <dd
                        className={`mt-0.5 font-mono ${
                          row.averageDurationMs != null && row.averageDurationMs === bestDuration
                            ? "font-semibold text-gray-1000"
                            : "text-gray-900"
                        }`}
                      >
                        {formatDuration(row.averageDurationMs)}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-[11px] text-gray-900">Cost</dt>
                      <dd
                        className={`mt-0.5 font-mono ${
                          row.averageEstimatedListCostUsd != null &&
                          row.averageEstimatedListCostUsd === bestCost
                            ? "font-semibold text-gray-1000"
                            : "text-gray-900"
                        }`}
                      >
                        {formatCost(row.averageEstimatedListCostUsd)}
                      </dd>
                    </div>
                  </dl>
                </button>

                {isExpanded ? (
                  <div className="border-gray-200/80 border-t bg-gray-100/40 px-3 py-2.5 pl-5.5">
                    <div className="flex items-baseline justify-between gap-2 border-gray-300 border-b pb-1.5 text-[11px] text-gray-900">
                      <span className="font-medium">Evaluation</span>
                      <span className="shrink-0 font-medium">Base / AGENTS.md</span>
                    </div>
                    <div className="divide-y divide-gray-200/80">
                      {row.cases.map((benchmarkCase) => (
                        <div className="py-2 text-xs tabular-nums" key={benchmarkCase.caseId}>
                          <div className="flex items-baseline justify-between gap-2">
                            <span className="min-w-0 break-words font-mono text-gray-1000">
                              {benchmarkCase.caseId}
                            </span>
                            <span className="shrink-0 font-mono">
                              <span className="text-gray-900">
                                {formatRate(benchmarkCase.baselineSuccessRate)}
                              </span>
                              <span className="mx-1 text-gray-500">/</span>
                              <span className="font-semibold text-gray-1000">
                                {formatRate(benchmarkCase.guidedSuccessRate)}
                              </span>
                            </span>
                          </div>
                          <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 font-mono text-[11px] text-gray-900">
                            <span>{formatDuration(benchmarkCase.averageDurationMs)}</span>
                            <span>
                              {formatWholeNumber(benchmarkCase.averageTokenConsumption)} tok
                            </span>
                            <span>
                              {formatWholeNumber(benchmarkCase.averageToolInvocationCount)} tools
                            </span>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      </div>

      <div className="hidden overflow-x-auto md:block">
        <table className="w-full min-w-[680px] border-collapse border-gray-400 border-b text-left text-xs tabular-nums lg:text-sm">
          <thead className="border-gray-1000/30 border-t border-b border-b-gray-400 text-gray-900 text-xs">
            <tr>
              <HeaderCell
                onSort={() => toggleSort("modelDisplayName")}
                sortDirection={sort.key === "modelDisplayName" ? sort.direction : undefined}
              >
                Model
              </HeaderCell>
              <HeaderCell
                onSort={() => toggleSort("harness")}
                sortDirection={sort.key === "harness" ? sort.direction : undefined}
              >
                Harness
              </HeaderCell>
              <HeaderCell
                align="right"
                onSort={() => toggleSort("averageDurationMs")}
                sortDirection={sort.key === "averageDurationMs" ? sort.direction : undefined}
              >
                Duration
              </HeaderCell>
              <HeaderCell
                align="right"
                onSort={() => toggleSort("averageEstimatedListCostUsd")}
                sortDirection={
                  sort.key === "averageEstimatedListCostUsd" ? sort.direction : undefined
                }
              >
                Cost
              </HeaderCell>
              <HeaderCell
                align="right"
                onSort={() => toggleSort("baselineSuccessRate")}
                sortDirection={sort.key === "baselineSuccessRate" ? sort.direction : undefined}
              >
                Baseline
              </HeaderCell>
              <HeaderCell
                align="right"
                onSort={() => toggleSort("guidedSuccessRate")}
                sortDirection={sort.key === "guidedSuccessRate" ? sort.direction : undefined}
              >
                With AGENTS.md
              </HeaderCell>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-200">
            {sortedRows.map((row) => {
              const isExpanded = expanded.has(row.groupId);
              return (
                <Fragment key={row.groupId}>
                  <tr className="transition-colors hover:bg-gray-100/50">
                    <td className="whitespace-nowrap py-2.5 pr-2 pl-0 lg:pr-3">
                      <button
                        aria-expanded={isExpanded}
                        className={`inline-flex items-center gap-2 rounded-xs font-medium text-gray-1000 ${FOCUS_RING}`}
                        onClick={() => toggleExpanded(row.groupId)}
                        type="button"
                      >
                        <ChevronRightIcon
                          aria-hidden="true"
                          className={`size-3.5 text-gray-900 transition-transform ${
                            isExpanded ? "rotate-90" : ""
                          }`}
                        />
                        <span>{row.modelDisplayName}</span>
                        {showMeasurementDate && row.latestMeasuredAt !== null ? (
                          <span className="font-mono font-normal text-gray-900 text-xs">
                            {formatDate(row.latestMeasuredAt)}
                          </span>
                        ) : null}
                      </button>
                    </td>
                    <td className="whitespace-nowrap px-2 py-2.5 font-mono text-gray-900 lg:px-3">
                      {row.harness}
                    </td>
                    <td
                      className={`whitespace-nowrap px-2 py-2.5 text-right font-mono lg:px-3 ${
                        row.averageDurationMs != null && row.averageDurationMs === bestDuration
                          ? "font-semibold text-gray-1000"
                          : "text-gray-900"
                      }`}
                    >
                      {formatDuration(row.averageDurationMs)}
                    </td>
                    <td
                      className={`whitespace-nowrap px-2 py-2.5 text-right font-mono lg:px-3 ${
                        row.averageEstimatedListCostUsd != null &&
                        row.averageEstimatedListCostUsd === bestCost
                          ? "font-semibold text-gray-1000"
                          : "text-gray-900"
                      }`}
                    >
                      {formatCost(row.averageEstimatedListCostUsd)}
                    </td>
                    <td
                      className={`whitespace-nowrap px-2 py-2.5 text-right font-mono lg:px-3 ${
                        row.baselineSuccessRate != null && row.baselineSuccessRate === bestBaseline
                          ? "font-semibold text-gray-1000"
                          : "text-gray-900"
                      }`}
                    >
                      {formatRate(row.baselineSuccessRate)}
                    </td>
                    <td
                      className={`whitespace-nowrap py-2.5 pr-0 pl-2 text-right font-mono lg:pl-3 ${
                        row.guidedSuccessRate != null && row.guidedSuccessRate === bestGuided
                          ? "font-semibold text-gray-1000"
                          : "text-gray-900"
                      }`}
                    >
                      {formatRate(row.guidedSuccessRate)}
                    </td>
                  </tr>
                  {isExpanded ? (
                    <tr className="bg-gray-100/30">
                      <td className="py-3 pr-0 pl-6" colSpan={6}>
                        <table className="w-full border-collapse text-left text-xs tabular-nums">
                          <thead className="border-gray-300 border-b text-gray-900">
                            <tr>
                              <th className="py-2 pr-3 pl-0 font-medium" scope="col">
                                Evaluation
                              </th>
                              <th className="px-3 py-2 text-right font-medium" scope="col">
                                Duration
                              </th>
                              <th className="px-3 py-2 text-right font-medium" scope="col">
                                Tokens
                              </th>
                              <th className="px-3 py-2 text-right font-medium" scope="col">
                                Tool Calls
                              </th>
                              <th className="px-3 py-2 text-right font-medium" scope="col">
                                Baseline
                              </th>
                              <th className="py-2 pr-0 pl-3 text-right font-medium" scope="col">
                                With AGENTS.md
                              </th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-gray-200">
                            {row.cases.map((benchmarkCase) => (
                              <tr key={benchmarkCase.caseId}>
                                <td className="py-2 pr-3 pl-0 font-mono text-gray-1000">
                                  {benchmarkCase.caseId}
                                </td>
                                <td className="whitespace-nowrap px-3 py-2 text-right font-mono text-gray-900">
                                  {formatDuration(benchmarkCase.averageDurationMs)}
                                </td>
                                <td className="whitespace-nowrap px-3 py-2 text-right font-mono text-gray-900">
                                  {formatWholeNumber(benchmarkCase.averageTokenConsumption)}
                                </td>
                                <td className="whitespace-nowrap px-3 py-2 text-right font-mono text-gray-900">
                                  {formatWholeNumber(benchmarkCase.averageToolInvocationCount)}
                                </td>
                                <td className="whitespace-nowrap px-3 py-2 text-right font-mono text-gray-900">
                                  {formatRate(benchmarkCase.baselineSuccessRate)}
                                </td>
                                <td className="whitespace-nowrap py-2 pr-0 pl-3 text-right font-mono text-gray-1000">
                                  {formatRate(benchmarkCase.guidedSuccessRate)}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </td>
                    </tr>
                  ) : null}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
};

const HeaderCell = ({
  align = "left",
  children,
  onSort,
  sortDirection,
}: {
  align?: "left" | "right";
  children: React.ReactNode;
  onSort?: () => void;
  sortDirection?: SortDirection;
}) => {
  const active = sortDirection !== undefined;
  const SortIcon = !active
    ? ArrowUpDownIcon
    : sortDirection === "ascending"
      ? ArrowUpIcon
      : ArrowDownIcon;

  return (
    <th
      aria-sort={onSort ? (sortDirection ?? "none") : undefined}
      className={`whitespace-nowrap px-2 py-2.5 font-medium first:pl-0 last:pr-0 lg:px-3 ${
        align === "right" ? "text-right" : "text-left"
      }`}
      scope="col"
    >
      {onSort ? (
        <button
          className={`inline-flex items-center gap-1 rounded-xs hover:text-gray-1000 ${FOCUS_RING} ${
            active ? "font-semibold text-gray-1000" : "text-gray-900"
          }`}
          onClick={onSort}
          type="button"
        >
          <span>{children}</span>
          <SortIcon
            aria-hidden="true"
            className={`size-3 ${active ? "opacity-100" : "opacity-60"}`}
          />
        </button>
      ) : (
        children
      )}
    </th>
  );
};

const NotAvailable = () => <span className="text-gray-900">—</span>;

function compareRows(left: BenchmarkRow, right: BenchmarkRow, sort: SortState): number {
  const comparison =
    sort.key === "modelDisplayName" || sort.key === "harness"
      ? compareText(left[sort.key], right[sort.key], sort.direction)
      : compareNullableNumbers(left[sort.key], right[sort.key], sort.direction);

  return (
    comparison ||
    left.modelDisplayName.localeCompare(right.modelDisplayName) ||
    left.groupId.localeCompare(right.groupId)
  );
}

function compareText(left: string, right: string, direction: SortDirection): number {
  const comparison = left.localeCompare(right);
  return direction === "ascending" ? comparison : -comparison;
}

function compareNullableNumbers(
  left: number | null,
  right: number | null,
  direction: SortDirection,
): number {
  if (left === null) return right === null ? 0 : 1;
  if (right === null) return -1;
  return direction === "ascending" ? left - right : right - left;
}

function formatDate(value: string): string {
  return new Intl.DateTimeFormat("en", {
    dateStyle: "medium",
    timeZone: "UTC",
  }).format(new Date(value));
}

function formatDuration(value: number | null): React.ReactNode {
  if (value === null) return <NotAvailable />;
  return `${(value / 1000).toFixed(1)}s`;
}

function formatCost(value: number | null): React.ReactNode {
  if (value === null) return <NotAvailable />;
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 2,
  }).format(value);
}

function formatRate(value: number | null): React.ReactNode {
  if (value === null) return <NotAvailable />;
  return `${Math.round(value)}%`;
}

function formatWholeNumber(value: number | null): React.ReactNode {
  if (value === null) return <NotAvailable />;
  return Math.round(value).toLocaleString("en-US");
}
