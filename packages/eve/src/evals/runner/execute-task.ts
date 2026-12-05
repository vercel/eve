import type { SessionStreamEvent } from "#protocol/session-event.js";
import { runUntilAborted } from "#evals/abort.js";
import type { Client } from "#client/client.js";
import type { RuntimeIdentity } from "#protocol/session-events/families/session.js";
import { toErrorMessage } from "#shared/errors.js";
import { addTokenUsage } from "#shared/token-usage-math.js";
import type { TokenUsage } from "#shared/token-usage.js";
import type {
  AssertionResult,
  EveEval,
  EveEvalDerivedFacts,
  EveEvalSessionResult,
  EveEvalTargetHandle,
  EveEvalTaskResult,
  EveEvalTraceContext,
  EveEvalTurn,
} from "#evals/types.js";
import { createEmptyDerivedFacts, deriveRunFacts } from "#evals/runner/derive-run-facts.js";
import { EvalSessionManager } from "#evals/session-manager.js";
import { EvalSpendMeter, type RunSpendLedger } from "#evals/spend.js";
import type { EvalSessionStartedEvent } from "#evals/session.js";
import { createEvalContext } from "#evals/context.js";
import { scopeEvalTargetHandle, targetTools } from "#evals/target.js";
import { AssertionCollector } from "#evals/assertions/collector.js";
import { EvalRequirementFailed, EvalSkipped } from "#evals/control-flow.js";

const EVAL_TIMEOUT_CLEANUP_TIMEOUT_MS = 5_000;

interface ExecuteTaskOptions {
  readonly client: Client | undefined;
  readonly evaluation: EveEval;
  readonly onLog?: (message: string) => void;
  readonly onSessionStart?: (event: EvalSessionStartedEvent) => void;
  readonly setupContext?: unknown;
  readonly target: EveEvalTargetHandle;
  readonly timeoutMs?: number;
  readonly runSignal?: AbortSignal;
  readonly spend?: RunSpendLedger;
}

interface ExecuteTaskResult {
  readonly spendUsd?: number;
  readonly result: EveEvalTaskResult;
  readonly assertions: readonly AssertionResult[];
  readonly error?: string;
  readonly skipReason?: string;
}

export async function executeTask(options: ExecuteTaskOptions): Promise<ExecuteTaskResult> {
  const { client, evaluation, target, timeoutMs } = options;
  const signal = AbortSignal.any([
    ...(timeoutMs === undefined ? [] : [AbortSignal.timeout(timeoutMs)]),
    ...(options.runSignal === undefined ? [] : [options.runSignal]),
  ]);
  const meter = new EvalSpendMeter(options.spend);
  const collector = new AssertionCollector(targetTools(target));
  const manager = new EvalSessionManager({
    client,
    collector,
    devRoutes: target.capabilities?.devRoutes === true,
    onSessionStart: options.onSessionStart,
    onUsageCost: (key, costUsd) => meter.observeSessionUsage(key, costUsd),
    signal,
  });
  const targetForRun = scopeEvalTargetHandle(target, {
    sessions: manager,
  });

  const logs: string[] = [];
  const { context } = createEvalContext({
    setupContext: options.setupContext,
    collector,
    manager,
    target: targetForRun,
    signal,
    judge: evaluation.judge,
    meter,
    log: (message) => {
      logs.push(message);
      options.onLog?.(message);
    },
  });

  let error: string | undefined;
  let skipReason: string | undefined;
  try {
    await runUntilAborted(evaluation.test(context), signal);
    await runUntilAborted(manager.verifyStubs(), signal);
  } catch (err) {
    if (err instanceof EvalSkipped) {
      skipReason = err.reason;
    } else if (!(err instanceof EvalRequirementFailed)) {
      error = toErrorMessage(err);
    }
  }

  if (signal.aborted) {
    const cleanupResults = await manager.cleanup(
      AbortSignal.timeout(EVAL_TIMEOUT_CLEANUP_TIMEOUT_MS),
    );
    const cleanupErrors = cleanupResults.flatMap((result) =>
      result.status === "rejected" ? [toErrorMessage(result.reason)] : [],
    );
    if (cleanupErrors.length > 0) {
      const cleanupDetail = `Eval abort cleanup failed: ${cleanupErrors.join("; ")}`;
      error = error === undefined ? cleanupDetail : `${error}\n${cleanupDetail}`;
    }
  }

  const result = buildTaskResult({
    logs,
    sessions: manager.snapshots(),
    turn: manager.lastTurnSession()?.lastTurn,
  });
  const assertions = await collector.finalize(result);
  meter.settleSessions(result.derived.usage?.costUsd);

  return { result, assertions, error, skipReason, spendUsd: meter.spendUsd };
}

