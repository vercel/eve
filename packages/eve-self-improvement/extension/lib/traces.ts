import { setTimeout as delay } from "node:timers/promises";
import { credential, digest, type Config } from "./config.js";
import { errorIdentifier as code } from "./classify.js";
import type { Finding, Run, TraceInsights, Window } from "./types.js";

const endpoint = "https://vercel.com/api/observability/agent-runs";
const toolName = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/;
const word = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;
const modelId = /^(?=.{1,80}$)(?:[A-Za-z0-9][A-Za-z0-9_.-]*\/)?[A-Za-z0-9][A-Za-z0-9_.:-]*$/;
const version = /^[A-Za-z0-9][A-Za-z0-9_.+-]{0,79}$/;
const BURST = 8;
const MAX_TURN_CHUNKS = 20;
const MAX_RETRY_DELAY_MS = 5_000;

type Json = Record<string, unknown>;
const record = (value: unknown): Json | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Json)
    : undefined;
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const matching = (value: unknown, pattern: RegExp): string | undefined =>
  typeof value === "string" && pattern.test(value) ? value : undefined;
const amount = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
const time = (value: unknown): number | undefined => {
  if (typeof value !== "string") return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
};
const span = (start: unknown, end: unknown): number | undefined => {
  const from = time(start),
    to = time(end);
  return from !== undefined && to !== undefined && to >= from ? to - from : undefined;
};
const bump = (counts: Map<string, number>, key: string, by = 1) =>
  counts.set(key, (counts.get(key) ?? 0) + by);
const topCounts = (counts: Map<string, number>, size: number) =>
  [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, size)
    .map(([key, count]) => ({ key, count }));
const asRecord = (counts: Map<string, number>, size = 20): Record<string, number> =>
  Object.fromEntries(topCounts(counts, size).map(({ key, count }) => [key, count]));
function percentiles(values: number[]): { p50: number; p95: number; max: number } | undefined {
  if (!values.length) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.max(0, Math.ceil(sorted.length * q) - 1)]!;
  return { p50: at(0.5), p95: at(0.95), max: sorted[sorted.length - 1]! };
}

interface ToolTotals {
  calls: number;
  statuses: Map<string, number>;
  errors: Map<string, number>;
  durations: number[];
  maxPerTurn: number;
  turnsWithBurst: number;
  subagentCalls: number;
}

export class TraceAccumulator {
  constructor(private readonly window?: Window) {}
  private runs = 0;
  private contentOmitted = 0;
  private runStatus = new Map<string, number>();
  private runTrigger = new Map<string, number>();
  private runModel = new Map<string, number>();
  private runFramework = new Map<string, number>();
  private commits = new Map<string, { runs: number; failed: number }>();
  private turnStatus = new Map<string, number>();
  private turnErrors = new Map<string, number>();
  private finishReasons = new Map<string, number>();
  private principals = new Map<string, number>();
  private decisions = new Map<string, number>();
  private tools = new Map<string, ToolTotals>();
  private turnDurations: number[] = [];
  private turnSteps: number[] = [];
  private turnCosts: number[] = [];
  private turnTokens: number[] = [];
  private turns = 0;
  private sessionLimit = 0;
  private humanInput = 0;
  private usage = {
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheCreationInputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    costUsd: 0,
  };

  addRun(run: Run, response: unknown): "read" | "unavailable" {
    const body = record(response);
    const trace = record(body?.trace);
    if (record(body?.meta)?.contentOmitted === true) this.contentOmitted++;
    const turns = list(record(trace?.eve)?.turns);
    if (!trace || !turns.length) return "unavailable";
    const inWindow = turns.filter((raw) => {
      const started = time(record(raw)?.startedAt);
      return (
        !this.window ||
        started === undefined ||
        (started >= this.window.from * 1000 && started < this.window.to * 1000)
      );
    });
    this.runs++;
    bump(this.runStatus, run.status);
    bump(this.runTrigger, run.trigger ?? "unknown");
    const metadata = record(trace.metadata);
    bump(this.runModel, matching(metadata?.model, modelId) ?? run.model ?? "unknown");
    const frameworkVersion = run.frameworkVersion ?? matching(metadata?.frameworkVersion, version);
    if (frameworkVersion) bump(this.runFramework, frameworkVersion);
    const commit = (matching(metadata?.commitSha, /^[0-9a-f]{7,40}$/) ?? run.commitSha)?.slice(
      0,
      12,
    );
    if (commit) {
      const entry = this.commits.get(commit) ?? { runs: 0, failed: 0 };
      entry.runs++;
      if (run.status === "failed") entry.failed++;
      this.commits.set(commit, entry);
    }
    for (const raw of inWindow) this.addTurn(record(raw) ?? {});
    return "read";
  }

