import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createCoreAgent } from "#embed/core-agent.js";
import { createCoreSession } from "#embed/core-session.js";
import {
  buildActorReport,
  cancelIntentOf,
  planActorSlice,
  projectActorCheckpoint,
  type ActorDriveState,
  type BaseLocalSession,
} from "#hosts/fenced/actor-shared.js";
import { readChildSessionsState } from "#hosts/fenced/child-sessions.js";
import { defineResumableTool } from "#hosts/fenced/durable-tools.js";
import { createFencedActorRuntime, type ActorDeliverResult } from "#hosts/fenced/fenced-actor.js";
import {
  activeTurnOf,
  casSessionRecord,
  createInitialSessionRecord,
  isSessionLeaseActive,
  mergeCancelRequested,
  parseSessionRecord,
  sessionStorageKey,
  type PendingDelivery,
  type SessionRecord,
} from "#hosts/fenced/session-record.js";
import { createMemoryStorage, type SessionStorage } from "#hosts/fenced/storage.js";
import { sessionView, applyTransition, unchangedBy } from "#harness/session-machine/commit.js";
import { admitDeliveries } from "#harness/session-machine/deliveries.js";
import {
  cancel,
  complete,
  interruptStartedCalls,
  receive,
} from "#harness/session-machine/transitions.js";
import { storedProjection, type SessionView } from "#harness/session-machine/view.js";
import type { HarnessSession } from "#harness/types.js";
import { decideAfterModel } from "#kernel/after-model.js";
import { nextContinuationForStep, type ContinuationSummary } from "#kernel/continuation.js";
import { decideNext, parksBeforeTurn, type KernelSnapshot } from "#kernel/decide.js";
import { dueContinuations, sessionWait, type WaitFacts } from "#kernel/wait.js";
import { emptySessionView } from "#protocol/session-projection/fold.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineHarness } from "#shared/harness-definition.js";

interface KernelBfsState {
  readonly activeTurn: boolean;
  readonly fg: "none" | "cancel_waiting" | "cancel_due" | "keep_waiting" | "keep_due";
  readonly bg: "none" | "waiting" | "due";
  readonly personWait: "none" | "approval" | "budget";
  readonly queued: boolean;
  readonly hasTask: boolean;
  readonly endingCommitted: boolean;
  readonly cancelled: boolean;
}

function continuationsFrom(s: KernelBfsState): ContinuationSummary[] {
  const out: ContinuationSummary[] = [];
  if (s.fg === "cancel_waiting") {
    out.push({
      callId: "fg",
      kind: "builtin-durable",
      onSteer: "cancel",
      version: 1,
      waiting: { wakeAt: 200 },
    });
  } else if (s.fg === "cancel_due") {
    out.push({
      callId: "fg",
      kind: "builtin-durable",
      onSteer: "cancel",
      version: 1,
      waiting: { wakeAt: 50 },
    });
  } else if (s.fg === "keep_waiting") {
    out.push({
      callId: "fg",
      kind: "builtin-durable",
      onSteer: "keep",
      version: 1,
      waiting: { wakeAt: 200 },
    });
  } else if (s.fg === "keep_due") {
    out.push({
      callId: "fg",
      kind: "builtin-durable",
      onSteer: "keep",
      version: 1,
      waiting: { wakeAt: 50 },
    });
  }
  if (s.bg === "waiting") {
    out.push({
      callId: "bg",
      detached: true,
      kind: "builtin-durable",
      onSteer: "keep",
      version: 1,
      waiting: { wakeAt: 300 },
    });
  } else if (s.bg === "due") {
    out.push({
      callId: "bg",
      detached: true,
      kind: "builtin-durable",
      onSteer: "keep",
      version: 1,
      waiting: { wakeAt: 50 },
    });
  }
  return out;
}

function waitFactsFrom(s: KernelBfsState): WaitFacts {
  const baseTables = emptySessionView();
  const ownOpenRequestIds = new Set<string>();
  const interactions: Record<string, (typeof baseTables.interactions)[string]> = {};
  if (s.personWait !== "none") {
    const id = "req_1";
    ownOpenRequestIds.add(id);
    interactions[id] = {
      interactionId: id,
      introducedAt: 0,
      request:
        s.personWait === "budget"
          ? { kind: "budget", prompt: "More?" }
          : { kind: "approval", prompt: "Approve?" },
      startedAt: "2026-12-19T00:00:00.000Z",
      status: "open",
      subject: { turnId: "turn_0" },
    };
  }
  const tables = { ...baseTables, interactions };
  return {
    activeTurnId: s.activeTurn ? "turn_0" : undefined,
    hasOtherPersonWait: false,
    hasQueuedTurnInput: s.queued,
    ownOpenRequestIds,
    tables,
    taskCallIds: s.hasTask ? ["task_1"] : [],
  };
}

function kernelSnapshotFrom(s: KernelBfsState, now: number): KernelSnapshot {
  const due = dueContinuations(continuationsFrom(s), now);
  const wait = sessionWait(waitFactsFrom(s), now, due);
  return {
    activeTurnId: s.activeTurn ? "turn_0" : undefined,
    awaitsProviderToolResult: false,
    blocked: wait.kind === "waiting",
    continuations: due,
    endingStepCommitted: s.endingCommitted,
    hasQueuedClientContext: false,
    hasQueuedTurnInput: s.queued,
    queuedMessagePresent: s.queued,
    workingTaskIds: s.hasTask ? ["task_1"] : [],
  };
}

function encodeKernelState(s: KernelBfsState): string {
  return `${s.activeTurn ? 1 : 0}|${s.fg}|${s.bg}|${s.personWait}|${s.queued ? 1 : 0}|${s.hasTask ? 1 : 0}|${s.endingCommitted ? 1 : 0}|${s.cancelled ? 1 : 0}`;
}

interface ActorBfsOwner {
  readonly fence: number;
  readonly activeTurnId: string | undefined;
  readonly cancelling: boolean | string;
  readonly driving: boolean;
  readonly takenDeliveryId: string | undefined;
  readonly phase: "idle" | "claimed" | "planned" | "running";
  readonly stop: "cancel" | undefined;
}

