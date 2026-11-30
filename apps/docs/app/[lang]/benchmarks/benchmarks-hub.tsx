"use client";

import { ArrowDownIcon, ArrowUpDownIcon, ArrowUpIcon, ExternalLinkIcon } from "lucide-react";
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";

import { MetricComparisonPlot } from "./metric-comparison";
import {
  formatDurationMs,
  formatMedianCount,
  formatPercent,
  formatTierPosition,
  formatTokens,
  formatUsd,
  isReferenceHarness,
  modelFamilyLabel,
  modelShortName,
  orderedModels,
  passAnyStats,
  rankedHarnesses,
  tieredHarnesses,
} from "@/lib/evals/eve-format";
import type { EveDatasetResults, EveHarnessScore, EveModelResults } from "@/lib/evals/eve-results";
import type { BenchmarkRow } from "@/lib/evals/results";
import { ResultsTable } from "./results-table";

export type HubView = "harness" | "authoring";
type TaskMetric = "resolved" | "latency" | "tokens";
type ScorecardSortKey =
  | "harness"
  | "resolveRate"
  | "passAllRate"
  | "latencyP50Ms"
  | "inputTokens"
  | "cachedShare"
  | "firstStepInputTokens"
  | "toolCallsMedian"
  | "costUsd";
type SortDirection = "ascending" | "descending";

