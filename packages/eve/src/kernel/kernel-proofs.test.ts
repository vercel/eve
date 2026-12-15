import { describe, expect, it, vi } from "vitest";

import { getInputTokenCount, withPromptMeasurement } from "#execution/compaction/engine.js";
import { resolveMaxOutputTokens } from "#execution/model-port/call/recovery.js";
import { usageOf } from "#harness/facts.js";
import { checkSessionUsageLimit, DEFAULT_SESSION_USAGE_LIMIT } from "#harness/hitl/budget.js";
import type { HarnessSession } from "#harness/types.js";
import {
  earliestWakeAt,
  isRunnableContinuation,
  type ContinuationSummary,
} from "#kernel/continuation.js";
import {
  decideNext,
  parksBeforeTurn,
  queueTurnInputFirst,
  type KernelSnapshot,
  type NextEffect,
} from "#kernel/decide.js";
import { dueContinuations, sessionWait, type WaitFacts } from "#kernel/wait.js";
import {
  reduceWorkPhase,
  type GenericWorkPhase,
  type WorkPhaseEvent,
  type WorkPhaseKind,
} from "#kernel/work-phase.js";
import type { Usage } from "#protocol/session-events/envelope.js";
import { emptySessionView, foldLines } from "#protocol/session-projection/fold.js";
import type { SessionUsageLimit } from "#shared/agent-definition.js";

type Phase = GenericWorkPhase<string, string, string, string, string, string>;
type PhaseEvent = WorkPhaseEvent<string, string, string, string, string, string>;

const BOOLEANS = [false, true] as const;
const ADVERSARIAL_NUMBERS = [
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
  -0,
  0,
  -1,
  Number.MAX_SAFE_INTEGER,
] as const;
const isReading = (value: number): boolean => value >= 0 && Number.isFinite(value);

function frozen<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Object.values(value)) frozen(inner);
  }
  return value;
}

const CLEARING = { interactionId: "ask-1", responder: "alice" } as const;
const DRIVER = { kind: "builtin-durable", onSteer: "keep", state: {}, version: 1 } as const;

const PHASES: readonly Phase[] = frozen([
  { kind: "pending" },
  { approval: "approval-1", kind: "awaiting_approval" },
  { kind: "awaiting_sign_in", signIns: ["github"] },
  { ...CLEARING, kind: "awaiting_sign_in", signIns: ["github", "linear"] },
  { kind: "ready" },
  { ...CLEARING, kind: "ready" },
  { driver: DRIVER, kind: "running_driver" },
  { kind: "running_task", task: "task-1" },
  { kind: "settled", result: "first-result" },
  { kind: "settled", result: "first-result", skillLoad: "skill-1" },
]);

const EVENTS: readonly PhaseEvent[] = frozen([
  { approval: "approval-2", type: "request_approval" },
  { clearing: {}, type: "approve" },
  { clearing: { interactionId: "ask-2", responder: "bob" }, type: "approve" },
  { signIns: [], type: "require_sign_in" },
  { signIns: ["slack"], type: "require_sign_in" },
  { clearing: { responder: "carol" }, signIns: [], type: "require_sign_in" },
  { clearing: { interactionId: "ask-3" }, signIns: ["notion"], type: "require_sign_in" },
  { driver: { ...DRIVER, version: 2 }, type: "start_driver" },
  { type: "end_driver" },
  { task: "task-2", type: "start_task" },
  { result: "later-result", type: "settle" },
  { result: "later-result", skillLoad: "skill-2", type: "settle" },
]);

const PHASE_KEYS: Readonly<Record<WorkPhaseKind, readonly string[]>> = {
  awaiting_approval: ["approval", "kind"],
  awaiting_sign_in: ["interactionId", "kind", "responder", "signIns"],
  pending: ["kind"],
  ready: ["interactionId", "kind", "responder"],
  running_driver: ["driver", "kind"],
  running_task: ["kind", "task"],
  settled: ["kind", "result", "skillLoad"],
};
const REQUIRED_KEYS: Readonly<Record<WorkPhaseKind, readonly string[]>> = {
  awaiting_approval: ["approval"],
  awaiting_sign_in: ["signIns"],
  pending: [],
  ready: [],
  running_driver: ["driver"],
  running_task: ["task"],
  settled: ["result"],
};