function buildTaskResult(input: {
  readonly logs: readonly string[];
  readonly sessions: readonly EveEvalSessionResult[];
  readonly turn: EveEvalTurn | undefined;
}): EveEvalTaskResult {
  const events = input.sessions.flatMap((session) => session.events);
  return {
    data: input.turn?.data,
    outcome: input.turn?.outcome,
    error: input.turn?.error,
    reply: input.turn?.reply,
    view: input.turn?.view,
    sessionEnded: input.turn?.sessionEnded ?? false,
    sessionId: selectPrimarySessionId(input.sessions),
    status: input.turn?.status ?? "completed",
    events,
    logs: input.logs,
    derived: combineDerivedFacts(input.sessions),
    sessions: input.sessions,
    runtimeIdentity: extractRuntimeIdentity(events),
    traceContexts: collectTraceContexts(input.sessions),
  };
}

function collectTraceContexts(
  sessions: readonly EveEvalSessionResult[],
): readonly EveEvalTraceContext[] {
  return sessions.flatMap((session) => {
    const sessionId = session.sessionId;
    if (sessionId === undefined) return [];
    return session.traceContexts.map((traceContext) => ({
      ...traceContext,
      primary: session.primary,
      sessionId,
    }));
  });
}

function derivedBySession(
  sessions: readonly EveEvalSessionResult[],
): readonly EveEvalSessionResult["derived"][] {
  const groups: EveEvalSessionResult[][] = [];
  const byId = new Map<string, EveEvalSessionResult[]>();
  for (const session of sessions) {
    const group = session.sessionId === undefined ? undefined : byId.get(session.sessionId);
    if (group !== undefined) {
      group.push(session);
      continue;
    }
    const created = [session];
    groups.push(created);
    if (session.sessionId !== undefined) byId.set(session.sessionId, created);
  }
  return groups.map((group) => {
    if (group.length === 1) return group[0]!.derived;
    const byPosition = new Map<string, SessionStreamEvent>();
    for (const session of group) {
      for (const event of session.events) {
        const { index, line } = event.meta.position;
        byPosition.set(`${line}:${index}`, event);
      }
    }
    const events = [...byPosition.values()].sort(
      (a, b) =>
        a.meta.position.line - b.meta.position.line ||
        a.meta.position.index - b.meta.position.index,
    );
    return deriveRunFacts(events, { sessionId: group[0]!.sessionId });
  });
}

export function combineDerivedFacts(
  sessions: readonly EveEvalSessionResult[],
): EveEvalDerivedFacts {
  if (sessions.length === 0) return createEmptyDerivedFacts();

  const derived = derivedBySession(sessions);
  const toolCalls = derived.flatMap((facts) => facts.toolCalls);
  const skillLoads = derived.flatMap((facts) => facts.skillLoads);
  const subagentCalls = derived.flatMap((facts) => facts.subagentCalls);
  const interactions = derived.flatMap((facts) => facts.interactions);
  const failureCode = sessions.find((session) => session.derived.failureCode !== undefined)?.derived
    .failureCode;

  return {
    toolCalls,
    toolCallCount: toolCalls.length,
    skillLoads,
    subagentCalls,
    subagentCallCount: subagentCalls.length,
    interactions,
    parked: derived.some((facts) => facts.parked),
    messageCount: sum(sessions, (session) => session.derived.messageCount),
    reasoningBlockCount: sum(sessions, (session) => session.derived.reasoningBlockCount),
    models: [...new Set(sessions.flatMap((session) => session.derived.models))],
    usage: evalUsage(sessions),
    failureCode,
  };
}

function evalUsage(sessions: readonly EveEvalSessionResult[]): TokenUsage | undefined {
  const opened = new Set(
    sessions.flatMap((session) =>
      session.events.flatMap((event) =>
        event.type === "child.opened" ? [event.data.sessionId] : [],
      ),
    ),
  );
  const latestById = new Map<string | undefined, { at: number; usage: TokenUsage | undefined }>();
  for (const session of sessions) {
    const at = lastUsageRecordedAt(session.events) ?? -Infinity;
    const prior = latestById.get(session.sessionId);
    if (prior === undefined || at >= prior.at)
      latestById.set(session.sessionId, { at, usage: session.derived.usage });
  }
  const counted = [...latestById].flatMap(([id, latest]) =>
    id !== undefined && opened.has(id) ? [] : [latest.usage],
  );
  if (counted.length === 0) return undefined;
  if (!counted.every((usage): usage is TokenUsage => usage !== undefined)) return undefined;
  const total = counted.reduce(addTokenUsage);
  if (counted.every((usage) => usage.costUsd !== undefined)) return total;
  const { costUsd: _partial, ...withoutCost } = total;
  return withoutCost;
}

function lastUsageRecordedAt(events: readonly SessionStreamEvent[]): number | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event?.type === "usage.recorded") return Date.parse(event.meta.at);
  }
  return undefined;
}

function selectPrimarySessionId(sessions: readonly EveEvalSessionResult[]): string | undefined {
  return sessions.find((session) => session.primary)?.sessionId ?? sessions[0]?.sessionId;
}

function extractRuntimeIdentity(
  events: readonly SessionStreamEvent[],
): RuntimeIdentity | undefined {
  for (const event of events) {
    if (event.type === "session.started" && event.data.runtime !== undefined) {
      return event.data.runtime;
    }
  }

  return undefined;
}

function sum<T>(entries: readonly T[], read: (entry: T) => number): number {
  return entries.reduce((total, entry) => total + read(entry), 0);
}