  private addTurn(turn: Json) {
    this.turns++;
    bump(this.turnStatus, matching(turn.status, word) ?? "unknown");
    const errorCode = matching(turn.errorCode, code);
    if (errorCode) bump(this.turnErrors, errorCode);
    const duration = span(turn.startedAt, turn.completedAt);
    if (duration !== undefined) this.turnDurations.push(duration);
    const principal = matching(
      record(record(record(turn.metadata)?.principal)?.current)?.type,
      word,
    );
    if (principal) bump(this.principals, principal);
    const request = record(turn.humanInputRequest);
    if (request) {
      this.humanInput++;
      if (request.kind === "session-limit-continuation") this.sessionLimit++;
    }
    let steps = -1;
    for (const raw of list(turn.timeline)) {
      const item = record(raw);
      if (typeof item?.stepIndex === "number") steps = Math.max(steps, item.stepIndex);
      const reason = matching(item?.finishReason, word);
      if (reason) bump(this.finishReasons, reason);
    }
    if (steps >= 0) this.turnSteps.push(steps + 1);
    const usage = record(turn.usage);
    const tokens =
      amount(usage?.inputTokens) +
      amount(usage?.cachedInputTokens) +
      amount(usage?.cacheCreationInputTokens) +
      amount(usage?.outputTokens) +
      amount(usage?.reasoningTokens);
    for (const key of Object.keys(this.usage) as (keyof typeof this.usage)[])
      if (key !== "costUsd") this.usage[key] += amount(usage?.[key]);
    const cost = amount(turn.costUsd) || amount(usage?.costUsd);
    this.usage.costUsd += cost;
    if (usage) this.turnTokens.push(tokens);
    if (cost) this.turnCosts.push(cost);
    for (const raw of list(turn.decisions)) {
      const decision = record(raw);
      bump(
        this.decisions,
        `${matching(decision?.purpose, word) ?? "unknown"}:${matching(decision?.outcome, word) ?? "unknown"}`,
      );
    }
    const perTurn = new Map<string, number>();
    for (const raw of list(turn.toolCalls)) {
      const call = record(raw);
      const name = matching(call?.name, toolName);
      if (!call || !name) continue;
      const totals: ToolTotals = this.tools.get(name) ?? {
        calls: 0,
        statuses: new Map(),
        errors: new Map(),
        durations: [],
        maxPerTurn: 0,
        turnsWithBurst: 0,
        subagentCalls: 0,
      };
      totals.calls++;
      bump(totals.statuses, matching(call.status, /^[a-z-]{1,40}$/) ?? "unknown");
      const error = matching(record(call.error)?.code, code);
      if (error) bump(totals.errors, error);
      const callDuration = span(call.startedAt, call.completedAt);
      if (callDuration !== undefined) totals.durations.push(callDuration);
      if (call.childRunId || call.subagentName) totals.subagentCalls++;
      this.tools.set(name, totals);
      bump(perTurn, name);
    }
    for (const [name, calls] of perTurn) {
      const totals = this.tools.get(name)!;
      totals.maxPerTurn = Math.max(totals.maxPerTurn, calls);
      if (calls >= BURST) totals.turnsWithBurst++;
    }
  }