interface BenchmarksHubProps {
  harnessDataset: EveDatasetResults | undefined;
  authoringRows: BenchmarkRow[];
  authoringRetiredRows: BenchmarkRow[];
  authoringPublishedAt: string | null;
  authoringRevision: string | null;
  initialView?: HubView;
  initialFamily?: string;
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

export const BenchmarksHub = ({
  harnessDataset,
  authoringRows,
  authoringRetiredRows,
  authoringPublishedAt,
  authoringRevision,
  initialView = "harness",
  initialFamily,
}: BenchmarksHubProps) => {
  const models = useMemo(
    () => (harnessDataset ? orderedModels(harnessDataset) : []),
    [harnessDataset],
  );
  const defaultFamily = models[0]?.family ?? "openai";
  const resolvedInitialFamily =
    initialFamily && models.some((m) => m.family === initialFamily) ? initialFamily : defaultFamily;

  const [view, setView] = useState<HubView>(initialView);
  const [selectedFamily, setSelectedFamily] = useState<string>(resolvedInitialFamily);
  const harnessTabRef = useRef<HTMLButtonElement>(null);
  const authoringTabRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    setView(initialView);
  }, [initialView]);

  useEffect(() => {
    setSelectedFamily(resolvedInitialFamily);
  }, [resolvedInitialFamily]);

  useEffect(() => {
    const onPopState = () => {
      const params = new URLSearchParams(window.location.search);
      const paramView = params.get("view");
      setView(paramView === "authoring" ? "authoring" : "harness");
      const paramModel = params.get("model");
      setSelectedFamily(
        paramModel && models.some((m) => m.family === paramModel) ? paramModel : defaultFamily,
      );
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [defaultFamily, models]);

  const syncQuery = (nextView: HubView, nextFamily: string) => {
    const url = new URL(window.location.href);
    if (nextView === "authoring") {
      url.searchParams.set("view", "authoring");
      url.searchParams.delete("model");
    } else {
      url.searchParams.delete("view");
      if (nextFamily !== defaultFamily) {
        url.searchParams.set("model", nextFamily);
      } else {
        url.searchParams.delete("model");
      }
    }
    window.history.replaceState(null, "", url.toString());
  };

  const handleViewChange = (next: HubView) => {
    setView(next);
    syncQuery(next, selectedFamily);
  };

  const handleModelChange = (nextFamily: string) => {
    setSelectedFamily(nextFamily);
    syncQuery("harness", nextFamily);
  };

  const handleSuiteTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
      event.preventDefault();
      const next: HubView = view === "harness" ? "authoring" : "harness";
      handleViewChange(next);
      (next === "harness" ? harnessTabRef : authoringTabRef).current?.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      handleViewChange("harness");
      harnessTabRef.current?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      handleViewChange("authoring");
      authoringTabRef.current?.focus();
    }
  };

  const activeModel =
    (harnessDataset ? harnessDataset.models[selectedFamily] : undefined) ?? models[0];

  return (
    <main className="mx-auto w-full min-w-0 max-w-[1080px] px-4 pb-32 sm:px-6">
      <header className="pt-10 pb-8">
        <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-4 border-gray-300 border-b pb-4">
          <div className="min-w-0">
            <h1 className="font-semibold text-gray-1000 text-heading-32 tracking-tight sm:text-heading-40">
              Benchmarks
            </h1>
            <p className="mt-1.5 max-w-2xl text-gray-900 text-sm leading-6">
              {view === "harness"
                ? "Stock eve vs peer coding harnesses on identical tasks, models, and sandboxes."
                : "Coding agents creating and editing eve projects with and without generated AGENTS.md guidance."}
            </p>
          </div>

          <div
            aria-label="Benchmark suite"
            className="inline-flex shrink-0 items-center gap-5 text-sm"
            role="tablist"
          >
            <button
              aria-controls="panel-harness"
              aria-selected={view === "harness"}
              className={`-mb-[17px] whitespace-nowrap border-b-2 pb-4 transition-colors ${FOCUS_RING} ${
                view === "harness"
                  ? "border-gray-1000 font-medium text-gray-1000"
                  : "border-transparent text-gray-900 hover:text-gray-1000"
              }`}
              id="tab-harness"
              onClick={() => handleViewChange("harness")}
              onKeyDown={handleSuiteTabKeyDown}
              ref={harnessTabRef}
              role="tab"
              tabIndex={view === "harness" ? 0 : -1}
              type="button"
            >
              Harness
            </button>
            <button
              aria-controls="panel-authoring"
              aria-selected={view === "authoring"}
              className={`-mb-[17px] whitespace-nowrap border-b-2 pb-4 transition-colors ${FOCUS_RING} ${
                view === "authoring"
                  ? "border-gray-1000 font-medium text-gray-1000"
                  : "border-transparent text-gray-900 hover:text-gray-1000"
              }`}
              id="tab-authoring"
              onClick={() => handleViewChange("authoring")}
              onKeyDown={handleSuiteTabKeyDown}
              ref={authoringTabRef}
              role="tab"
              tabIndex={view === "authoring" ? 0 : -1}
              type="button"
            >
              Authoring
            </button>
          </div>
        </div>
      </header>

      {view === "harness" ? (
        <div aria-labelledby="tab-harness" id="panel-harness" role="tabpanel">
          {harnessDataset && activeModel ? (
            <div className="space-y-12">
              <section aria-labelledby="model-overview">
                <h2
                  className="mb-2 font-medium text-gray-900 text-xs uppercase tracking-wider"
                  id="model-overview"
                >
                  Model
                </h2>
                <div
                  className={`grid grid-cols-1 divide-y divide-gray-300 border-gray-300 border-y md:divide-x md:divide-y-0 ${
                    models.length >= 3 ? "md:grid-cols-3" : "md:grid-cols-2"
                  }`}
                >
                  {models.map((entry) => (
                    <ModelOverviewCard
                      isSelected={entry.family === activeModel.family}
                      key={entry.family}
                      modelResults={entry}
                      onSelect={() => handleModelChange(entry.family)}
                    />
                  ))}
                </div>
                <SelectedModelMetaBar modelResults={activeModel} />
              </section>

              <section aria-labelledby="metric-comparison">
                <MetricComparisonPlot modelResults={activeModel} />
              </section>

              <section aria-labelledby="full-scorecard">
                <div className="mb-4">
                  <h2
                    className="font-semibold text-gray-1000 text-lg tracking-tight"
                    id="full-scorecard"
                  >
                    Full Scorecard
                  </h2>
                  <p className="mt-0.5 text-gray-900 text-xs">
                    Totals across {activeModel.tasks * activeModel.attempts} attempts · medians per
                    attempt for latency and steps
                  </p>
                </div>
                <HarnessScorecardTable modelResults={activeModel} />
                <p className="mt-2.5 text-gray-900 text-xs leading-5">
                  <code className="font-mono text-[11px]">pi</code> and{" "}
                  <code className="font-mono text-[11px]">fx</code> don&apos;t report billed cost;{" "}
                  <code className="font-mono text-[11px]">fx</code> reports tool calls without step
                  counts or Step 1 tokens.
                </p>
              </section>

              {activeModel.taskMatrix.length > 0 ? (
                <section aria-labelledby="task-breakdown">
                  <TaskBreakdownSection modelResults={activeModel} />
                </section>
              ) : null}

              <section aria-labelledby="overhead-profile">
                <div className="mb-4">
                  <h2
                    className="font-semibold text-gray-1000 text-lg tracking-tight"
                    id="overhead-profile"
                  >
                    Tool Profiling
                  </h2>
                  <p className="mt-0.5 text-gray-900 text-xs">
                    First-step prompt, median steps, and top tools across{" "}
                    {activeModel.tasks * activeModel.attempts} attempts
                  </p>
                </div>
                <OverheadProfileGrid modelResults={activeModel} />
              </section>

              <footer
                aria-labelledby="methodology"
                className="border-t border-gray-300 pt-6 text-gray-900 text-xs leading-5"
              >
                <h2 className="font-medium text-gray-1000 text-xs" id="methodology">
                  Methodology
                </h2>
                <div className="mt-3 grid grid-cols-1 gap-x-8 gap-y-4 min-[768px]:grid-cols-2">
                  <p>
                    Stock <code className="font-mono text-[11px]">eve</code> runs against{" "}
                    <code className="font-mono text-[11px]">opencode</code>,{" "}
                    <code className="font-mono text-[11px]">pi</code>, and{" "}
                    <a
                      className={`rounded-xs text-gray-1000 underline decoration-gray-500 underline-offset-2 hover:decoration-gray-1000 ${FOCUS_RING}`}
                      href="https://fx.sh"
                      rel="noreferrer"
                      target="_blank"
                    >
                      fx
                    </a>{" "}
                    on{" "}
                    <code className="font-mono text-[11px]">
                      {activeModel.dataset.name}@{activeModel.dataset.version}
                    </code>{" "}
                    ({activeModel.tasks} tasks × {activeModel.attempts} attempts,{" "}
                    <code className="font-mono text-[11px]">
                      reasoning: {activeModel.reasoning ?? "high"}
                    </code>
                    ). Each attempt gets a fresh Vercel Sandbox with a 20-minute limit; only
                    verified passes count, and crashes or timeouts score 0.
                  </p>
                  <p>
                    Runs refresh weekly on Mondays at 06:00 UTC from{" "}
                    <code className="font-mono text-[11px]">main</code> across OpenAI and Anthropic.
                    Harnesses within a 95% paired confidence interval share a rank tier. Full tables
                    are also published in Markdown at{" "}
                    <a
                      className={`rounded-xs font-mono text-[11px] text-gray-1000 underline decoration-gray-500 underline-offset-2 hover:decoration-gray-1000 ${FOCUS_RING}`}
                      href="/benchmarks.md"
                    >
                      /benchmarks.md
                    </a>
                    .
                  </p>
                </div>
              </footer>
            </div>
          ) : (
            <div className="rounded-xl border border-gray-400 bg-background-100 p-8 text-center text-gray-900 text-sm">
              No published harness benchmark results yet.
            </div>
          )}
        </div>
      ) : (
        <div aria-labelledby="tab-authoring" id="panel-authoring" role="tabpanel">
          <div className="mb-6 flex flex-wrap items-center gap-x-3 gap-y-2 text-gray-900 text-xs tabular-nums">
            <span>
              Last published:{" "}
              <span className="font-medium text-gray-1000">
                {formatLongDate(authoringPublishedAt)}
              </span>
            </span>
            <span aria-hidden="true" className="hidden text-gray-500 sm:inline">
              ·
            </span>
            <span>
              eve revision:{" "}
              {authoringRevision ? (
                <a
                  className={`rounded-xs font-mono font-medium text-gray-1000 underline underline-offset-4 ${FOCUS_RING}`}
                  href={`https://github.com/vercel/eve/commit/${authoringRevision}`}
                  rel="noreferrer"
                  target="_blank"
                >
                  {authoringRevision.slice(0, 8)}
                </a>
              ) : (
                <span className="text-gray-900">N/A</span>
              )}
            </span>
          </div>

          <section aria-labelledby="authoring-current-results">
            <h2 className="sr-only" id="authoring-current-results">
              Current authoring results
            </h2>
            <ResultsTable rows={authoringRows} />
          </section>

          {authoringRetiredRows.length > 0 ? (
            <section className="mt-8" aria-labelledby="retired-models">
              <h2 className="text-heading-24 text-gray-1000" id="retired-models">
                Retired Models
              </h2>
              <div className="mt-3">
                <ResultsTable rows={authoringRetiredRows} showMeasurementDate />
              </div>
            </section>
          ) : null}

          <p className="mt-8 text-gray-900 text-sm leading-6">
            Each model completes the same deterministic eve authoring tasks three times with and
            without the guidance files generated by <code>eve init</code>; success rates include
            every scheduled run, while duration, tokens, and tool calls average valid runs. Cost
            estimates apply provider public list prices to recorded token usage.
          </p>
        </div>
      )}
    </main>
  );
};