function clearingOf(phase: Phase): { interactionId?: string; responder?: string } {
  return phase.kind === "ready" || phase.kind === "awaiting_sign_in"
    ? { interactionId: phase.interactionId, responder: phase.responder }
    : {};
}

function phaseViolations(before: Phase, event: PhaseEvent, after: Phase): string[] {
  const violations: string[] = [];
  const allowed = PHASE_KEYS[after.kind];
  if (allowed === undefined) return [`"${String(after.kind)}" is not a work phase`];
  for (const [key, value] of Object.entries(after)) {
    if (!allowed.includes(key)) violations.push(`${after.kind} carries a stray "${key}"`);
    if (value === undefined) violations.push(`${after.kind} carries an undefined "${key}"`);
  }
  for (const key of REQUIRED_KEYS[after.kind]) {
    if (!(key in after)) violations.push(`${after.kind} lost its "${key}"`);
  }
  if (after.kind === "awaiting_sign_in" && after.signIns.length === 0)
    violations.push("awaiting_sign_in holds no sign-ins");

  if (before.kind === "settled") {
    if (after !== before) violations.push("a settled phase changed");
    return violations;
  }
  const prior = clearingOf(before);
  const next = clearingOf(after);
  switch (event.type) {
    case "request_approval":
      if (after.kind !== "awaiting_approval" || after.approval !== event.approval)
        violations.push("request_approval did not record its approval");
      break;
    case "approve":
      if (
        after.kind !== "ready" ||
        next.interactionId !== event.clearing.interactionId ||
        next.responder !== event.clearing.responder
      )
        violations.push("approve lost its clearing");
      break;
    case "require_sign_in": {
      const signIns = [
        ...(before.kind === "awaiting_sign_in" ? before.signIns : []),
        ...event.signIns,
      ];
      if (after.kind !== (signIns.length > 0 ? "awaiting_sign_in" : "ready"))
        violations.push(`require_sign_in with ${signIns.length} sign-ins became ${after.kind}`);
      if (after.kind === "awaiting_sign_in" && after.signIns.join() !== signIns.join())
        violations.push("require_sign_in did not append its sign-ins in order");
      if (
        next.interactionId !== (event.clearing?.interactionId ?? prior.interactionId) ||
        next.responder !== (event.clearing?.responder ?? prior.responder)
      )
        violations.push("require_sign_in lost the clearing");
      break;
    }
    case "start_driver":
      if (after.kind !== "running_driver" || after.driver !== event.driver)
        violations.push("start_driver did not record its driver");
      break;
    case "end_driver":
      if (before.kind === "running_driver" ? after.kind !== "pending" : after !== before)
        violations.push("end_driver touched a phase that runs no driver");
      break;
    case "start_task":
      if (after.kind !== "running_task" || after.task !== event.task)
        violations.push("start_task did not record its task");
      break;
    case "settle":
      if (
        after.kind !== "settled" ||
        after.result !== event.result ||
        after.skillLoad !== event.skillLoad
      )
        violations.push("settle did not record its result");
      break;
  }
  return violations;
}

describe("reduceWorkPhase over its whole state space", () => {
  it("keeps every one-step transition well-formed, with settled absorbing and clearings preserved", () => {
    const kindPairs = new Set<string>();
    const violations: string[] = [];
    for (const phase of PHASES) {
      for (const event of EVENTS) {
        const after = reduceWorkPhase(phase, event);
        kindPairs.add(`${phase.kind}+${event.type}`);
        for (const violation of phaseViolations(phase, event, after))
          violations.push(`${JSON.stringify(phase)} + ${JSON.stringify(event)}: ${violation}`);
      }
    }
    expect(violations).toEqual([]);
    expect(kindPairs.size).toBe(7 * 7);
  });

  it("keeps every two- and three-step chain well-formed, and never leaves settled", () => {
    const kindChains = new Set<string>();
    const violations: string[] = [];
    let chains = 0;
    for (const phase of PHASES) {
      for (const first of EVENTS) {
        const one = reduceWorkPhase(phase, first);
        for (const second of EVENTS) {
          const two = reduceWorkPhase(one, second);
          kindChains.add(`${phase.kind}+${first.type}+${second.type}`);
          violations.push(...phaseViolations(one, second, two));
          for (const third of EVENTS) {
            const three = reduceWorkPhase(two, third);
            chains += 1;
            violations.push(...phaseViolations(two, third, three));
            const settledAt = [phase, one, two].find((step) => step.kind === "settled");
            if (settledAt !== undefined && three !== settledAt)
              violations.push(`${phase.kind} left settled after ${first.type}, ${second.type}`);
          }
        }
      }
    }
    expect(violations).toEqual([]);
    expect(kindChains.size).toBe(7 * 7 * 7);
    expect(chains).toBe(PHASES.length * EVENTS.length ** 3);
  });
});