  insights(
    window: Window,
    coverage: Omit<TraceInsights["coverage"], "read" | "contentOmitted">,
  ): TraceInsights {
    const input = this.usage.inputTokens + this.usage.cachedInputTokens;
    return {
      window,
      coverage: { ...coverage, read: this.runs, contentOmitted: this.contentOmitted },
      runs: {
        byStatus: asRecord(this.runStatus),
        byTrigger: asRecord(this.runTrigger),
        byModel: asRecord(this.runModel),
        byFrameworkVersion: asRecord(this.runFramework, 10),
        byCommit: [...this.commits.entries()]
          .sort((a, b) => b[1].runs - a[1].runs)
          .slice(0, 10)
          .map(([commit, counts]) => ({ commit, ...counts })),
      },
      turns: {
        total: this.turns,
        byStatus: asRecord(this.turnStatus),
        errorCodes: topCounts(this.turnErrors, 10),
        finishReasons: asRecord(this.finishReasons),
        principals: asRecord(this.principals, 10),
        sessionLimitContinuations: this.sessionLimit,
        humanInputRequests: this.humanInput,
        ...(percentiles(this.turnDurations) && { durationMs: percentiles(this.turnDurations) }),
        ...(percentiles(this.turnSteps) && { steps: percentiles(this.turnSteps) }),
      },
      tools: [...this.tools.entries()]
        .map(([name, totals]) => {
          const issues = totals.calls - (totals.statuses.get("completed") ?? 0);
          return {
            name,
            calls: totals.calls,
            statuses: asRecord(totals.statuses, 8),
            errorCodes: topCounts(totals.errors, 5),
            maxPerTurn: totals.maxPerTurn,
            turnsWithBurst: totals.turnsWithBurst,
            subagentCalls: totals.subagentCalls,
            ...(percentiles(totals.durations) && { durationMs: percentiles(totals.durations) }),
            issues,
          };
        })
        .sort((a, b) => b.issues - a.issues || b.calls - a.calls)
        .slice(0, 40)
        .map(({ issues: _issues, ...tool }) => tool),
      decisions: asRecord(this.decisions),
      usage: {
        ...this.usage,
        cacheHitRatio: input ? Math.round((this.usage.cachedInputTokens / input) * 1000) / 1000 : 0,
        ...(percentiles(this.turnTokens) && { tokensPerTurn: percentiles(this.turnTokens) }),
        ...(percentiles(this.turnCosts) && { costPerTurnUsd: percentiles(this.turnCosts) }),
      },
    };
  }
}

export async function readTraces(
  c: Config,
  runs: readonly Run[],
  window: Window,
  request: typeof fetch = fetch,
  deadlineMs = 180_000,
): Promise<TraceInsights> {
  const options = c.telemetry.traces || { maxRuns: 0, concurrency: 1 };
  const selected = [...runs].sort((a, b) => b.createdAt - a.createdAt).slice(0, options.maxRuns);
  const token = await credential(c, "vercel");
  const accumulator = new TraceAccumulator(window);
  const reasons = new Map<string, number>();
  let unavailable = 0,
    failed = 0,
    next = 0;
  const stopAt = Date.now() + deadlineMs;
  const read = async (params: Record<string, string>): Promise<Response> => {
    const url = new URL(endpoint);
    for (const [key, value] of Object.entries({
      teamSlug: c.project.teamId,
      project: c.project.projectId,
      environment: "production",
      trace: "1",
      ...params,
    }))
      url.searchParams.set(key, value);
    const send = () =>
      request(url, {
        headers: { authorization: `Bearer ${token}` },
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      });
    const response = await send();
    if (response.status !== 429 && response.status !== 503) return response;
    const retryAfter = Number(response.headers.get("retry-after"));
    const wait = Math.min(
      MAX_RETRY_DELAY_MS,
      Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 1000,
    );
    if (Date.now() + wait >= stopAt) return response;
    await delay(wait);
    return send();
  };
  const runParams = (run: Run) => ({
    runId: run.id,
    ...(run.sessionId && { sessionId: run.sessionId }),
  });
  const readByTurn = async (run: Run): Promise<unknown> => {
    const response = await read({ ...runParams(run), turnIndex: "1" });
    if (!response.ok) return response;
    const index = record(record(await response.json())?.turnIndex);
    const sessionId = matching(index?.sessionId, /^[A-Za-z0-9_.:-]{1,200}$/);
    const chunks = list(index?.chunks).slice(0, MAX_TURN_CHUNKS);
    if (!index || !sessionId || !chunks.length) return { trace: null, meta: {} };
    const turns: unknown[] = [];
    let metadata: unknown;
    for (const raw of chunks) {
      if (Date.now() >= stopAt) break;
      const chunk = record(raw);
      const turnIds = list(chunk?.turnIds).filter((id) => typeof id === "string");
      if (
        !chunk ||
        !turnIds.length ||
        typeof chunk.from !== "number" ||
        typeof chunk.contextFrom !== "number"
      )
        continue;
      const params: Record<string, string> = {
        runId: run.id,
        sessionId,
        turnChunk: "1",
        turnIds: JSON.stringify(turnIds),
        turnFrom: String(chunk.from),
        turnContextFrom: String(chunk.contextFrom),
      };
      if (typeof chunk.to === "number") params.turnTo = String(chunk.to);
      const page = await read(params);
      if (!page.ok) return page;
      const trace = record(record(await page.json())?.trace);
      metadata ??= trace?.metadata;
      turns.push(...list(record(trace?.eve)?.turns));
    }
    return {
      trace: { runId: run.id, metadata: metadata ?? index.metadata, eve: { runId: run.id, turns } },
      meta: { contentOmitted: index.contentOmitted === true },
    };
  };
  const worker = async () => {
    while (next < selected.length && Date.now() < stopAt) {
      const run = selected[next++]!;
      try {
        let response = await read(runParams(run));
        let body: unknown;
        if (response.status === 413) {
          const byTurn = await readByTurn(run);
          if (byTurn instanceof Response) response = byTurn;
          else body = byTurn;
        } else if (response.ok) body = await response.json();
        if (body === undefined) {
          failed++;
          bump(reasons, `HTTP ${response.status}`);
          continue;
        }
        if (accumulator.addRun(run, body) === "unavailable") unavailable++;
      } catch {
        failed++;
        bump(reasons, "request failed");
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, options.concurrency) }, worker));
  const attempted = Math.min(next, selected.length);
  return accumulator.insights(window, {
    runs: runs.length,
    requested: selected.length,
    unavailable,
    failed,
    truncated: attempted < selected.length || selected.length < runs.length,
    reasons: topCounts(reasons, 5).map(({ key, count }) => `${count}× ${key}`),
  });
}

