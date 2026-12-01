import type { SessionStreamEvent } from "#protocol/session-event.js";
import type { RuntimeIdentity } from "#protocol/session-events/families/session.js";
import type { Client } from "#client/client.js";
import { toErrorMessage } from "#shared/errors.js";
import { addTokenUsage } from "#shared/token-usage-math.js";
import type { TokenUsage } from "#shared/token-usage.js";
import type {
  AssertionResult,
  EveEval,
  EveEvalContext,
  EveEvalDerivedFacts,
  EveEvalJudgeConfig,
  EveEvalResult,
  EveEvalSessionResult,
  EveEvalTargetHandle,
  EveEvalTaskResult,
  EveEvalTurn,
  EveEvalVerdict,
} from "#evals/types.js";
import { runUntilAborted } from "#evals/abort.js";
import { createEmptyDerivedFacts, deriveRunFacts } from "#evals/runner/derive-run-facts.js";
import { EvalSessionManager, type EvalSessionStartedEvent } from "#evals/session.js";
import { scopeEvalTargetHandle, targetTools } from "#evals/target.js";
import { AssertionCollector, createScopedAssertions } from "#evals/assertions/collector.js";
import { outputOf } from "#evals/output.js";
import { buildJudgeContext } from "#evals/judge.js";
import { EvalRequirementFailed, EvalSkipped } from "#evals/control-flow.js";

const EVAL_TIMEOUT_CLEANUP_TIMEOUT_MS = 5_000;

export interface ExecuteTaskOptions {
  readonly client: Client;
  readonly evaluation: EveEval;
  readonly onLog?: (message: string) => void;
  readonly onSessionStart?: (event: EvalSessionStartedEvent) => void;
  readonly setupContext?: unknown;
  readonly target: EveEvalTargetHandle;
  readonly timeoutMs?: number;
}

export interface ExecuteEvalOptions extends ExecuteTaskOptions {
  readonly startedAt?: string;
}

export interface ExecuteTaskResult {
  readonly result: EveEvalTaskResult;
  readonly assertions: readonly AssertionResult[];
  readonly error?: string;
  readonly skipReason?: string;
}

export async function executeEval(options: ExecuteEvalOptions): Promise<EveEvalResult> {
  const startedAt = options.startedAt ?? new Date().toISOString();
  let outcome: ExecuteTaskResult;
  try {
    outcome = await executeTask({
      ...options,
      timeoutMs: options.timeoutMs ?? options.evaluation.timeoutMs,
    });
  } catch (err) {
    outcome = { result: failedTaskResult(), assertions: [], error: toErrorMessage(err) };
  }
  return {
    id: options.evaluation.id,
    result: outcome.result,
    assertions: outcome.assertions,
    verdict: computeEvalVerdict(outcome),
    error: outcome.error,
    skipReason: outcome.skipReason,
    startedAt,
    completedAt: new Date().toISOString(),
  };
}

export function computeEvalVerdict(input: {
  readonly error?: string;
  readonly assertions: readonly AssertionResult[];
  readonly skipReason?: string;
}): EveEvalVerdict {
  if (input.error !== undefined) return "failed";
  let demoted = false;
  for (const assertion of input.assertions) {
    if (assertion.passed !== false) continue;
    if (assertion.severity === "gate") return "failed";
    demoted = true;
  }
  if (input.skipReason !== undefined) return "skipped";
  return demoted ? "scored" : "passed";
}