interface ActorBfsState {
  readonly fence: number;
  readonly leaseOwner: "none" | "A" | "B";
  readonly leaseExpired: boolean;
  readonly activeTurn: "none" | "turn_0" | "turn_1";
  readonly turnCount: number;
  readonly pending: readonly string[];
  readonly completed: readonly string[];
  readonly cancelledDeliveries: readonly string[];
  readonly cancelRequested: "none" | "untargeted" | "turn_0" | "turn_1";
  readonly cancelPendingAtIdle: boolean;
  readonly ownerA: ActorBfsOwner;
  readonly ownerB: ActorBfsOwner;
}

function encodeOwner(o: ActorBfsOwner): string {
  return `${o.fence}:${o.activeTurnId ?? "-"}:${String(o.cancelling)}:${o.driving ? 1 : 0}:${o.takenDeliveryId ?? "-"}:${o.phase}:${o.stop ?? "-"}`;
}

function encodeActorState(s: ActorBfsState): string {
  return [
    s.fence,
    s.leaseOwner,
    s.leaseExpired ? 1 : 0,
    s.activeTurn,
    s.turnCount,
    s.pending.join(","),
    s.completed.join(","),
    s.cancelledDeliveries.join(","),
    s.cancelRequested,
    s.cancelPendingAtIdle ? 1 : 0,
    encodeOwner(s.ownerA),
    encodeOwner(s.ownerB),
  ].join("|");
}

function makeRecordFromBfs(s: ActorBfsState, nowMs: number): SessionRecord {
  const base = createInitialSessionRecord("sess-bfs", nowMs);
  const pendingInputs: PendingDelivery[] = s.pending.map((id) => ({
    deliveries: [{ deliveryId: id, parts: [{ kind: "text", text: id }] }],
    deliveryId: id,
    message: id,
  }));
  return {
    ...base,
    cancelRequested:
      s.cancelRequested === "none"
        ? undefined
        : s.cancelRequested === "untargeted"
          ? true
          : s.cancelRequested,
    fence: s.fence,
    leaseExpiresAt:
      s.leaseOwner === "none" ? undefined : s.leaseExpired ? nowMs - 1 : nowMs + 30_000,
    ownerId: s.leaseOwner === "none" ? undefined : `owner-${s.leaseOwner}`,
    pendingInputs,
  };
}

async function buildRealSessionState(
  turnCount: number,
  activeTurn: "none" | "turn_0" | "turn_1",
): Promise<HarnessSession> {
  const base = createInitialSessionRecord("sess-bfs", 1_000);
  let session: HarnessSession = {
    compaction: base.compaction,
    continuationToken: base.continuationToken,
    history: [],
    sessionId: "sess-bfs",
    state: base.state,
  };
  const publish = async () => undefined;
  const totalTurnsToStart =
    activeTurn === "none" ? turnCount : Math.max(turnCount, activeTurn === "turn_0" ? 1 : 2);
  for (let i = 0; i < totalTurnsToStart; i += 1) {
    const id = `d_hist_${i}`;
    const v1 = sessionView(storedProjection(session.state), session.state);
    session = await applyTransition(
      session,
      unchangedBy(admitDeliveries([{ deliveryId: id }], i === 0 ? { start: {} } : {}), v1.turn),
      publish,
    );
    const v2 = sessionView(storedProjection(session.state), session.state);
    session = await applyTransition(
      session,
      receive(v2, { deliveries: [{ deliveryId: id, parts: [{ kind: "text", text: id }] }] }),
      publish,
    );
    const tid = activeTurnOf(session.state);
    if (tid !== activeTurn) {
      const v3 = sessionView(storedProjection(session.state), session.state);
      session = await applyTransition(session, complete(v3), publish);
    }
  }
  return session;
}