const TIMER = { kind: "builtin-durable", version: 1 } as const;
const runnable = (callId: string, onSteer: "cancel" | "keep"): ContinuationSummary => ({
  ...TIMER,
  callId,
  onSteer,
});
const timer = (
  callId: string,
  onSteer: "cancel" | "keep",
  wakeAt: number,
): ContinuationSummary => ({
  ...runnable(callId, onSteer),
  waiting: { wakeAt },
});
const hook = (callId: string, onSteer: "cancel" | "keep"): ContinuationSummary => ({
  ...runnable(callId, onSteer),
  waiting: { hookTokens: ["hook-1"] },
});

const NOW = 5_000;
const CONTINUATION_SETS: readonly (readonly ContinuationSummary[])[] = frozen([
  [],
  [runnable("run-keep", "keep")],
  [runnable("run-cancel", "cancel")],
  [timer("nap-keep", "keep", 9_000)],
  [timer("nap-cancel", "cancel", 9_000)],
  [hook("hook-keep", "keep")],
  [hook("hook-cancel", "cancel")],
  [timer("late", "keep", 9_000), timer("early", "keep", 7_000)],
  [hook("hook-keep", "keep"), timer("nap-keep", "keep", 8_000)],
  [timer("nap-keep", "keep", 9_000), runnable("run-keep", "keep")],
  [runnable("run-keep", "keep"), timer("nap-cancel", "cancel", 9_000)],
  [hook("hook-keep", "keep"), runnable("run-cancel", "cancel")],
]);

function* kernelStates(): Generator<{
  readonly snapshot: KernelSnapshot;
  readonly step: { readonly hasTurnMessages: boolean; readonly runtimeEndsTurn: boolean };
}> {
  for (const continuations of CONTINUATION_SETS)
    for (const activeTurnId of [undefined, "turn-1"])
      for (const awaitsProviderToolResult of BOOLEANS)
        for (const blocked of BOOLEANS)
          for (const endingStepCommitted of BOOLEANS)
            for (const hasQueuedClientContext of BOOLEANS)
              for (const hasQueuedTurnInput of BOOLEANS)
                for (const queuedMessagePresent of BOOLEANS)
                  for (const workingTaskIds of [[], ["task-1"]])
                    for (const hasTurnMessages of BOOLEANS)
                      for (const runtimeEndsTurn of BOOLEANS)
                        yield frozen({
                          snapshot: {
                            activeTurnId,
                            awaitsProviderToolResult,
                            blocked,
                            continuations,
                            endingStepCommitted,
                            hasQueuedClientContext,
                            hasQueuedTurnInput,
                            queuedMessagePresent,
                            workingTaskIds,
                          },
                          step: { hasTurnMessages, runtimeEndsTurn },
                        });
}