export async function executeTask(options: ExecuteTaskOptions): Promise<ExecuteTaskResult> {
  const { client, evaluation, target, timeoutMs } = options;
  const signal =
    timeoutMs === undefined ? new AbortController().signal : AbortSignal.timeout(timeoutMs);
  const collector = new AssertionCollector(targetTools(target));
  const manager = new EvalSessionManager({
    client,
    collector,
    devRoutes: target.capabilities?.devRoutes === true,
    onSessionStart: options.onSessionStart,
    signal,
  });

  const logs: string[] = [];
  const context = buildEvalContext({
    collector,
    manager,
    signal,
    judge: evaluation.judge,
    setupContext: options.setupContext,
    target: scopeEvalTargetHandle(target, { sessions: manager }),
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
    if (err instanceof EvalSkipped) skipReason = err.reason;
    else if (!(err instanceof EvalRequirementFailed)) error = toErrorMessage(err);
  }

  if (timeoutMs !== undefined && signal.aborted) {
    const failures = (
      await manager.cleanup(AbortSignal.timeout(EVAL_TIMEOUT_CLEANUP_TIMEOUT_MS))
    ).flatMap((result) => (result.status === "rejected" ? [toErrorMessage(result.reason)] : []));
    if (failures.length > 0) {
      const detail = `Eval timeout cleanup failed: ${failures.join("; ")}`;
      error = error === undefined ? detail : `${error}\n${detail}`;
    }
  }

  const result = buildTaskResult(logs, manager.snapshots(), manager.lastTurnSession()?.lastTurn);
  return { result, assertions: await collector.finalize(result), error, skipReason };
}

function failedTaskResult(): EveEvalTaskResult {
  return {
    data: undefined,
    reply: undefined,
    sessionEnded: false,
    status: "failed",
    events: [],
    derived: createEmptyDerivedFacts(),
    traceContexts: [],
  };
}

function buildTaskResult(
  logs: readonly string[],
  sessions: readonly EveEvalSessionResult[],
  turn: EveEvalTurn | undefined,
): EveEvalTaskResult {
  const events = sessions.flatMap((session) => session.events);
  return {
    data: turn?.data,
    outcome: turn?.outcome,
    error: turn?.error,
    reply: turn?.reply,
    view: turn?.view,
    sessionEnded: turn?.sessionEnded ?? false,
    sessionId: sessions.find((session) => session.primary)?.sessionId ?? sessions[0]?.sessionId,
    status: turn?.status ?? "completed",
    events,
    logs,
    derived: combineDerivedFacts(sessions),
    sessions,
    runtimeIdentity: runtimeIdentityOf(events),
    traceContexts: sessions.flatMap((session) =>
      session.sessionId === undefined
        ? []
        : session.traceContexts.map((trace) => ({
            ...trace,
            primary: session.primary,
            sessionId: session.sessionId!,
          })),
    ),
  };
}

export function combineDerivedFacts(
  sessions: readonly EveEvalSessionResult[],
): EveEvalDerivedFacts {
  if (sessions.length === 0) return createEmptyDerivedFacts();

  const derived = derivedBySession(sessions);
  const toolCalls = derived.flatMap((facts) => facts.toolCalls);
  const skillLoads = derived.flatMap((facts) => facts.skillLoads);
  const subagentCalls = derived.flatMap((facts) => facts.subagentCalls);
  return {
    toolCalls,
    toolCallCount: toolCalls.length,
    skillLoads,
    subagentCalls,
    subagentCallCount: subagentCalls.length,
    interactions: derived.flatMap((facts) => facts.interactions),
    parked: derived.some((facts) => facts.parked),
    messageCount: sum(sessions, (session) => session.derived.messageCount),
    reasoningBlockCount: sum(sessions, (session) => session.derived.reasoningBlockCount),
    models: [...new Set(sessions.flatMap((session) => session.derived.models))],
    usage: evalUsage(sessions),
    failureCode: sessions.find((session) => session.derived.failureCode !== undefined)?.derived
      .failureCode,
  };
}

function derivedBySession(
  sessions: readonly EveEvalSessionResult[],
): readonly EveEvalDerivedFacts[] {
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
        byPosition.set(`${event.meta.position.line}:${event.meta.position.index}`, event);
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
  if (counted.length === 0 || !counted.every((usage): usage is TokenUsage => usage !== undefined))
    return undefined;
  const total = counted.reduce(addTokenUsage);
  if (counted.every((usage) => usage.costUsd !== undefined)) return total;
  const { costUsd: _drop, ...withoutCost } = total;
  return withoutCost;
}

function lastUsageRecordedAt(events: readonly SessionStreamEvent[]): number | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event?.type === "usage.recorded") return Date.parse(event.meta.at);
  }
  return undefined;
}

function runtimeIdentityOf(events: readonly SessionStreamEvent[]): RuntimeIdentity | undefined {
  for (const event of events) {
    if (event.type === "session.started" && event.data.runtime !== undefined)
      return event.data.runtime;
  }
  return undefined;
}

function sum<T>(entries: readonly T[], read: (entry: T) => number): number {
  return entries.reduce((total, entry) => total + read(entry), 0);
}

function buildEvalContext(deps: {
  readonly setupContext?: unknown;
  readonly manager: EvalSessionManager;
  readonly collector: AssertionCollector;
  readonly target: EveEvalTargetHandle;
  readonly signal: AbortSignal;
  readonly judge: EveEvalJudgeConfig | undefined;
  readonly log: (message: string) => void;
}): EveEvalContext {
  const { collector, manager, signal } = deps;
  return {
    session: (options) => manager.session(options),
    send: (message, options) => manager.send(message, options),
    context: deps.setupContext,
    abortSignal: signal,
    target: deps.target,
    log: deps.log,
    sleep: (ms) => sleep(ms, signal),
    ...createScopedAssertions(collector, {
      timing: "final",
      select: (result) => ({ ...result, output: outputOf(result) }),
    }),
    check: (value, assertion) => collector.check(value, assertion),
    score: (evaluation) => collector.recordScore(evaluation),
    require: async (value, assertion) => {
      if (!(await collector.require(value, assertion))) throw new EvalRequirementFailed();
      return value;
    },
    skip: (reason) => {
      if (reason.trim().length === 0) throw new Error("skip() requires a non-empty reason.");
      if (collector.hasEntries || manager.hasActivity())
        throw new Error(
          "skip() must be called before creating sessions, sending messages, or recording assertions.",
        );
      throw new EvalSkipped(reason);
    },
    judge: buildJudgeContext({
      collector,
      getReply: () => manager.lastTurnSession()?.lastTurn?.reply ?? null,
      getInput: () => manager.lastTurnSession()?.lastInput ?? "",
      judge: deps.judge,
      signal,
    }),
  };
}

function sleep(ms = 1_000, signal?: AbortSignal): Promise<void> {
  if (!Number.isFinite(ms) || ms < 0)
    throw new Error("sleep() duration must be a non-negative finite number.");
  if (signal?.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timeout);
        reject(signal.reason);
      },
      { once: true },
    );
  });
}