const ModelOverviewCard = ({
  modelResults,
  isSelected,
  onSelect,
}: {
  modelResults: EveModelResults;
  isSelected: boolean;
  onSelect: () => void;
}) => {
  const ranked = rankedHarnesses(modelResults);
  const eve = ranked.find((entry) => isReferenceHarness(entry.harness)) ?? ranked[0];
  if (!eve) return null;

  return (
    <button
      aria-pressed={isSelected}
      className={`group relative flex w-full flex-col py-4 text-left transition-opacity md:px-6 md:first:pl-0 md:last:pr-0 ${FOCUS_RING} ${
        isSelected ? "opacity-100" : "opacity-60 hover:opacity-100"
      }`}
      onClick={onSelect}
      type="button"
    >
      <span
        aria-hidden="true"
        className={`absolute inset-x-0 top-0 h-0.5 transition-opacity ${
          isSelected ? "bg-gray-1000 opacity-100" : "bg-transparent opacity-0"
        }`}
      />
      <div className="flex w-full items-baseline justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
          <span className="font-medium text-gray-900 text-xs uppercase tracking-wider">
            {modelFamilyLabel(modelResults.family)}
          </span>
          <span className="truncate font-mono font-semibold text-base text-gray-1000">
            {modelShortName(modelResults.model.id)}
          </span>
        </div>
        <span className="shrink-0 font-mono text-xs tabular-nums">
          <span className="font-semibold text-gray-1000">
            {formatPercent(eve.resolveRate.estimate)}
          </span>
          <span className="ml-1.5 text-gray-900">
            {eve.resolved}/{eve.attempts}
          </span>
        </span>
      </div>

      <div className="mt-3 w-full space-y-1.5">
        {ranked.map((entry) => {
          const isEve = isReferenceHarness(entry.harness);
          return (
            <div
              className="grid grid-cols-[5.5rem_1fr_2.75rem] items-center gap-2.5 text-xs"
              key={entry.harness}
            >
              <span
                className={`truncate font-mono ${
                  isEve ? "font-semibold text-gray-1000" : "text-gray-900"
                }`}
              >
                {entry.harness}
              </span>
              <div className="flex h-2 items-center">
                <div
                  className={`h-1 ${isEve ? "bg-gray-1000" : "bg-gray-500"}`}
                  style={{
                    width: `${Math.max(2, Math.round(entry.resolveRate.estimate * 100))}%`,
                  }}
                />
              </div>
              <span
                className={`text-right font-mono tabular-nums ${
                  isEve ? "font-semibold text-gray-1000" : "text-gray-900"
                }`}
              >
                {formatPercent(entry.resolveRate.estimate)}
              </span>
            </div>
          );
        })}
      </div>
    </button>
  );
};