function decisionViolations(
  snapshot: KernelSnapshot,
  step: { readonly hasTurnMessages: boolean; readonly runtimeEndsTurn: boolean },
  effect: NextEffect,
): string[] {
  const violations: string[] = [];
  const steered = step.hasTurnMessages || snapshot.queuedMessagePresent;
  const cancellable = snapshot.continuations.find((entry) => entry.onSteer === "cancel");
  const resumable = snapshot.continuations.find(isRunnableContinuation);
  const continuationWork = resumable !== undefined || (steered && cancellable !== undefined);
  const timers = snapshot.continuations.flatMap((entry) =>
    entry.waiting?.wakeAt === undefined ? [] : [entry.waiting.wakeAt],
  );
  const fail = (reason: string) => violations.push(`${effect.kind} ${reason}`);

  if (steered && cancellable !== undefined) {
    if (effect.kind !== "cancel_continuation" || effect.callId !== cancellable.callId)
      fail("ignored a steered cancellable continuation");
  } else if (resumable !== undefined) {
    if (effect.kind !== "resume_continuation" || effect.callId !== resumable.callId)
      fail("ignored a runnable continuation");
  }
  switch (effect.kind) {
    case "cancel_continuation":
      if (!steered) fail("cancelled a continuation nothing steered");
      break;
    case "resume_continuation":
      if (effect.requeueTurnInput !== step.hasTurnMessages) fail("mishandled the turn input");
      break;
    case "settle_turn":
      if (snapshot.blocked) fail("while blocked");
      if (snapshot.workingTaskIds.length > 0) fail("over working tasks");
      if (step.hasTurnMessages) fail("over unread turn messages");
      if (snapshot.hasQueuedTurnInput) fail("over queued turn input");
      if (continuationWork) fail("over continuation work");
      if (!step.runtimeEndsTurn && !snapshot.endingStepCommitted) fail("before the turn ended");
      break;
    case "call_model":
      if (snapshot.blocked) fail("while blocked");
      if (continuationWork) fail("over continuation work");
      if (effect.takeQueuedClientContext && !snapshot.hasQueuedClientContext)
        fail("took client context that is not queued");
      if (
        effect.takeQueuedClientContext &&
        snapshot.awaitsProviderToolResult &&
        snapshot.hasQueuedTurnInput
      )
        fail("took client context ahead of a provider tool result");
      break;
    case "park":
      if (!snapshot.blocked) fail("without being blocked");
      if (effect.wakeAt !== (timers.length === 0 ? undefined : Math.min(...timers)))
        fail(`carried wakeAt ${String(effect.wakeAt)}`);
      break;
    case "yield_queued":
      if (!snapshot.hasQueuedTurnInput || snapshot.awaitsProviderToolResult || snapshot.blocked)
        fail("without yieldable queued input");
      break;
    case "hold":
      if (effect.taskIds !== snapshot.workingTaskIds || effect.taskIds.length === 0)
        fail("without working tasks");
      if (step.hasTurnMessages || snapshot.hasQueuedTurnInput || snapshot.blocked)
        fail("over pending input");
      break;
  }
  return violations;
}

describe("decideNext, parksBeforeTurn, and queueTurnInputFirst over every snapshot", () => {
  it("never settles, calls the model, or parks against the facts of any snapshot", () => {
    const violations: string[] = [];
    const reached = new Map<string, number>();
    let states = 0;
    for (const { snapshot, step } of kernelStates()) {
      const effect = decideNext(snapshot, step);
      states += 1;
      reached.set(effect.kind, (reached.get(effect.kind) ?? 0) + 1);
      for (const violation of decisionViolations(snapshot, step, effect))
        violations.push(`${JSON.stringify({ snapshot, step })}: ${violation}`);
    }
    expect(violations.slice(0, 5)).toEqual([]);
    expect(states).toBe(CONTINUATION_SETS.length * 2 ** 10);
    expect([...reached.keys()].sort()).toEqual([
      "call_model",
      "cancel_continuation",
      "hold",
      "park",
      "resume_continuation",
      "settle_turn",
      "yield_queued",
    ]);
  });

  it("parks before the turn only when blocked with nothing approved or runnable, and decideNext agrees", () => {
    const violations: string[] = [];
    let parked = 0;
    for (const { snapshot, step } of kernelStates()) {
      for (const approvedCount of [0, 1]) {
        const parks = parksBeforeTurn(snapshot, approvedCount);
        const resumable = snapshot.continuations.some(isRunnableContinuation);
        if (parks !== (snapshot.blocked && approvedCount === 0 && !resumable))
          violations.push(
            `parksBeforeTurn=${parks}: ${JSON.stringify({ approvedCount, snapshot })}`,
          );
        if (!parks) continue;
        parked += 1;
        const effect = decideNext(snapshot, step);
        if (effect.kind !== "park" && effect.kind !== "cancel_continuation")
          violations.push(`decideNext chose ${effect.kind} for a turn that parks first`);
        if (effect.kind === "park" && effect.wakeAt !== earliestWakeAt(snapshot.continuations))
          violations.push("the park lost the earliest wake time");
      }
    }
    expect(violations.slice(0, 5)).toEqual([]);
    expect(parked).toBeGreaterThan(0);
  });

  it("queues turn input first exactly when an approval settled or a provider tool result is awaited mid-turn", () => {
    const violations: string[] = [];
    for (const { snapshot } of kernelStates()) {
      for (const approvedCount of [0, 1, 2]) {
        for (const settledApprovals of BOOLEANS) {
          const first = queueTurnInputFirst(snapshot, { approvedCount, settledApprovals });
          const awaited = snapshot.awaitsProviderToolResult && snapshot.activeTurnId !== undefined;
          if (first !== (approvedCount > 0 || settledApprovals || awaited))
            violations.push(JSON.stringify({ approvedCount, first, settledApprovals, snapshot }));
        }
      }
    }
    expect(violations.slice(0, 5)).toEqual([]);
  });
});