const findingId = (target: string, metric: Finding["metric"]) =>
  digest([target, metric]).slice(0, 24);

export function traceFindings(insights: TraceInsights): Finding[] {
  const findings: Finding[] = [];
  for (const tool of insights.tools) {
    const failed = (tool.statuses.failed ?? 0) + (tool.statuses.cancelled ?? 0);
    if (failed >= 2) {
      const top = tool.errorCodes[0];
      findings.push({
        id: findingId(tool.name, "failure"),
        target: tool.name,
        metric: "failure",
        count: failed,
        samples: tool.calls,
        principals: 0,
        summary: `${failed}/${tool.calls} traced calls failed or were cancelled${top ? `; most common error ${top.key} (${top.count})` : ""}`,
      });
    }
    if (tool.turnsWithBurst >= 2)
      findings.push({
        id: findingId(tool.name, "redundancy"),
        target: tool.name,
        metric: "redundancy",
        count: tool.turnsWithBurst,
        samples: tool.calls,
        principals: 0,
        summary: `${tool.turnsWithBurst} traced turns called ${tool.name} ${BURST}+ times (max ${tool.maxPerTurn}); verify the repetition was necessary`,
      });
  }
  const turnErrors = insights.turns.errorCodes.reduce((sum, entry) => sum + entry.count, 0);
  if (turnErrors >= 2)
    findings.push({
      id: findingId("agent", "failure"),
      target: "agent",
      metric: "failure",
      count: turnErrors,
      samples: insights.turns.total,
      principals: 0,
      summary: `${turnErrors}/${insights.turns.total} traced turns failed; top code ${insights.turns.errorCodes[0]!.key} (${insights.turns.errorCodes[0]!.count})`,
    });
  const truncatedOutputs = insights.turns.finishReasons["length"] ?? 0;
  if (truncatedOutputs >= 2)
    findings.push({
      id: findingId("model-output-limit", "failure"),
      target: "model-output-limit",
      metric: "failure",
      count: truncatedOutputs,
      samples: insights.turns.total,
      principals: 0,
      summary: `${truncatedOutputs} traced model steps stopped at the output token limit (finish reason "length")`,
    });
  if (insights.turns.sessionLimitContinuations >= 1)
    findings.push({
      id: findingId("session-limit", "failure"),
      target: "session-limit",
      metric: "failure",
      count: insights.turns.sessionLimitContinuations,
      samples: insights.turns.total,
      principals: 0,
      summary: `${insights.turns.sessionLimitContinuations} traced turns stopped at a session token limit and asked to continue`,
    });
  for (const [key, count] of Object.entries(insights.decisions))
    if (key.endsWith(":failed") && count >= 2) {
      const purpose = key.slice(0, -":failed".length);
      findings.push({
        id: findingId(`decision:${purpose}`, "failure"),
        target: `decision:${purpose}`,
        metric: "failure",
        count,
        samples: Object.entries(insights.decisions)
          .filter(([other]) => other.startsWith(`${purpose}:`))
          .reduce((sum, [, n]) => sum + n, 0),
        principals: 0,
        summary: `${count} traced ${purpose} decisions failed`,
      });
    }
  return findings;
}