const SelectedModelMetaBar = ({ modelResults }: { modelResults: EveModelResults }) => {
  const eve = modelResults.harnesses.find((h) => isReferenceHarness(h.harness));
  const revision = eve?.source ?? null;
  const runUrl = modelResults.runUrl ?? eve?.runUrl ?? null;

  return (
    <div className="mt-2.5 flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-gray-900 text-xs tabular-nums">
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
        <span className="font-mono text-gray-1000">
          {modelResults.dataset.name}@{modelResults.dataset.version}
        </span>
        <span aria-hidden="true" className="text-gray-500">
          ·
        </span>
        <span>
          {modelResults.tasks} tasks × {modelResults.attempts} attempts
        </span>
        {modelResults.reasoning ? (
          <>
            <span aria-hidden="true" className="text-gray-500">
              ·
            </span>
            <span>
              reasoning <code className="font-mono text-gray-1000">{modelResults.reasoning}</code>
            </span>
          </>
        ) : null}
        {revision ? (
          <>
            <span aria-hidden="true" className="text-gray-500">
              ·
            </span>
            <span>
              eve{" "}
              <a
                className={`rounded-xs font-mono text-gray-1000 underline decoration-gray-500 underline-offset-2 hover:decoration-gray-1000 ${FOCUS_RING}`}
                href={`https://github.com/vercel/eve/commit/${revision}`}
                rel="noreferrer"
                target="_blank"
              >
                {revision.slice(0, 7)}
              </a>
            </span>
          </>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span>Updated {formatLongDate(modelResults.generatedAt)}</span>
        {runUrl ? (
          <a
            className={`inline-flex items-center gap-1 rounded-xs text-gray-1000 underline decoration-gray-500 underline-offset-2 hover:decoration-gray-1000 ${FOCUS_RING}`}
            href={runUrl}
            rel="noreferrer"
            target="_blank"
          >
            Actions run
            <ExternalLinkIcon aria-hidden="true" className="size-3" />
          </a>
        ) : null}
      </div>
    </div>
  );
};

const HarnessScorecardTable = ({ modelResults }: { modelResults: EveModelResults }) => {
  const [sort, setSort] = useState<{ key: ScorecardSortKey; direction: SortDirection }>({
    key: "resolveRate",
    direction: "descending",
  });

  const toggleSort = (key: ScorecardSortKey) => {
    setSort((current) =>
      current.key === key
        ? {
            key,
            direction: current.direction === "ascending" ? "descending" : "ascending",
          }
        : {
            key,
            direction:
              key === "resolveRate" || key === "passAllRate" || key === "cachedShare"
                ? "descending"
                : "ascending",
          },
    );
  };

  const rows = useMemo(() => {
    const valueOf = (row: EveHarnessScore, key: ScorecardSortKey): number | string | null => {
      switch (key) {
        case "harness":
          return row.harness;
        case "resolveRate":
          return row.resolveRate.estimate;
        case "passAllRate":
          return row.passAllRate ?? null;
        case "latencyP50Ms":
          return row.latencyP50Ms;
        case "inputTokens":
          return row.inputTokens;
        case "cachedShare":
          return row.cachedShare ?? null;
        case "firstStepInputTokens":
          return row.overhead?.firstStepInputTokens ?? null;
        case "toolCallsMedian":
          return row.overhead?.toolCallsMedian ?? null;
        case "costUsd":
          return row.costUsd ?? null;
      }
    };

    return [...modelResults.harnesses].sort((left, right) => {
      const lv = valueOf(left, sort.key);
      const rv = valueOf(right, sort.key);
      if (lv == null && rv == null) return 0;
      if (lv == null) return 1;
      if (rv == null) return -1;
      const cmp =
        typeof lv === "string" && typeof rv === "string"
          ? lv.localeCompare(rv)
          : (lv as number) - (rv as number);
      if (cmp !== 0) return sort.direction === "ascending" ? cmp : -cmp;
      return right.resolveRate.estimate - left.resolveRate.estimate;
    });
  }, [modelResults.harnesses, sort]);

  const tierByHarness = useMemo(
    () =>
      new Map(
        tieredHarnesses(modelResults).map((entry) => [
          entry.score.harness,
          { tier: entry.tier, tied: entry.tied },
        ]),
      ),
    [modelResults],
  );

  const bestResolve = bestOf(
    rows.map((r) => r.resolveRate.estimate),
    "max",
  );
  const bestPassAny = bestOf(
    rows.map((r) => passAnyStats(r, modelResults.taskMatrix).rate),
    "max",
  );
  const bestPassAll = bestOf(
    rows.map((r) => r.passAllRate),
    "max",
  );
  const bestLatency = bestOf(
    rows.map((r) => r.latencyP50Ms),
    "min",
  );
  const bestInput = bestOf(
    rows.map((r) => r.inputTokens),
    "min",
  );
  const bestOutput = bestOf(
    rows.map((r) => r.outputTokens),
    "min",
  );
  const bestCache = bestOf(
    rows.map((r) => r.cachedShare),
    "max",
  );
  const bestStepOne = bestOf(
    rows.map((r) => r.overhead?.firstStepInputTokens),
    "min",
  );
  const bestTools = bestOf(
    rows.map((r) => r.overhead?.toolCallsMedian),
    "min",
  );
  const bestCostUsd = bestOf(
    rows.map((r) => r.costUsd),
    "min",
  );
  const bestCostPerResolved = bestOf(
    rows.map((r) => r.costPerResolvedUsd),
    "min",
  );

  const taskDenominator = modelResults.taskMatrix.length || modelResults.tasks;

  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[780px] border-collapse border-gray-400 border-b text-left text-xs tabular-nums sm:text-sm">
        <thead className="border-gray-1000/30 border-t border-b border-b-gray-400 text-gray-900 text-xs">
          <tr>
            <SortableTh
              label="Harness"
              onClick={() => toggleSort("harness")}
              sort={sort}
              sortKey="harness"
            />
            <SortableTh
              align="right"
              label="Resolved"
              onClick={() => toggleSort("resolveRate")}
              sort={sort}
              sortKey="resolveRate"
            />
            <SortableTh
              align="right"
              label={`pass@${modelResults.attempts} / ^${modelResults.attempts}`}
              onClick={() => toggleSort("passAllRate")}
              sort={sort}
              sortKey="passAllRate"
            />
            <SortableTh
              align="right"
              label="Latency"
              onClick={() => toggleSort("latencyP50Ms")}
              sort={sort}
              sortKey="latencyP50Ms"
            />
            <SortableTh
              align="right"
              label="Tokens"
              onClick={() => toggleSort("inputTokens")}
              sort={sort}
              sortKey="inputTokens"
            />
            <SortableTh
              align="right"
              label="Cache"
              onClick={() => toggleSort("cachedShare")}
              sort={sort}
              sortKey="cachedShare"
            />
            <SortableTh
              align="right"
              label="Step 1"
              onClick={() => toggleSort("firstStepInputTokens")}
              sort={sort}
              sortKey="firstStepInputTokens"
            />
            <SortableTh
              align="right"
              label="Steps / tools"
              onClick={() => toggleSort("toolCallsMedian")}
              sort={sort}
              sortKey="toolCallsMedian"
            />
            <SortableTh
              align="right"
              label="Cost"
              onClick={() => toggleSort("costUsd")}
              sort={sort}
              sortKey="costUsd"
            />
          </tr>
        </thead>
        <tbody className="divide-y divide-gray-200">
          {rows.map((row) => {
            const isEve = isReferenceHarness(row.harness);
            const tierInfo = tierByHarness.get(row.harness);
            const passAny = passAnyStats(row, modelResults.taskMatrix);
            return (
              <tr className="transition-colors hover:bg-gray-100/50" key={row.harness}>
                <td className="whitespace-nowrap py-3 pr-3 pl-0 font-mono text-gray-1000">
                  <div className="flex items-center gap-2">
                    <span
                      className={`size-2 shrink-0 rounded-full ${
                        isEve ? "bg-gray-1000" : "bg-gray-500"
                      }`}
                    />
                    {row.runUrl ? (
                      <a
                        className={`rounded-xs hover:underline ${
                          isEve
                            ? "font-semibold text-gray-1000"
                            : "font-normal text-gray-900 hover:text-gray-1000"
                        } ${FOCUS_RING}`}
                        href={row.runUrl}
                        rel="noreferrer"
                        target="_blank"
                      >
                        {row.harness}
                        {row.version ? `@${row.version}` : ""}
                      </a>
                    ) : (
                      <span className={isEve ? "font-semibold text-gray-1000" : "text-gray-900"}>
                        {row.harness}
                        {row.version ? `@${row.version}` : ""}
                      </span>
                    )}
                    {tierInfo ? (
                      <span className="text-[11px] text-gray-900">
                        {formatTierPosition(tierInfo.tier, tierInfo.tied)}
                      </span>
                    ) : null}
                  </div>
                </td>
                <td className="whitespace-nowrap px-3 py-3 text-right font-mono">
                  <div
                    className={
                      bestResolve != null && row.resolveRate.estimate === bestResolve
                        ? "font-semibold text-gray-1000"
                        : "text-gray-900"
                    }
                  >
                    {formatPercent(row.resolveRate.estimate)}{" "}
                    <span className="font-normal text-gray-900 text-xs">
                      ({row.resolved}/{row.attempts})
                    </span>
                  </div>
                  <div className="text-gray-900 text-xs">
                    {formatPercent(row.resolveRate.low)}–{formatPercent(row.resolveRate.high)}
                  </div>
                </td>
                <td className="whitespace-nowrap px-3 py-3 text-right font-mono">
                  <div
                    className={
                      bestPassAny != null && passAny.rate === bestPassAny
                        ? "font-semibold text-gray-1000"
                        : "text-gray-900"
                    }
                  >
                    {formatPercent(passAny.rate)}
                    <span className="ml-1 font-normal text-gray-900 text-xs">
                      @{modelResults.attempts}
                    </span>
                  </div>
                  <div
                    className={
                      bestPassAll != null && row.passAllRate === bestPassAll
                        ? "font-medium text-gray-1000 text-xs"
                        : "text-gray-900 text-xs"
                    }
                  >
                    {formatPercent(row.passAllRate)} ^{modelResults.attempts}
                    {row.passAllTasks != null ? ` (${row.passAllTasks}/${taskDenominator})` : ""}
                  </div>
                </td>
                <td className="whitespace-nowrap px-3 py-3 text-right font-mono">
                  <div
                    className={
                      bestLatency != null && row.latencyP50Ms === bestLatency
                        ? "font-semibold text-gray-1000"
                        : "text-gray-900"
                    }
                  >
                    {formatDurationMs(row.latencyP50Ms)}
                  </div>
                  <div className="text-gray-900 text-xs">
                    p90 {formatDurationMs(row.latencyP90Ms)}
                  </div>
                </td>
                <td className="whitespace-nowrap px-3 py-3 text-right font-mono">
                  <div
                    className={
                      bestInput != null && row.inputTokens === bestInput
                        ? "font-semibold text-gray-1000"
                        : "text-gray-900"
                    }
                  >
                    {formatTokens(row.inputTokens)} in
                  </div>
                  <div
                    className={
                      bestOutput != null && row.outputTokens === bestOutput
                        ? "font-medium text-gray-1000 text-xs"
                        : "text-gray-900 text-xs"
                    }
                  >
                    {formatTokens(row.outputTokens)} out
                  </div>
                </td>
                <td
                  className={`whitespace-nowrap px-3 py-3 text-right font-mono ${
                    bestCache != null && row.cachedShare === bestCache
                      ? "font-semibold text-gray-1000"
                      : "text-gray-900"
                  }`}
                >
                  {formatPercent(row.cachedShare, 1)}
                </td>
                <td
                  className={`whitespace-nowrap px-3 py-3 text-right font-mono ${
                    bestStepOne != null && row.overhead?.firstStepInputTokens === bestStepOne
                      ? "font-semibold text-gray-1000"
                      : "text-gray-900"
                  }`}
                >
                  {formatTokens(row.overhead?.firstStepInputTokens ?? null)}
                </td>
                <td className="whitespace-nowrap px-3 py-3 text-right font-mono">
                  <div
                    className={
                      bestTools != null && row.overhead?.toolCallsMedian === bestTools
                        ? "font-semibold text-gray-1000"
                        : "text-gray-900"
                    }
                  >
                    {formatMedianCount(row.overhead?.modelStepsMedian ?? null)} /{" "}
                    {formatMedianCount(row.overhead?.toolCallsMedian ?? null)}
                  </div>
                </td>
                <td className="whitespace-nowrap py-3 pr-0 pl-3 text-right font-mono">
                  {row.costUsd != null ? (
                    <>
                      <div
                        className={
                          bestCostUsd != null && row.costUsd === bestCostUsd
                            ? "font-semibold text-gray-1000"
                            : "text-gray-900"
                        }
                      >
                        {formatUsd(row.costUsd)}
                      </div>
                      {row.costPerResolvedUsd != null ? (
                        <div
                          className={
                            bestCostPerResolved != null &&
                            row.costPerResolvedUsd === bestCostPerResolved
                              ? "font-medium text-gray-1000 text-xs"
                              : "text-gray-900 text-xs"
                          }
                        >
                          {formatUsd(row.costPerResolvedUsd)}/res
                        </div>
                      ) : null}
                    </>
                  ) : (
                    <span className="text-gray-900">—</span>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
};

const SortableTh = ({
  label,
  sortKey,
  sort,
  onClick,
  align = "left",
}: {
  label: string;
  sortKey: ScorecardSortKey;
  sort: { key: ScorecardSortKey; direction: SortDirection };
  onClick: () => void;
  align?: "left" | "right";
}) => {
  const active = sort.key === sortKey;
  const SortIcon = !active
    ? ArrowUpDownIcon
    : sort.direction === "ascending"
      ? ArrowUpIcon
      : ArrowDownIcon;

  return (
    <th
      aria-sort={active ? sort.direction : "none"}
      className={`whitespace-nowrap px-3 py-2.5 font-medium first:pl-0 last:pr-0 ${align === "right" ? "text-right" : "text-left"}`}
      scope="col"
    >
      <button
        className={`inline-flex items-center gap-1 rounded-xs hover:text-gray-1000 ${FOCUS_RING} ${
          active ? "font-semibold text-gray-1000" : "text-gray-900"
        }`}
        onClick={onClick}
        type="button"
      >
        <span>{label}</span>
        <SortIcon
          aria-hidden="true"
          className={`size-3 ${active ? "opacity-100" : "opacity-60"}`}
        />
      </button>
    </th>
  );
};

const TaskBreakdownSection = ({ modelResults }: { modelResults: EveModelResults }) => {
  const [taskMetric, setTaskMetric] = useState<TaskMetric>("resolved");
  const [showSplitOnly, setShowSplitOnly] = useState(false);
  const harnesses = rankedHarnesses(modelResults);
  const splitRows = useMemo(
    () =>
      modelResults.taskMatrix.filter((row) => {
        const rates = harnesses
          .map((h) => row.cells[h.harness])
          .filter((cell): cell is NonNullable<typeof cell> => cell != null && cell.attempts > 0)
          .map((cell) => cell.resolved / cell.attempts);
        return rates.length > 1 && Math.max(...rates) !== Math.min(...rates);
      }),
    [harnesses, modelResults.taskMatrix],
  );
  const visibleRows = showSplitOnly && splitRows.length > 0 ? splitRows : modelResults.taskMatrix;

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-baseline justify-between gap-3">
        <div>
          <h2 className="font-semibold text-gray-1000 text-lg tracking-tight" id="task-breakdown">
            Task Breakdown
          </h2>
          <p className="mt-0.5 text-gray-900 text-xs">
            {showSplitOnly && splitRows.length > 0
              ? `${splitRows.length} split tasks`
              : `${modelResults.taskMatrix.length} tasks`}{" "}
            ·{" "}
            {taskMetric === "resolved"
              ? `${modelResults.attempts} attempts each`
              : taskMetric === "latency"
                ? "median per attempt"
                : "average per attempt"}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-xs">
          {splitRows.length > 0 && splitRows.length < modelResults.taskMatrix.length ? (
            <div aria-label="Task filter" className="inline-flex items-center gap-3" role="group">
              <button
                aria-pressed={!showSplitOnly}
                className={`border-b pb-1 transition-colors ${FOCUS_RING} ${
                  !showSplitOnly
                    ? "border-gray-1000 font-medium text-gray-1000"
                    : "border-transparent text-gray-900 hover:text-gray-1000"
                }`}
                onClick={() => setShowSplitOnly(false)}
                type="button"
              >
                All ({modelResults.taskMatrix.length})
              </button>
              <button
                aria-pressed={showSplitOnly}
                className={`border-b pb-1 transition-colors ${FOCUS_RING} ${
                  showSplitOnly
                    ? "border-gray-1000 font-medium text-gray-1000"
                    : "border-transparent text-gray-900 hover:text-gray-1000"
                }`}
                onClick={() => setShowSplitOnly(true)}
                type="button"
              >
                Split ({splitRows.length})
              </button>
            </div>
          ) : null}
          <div aria-label="Task metric" className="inline-flex items-center gap-3" role="group">
            {(
              [
                ["resolved", "Resolved"],
                ["latency", "Latency"],
                ["tokens", "Tokens"],
              ] as const
            ).map(([key, label]) => (
              <button
                aria-pressed={taskMetric === key}
                className={`border-b pb-1 transition-colors ${FOCUS_RING} ${
                  taskMetric === key
                    ? "border-gray-1000 font-medium text-gray-1000"
                    : "border-transparent text-gray-900 hover:text-gray-1000"
                }`}
                key={key}
                onClick={() => setTaskMetric(key)}
                type="button"
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full min-w-[640px] border-collapse border-gray-400 border-b text-left text-sm tabular-nums">
          <thead className="border-gray-1000/30 border-t border-b border-b-gray-400 text-gray-900 text-xs">
            <tr>
              <th className="py-2.5 pr-3 pl-0 font-medium" scope="col">
                Task
              </th>
              {harnesses.map((h) => {
                const isEve = isReferenceHarness(h.harness);
                return (
                  <th
                    className={`whitespace-nowrap px-3 py-2.5 text-right font-mono last:pr-0 ${
                      isEve ? "font-semibold text-gray-1000" : "font-medium"
                    }`}
                    key={h.harness}
                    scope="col"
                  >
                    <span className="inline-flex items-center justify-end gap-1.5">
                      <span
                        className={`size-1.5 rounded-full ${
                          isEve ? "bg-gray-1000" : "bg-gray-500"
                        }`}
                      />
                      {h.harness}
                    </span>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-200">
            {visibleRows.map((row) => {
              const bestLatency = bestOf(
                harnesses.map((h) => row.cells[h.harness]?.latencyMs),
                "min",
              );
              const bestInput = bestOf(
                harnesses.map((h) => row.cells[h.harness]?.inputTokens),
                "min",
              );

              return (
                <tr className="transition-colors hover:bg-gray-100/50" key={row.task}>
                  <td className="py-2 pr-3 pl-0 font-mono text-gray-1000 text-xs">{row.task}</td>
                  {harnesses.map((h) => {
                    const isEve = isReferenceHarness(h.harness);
                    const cell = row.cells[h.harness];
                    if (!cell) {
                      return (
                        <td
                          className="px-3 py-2 text-right font-mono text-gray-900 text-xs last:pr-0"
                          key={h.harness}
                        >
                          —
                        </td>
                      );
                    }
                    if (taskMetric === "resolved") {
                      const dotCount = Math.min(cell.attempts, 5);
                      const filledDots =
                        cell.attempts > 0
                          ? Math.round((cell.resolved / cell.attempts) * dotCount)
                          : 0;
                      return (
                        <td
                          className="whitespace-nowrap px-3 py-2 text-right font-mono text-xs last:pr-0"
                          key={h.harness}
                        >
                          <span className="inline-flex items-center justify-end gap-2">
                            <span aria-hidden="true" className="inline-flex items-center gap-0.5">
                              {Array.from({ length: dotCount }, (_, dotIndex) => {
                                const filled = dotIndex < filledDots;
                                return (
                                  <span
                                    className={`size-1.5 rounded-full ${
                                      filled
                                        ? isEve
                                          ? "bg-gray-1000"
                                          : "bg-gray-600"
                                        : "border border-gray-400 bg-transparent"
                                    }`}
                                    key={dotIndex}
                                  />
                                );
                              })}
                            </span>
                            <span
                              className={
                                cell.resolved === cell.attempts && cell.attempts > 0
                                  ? "font-medium text-gray-1000"
                                  : "text-gray-900"
                              }
                            >
                              {cell.resolved}/{cell.attempts}
                            </span>
                          </span>
                        </td>
                      );
                    }
                    if (taskMetric === "latency") {
                      const isBest = bestLatency != null && cell.latencyMs === bestLatency;
                      return (
                        <td
                          className={`whitespace-nowrap px-3 py-2 text-right font-mono text-xs last:pr-0 ${
                            isBest ? "font-semibold text-gray-1000" : "text-gray-900"
                          }`}
                          key={h.harness}
                        >
                          {formatDurationMs(cell.latencyMs)}
                        </td>
                      );
                    }
                    const isBest = bestInput != null && cell.inputTokens === bestInput;
                    return (
                      <td
                        className={`whitespace-nowrap px-3 py-2 text-right font-mono text-xs last:pr-0 ${
                          isBest ? "font-semibold text-gray-1000" : "text-gray-900"
                        }`}
                        key={h.harness}
                      >
                        {formatTokens(cell.inputTokens)} in{" "}
                        <span className="font-normal text-gray-900">
                          / {formatTokens(cell.outputTokens)} out
                        </span>
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
};

const OverheadProfileGrid = ({ modelResults }: { modelResults: EveModelResults }) => {
  const harnesses = rankedHarnesses(modelResults);
  const globalMaxToolCount = Math.max(
    1,
    ...harnesses.flatMap((entry) =>
      (entry.overhead?.topTools ?? []).slice(0, 5).map((tool) => tool.count),
    ),
  );

  return (
    <div className="grid grid-cols-1 gap-x-8 gap-y-8 border-gray-300 border-t pt-5 md:grid-cols-2 lg:grid-cols-4">
      {harnesses.map((entry) => {
        const isEve = isReferenceHarness(entry.harness);
        const overhead = entry.overhead;
        const topTools = (overhead?.topTools ?? []).slice(0, 5);

        return (
          <div className="flex flex-col" key={entry.harness}>
            <div className="flex items-baseline justify-between gap-2 border-gray-300 border-b pb-2">
              <span className="flex min-w-0 items-center gap-2 font-mono text-sm">
                <span
                  className={`size-2 shrink-0 rounded-full ${
                    isEve ? "bg-gray-1000" : "bg-gray-500"
                  }`}
                />
                <span
                  className={`truncate ${
                    isEve ? "font-semibold text-gray-1000" : "font-medium text-gray-900"
                  }`}
                >
                  {entry.harness}
                </span>
              </span>
              {entry.version ? (
                <span className="shrink-0 font-mono text-gray-900 text-xs">{entry.version}</span>
              ) : null}
            </div>

            <dl className="mt-3 grid grid-cols-3 gap-2 text-xs tabular-nums">
              <div>
                <dt className="text-gray-900">Step 1</dt>
                <dd className="mt-0.5 font-mono font-medium text-gray-1000">
                  {formatTokens(overhead?.firstStepInputTokens ?? null)}
                </dd>
              </div>
              <div>
                <dt className="text-gray-900">Steps</dt>
                <dd className="mt-0.5 font-mono font-medium text-gray-1000">
                  {formatMedianCount(overhead?.modelStepsMedian ?? null)}
                </dd>
              </div>
              <div>
                <dt className="text-gray-900">Tools</dt>
                <dd className="mt-0.5 font-mono font-medium text-gray-1000">
                  {formatMedianCount(overhead?.toolCallsMedian ?? null)}
                </dd>
              </div>
            </dl>

            <div className="mt-4 space-y-2">
              {topTools.length > 0 ? (
                topTools.map((tool) => (
                  <div className="space-y-1" key={tool.name}>
                    <div className="flex items-baseline justify-between gap-2 font-mono text-xs tabular-nums">
                      <span className="truncate text-gray-1000">{tool.name}</span>
                      <span className="shrink-0 text-gray-900">{tool.count}</span>
                    </div>
                    <div className="flex h-1 items-center">
                      <div
                        className={`h-1 ${isEve ? "bg-gray-1000" : "bg-gray-500"}`}
                        style={{
                          width: `${Math.max(3, Math.round((tool.count / globalMaxToolCount) * 100))}%`,
                        }}
                      />
                    </div>
                  </div>
                ))
              ) : (
                <p className="text-gray-900 text-xs">No tool breakdown reported.</p>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
};

function formatLongDate(value: string | null): string {
  if (value === null) return "Not yet published";
  return new Intl.DateTimeFormat("en", {
    dateStyle: "long",
    timeZone: "UTC",
  }).format(new Date(value));
}