function tablesWith(requests: readonly ("budget" | "question")[]): WaitFacts["tables"] {
  const tables = emptySessionView();
  foldLines(
    tables,
    requests.map((kind) => ({
      at: "2026-12-07T00:00:00Z",
      facts: [
        {
          data: {
            interactionId: `${kind}-1`,
            request: { kind, options: [], prompt: "Continue?" },
            subject: { turnId: "turn-1" },
          },
          type: "interaction.opened",
        },
      ],
    })),
    0,
  );
  return tables;
}

const WAIT_CONTINUATION_SETS: readonly (readonly ContinuationSummary[])[] = frozen(
  (["cancel", "keep"] as const).flatMap((onSteer) => [
    [runnable("run", onSteer)],
    [timer("future", onSteer, NOW + 4_000)],
    [timer("due", onSteer, NOW)],
    [hook("hook", onSteer)],
    [timer("late", onSteer, NOW + 4_000), timer("early", "keep", NOW + 2_000)],
    [hook("hook", onSteer), timer("due", "keep", NOW - 1)],
    [timer("future", onSteer, NOW + 4_000), hook("hook", "cancel")],
  ]),
);

describe("sessionWait over every combination of wait facts", () => {
  it("is never idle with a turn open or input queued, and reports only waits the facts justify", () => {
    const requestSets: readonly (readonly ("budget" | "question")[])[] = [
      [],
      ["question"],
      ["budget"],
      ["question", "budget"],
    ];
    const violations: string[] = [];
    const reached = new Set<string>();
    let states = 0;
    for (const continuations of [[], ...WAIT_CONTINUATION_SETS])
      for (const requests of requestSets) {
        const tables = tablesWith(requests);
        for (const activeTurnId of [undefined, "turn-1"])
          for (const hasQueuedTurnInput of BOOLEANS)
            for (const hasOtherPersonWait of BOOLEANS)
              for (const taskCallIds of [[], ["task-1"]]) {
                const facts: WaitFacts = frozen({
                  activeTurnId,
                  hasOtherPersonWait,
                  hasQueuedTurnInput,
                  ownOpenRequestIds: new Set(requests.map((kind) => `${kind}-1`)),
                  tables,
                  taskCallIds,
                });
                const wait = sessionWait(facts, NOW, continuations);
                states += 1;
                reached.add(wait.kind);
                const fail = (reason: string) =>
                  violations.push(
                    `${wait.kind} ${reason}: ${JSON.stringify({ activeTurnId, continuations, hasOtherPersonWait, hasQueuedTurnInput, requests, taskCallIds })}`,
                  );
                const due = continuations.find(
                  (entry) =>
                    entry.waiting === undefined ||
                    (entry.waiting.wakeAt !== undefined && entry.waiting.wakeAt <= NOW),
                );
                const futureTimers = continuations.flatMap((entry) =>
                  entry.waiting?.wakeAt !== undefined && entry.waiting.wakeAt > NOW
                    ? [entry.waiting.wakeAt]
                    : [],
                );
                const person = requests.length > 0 || hasOtherPersonWait;
                if (due !== undefined) {
                  if (wait.kind !== "runnable" || wait.continuation?.callId !== due.callId)
                    fail("left a due continuation waiting");
                  continue;
                }
                if (wait.kind === "runnable" && wait.continuation !== undefined)
                  fail("resumed a continuation that is not due");
                if (wait.kind === "idle") {
                  if (activeTurnId !== undefined) fail("with a turn open");
                  if (hasQueuedTurnInput) fail("with turn input queued");
                  if (continuations.length > 0 || person || taskCallIds.length > 0)
                    fail("with something to wait for");
                }
                if (wait.kind === "waiting") {
                  const expected = [
                    ...(continuations.length > 0 ? ["continuation"] : []),
                    ...(person ? ["person"] : []),
                    ...(taskCallIds.length > 0 ? ["tasks"] : []),
                  ];
                  if (wait.reasons.join() !== expected.join() || expected.length === 0)
                    fail(`for ${wait.reasons.join()}`);
                  if (
                    wait.wakeAt !==
                    (futureTimers.length > 0 ? Math.min(...futureTimers) : undefined)
                  )
                    fail(`until ${String(wait.wakeAt)}`);
                }
                const keeps = continuations.some((entry) => entry.onSteer === "keep");
                const heldBack = keeps || requests.includes("budget");
                const waits = continuations.length > 0 || person || taskCallIds.length > 0;
                if (hasQueuedTurnInput && waits && (wait.kind === "waiting") !== heldBack)
                  fail("mishandled the queued input");
                if (!hasQueuedTurnInput && waits && wait.kind !== "waiting")
                  fail("stopped waiting with nothing to steer it");
              }
      }
    expect(violations.slice(0, 5)).toEqual([]);
    expect(states).toBe((WAIT_CONTINUATION_SETS.length + 1) * 4 * 2 ** 4);
    expect([...reached].sort()).toEqual(["idle", "runnable", "waiting"]);
  });
});