describe("exhaustive small-scope BFS state-space explorer for kernel, FencedActor, and resumable tools", () => {
  it("explores 100% of reachable kernel continuation and wait states verifying steer/detach/cancel invariants", () => {
    const now = 100;
    const seeds: KernelBfsState[] = [
      {
        activeTurn: true,
        bg: "none",
        cancelled: false,
        endingCommitted: false,
        fg: "cancel_waiting",
        hasTask: false,
        personWait: "none",
        queued: false,
      },
      {
        activeTurn: true,
        bg: "waiting",
        cancelled: false,
        endingCommitted: false,
        fg: "cancel_waiting",
        hasTask: false,
        personWait: "none",
        queued: false,
      },
      {
        activeTurn: true,
        bg: "waiting",
        cancelled: false,
        endingCommitted: false,
        fg: "keep_waiting",
        hasTask: false,
        personWait: "approval",
        queued: false,
      },
      {
        activeTurn: true,
        bg: "due",
        cancelled: false,
        endingCommitted: false,
        fg: "none",
        hasTask: true,
        personWait: "budget",
        queued: false,
      },
    ];

    const visited = new Set<string>();
    const queue: KernelBfsState[] = [];
    const enqueue = (next: KernelBfsState) => {
      const key = encodeKernelState(next);
      if (!visited.has(key)) {
        visited.add(key);
        queue.push(next);
      }
    };
    for (const seed of seeds) enqueue(seed);

    let transitionsChecked = 0;

    while (queue.length > 0) {
      const state = queue.shift()!;
      const conts = continuationsFrom(state);
      const due = dueContinuations(conts, now);
      const wait = sessionWait(waitFactsFrom(state), now, conts);
      const snap = kernelSnapshotFrom(state, now);

      for (const hasTurnMessages of [false, true]) {
        const steered = hasTurnMessages || state.queued;
        const contDecision = nextContinuationForStep(due, { steered });
        const effect = decideNext(snap, {
          hasTurnMessages,
          runtimeEndsTurn: false,
        });
        transitionsChecked += 1;

        if (contDecision?.action === "cancel") {
          expect(contDecision.continuation.detached).not.toBe(true);
          expect(contDecision.continuation.onSteer).toBe("cancel");
        }
        if (effect.kind === "cancel_continuation") {
          expect(effect.callId).not.toBe("bg");
        }
        if (steered && (state.fg === "cancel_waiting" || state.fg === "cancel_due")) {
          expect(contDecision?.action).toBe("cancel");
          expect(contDecision?.continuation.callId).toBe("fg");
          expect(effect.kind).toBe("cancel_continuation");
          if (effect.kind === "cancel_continuation") expect(effect.callId).toBe("fg");
        }
        if (steered && state.fg === "none" && state.bg !== "none") {
          expect(effect.kind).not.toBe("cancel_continuation");
        }
        if (state.activeTurn || state.queued) {
          expect(wait.kind).not.toBe("idle");
        }
        if (wait.kind === "runnable" && wait.continuation !== undefined) {
          expect(parksBeforeTurn(snap, 0)).toBe(false);
        }
        if (
          state.endingCommitted &&
          !state.queued &&
          !hasTurnMessages &&
          !snap.blocked &&
          contDecision === undefined
        ) {
          expect(effect.kind).toBe(state.hasTask ? "hold" : "settle_turn");
        }
      }

      const afterModel = decideAfterModel({
        endsTurn: state.endingCommitted,
        hasQueuedTurnInput: state.queued,
        lastResponseRoleIsTool: false,
        outcomeEndsResponse: false,
        workingTaskIds: state.hasTask ? ["task_1"] : [],
      });
      if (state.queued) expect(afterModel.kind).toBe("continue");
      else if (state.hasTask) expect(afterModel.kind).toBe("hold_tasks");
      else expect(afterModel.kind).toBe("settle_turn");

      if (!state.queued) enqueue({ ...state, queued: true });
      if (state.fg === "cancel_waiting") enqueue({ ...state, fg: "cancel_due" });
      if (state.fg === "keep_waiting") enqueue({ ...state, fg: "keep_due" });
      if (state.bg === "waiting") enqueue({ ...state, bg: "due" });
      if (state.personWait !== "none") enqueue({ ...state, personWait: "none" });
      if (state.hasTask) enqueue({ ...state, hasTask: false });
      if (!state.endingCommitted) enqueue({ ...state, endingCommitted: true });

      const effectNow = decideNext(snap, {
        hasTurnMessages: false,
        runtimeEndsTurn: false,
      });
      if (effectNow.kind === "cancel_continuation") {
        enqueue({ ...state, fg: "none" });
      } else if (effectNow.kind === "resume_continuation") {
        if (effectNow.callId === "fg") enqueue({ ...state, fg: "none" });
        if (effectNow.callId === "bg") enqueue({ ...state, bg: "none" });
      } else if (effectNow.kind === "yield_queued") {
        enqueue({ ...state, queued: false });
      } else if (effectNow.kind === "settle_turn") {
        enqueue({ ...state, activeTurn: false, endingCommitted: false });
      }

      if (!state.cancelled && (state.activeTurn || state.fg !== "none" || state.bg !== "none")) {
        const afterCancel: KernelBfsState = {
          activeTurn: false,
          bg: "none",
          cancelled: true,
          endingCommitted: false,
          fg: "none",
          hasTask: false,
          personWait: "none",
          queued: false,
        };
        expect(continuationsFrom(afterCancel)).toHaveLength(0);
        expect(sessionWait(waitFactsFrom(afterCancel), now, [])).toEqual({ kind: "idle" });
        enqueue(afterCancel);
      }
    }

    expect(visited.size).toBeGreaterThanOrEqual(100);
    expect(transitionsChecked).toBeGreaterThan(250);
  });

  it("exhaustively explores 2-owner x 2-turn FencedActor fencing and pre-turn cancel interleavings via real reducers", async () => {
    const nowMs = 1_000;
    const sessionCache = new Map<string, HarnessSession>();
    for (const turnCount of [0, 1, 2]) {
      for (const activeTurn of ["none", "turn_0", "turn_1"] as const) {
        if (activeTurn === "turn_0" && turnCount > 1) continue;
        if (activeTurn === "turn_1" && turnCount < 1) continue;
        const key = `${turnCount}:${activeTurn}`;
        sessionCache.set(key, await buildRealSessionState(turnCount, activeTurn));
      }
    }
    const getSession = (
      turnCount: number,
      activeTurn: "none" | "turn_0" | "turn_1",
    ): HarnessSession =>
      sessionCache.get(`${turnCount}:${activeTurn}`) ?? sessionCache.get("0:none")!;

    const idleOwner: ActorBfsOwner = {
      activeTurnId: undefined,
      cancelling: false,
      driving: false,
      fence: 0,
      phase: "idle",
      stop: undefined,
      takenDeliveryId: undefined,
    };

    const initial: ActorBfsState = {
      activeTurn: "none",
      cancelPendingAtIdle: false,
      cancelRequested: "none",
      cancelledDeliveries: [],
      completed: [],
      fence: 0,
      leaseExpired: false,
      leaseOwner: "none",
      ownerA: idleOwner,
      ownerB: idleOwner,
      pending: ["d1"],
      turnCount: 0,
    };

    const visited = new Set<string>([encodeActorState(initial)]);
    const queue: { readonly state: ActorBfsState; readonly trace: readonly string[] }[] = [
      { state: initial, trace: ["init(pending=[d1])"] },
    ];
    const violations: string[] = [];

    const push = (next: ActorBfsState, trace: readonly string[], action: string) => {
      const key = encodeActorState(next);
      if (!visited.has(key) && visited.size < 2_500) {
        visited.add(key);
        queue.push({ state: next, trace: [...trace, action] });
      }
    };

    while (queue.length > 0) {
      const { state, trace } = queue.shift()!;
      const session = getSession(state.turnCount, state.activeTurn);
      const record: SessionRecord = {
        ...makeRecordFromBfs(state, nowMs),
        state: session.state,
      };

      const owners = [
        { key: "A" as const, owner: state.ownerA },
        { key: "B" as const, owner: state.ownerB },
      ];

      if (state.leaseOwner !== "none" && !state.leaseExpired) {
        push({ ...state, leaseExpired: true }, trace, "expireLease");
      }

      if (
        !state.pending.includes("d2") &&
        !state.completed.includes("d2") &&
        !state.cancelledDeliveries.includes("d2") &&
        state.turnCount < 2
      ) {
        push({ ...state, pending: [...state.pending, "d2"] }, trace, "deliver(d2)");
      }

      for (const { key, owner } of owners) {
        const setOwner = (o: ActorBfsOwner): ActorBfsState =>
          key === "A" ? { ...state, ownerA: o } : { ...state, ownerB: o };

        if (owner.phase === "idle") {
          const activeLease = isSessionLeaseActive(record, nowMs);
          if (
            !activeLease &&
            (state.pending.length > 0 ||
              state.activeTurn !== "none" ||
              state.cancelRequested !== "none")
          ) {
            const nextFence = state.fence + 1;
            const claimedOwner: ActorBfsOwner = {
              activeTurnId: state.activeTurn === "none" ? undefined : state.activeTurn,
              cancelling: false,
              driving: true,
              fence: nextFence,
              phase: "claimed",
              stop: undefined,
              takenDeliveryId: undefined,
            };
            push(
              {
                ...setOwner(claimedOwner),
                fence: nextFence,
                leaseExpired: false,
                leaseOwner: key,
              },
              trace,
              `${key}.acquire(fence=${nextFence})`,
            );
          }

          if (
            state.cancelRequested === "none" &&
            (state.pending.length > 0 || state.activeTurn !== "none")
          ) {
            const activeLeaseNow = isSessionLeaseActive(record, nowMs);
            if (activeLeaseNow) {
              const merged = mergeCancelRequested(
                record.cancelRequested,
                true,
                activeTurnOf(record.state),
              );
              push(
                {
                  ...state,
                  cancelPendingAtIdle: state.activeTurn === "none" && state.pending.length > 0,
                  cancelRequested: merged === true ? "untargeted" : state.cancelRequested,
                },
                trace,
                `${key}.cancel(untargeted,remote)`,
              );
            } else {
              const nextFence = state.fence + 1;
              const claimedOwner: ActorBfsOwner = {
                activeTurnId: state.activeTurn === "none" ? undefined : state.activeTurn,
                cancelling: true,
                driving: true,
                fence: nextFence,
                phase: "claimed",
                stop: undefined,
                takenDeliveryId: undefined,
              };
              push(
                {
                  ...setOwner(claimedOwner),
                  cancelPendingAtIdle: state.activeTurn === "none" && state.pending.length > 0,
                  fence: nextFence,
                  leaseExpired: false,
                  leaseOwner: key,
                },
                trace,
                `${key}.cancel(untargeted,acquire,fence=${nextFence})`,
              );
            }
          }
        }

        if (owner.phase === "claimed") {
          const local: BaseLocalSession<ActorDeliverResult> = {
            activeTurnId: owner.activeTurnId,
            cancelling: cancelIntentOf(owner.cancelling),
            claims: 1,
            controls: [],
            driving: 1,
            fence: owner.fence,
            waiters: new Map(),
          };
          const drive: ActorDriveState = {
            fence: owner.fence,
            knownInputs: new Set(),
            local,
            record,
            settledOf: new Map(),
            takenIds: new Set(),
            turnOf: new Map(),
          };
          const plan = planActorSlice(drive, session, 500);
          push(
            setOwner({
              ...owner,
              activeTurnId: plan.turnId,
              cancelling:
                local.cancelling.kind === "none"
                  ? false
                  : local.cancelling.kind === "any"
                    ? true
                    : local.cancelling.turnId,
              phase: "planned",
              stop: plan.stop === "cancel" ? "cancel" : undefined,
              takenDeliveryId: plan.takenId,
            }),
            trace,
            `${key}.plan(stop=${plan.stop ?? "none"},taken=${plan.takenId ?? "none"})`,
          );
          push(setOwner(idleOwner), trace, `${key}.crash`);
        }

        if (owner.phase === "planned") {
          const ownsLatest = state.leaseOwner === key && state.fence === owner.fence;
          if (!ownsLatest) {
            expect(record.ownerId === `owner-${key}` && record.fence === owner.fence).toBe(false);
            push(
              setOwner(idleOwner),
              trace,
              `${key}.commitRejected(stale=${owner.fence},live=${state.fence})`,
            );
            continue;
          }

          if (owner.stop === "cancel") {
            const view = sessionView(storedProjection(session.state), session.state);
            const cancelledSession = await applyTransition(
              session,
              cancel(view),
              async () => undefined,
            );
            const takenObj =
              owner.takenDeliveryId === undefined
                ? undefined
                : record.pendingInputs.find((p) => p.deliveryId === owner.takenDeliveryId);
            const nextRec = projectActorCheckpoint(record, {
              cancelled: true,
              hasControls: false,
              historyChunkIds: [],
              leaseMs: 30_000,
              now: nowMs,
              ownerId: `owner-${key}`,
              runnable: false,
              snapshot: {
                serializedContext: {},
                session: cancelledSession,
              },
              taken: takenObj,
            });
            const released = nextRec.ownerId !== `owner-${key}`;
            const remainingPending = nextRec.pendingInputs.map((p) => p.deliveryId!);
            if (
              state.cancelPendingAtIdle &&
              state.pending.length > 0 &&
              remainingPending.includes(state.pending[0]!) &&
              nextRec.cancelRequested === undefined
            ) {
              violations.push(
                `untargeted cancel between deliver() and turn.started was dropped; head=${state.pending[0]} survived in pending=[${remainingPending.join(",")}] | trace=${trace.join(" -> ")}`,
              );
            }
            const nextCancelled =
              owner.takenDeliveryId !== undefined
                ? [...state.cancelledDeliveries, owner.takenDeliveryId]
                : state.cancelledDeliveries;
            push(
              {
                ...setOwner(
                  released
                    ? idleOwner
                    : {
                        ...owner,
                        cancelling: false,
                        phase: "claimed",
                        stop: undefined,
                        takenDeliveryId: undefined,
                      },
                ),
                activeTurn: "none",
                cancelPendingAtIdle: false,
                cancelRequested: nextRec.cancelRequested === true ? "untargeted" : "none",
                cancelledDeliveries: nextCancelled,
                leaseOwner: released ? "none" : key,
                pending: remainingPending,
              },
              trace,
              `${key}.commitCancel(released=${released},pending=[${remainingPending.join(",")}])`,
            );
          } else if (owner.takenDeliveryId !== undefined) {
            const takenObj = record.pendingInputs.find(
              (p) => p.deliveryId === owner.takenDeliveryId,
            );
            const nextTurnCount = Math.min(2, state.turnCount + 1);
            const settledSession = getSession(nextTurnCount, "none");
            const nextRec = projectActorCheckpoint(record, {
              hasControls: false,
              historyChunkIds: [],
              leaseMs: 30_000,
              now: nowMs,
              ownerId: `owner-${key}`,
              runnable: false,
              snapshot: {
                serializedContext: {},
                session: settledSession,
              },
              taken: takenObj,
            });
            const released = nextRec.ownerId !== `owner-${key}`;
            const remainingPending = nextRec.pendingInputs.map((p) => p.deliveryId!);
            push(
              {
                ...setOwner(
                  released
                    ? idleOwner
                    : {
                        ...owner,
                        activeTurnId: undefined,
                        phase: "claimed",
                        takenDeliveryId: undefined,
                      },
                ),
                activeTurn: "none",
                cancelRequested: nextRec.cancelRequested === true ? "untargeted" : "none",
                completed: [...state.completed, owner.takenDeliveryId],
                leaseOwner: released ? "none" : key,
                pending: remainingPending,
                turnCount: nextTurnCount,
              },
              trace,
              `${key}.commitSettle(${owner.takenDeliveryId},released=${released})`,
            );
          }
        }
      }
    }

    expect(visited.size).toBeGreaterThan(20);
    expect(violations).toEqual([]);
  });

  it("prevents stale-generation slice from overwriting or settling a newer generation's turn", async () => {
    const storage1 = createMemoryStorage();
    let clock1 = 1_000;
    const modelGate = Promise.withResolvers<void>();
    const modelEntered = Promise.withResolvers<void>();
    let modelCalls1 = 0;
    const agent1 = createCoreAgent({
      model: createScriptedModel(
        async () => {
          modelCalls1 += 1;
          if (modelCalls1 === 1) {
            modelEntered.resolve();
            await modelGate.promise;
            return "stale-reply";
          }
          return "fresh-owner-reply";
        },
        { chunkDelayInMs: null },
      ).model,
      modelContextWindowTokens: 128_000,
      name: "fence-bfs-witness",
    });
    const ownerA = createFencedActorRuntime({
      ...agent1,
      leaseMs: 5_000,
      now: () => clock1,
      ownerId: "owner-A",
      storage: storage1,
    });
    const ownerB = createFencedActorRuntime({
      ...agent1,
      leaseMs: 5_000,
      now: () => clock1,
      ownerId: "owner-B",
      storage: storage1,
    });
    const pA = ownerA.deliver("sess-fence", { message: "hello" }).catch((e: unknown) => e);
    await modelEntered.promise;
    clock1 += 10_000;
    const resB = await ownerB.wake("sess-fence");
    expect(resB?.settledTurn?.output).toBe("fresh-owner-reply");
    modelGate.resolve();
    const resA = await pA;
    expect(resA).toBeInstanceOf(Error);
    expect((resA as Error).message).toMatch(/Lost fenced actor lease/);
    const recAfterSteal = await ownerB.getRecord("sess-fence");
    expect(recAfterSteal?.fence).toBe(2);
  });

  it("never drops an untargeted cancel arriving between deliver() and turn.started", async () => {
    const storage2 = createMemoryStorage();
    let calls2 = 0;
    const agent2 = createCoreAgent({
      model: createScriptedModel(
        () => {
          calls2 += 1;
          return `unexpected-reply-${calls2}`;
        },
        { chunkDelayInMs: null },
      ).model,
      modelContextWindowTokens: 128_000,
      name: "pre-turn-cancel-witness",
    });
    const actor2 = createFencedActorRuntime({
      ...agent2,
      now: () => 2_000,
      ownerId: "owner-2",
      storage: storage2,
    });
    const seedRecord = createInitialSessionRecord("sess-pre-turn", 2_000);
    await casSessionRecord(storage2, "sess-pre-turn", () => ({
      kind: "write",
      record: {
        ...seedRecord,
        pendingInputs: [
          {
            deliveries: [{ deliveryId: "d-queued", parts: [{ kind: "text", text: "Hello" }] }],
            deliveryId: "d-queued",
            message: "Hello",
          },
        ],
      },
      result: undefined,
    }));
    const cancelRes = await actor2.cancel("sess-pre-turn");
    expect(cancelRes?.cancelled).toBe(true);
    expect(calls2).toBe(0);
    const rec2 = await actor2.getRecord("sess-pre-turn");
    expect(rec2?.pendingInputs).toHaveLength(0);
  });

  it("never lets a stale-turn interrupt resolve waiters for a different/active turn", async () => {
    const storage3 = createMemoryStorage();
    const turn0Entered = Promise.withResolvers<void>();
    const turn0Gate = Promise.withResolvers<void>();
    const turn1Gate = Promise.withResolvers<void>();
    const turn1Entered = Promise.withResolvers<void>();
    let calls3 = 0;
    let turn0Int: Promise<ActorDeliverResult | undefined> = Promise.resolve(undefined);
    let turn0IntMatched = false;
    let turn0IntResolved = false;
    let actor3!: ReturnType<typeof createFencedActorRuntime>;
    let fired = false;
    const agent3 = createCoreAgent({
      harness: defineHarness({
        next: async (_ctx, below) => {
          const decision = await below();
          if (!fired && calls3 === 1) {
            fired = true;
            turn0Int = actor3.interrupt!("sess-int", {
              onMatch: () => {
                turn0IntMatched = true;
              },
              turnId: "turn_0",
            }).then((r) => {
              turn0IntResolved = true;
              return r;
            });
          }
          return decision;
        },
      }),
      model: createScriptedModel(
        async () => {
          calls3 += 1;
          if (calls3 === 1) {
            turn0Entered.resolve();
            await turn0Gate.promise;
            return "turn-0-natural";
          }
          turn1Entered.resolve();
          await turn1Gate.promise;
          return "turn-1-output";
        },
        { chunkDelayInMs: null },
      ).model,
      modelContextWindowTokens: 128_000,
      name: "interrupt-isolation-witness",
    });
    actor3 = createFencedActorRuntime({
      ...agent3,
      now: () => 3_000,
      ownerId: "owner-3",
      storage: storage3,
    });
    const withTimeout = <T>(p: Promise<T>, label: string): Promise<T> =>
      Promise.race([
        p,
        new Promise<never>((_, rej) =>
          setTimeout(() => rej(new Error(`timed out at ${label}`)), 1_000),
        ),
      ]);
    const d0 = actor3.deliver("sess-int", {
      auth: {
        attributes: {},
        authenticator: "test",
        principalId: "user-1",
        principalType: "user",
      },
      message: "first",
    });
    await withTimeout(
      Promise.race([
        turn0Entered.promise,
        d0.then((r) => {
          throw new Error(`d0 finished before turn0Entered: ${JSON.stringify(r)}`);
        }),
      ]),
      "turn0Entered",
    );
    const d1Accepted = Promise.withResolvers<void>();
    const d1 = actor3.deliver(
      "sess-int",
      {
        auth: {
          attributes: {},
          authenticator: "test",
          principalId: "user-2",
          principalType: "user",
        },
        message: "second",
      },
      { onAccepted: () => d1Accepted.resolve() },
    );
    await withTimeout(d1Accepted.promise, "d1Accepted");
    turn0Gate.resolve();
    await withTimeout(turn1Entered.promise, "turn1Entered");
    await Promise.resolve();
    await Promise.resolve();
    expect(turn0IntMatched).toBe(true);
    expect(turn0IntResolved).toBe(true);
    const staleInt = await withTimeout(
      actor3.interrupt!("sess-int", { turnId: "turn_0" }),
      "staleInt",
    );
    expect(staleInt).toBeUndefined();
    turn1Gate.resolve();
    const [r0, r1, rInt0] = await withTimeout(Promise.all([d0, d1, turn0Int]), "final");
    expect(r0.settledTurn?.output).toBe("turn-0-natural");
    expect(r1.settledTurn?.output).toBe("turn-1-output");
    expect(rInt0?.settledTurn?.output).toBe("turn-0-natural");
  });

  it("never executes spec.start() before a durable call.started checkpoint is committed", async () => {
    const baseStorage4 = createMemoryStorage();
    const observedStartStatus: (string | undefined)[] = [];
    const spyStorage4: SessionStorage = {
      cas: (k, v, val) => baseStorage4.cas(k, v, val),
      delete: (k) => baseStorage4.delete(k),
      deletePrefix: (p) => baseStorage4.deletePrefix?.(p) ?? Promise.resolve(),
      get: (k) => baseStorage4.get(k),
      list: (p) => baseStorage4.list(p),
    };
    const keepStartTool = defineResumableTool({
      description: "Keep-on-steer resumable tool verifying durable start checkpoint.",
      inputSchema: z.object({ tag: z.string() }),
      onSteer: "keep",
      resume: () => ({ done: { ok: true } }),
      start: async (_input, ctx) => {
        const entry = await baseStorage4.get(sessionStorageKey("sess-start-ckpt"));
        const parsed = entry ? parseSessionRecord(entry.value) : undefined;
        const callRow = parsed ? storedProjection(parsed.state).view.calls[ctx.callId] : undefined;
        observedStartStatus.push(callRow?.status);
        return { done: { ok: true } };
      },
    });
    const session4 = createCoreSession({
      agent: {
        instructions: "Call keep_start.",
        model: createScriptedModel(
          [
            { toolCall: { id: "call-keep-1", input: { tag: "a" }, name: "keep_start" } },
            "finished",
          ],
          { chunkDelayInMs: null },
        ).model,
        modelContextWindowTokens: 128_000,
        name: "start-ckpt-agent",
        tools: { keep_start: keepStartTool },
      },
      sessionId: "sess-start-ckpt",
      storage: spyStorage4,
    });
    const res4 = await session4.send("go");
    expect(res4.settledTurn?.output).toBe("finished");
    expect(observedStartStatus).toEqual(["running"]);
  });

  it("never cancels detached tasks on steer, always cancels onSteer:cancel foreground waits, and terminates all continuations on session cancel", async () => {
    const cancelledHooks: string[] = [];
    const clock5 = 5_000;
    const storage5 = createMemoryStorage();
    const waitTool = defineResumableTool({
      description: "Foreground cancellable wait tool.",
      inputSchema: z.object({ id: z.string() }),
      onCancel: () => {
        cancelledHooks.push("fg");
        return { output: { cancelled: true } };
      },
      onSteer: "cancel",
      resume: () => ({ done: { resumed: true } }),
      start: (_input, ctx) => ({ state: "waiting", wait: { wakeAt: ctx.now() + 60_000 } }),
    });
    const detachTool = defineResumableTool({
      description: "Detached background tool.",
      detaches: true,
      inputSchema: z.object({ id: z.string() }),
      onCancel: () => {
        cancelledHooks.push("bg");
      },
      onSteer: "keep",
      resume: () => ({ done: { bgDone: true } }),
      start: (_input, ctx) => ({
        detach: {
          receipt: "bg-started",
          state: "bg-running",
          wait: { wakeAt: ctx.now() + 60_000 },
        },
      }),
    });
    let step5 = 0;
    const session5 = createCoreSession({
      agent: {
        instructions: "Run bg then fg.",
        model: createScriptedModel(
          () => {
            step5 += 1;
            if (step5 === 1) {
              return {
                toolCalls: [
                  { id: "c-bg", input: { id: "bg1" }, name: "bg_task" },
                  { id: "c-fg", input: { id: "fg1" }, name: "fg_wait" },
                ],
              };
            }
            return `after-steer-${step5}`;
          },
          { chunkDelayInMs: null },
        ).model,
        modelContextWindowTokens: 128_000,
        name: "steer-cancel-agent",
        tools: { bg_task: detachTool, fg_wait: waitTool },
      },
      now: () => clock5,
      sessionId: "sess-steer-cancel",
      storage: storage5,
    });
    const parked = await session5.send("start both");
    expect(parked.status).toBe("parked");
    const steered = await session5.send("steer now");
    expect(steered.status).toBe("parked");
    expect(steered.settledTurn).toBeUndefined();
    expect(cancelledHooks).toEqual(["fg"]);
    const recAfterSteer = await storage5.get(sessionStorageKey("sess-steer-cancel"));
    const parsedAfterSteer = parseSessionRecord(recAfterSteer!.value);
    const contsAfterSteer =
      sessionView(storedProjection(parsedAfterSteer.state), parsedAfterSteer.state).turn
        .continuations ?? [];
    expect(contsAfterSteer.map((c) => c.callId)).toEqual(["c-bg"]);

    await session5.cancel();
    expect(cancelledHooks).toEqual(["fg", "bg"]);
    const recAfterCancel = await storage5.get(sessionStorageKey("sess-steer-cancel"));
    const parsedAfterCancel = parseSessionRecord(recAfterCancel!.value);
    const contsAfterCancel =
      sessionView(storedProjection(parsedAfterCancel.state), parsedAfterCancel.state).turn
        .continuations ?? [];
    expect(contsAfterCancel).toHaveLength(0);
    expect(buildActorReport(parsedAfterCancel, false, clock5).status).toBe("idle");
  });

  it("does not discard a queued message from another principal when a late untargeted interrupt arrives during natural turn settlement", async () => {
    const storageLate = createMemoryStorage();
    const turnAGate = Promise.withResolvers<void>();
    const turnAEntered = Promise.withResolvers<void>();
    let modelCalls = 0;
    let lateInterrupt: Promise<ActorDeliverResult | undefined> = Promise.resolve(undefined);
    let fired = false;

    const actorLate = createFencedActorRuntime({
      ...createCoreAgent({
        harness: defineHarness({
          on: {
            "turn.settled": () => {
              if (fired) return;
              fired = true;
              lateInterrupt = actorLate.interrupt!("sess-late-untargeted");
            },
          },
        }),
        instructions: "Echo.",
        model: createScriptedModel(
          async () => {
            modelCalls += 1;
            if (modelCalls === 1) {
              turnAEntered.resolve();
              await turnAGate.promise;
              return "reply-A";
            }
            return "reply-B";
          },
          { chunkDelayInMs: null },
        ).model,
        modelContextWindowTokens: 128_000,
        name: "late-untargeted-agent",
      }),
      storage: storageLate,
    });

    const dA = actorLate.deliver("sess-late-untargeted", {
      auth: { attributes: {}, authenticator: "test", principalId: "alice", principalType: "user" },
      message: "message-A",
    });
    await turnAEntered.promise;
    const dB = actorLate.deliver("sess-late-untargeted", {
      auth: { attributes: {}, authenticator: "test", principalId: "bob", principalType: "user" },
      message: "message-B",
    });
    turnAGate.resolve();

    const [resA, resB] = await Promise.all([dA, dB]);
    const resInt = await lateInterrupt;
    expect(resA.settledTurn?.output).toBe("reply-A");
    expect(resB.cancelled).not.toBe(true);
    expect(resB.settledTurn?.output).toBe("reply-B");
    expect(resInt).toBeDefined();
    expect(modelCalls).toBe(2);
  });

  it("preserves started: true across repeated interruptStartedCalls passes for started child calls without clearedBy", () => {
    const childRow = {
      callId: "child-1",
      capability: { kind: "tool" as const, name: "side_effect" },
      introducedAt: 1,
      outcome: "interrupted" as const,
      owner: { callId: "parent-1" },
      startedAt: "2026-12-20T00:00:00.000Z",
      status: "settled" as const,
    };
    const parentDriver = {
      kind: "builtin-durable",
      onSteer: "keep" as const,
      state: {},
      version: 1,
    };
    const baseProjection = storedProjection(undefined);
    const baseView = sessionView(baseProjection, undefined);
    const view: SessionView = {
      ...baseView,
      projection: {
        ...baseProjection,
        view: {
          ...baseProjection.view,
          calls: { "child-1": childRow },
        },
      },
      turn: {
        ...baseView.turn,
        batches: [
          {
            assistant: [],
            key: { sequence: 0, stepIndex: 0, turnId: "turn_0" },
            work: {
              "parent-1": {
                call: {
                  input: {},
                  toolName: "parent",
                },
                phase: { driver: parentDriver, kind: "running_driver" },
              },
            },
          },
        ],
      },
    };
    let observedStarted: boolean | undefined;
    interruptStartedCalls(view, [
      {
        kind: "builtin-durable",
        recoverInterrupted: (entry, attempts) => {
          observedStarted = attempts.get("child-1")?.started;
          return entry;
        },
      },
    ]);
    expect(observedStarted).toBe(true);
  });

  it("enforces task-table conservation for keepTaskOpen detached tools across completed, failed, and cancelled outcomes", async () => {
    const assertTaskConservation = async (storage: SessionStorage, sessionId: string) => {
      const raw = await storage.get(sessionStorageKey(sessionId));
      expect(raw).toBeDefined();
      const rec = parseSessionRecord(raw!.value);
      const view = sessionView(storedProjection(rec.state), rec.state);
      const activeDetachedIds = new Set(
        (view.turn.detached ?? []).map((entry) => entry.task?.taskId ?? entry.callId),
      );
      const children = readChildSessionsState(rec.state);
      const openResumableChildIds = new Set(
        Object.entries(children)
          .filter(
            ([, child]) =>
              child.resumable === true &&
              child.closed !== true &&
              child.cancelled !== true &&
              child.error === undefined,
          )
          .map(([id]) => id),
      );
      for (const [taskId, row] of Object.entries(view.projection.view.tasks)) {
        if (row.status === "running") {
          expect(
            activeDetachedIds.has(taskId) || openResumableChildIds.has(taskId),
            `running task "${taskId}" must be backed by an active detached continuation or open resumable child session`,
          ).toBe(true);
        }
      }
      return view;
    };

    for (const outcome of ["failed", "cancelled", "completed-then-failed"] as const) {
      let clock = 10_000;
      const storage = createMemoryStorage();
      const sid = `sess-keep-open-${outcome}`;
      let step = 0;
      const workerModel = createScriptedModel(
        () => {
          if (outcome === "failed") {
            throw new Error("worker boom");
          }
          if (outcome === "completed-then-failed" && step > 1) {
            throw new Error("followup boom");
          }
          return "worker-ok";
        },
        { chunkDelayInMs: null },
      ).model;
      const keepOpenTool = defineResumableTool<
        { readonly message: string; readonly taskId?: string },
        { readonly taskId: string }
      >({
        description: "Multi-turn resumable child task with keepTaskOpen.",
        detaches: true,
        inputSchema: z.object({ message: z.string(), taskId: z.string().optional() }),
        onCancel: async (state, ctx) => {
          if (state?.taskId) {
            await ctx.sessions?.cancel(state.taskId);
            await ctx.sessions?.close(state.taskId);
          }
        },
        onSteer: "keep",
        resume: async (state, ev, ctx) => {
          if (ev.kind === "wake") {
            return { done: "woke", isError: true };
          }
          const childEv = ev.kind === "child" ? ev.childEvents[0] : undefined;
          if (!childEv || childEv.kind !== "settled") {
            await ctx.sessions?.close(state.taskId);
            return { done: childEv?.error ?? "failed", isError: true };
          }
          return { done: childEv.output ?? "" };
        },
        start: async ({ message, taskId }, ctx) => {
          const id = taskId ?? ctx.callId;
          if (outcome === "cancelled") {
            return {
              detach: {
                keepTaskOpen: true,
                receipt: `started ${id}`,
                state: { taskId: id },
                taskId: id,
                taskKind: "agent",
                wait: { wakeAt: ctx.now() + 60_000 },
              },
            };
          }
          if (!taskId) {
            await ctx.sessions!.open(id, {
              agent: "worker",
              onSettle: "deliver",
              relayApprovals: "human",
              resumable: true,
              toolName: "keep_open",
            });
          }
          await ctx.sessions!.send(id, message);
          return {
            detach: {
              keepTaskOpen: true,
              receipt: `started ${id}`,
              state: { taskId: id },
              taskId: id,
              taskKind: "agent",
              wait: { child: [id] },
            },
          };
        },
      });
      const taskEndedEvents: { readonly outcome: string; readonly taskId: string }[] = [];
      const session = createCoreSession({
        agent: {
          instructions: "Delegate.",
          model: createScriptedModel(
            () => {
              step += 1;
              if (step === 1) {
                return { toolCall: { id: "t-1", input: { message: "first" }, name: "keep_open" } };
              }
              if (outcome === "completed-then-failed" && step === 3) {
                return {
                  toolCall: {
                    id: "t-2",
                    input: { message: "second", taskId: "t-1" },
                    name: "keep_open",
                  },
                };
              }
              return `done-${step}`;
            },
            { chunkDelayInMs: null },
          ).model,
          modelContextWindowTokens: 128_000,
          name: "keep-open-parent",
          subagents: {
            worker: {
              description: "Worker subagent.",
              instructions: "Work.",
              model: workerModel,
              modelContextWindowTokens: 128_000,
            },
          },
          tools: { keep_open: keepOpenTool },
        },
        now: () => clock,
        onEvent: (pub) => {
          if (!("type" in pub)) {
            for (const f of pub) {
              if (f.type === "task.ended") {
                taskEndedEvents.push({ outcome: f.data.outcome, taskId: f.data.taskId });
              }
            }
          }
        },
        sessionId: sid,
        storage,
      });

      const first = await session.send("go");
      if (outcome === "cancelled") {
        expect(first.status).toBe("parked");
        await assertTaskConservation(storage, sid);
        await session.cancel();
        const afterCancel = await assertTaskConservation(storage, sid);
        expect(afterCancel.projection.view.tasks["t-1"]?.status).not.toBe("running");
        expect(taskEndedEvents).toEqual([{ outcome: "cancelled", taskId: "t-1" }]);
        continue;
      }

      if (outcome === "failed") {
        const afterFail = await assertTaskConservation(storage, sid);
        expect(afterFail.projection.view.tasks["t-1"]?.status).not.toBe("running");
        expect(taskEndedEvents).toEqual([{ outcome: "failed", taskId: "t-1" }]);
        continue;
      }

      const afterFirst = await assertTaskConservation(storage, sid);
      expect(afterFirst.projection.view.tasks["t-1"]?.status).toBe("running");
      expect(taskEndedEvents).toEqual([]);
      clock += 1_000;
      await session.send("follow up");
      const afterSecond = await assertTaskConservation(storage, sid);
      expect(afterSecond.projection.view.tasks["t-1"]?.status).not.toBe("running");
      expect(taskEndedEvents).toEqual([{ outcome: "failed", taskId: "t-1" }]);
    }
  });
});