const READING: Usage = {
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  costUsd: 1,
  inputTokens: 100,
  outputTokens: 10,
};
const USAGE_FIELDS = [
  "cacheReadTokens",
  "cacheWriteTokens",
  "costUsd",
  "inputTokens",
  "outputTokens",
] as const;
const session = { sessionId: "alice", state: {} } as HarnessSession;

function ledgerOf(readings: readonly Usage[]): Usage {
  const view = emptySessionView();
  foldLines(
    view,
    readings.map((usage) => ({
      at: "2026-12-07T00:00:00Z",
      facts: [{ data: { kind: "model", usage }, type: "usage.recorded" }],
    })),
    0,
  );
  return view.usage.total;
}

describe("IEEE-754 adversarial numbers fail closed", () => {
  it("counts an unreadable provider reading as unreported, so the usage ledger only grows", () => {
    const violations: string[] = [];
    for (const field of USAGE_FIELDS) {
      for (const value of ADVERSARIAL_NUMBERS) {
        const recorded = usageOf({ ...READING, [field]: value });
        const ledger = ledgerOf([READING, recorded, READING]);
        for (const key of USAGE_FIELDS) {
          const total = ledger[key] ?? 0;
          if (!isReading(recorded[key] ?? 0) || !isReading(total) || total < 2 * READING[key]!)
            violations.push(`${field}=${String(value)} left ${key} at ${String(total)}`);
        }
        if ((recorded[field] ?? 0) !== (isReading(value) ? value : 0))
          violations.push(`${field}=${String(value)} was counted as ${String(recorded[field])}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("never reports a session within its usage limit when the spend cannot be read", () => {
    const violations: string[] = [];
    const lenient = vi.fn<SessionUsageLimit>(() => false);
    for (const field of USAGE_FIELDS) {
      for (const value of ADVERSARIAL_NUMBERS) {
        for (const canAsk of BOOLEANS) {
          for (const limit of [DEFAULT_SESSION_USAGE_LIMIT, lenient]) {
            lenient.mockClear();
            const check = checkSessionUsageLimit({
              canAsk,
              limit,
              session,
              turnSequence: 0,
              usage: { ...READING, [field]: value },
            });
            const consulted = lenient.mock.calls.length > 0;
            const failedClosed = check.kind === (canAsk ? "ask" : "fail") && !consulted;
            const allowed = limit === lenient && check.kind === "within" && consulted;
            if (isReading(value) ? limit === lenient && !allowed : !failedClosed)
              violations.push(`${field}=${String(value)} canAsk=${canAsk}: ${check.kind}`);
          }
        }
      }
    }
    for (const start of [Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER]) {
      const check = checkSessionUsageLimit({
        canAsk: true,
        limit: lenient,
        session,
        turnSequence: 0,
        usage: READING,
        window: { index: 1, interactionId: "budget-1", start: { ...READING, inputTokens: start } },
      });
      if (check.kind !== "ask") violations.push(`window start ${String(start)}: ${check.kind}`);
    }
    expect(violations).toEqual([]);
    expect(
      checkSessionUsageLimit({
        canAsk: true,
        limit: lenient,
        session,
        turnSequence: 0,
        usage: READING,
      }).kind,
    ).toBe("within");
  });

  it("resolves a finite, positive output-token cap for every window, estimate, and override", () => {
    const violations: string[] = [];
    let cases = 0;
    for (const window of [undefined, ...ADVERSARIAL_NUMBERS]) {
      for (const estimate of ADVERSARIAL_NUMBERS) {
        for (const override of [undefined, null, ...ADVERSARIAL_NUMBERS]) {
          for (const target of [undefined, 8_192]) {
            const cap = resolveMaxOutputTokens(window, estimate, override, target);
            cases += 1;
            const bounded =
              cap !== undefined && Number.isFinite(cap) && cap >= 1 && cap <= (target ?? 32_768);
            if (override === null ? cap !== undefined : !bounded)
              violations.push(
                `${String(window)}, ${String(estimate)}, ${String(override)}: ${String(cap)}`,
              );
          }
        }
      }
    }
    expect(violations).toEqual([]);
    expect(cases).toBe(8 * 7 * 9 * 2);
  });

  it("keeps the prompt size estimate readable after an unreadable input-token measurement", () => {
    const messages = [{ content: "Hello from Alice", role: "user" as const }];
    const violations: string[] = [];
    for (const inputTokens of ADVERSARIAL_NUMBERS) {
      const measured = withPromptMeasurement(
        {},
        { inputTokens, modelId: "model-1", promptMessageCount: 1, promptMessages: messages },
      );
      const estimate = getInputTokenCount(messages, measured);
      if (
        !isReading(estimate) ||
        (measured.lastKnownInputTokens !== undefined) !== isReading(inputTokens)
      )
        violations.push(`${String(inputTokens)} estimated ${String(estimate)}`);
    }
    expect(violations).toEqual([]);
  });

  it("treats an unreadable wake time as due, so no alarm is ever armed for NaN", () => {
    const dueAtNow: readonly (readonly [number, boolean])[] = [
      [Number.NaN, true],
      [Number.POSITIVE_INFINITY, false],
      [Number.NEGATIVE_INFINITY, true],
      [-0, true],
      [0, true],
      [-1, true],
      [Number.MAX_SAFE_INTEGER, false],
    ];
    const facts: WaitFacts = {
      activeTurnId: "turn-1",
      hasOtherPersonWait: false,
      hasQueuedTurnInput: false,
      ownOpenRequestIds: new Set(),
      tables: emptySessionView(),
      taskCallIds: [],
    };
    const blocked: KernelSnapshot = {
      activeTurnId: "turn-1",
      awaitsProviderToolResult: false,
      blocked: true,
      continuations: [],
      endingStepCommitted: false,
      hasQueuedClientContext: false,
      hasQueuedTurnInput: false,
      queuedMessagePresent: false,
      workingTaskIds: [],
    };
    const violations: string[] = [];
    for (const [wakeAt, due] of dueAtNow) {
      const [entry] = dueContinuations([timer("nap", "keep", wakeAt)], NOW);
      if ((entry!.waiting === undefined) !== due) violations.push(`${String(wakeAt)} due=${!due}`);
    }
    for (const [first] of dueAtNow) {
      for (const [second] of dueAtNow) {
        const pair = [timer("a", "keep", first), hook("h", "keep"), timer("b", "keep", second)];
        const forward = earliestWakeAt(dueContinuations(pair, NOW));
        const backward = earliestWakeAt(dueContinuations([...pair].reverse(), NOW));
        const wait = sessionWait(facts, NOW, pair);
        const effect = decideNext(
          { ...blocked, continuations: dueContinuations(pair, NOW) },
          { hasTurnMessages: false, runtimeEndsTurn: false },
        );
        const armed = [
          forward,
          wait.kind === "waiting" ? wait.wakeAt : undefined,
          effect.kind === "park" ? effect.wakeAt : undefined,
        ];
        if (!Object.is(forward, backward) || armed.some((at) => Number.isNaN(at)))
          violations.push(`${String(first)}, ${String(second)} armed ${armed.map(String).join()}`);
        if (wait.kind === "idle") violations.push(`${String(first)}, ${String(second)} went idle`);
      }
    }
    expect(violations).toEqual([]);
  });
});
