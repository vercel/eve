import type { AgentSessionContext } from "#execution/agent-sessions/context.js";
import type { TurnPause } from "#execution/session/pending-turn-state.js";
import { createTestSessionState } from "#testing/session-state.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DurableSessionState } from "#execution/durable-session-store.js";
import {
  SESSION_PROJECTION_STATE_KEY,
  storedProjection,
  type SessionView,
} from "#harness/session-machine/view.js";
import { writeHitlState } from "#harness/hitl/requests.js";
import { expireInteractionsDuringCallsStep } from "#hosts/workflow/tools/withdraw-step.js";
import type { SessionInbox, SessionInboxPayload } from "#execution/session-inbox/inbox.js";
import { SessionInputQueue } from "#execution/session/input-queue.js";
import { SessionExecution, type SessionTurnHost } from "#execution/session/turn.js";
import { sleep } from "@workflow/core";
import { createTurnControl } from "#execution/session/turn-control.js";
import { SessionStateCursor } from "#execution/session/state-cursor.js";
import { cancelTasksStep } from "#hosts/workflow/tasks/steps.js";
import { turnStep } from "#hosts/workflow/host/turn-step.js";
import { publishSessionEvents, type Entered } from "#execution/publish-session-events.js";
import type {
  DeliverHookPayload,
  SessionAuthContext,
  SessionCapabilities,
  TurnCaller,
} from "#channel/types.js";
import { dispatchCoordinationStep } from "#hosts/workflow/host/dispatch-step.js";
import { ingestDelivery } from "#execution/session/ingest-delivery.js";
import {
  type SessionStateValues,
  type WithSessionStateDelta,
} from "#execution/session/state-delta.js";
import { withSessionStateDelta } from "#execution/session/step-state-delta.js";
import type { DurableStepResult, TurnStepInput } from "#execution/session/turn-step-types.js";
import type { CoordinationDispatchResult } from "#execution/coordination-dispatch-shared.js";
import type { IngestDecision } from "#execution/session/ingest-delivery.js";
import type { PublishedSessionEvents } from "#execution/publish-session-events.js";
import {
  createTask,
  readTaskTable,
  recordTaskRun,
  settleTaskCalls,
  tasksWithResults,
  writeTaskTable,
  type TaskTable,
} from "#execution/tasks/table.js";
import { registerWorkflowToolRun } from "#execution/core/workflow-tool-runs.js";
import { startTaskToolCallsStep } from "#hosts/workflow/session/task-tool-tracing-step.js";
import { interruptWorkflowToolRun } from "#hosts/workflow/tools/interrupt.js";
import { applyRunMessagesStep } from "#hosts/workflow/tools/apply-run-messages-step.js";
import type {
  WorkflowToolRunMessage,
  WorkflowToolRunRef,
} from "#execution/tools/workflow/messages.js";
import type { TokenUsage } from "#shared/token-usage.js";

const WORKFLOW_TURN_HOST: SessionTurnHost = {
  applyRunMessages: (input) => applyRunMessagesStep(input),
  dispatchRuns: (input) => dispatchCoordinationStep(input),
  expireInteractions: (input) => expireInteractionsDuringCallsStep(input),
  runTurnStep: (input) => turnStep(input),
  until: (at) => sleep(new Date(at)),
};

vi.mock("@workflow/core", async (importOriginal) => ({
  ...(await importOriginal()),
  getWorkflowMetadata: () => ({ url: "https://parent.example" }),
  sleep: () => new Promise<never>(() => {}),
}));
vi.mock("#hosts/workflow/host/dispatch-step.js", () => ({
  dispatchCoordinationStep: vi.fn(),
}));
vi.mock("#hosts/workflow/runtime/coordination-dispatch-step.js", () => ({
  publishDispatchedCallsStep: vi.fn(),
}));

const committed = vi.hoisted((): unknown[] => []);

vi.mock("#execution/publish-session-events.js", async (importOriginal) => {
  const { readDurableSession } = await import("#execution/durable-session-store.js");
  const { sessionView } = await import("#harness/session-machine/commit.js");
  const { storedProjection } = await import("#harness/session-machine/view.js");
  const unchanged = vi.fn(
    async (target: { serializedContext: Record<string, unknown>; sessionState: unknown }) => ({
      serializedContext: target.serializedContext,
      sessionState: target.sessionState,
    }),
  );
  return {
    ...(await importOriginal()),
    publishSessionEvents: unchanged,
    commitSessionStep: vi.fn(
      async (
        target: { serializedContext: Record<string, unknown>; sessionState: DurableSessionState },
        decide: (view: SessionView) => readonly { readonly events: readonly unknown[] }[],
      ) => {
        const { state } = readDurableSession(target.sessionState);
        committed.push(
          ...decide(sessionView(storedProjection(state), state)).flatMap((t) => t.events),
        );
        return { serializedContext: target.serializedContext, sessionState: target.sessionState };
      },
    ),
  };
});
vi.mock("#hosts/workflow/host/turn-step.js", () => ({
  turnStep: vi.fn(),
}));
vi.mock("#hosts/workflow/tasks/steps.js", async (importOriginal) => ({
  ...(await importOriginal()),
  cancelTasksStep: vi.fn(async () => ({ stateDelta: {} })),
}));
vi.mock("#execution/session/ingest-delivery.js", () => ({
  ingestDelivery: vi.fn(),
}));
vi.mock("#hosts/workflow/tools/interrupt.js", () => ({
  interruptWorkflowToolRun: vi.fn(),
}));
vi.mock("#hosts/workflow/session/task-tool-tracing-step.js", () => ({
  startTaskToolCallsStep: vi.fn(async () => Date.now()),
}));
vi.mock("#hosts/workflow/tools/apply-run-messages-step.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("#hosts/workflow/tools/apply-run-messages-step.js")>();
  return { ...actual, applyRunMessagesStep: vi.fn(actual.applyRunMessagesStep) };
});

beforeEach(() => {
  vi.mocked(applyRunMessagesStep).mockReset();
  vi.mocked(cancelTasksStep).mockClear();
  vi.mocked(ingestDelivery)
    .mockReset()
    .mockImplementation(
      routeWork(async ({ delivery, serializedContext, sessionState }) => ({
        kind: "queue",
        delivery: delivery,
        serializedContext,
        sessionState,
      })),
    );
});
afterEach(() => vi.restoreAllMocks());

function stepWork<I extends Partial<SessionStateValues>, R extends Partial<SessionStateValues>>(
  work: (step: Entered<I>) => Promise<R>,
): (input: I) => Promise<WithSessionStateDelta<R>> {
  return (input) => withSessionStateDelta(input, work);
}
type TurnStepWorkResult = DurableStepResult extends infer R
  ? R extends unknown
    ? Omit<R, "history">
    : never
  : never;
const turnStepWork = stepWork<TurnStepInput, TurnStepWorkResult>;
function dispatchWork(
  work: (
    input: Entered<Parameters<typeof dispatchCoordinationStep>[0]>,
  ) => Promise<Omit<CoordinationDispatchResult, "pending">>,
) {
  return stepWork(async (input: Entered<Parameters<typeof dispatchCoordinationStep>[0]>) => ({
    ...(await work(input)),
    pending: { executing: [], refused: [], started: [] },
  }));
}
const routeWork = stepWork<
  Parameters<typeof ingestDelivery>[0],
  IngestDecision & PublishedSessionEvents
>;

describe("SessionExecution checkpoints", () => {
  it("carries an applied handover to only the next existing turn step", async () => {
    const handover = { attemptKey: "source-run:0", payloadCount: 2, appliedAtMs: 123456 };
    vi.mocked(turnStep)
      .mockReset()
      .mockImplementation(
        turnStepWork(async (input) => ({
          action: "parked",
          serializedContext: input.serializedContext,
          sessionState: input.sessionState,
        })),
      );
    const execution = createExecution({
      inbox: { ...idleInbox(), handoverObservation: handover },
      sessionState: state(""),
    });
    await execution.runTurn(undefined);
    await execution.runTurn(undefined);
    expect(vi.mocked(turnStep).mock.calls.map(([input]) => input.handover)).toEqual([
      handover,
      undefined,
    ]);
  });

  it("uses prepared cancellation and steering controls for the first step", async () => {
    const control = createTurnControl();
    vi.mocked(turnStep)
      .mockReset()
      .mockImplementationOnce(
        turnStepWork(async (input) => {
          expect(input.abortSignal).toBe(control.cancellation.signal);
          expect(input.steeringSignal).toBe(control.steering.signal);
          return {
            action: "done",
            serializedContext: input.serializedContext,
            sessionState: input.sessionState,
          };
        }),
      );

    await createExecution({ inbox: idleInbox(), sessionState: state("") }).runTurn(undefined, {
      control,
    });

    expect(turnStep).toHaveBeenCalledOnce();
  });

  it("retains the durable steering signal across steps until a correction uses it", async () => {
    const inbox = idleInbox();
    let signal: AbortSignal | undefined;
    vi.mocked(turnStep)
      .mockReset()
      .mockImplementationOnce(
        turnStepWork(async (input) => {
          signal = input.steeringSignal;
          return {
            action: "continue",
            serializedContext: input.serializedContext,
            sessionState: input.sessionState,
          };
        }),
      )
      .mockImplementationOnce(
        turnStepWork(async (input) => {
          expect(input.steeringSignal).toBe(signal);
          return {
            action: "done",
            serializedContext: input.serializedContext,
            sessionState: input.sessionState,
          };
        }),
      );
    await createExecution({ inbox, sessionState: state("") }).runTurn(undefined);
    expect(turnStep).toHaveBeenCalledTimes(2);
  });

  it("reports a compaction from an earlier step when the turn settles", async () => {
    vi.mocked(turnStep)
      .mockReset()
      .mockImplementationOnce(
        turnStepWork(async (input) => ({
          action: "continue",
          compacted: true,
          serializedContext: input.serializedContext,
          sessionState: input.sessionState,
        })),
      )
      .mockImplementationOnce(
        turnStepWork(async (input) => ({
          action: "parked",
          serializedContext: input.serializedContext,
          sessionState: input.sessionState,
          settled: { output: "Alice's plan is ready." },
        })),
      );
    const outcome = await createExecution({
      inbox: idleInbox(),
      sessionState: state(""),
    }).runTurn(undefined);
    expect(outcome).toMatchObject({ compacted: true, kind: "park" });
  });
  it("binds the delegated caller on the turn's first step only", async () => {
    const inbox: SessionInbox = {
      claimedTokens: [],
      ownerRunId: () => "run_owner",
      takeLeading: () => [],
      claimSessionHook: vi.fn(),
      claimSessionHooks: vi.fn(),
      drain: () => [],
      hasPending: () => false,
      whenPending: () => new Promise<void>(() => {}),
      next: vi.fn(),
      restore: vi.fn(),
      onDelivery: () => () => {},
      onInterrupt: () => () => {},
    };
    const caller: TurnCaller = {
      callId: "call-1",
      replyTo: { kind: "hook", token: "parent" },
      subagentName: "researcher",
    };
    const callers: (TurnCaller | undefined)[] = [];
    vi.mocked(turnStep)
      .mockReset()
      .mockImplementation(
        turnStepWork(async (input) => {
          callers.push(input.caller);
          return {
            action: callers.length === 1 ? "continue" : "done",
            serializedContext: input.serializedContext,
            sessionState: input.sessionState,
          };
        }),
      );
    await createExecution({ inbox, sessionState: state("") }).runTurn(undefined, { caller });
    expect(callers).toEqual([caller, undefined]);
  });
  it("does not interrupt generation for an already admitted delivery key", async () => {
    let deliver: (payload: SessionInboxPayload) => void = () => {};
    const inbox: SessionInbox = {
      ...idleInbox(),
      onDelivery(handler) {
        deliver = handler;
        return () => {};
      },
    };
    vi.mocked(turnStep)
      .mockReset()
      .mockImplementationOnce(
        turnStepWork(async (input) => {
          deliver({
            kind: "send",
            idempotencyKey: "accepted",
            payload: { message: "Alice's earlier message." },
          });
          expect(input.steeringSignal?.aborted).toBe(false);
          deliver({
            kind: "send",
            idempotencyKey: "new",
            payload: { message: "Alice corrects the report." },
          });
          expect(input.steeringSignal?.aborted).toBe(true);
          return {
            action: "parked",
            serializedContext: input.serializedContext,
            sessionState: input.sessionState,
          };
        }),
      );
    await createExecution({
      inbox,
      queue: new SessionInputQueue(["accepted"]),
      sessionState: state(""),
    }).runTurn(undefined);
  });

  it.each(["cancel", "reset"] as const)(
    "gives %s precedence over generation steering",
    async (kind) => {
      let deliver: (payload: SessionInboxPayload) => void = () => {};
      let interrupt: (payload: SessionInboxPayload) => void = () => {};
      const pending: SessionInboxPayload[] = [];
      const inbox: SessionInbox = {
        claimedTokens: [],
        ownerRunId: () => "run_owner",
        takeLeading: () => [],
        claimSessionHook: vi.fn(),
        claimSessionHooks: vi.fn(),
        drain: () => pending.splice(0),
        hasPending: () => pending.length > 0,
        whenPending: () => new Promise<void>(() => {}),
        next: vi.fn(),
        restore: vi.fn(),
        onDelivery: (handler) => {
          deliver = handler;
          return () => {};
        },
        onInterrupt: (handler) => {
          interrupt = handler;
          return () => {};
        },
      };
      vi.mocked(turnStep)
        .mockReset()
        .mockImplementationOnce(
          turnStepWork(async (input) => {
            const correction = { kind: "deliver", payloads: [{ message: "Correction" }] } as const;
            pending.push(correction, { kind, deliveryId: `${kind}-delivery` });
            deliver(correction);
            interrupt({ kind, deliveryId: `${kind}-delivery` });
            expect(input.steeringSignal?.aborted).toBe(true);
            expect(input.abortSignal?.aborted).toBe(true);
            return {
              action: "continue",
              serializedContext: input.serializedContext,
              sessionState: input.sessionState,
            };
          }),
        );
      await expect(
        createExecution({ inbox, sessionState: state("") }).runTurn(undefined),
      ).resolves.toEqual({
        cancelled: true,
        kind: "park",
        cancelledBy: kind === "cancel" ? { deliveryId: "cancel-delivery" } : undefined,
      });
      expect(turnStep).toHaveBeenCalledTimes(1);
    },
  );
  it("keeps a correction pumped during boundary admission attached to the next step", async () => {
    let notify: (payload: SessionInboxPayload) => void = () => {};
    const pending: SessionInboxPayload[] = [];
    const first: DeliverHookPayload = {
      kind: "deliver",
      payloads: [{ message: "First correction" }],
    };
    const second: DeliverHookPayload = {
      kind: "deliver",
      payloads: [{ message: "Second correction" }],
    };
    let drainingFirst = true;
    const inbox: SessionInbox = {
      claimedTokens: [],
      ownerRunId: () => "run_owner",
      takeLeading: () => [],
      claimSessionHook: vi.fn(),
      claimSessionHooks: vi.fn(),
      drain: () => {
        const snapshot = pending.splice(0);
        if (drainingFirst) {
          drainingFirst = false;
          queueMicrotask(() => {
            pending.push(second);
            notify(second);
          });
        }
        return snapshot;
      },
      hasPending: () => pending.length > 0,
      whenPending: () => new Promise<void>(() => {}),
      next: vi.fn(),
      restore: vi.fn(),
      onInterrupt: () => () => {},
      onDelivery: (handler) => {
        notify = handler;
        pending.forEach(handler);
        return () => {};
      },
    };
    vi.mocked(turnStep)
      .mockReset()
      .mockImplementationOnce(
        turnStepWork(async (input) => {
          pending.push(first);
          notify(first);
          return {
            action: "continue",
            serializedContext: input.serializedContext,
            sessionState: input.sessionState,
          };
        }),
      )
      .mockImplementationOnce(
        turnStepWork(async (input) => {
          expect(input.input?.delivery?.payloads).toEqual(first.payloads);
          expect(input.steeringSignal?.aborted).toBe(true);
          return {
            action: "continue",
            serializedContext: input.serializedContext,
            sessionState: input.sessionState,
          };
        }),
      )
      .mockImplementationOnce(
        turnStepWork(async (input) => {
          expect(input.input?.delivery?.payloads).toEqual(second.payloads);
          expect(input.steeringSignal?.aborted).toBe(false);
          return {
            action: "done",
            serializedContext: input.serializedContext,
            sessionState: input.sessionState,
          };
        }),
      );
    await createExecution({ inbox, sessionState: state("") }).runTurn(undefined);
    expect(turnStep).toHaveBeenCalledTimes(3);
  });
  it("signals generation steering, coalesces corrections in order, and continues without cancellation", async () => {
    let notify: (payload: SessionInboxPayload) => void = () => {};
    const pending: SessionInboxPayload[] = [];
    const inbox: SessionInbox = {
      claimedTokens: [],
      ownerRunId: () => "run_owner",
      takeLeading: () => [],
      claimSessionHook: vi.fn(),
      claimSessionHooks: vi.fn(),
      drain: () => pending.splice(0),
      hasPending: () => pending.length > 0,
      whenPending: () => new Promise<void>(() => {}),
      next: vi.fn(),
      restore: vi.fn(),
      onInterrupt: () => () => {},
      onDelivery: (handler) => {
        notify = handler;
        return () => {};
      },
    };
    vi.mocked(cancelTasksStep).mockClear();
    vi.mocked(turnStep)
      .mockReset()
      .mockImplementationOnce(
        turnStepWork(async (input) => {
          for (const message of ["Actually 2025", "Include the MVP"]) {
            const delivery = { kind: "deliver", payloads: [{ message }] } as const;
            pending.push(delivery);
            notify(delivery);
          }
          expect(input.steeringSignal?.aborted).toBe(true);
          expect(input.abortSignal?.aborted).toBe(false);
          return {
            action: "continue",
            serializedContext: input.serializedContext,
            sessionState: input.sessionState,
          };
        }),
      )
      .mockImplementationOnce(
        turnStepWork(async (input) => {
          expect(input.steeringSignal?.aborted).toBe(false);
          expect(input.input?.delivery?.payloads.map((payload) => payload.message)).toEqual([
            "Actually 2025",
            "Include the MVP",
          ]);
          return {
            action: "done",
            output: "Corrected",
            serializedContext: input.serializedContext,
            sessionState: input.sessionState,
          };
        }),
      );
    const execution = createExecution({ inbox, sessionState: state("") });
    await expect(
      execution.runTurn({ delivery: { kind: "deliver", payloads: [{ message: "2026?" }] } }),
    ).resolves.toMatchObject({ kind: "done", output: "Corrected" });
    expect(cancelTasksStep).not.toHaveBeenCalled();
  });

  it("steers a new turn with its caller's waiting messages, but not past a queued control", async () => {
    const bob: SessionAuthContext = {
      attributes: {},
      authenticator: "test",
      principalId: "bob",
      principalType: "user",
    };
    const from = (
      auth: SessionAuthContext,
      message: string,
      turnPolicy?: "queue",
    ): DeliverHookPayload => ({
      auth,
      kind: "deliver",
      payloads: [{ message }],
      ...(turnPolicy !== undefined && { turnPolicy }),
    });
    const queue = new SessionInputQueue([]);
    const alices = from({ ...bob, principalId: "alice" }, "Alice asks something else.");
    const correction = from({ ...bob, attributes: { ref: "b" } }, "Skip the deploy.");
    const later = from(bob, "Then write the notes.", "queue");
    const afterClear = from(bob, "Start over.");
    const { sequence } = queue.enqueueDelivery(alices)!;
    queue.replaceDelivery(sequence, alices, "Subagent task deploy (task-1) was stopped.");
    for (const delivery of [correction, later]) queue.enqueueDelivery(delivery);
    queue.enqueueControl("clear");
    queue.enqueueDelivery(afterClear);

    const steps: { readonly delivery: unknown; readonly steered: boolean | undefined }[] = [];
    vi.mocked(turnStep)
      .mockReset()
      .mockImplementation(
        turnStepWork(async (input) => {
          steps.push({
            delivery: input.input?.delivery,
            steered: input.steeringSignal?.aborted,
          });
          return {
            action: steps.length === 1 ? "continue" : "done",
            serializedContext: input.serializedContext,
            sessionState: input.sessionState,
          };
        }),
      );
    const opening = from(bob, "Deploy the site.");
    await createExecution({ inbox: idleInbox(), queue, sessionState: state("") }).runTurn({
      delivery: opening,
    });

    expect(steps).toEqual([
      { delivery: opening, steered: true },
      { delivery: correction, steered: false },
    ]);
    expect(queue.takeNext()).toMatchObject({ delivery: alices });
    expect(queue.takeNext()).toMatchObject({ delivery: later });
    expect(queue.takeNext()).toEqual({ control: "clear", kind: "control" });
    expect(queue.takeNext()).toMatchObject({ delivery: afterClear });
  });

  it("keeps waiting anonymous messages out of another anonymous sender's turn", async () => {
    const anonymous = (message: string): DeliverHookPayload => ({
      auth: null,
      kind: "deliver",
      payloads: [{ message }],
    });
    const queue = new SessionInputQueue([]);
    const waiting = anonymous("Where is my refund?");
    queue.enqueueDelivery(waiting);
    vi.mocked(turnStep)
      .mockReset()
      .mockImplementation(
        turnStepWork(async (input) => ({
          action: "done",
          serializedContext: input.serializedContext,
          sessionState: input.sessionState,
        })),
      );

    await createExecution({ inbox: idleInbox(), queue, sessionState: state("") }).runTurn({
      delivery: anonymous("What are your hours?"),
    });

    expect(vi.mocked(turnStep).mock.calls.map(([step]) => step.steeringSignal?.aborted)).toEqual([
      false,
    ]);
    expect(queue.takeNext()).toMatchObject({ delivery: waiting });
  });

  it("lets its caller's next message steer a turn whose input carries no caller", async () => {
    const firstCall: TurnCaller = {
      callId: "call-1",
      replyTo: { kind: "hook", token: "reply-1" },
      subagentName: "keeper",
    };
    const correction: DeliverHookPayload = {
      caller: { ...firstCall, replyTo: { kind: "hook", token: "reply-2" } },
      kind: "deliver",
      payloads: [{ message: "Alice meant the blue notebook." }],
    };
    let notify: (payload: SessionInboxPayload) => void = () => {};
    const pending: SessionInboxPayload[] = [];
    const inbox: SessionInbox = {
      claimedTokens: [],
      ownerRunId: () => "run_owner",
      takeLeading: () => [],
      claimSessionHook: vi.fn(),
      claimSessionHooks: vi.fn(),
      drain: () => pending.splice(0),
      hasPending: () => pending.length > 0,
      whenPending: () => new Promise<void>(() => {}),
      next: vi.fn(),
      restore: vi.fn(),
      onInterrupt: () => () => {},
      onDelivery: (handler) => {
        notify = handler;
        return () => {};
      },
    };
    vi.mocked(turnStep)
      .mockReset()
      .mockImplementationOnce(
        turnStepWork(async (input) => {
          pending.push(correction);
          notify(correction);
          expect(input.steeringSignal?.aborted).toBe(true);
          return {
            action: "continue",
            serializedContext: input.serializedContext,
            sessionState: input.sessionState,
          };
        }),
      )
      .mockImplementationOnce(
        turnStepWork(async (input) => {
          expect(input.input?.delivery?.payloads).toEqual(correction.payloads);
          return {
            action: "done",
            serializedContext: input.serializedContext,
            sessionState: input.sessionState,
          };
        }),
      );

    await expect(
      createExecution({ inbox, sessionState: state("") }).runTurn(
        { delivery: { kind: "deliver", payloads: [{ message: "Fill Alice's notebook." }] } },
        { caller: firstCall },
      ),
    ).resolves.toMatchObject({ caller: correction.caller, kind: "done" });
    expect(turnStep).toHaveBeenCalledTimes(2);
  });

  it("keeps a resumed turn's owner when someone else's answer resumes it", async () => {
    const alice: SessionAuthContext = {
      attributes: {},
      authenticator: "test",
      principalId: "alice",
      principalType: "user",
    };
    const bob: SessionAuthContext = { ...alice, principalId: "bob" };
    let notify: (payload: SessionInboxPayload) => void = () => {};
    const inbox: SessionInbox = {
      claimedTokens: [],
      ownerRunId: () => "run_owner",
      takeLeading: () => [],
      claimSessionHook: vi.fn(),
      claimSessionHooks: vi.fn(),
      drain: () => [],
      hasPending: () => false,
      whenPending: () => new Promise<void>(() => {}),
      next: vi.fn(),
      restore: vi.fn(),
      onInterrupt: () => () => {},
      onDelivery: (handler) => {
        notify = handler;
        return () => {};
      },
    };
    const steered: boolean[] = [];
    vi.mocked(turnStep)
      .mockReset()
      .mockImplementationOnce(
        turnStepWork(async (input) => {
          for (const auth of [bob, alice]) {
            notify({ auth, kind: "deliver", payloads: [{ message: "next" }] });
            steered.push(input.steeringSignal?.aborted === true);
          }
          return {
            action: "done",
            serializedContext: input.serializedContext,
            sessionState: input.sessionState,
          };
        }),
      );
    const parked = createTestSessionState(
      { continuationToken: "", hasProxyInputRequests: false, sessionId: "session-1" },
      { sequence: 1, stepIndex: 0, turnId: "turn_1" },
    );

    await createExecution({
      inbox,
      serializedContext: { "eve.auth": alice },
      sessionState: parked,
    }).runTurn({
      delivery: {
        auth: bob,
        kind: "deliver",
        payloads: [{ answers: [{ interactionId: "limit-1", optionId: "continue" }] }],
      },
    });
    expect(steered).toEqual([false, true]);
  });

  it.each([
    { kind: "deliver", turnPolicy: "queue", payloads: [{ message: "Queued" }] },
    {
      kind: "deliver",
      payloads: [{ answers: [{ requestId: "child-request", text: "Answer" }] }],
    },
    { kind: "deliver", caller: { callId: "other-child" }, payloads: [{ message: "Other caller" }] },
  ])(
    "does not interrupt generation for non-steering delivery $kind $turnPolicy",
    async (payload) => {
      let notify: (payload: SessionInboxPayload) => void = () => {};
      const inbox: SessionInbox = {
        claimedTokens: [],
        ownerRunId: () => "run_owner",
        takeLeading: () => [],
        claimSessionHook: vi.fn(),
        claimSessionHooks: vi.fn(),
        drain: () => [],
        hasPending: () => false,
        whenPending: () => new Promise<void>(() => {}),
        next: vi.fn(),
        restore: vi.fn(),
        onInterrupt: () => () => {},
        onDelivery: (handler) => {
          notify = handler;
          return () => {};
        },
      };
      vi.mocked(turnStep)
        .mockReset()
        .mockImplementationOnce(
          turnStepWork(async (input) => {
            notify(payload as SessionInboxPayload);
            expect(input.steeringSignal?.aborted).toBe(false);
            return {
              action: "done",
              serializedContext: input.serializedContext,
              sessionState: input.sessionState,
            };
          }),
        );
      await createExecution({ inbox, sessionState: state("") }).runTurn(undefined);
    },
  );
  it("cancels an admitted workflow action when cancellation already arrived at the step boundary", async () => {
    const sessionState = stateWithBlockingRun();
    const inbox: SessionInbox = {
      claimedTokens: [],
      ownerRunId: () => "run_owner",
      takeLeading: () => [],
      claimSessionHook: vi.fn(),
      claimSessionHooks: vi.fn(),
      drain: vi
        .fn()
        .mockReturnValueOnce([{ deliveryId: "cancel-delivery", kind: "cancel" }])
        .mockReturnValue([]),
      hasPending: vi.fn(() => false),
      whenPending: () => new Promise<void>(() => {}),
      next: vi.fn(() => new Promise<never>(() => {})),
      onDelivery: vi.fn(() => () => {}),
      onInterrupt: vi.fn(() => () => {}),
      restore: vi.fn(),
    };
    const execution = createExecution({ inbox, sessionState });
    vi.mocked(turnStep)
      .mockReset()
      .mockImplementation(
        turnStepWork(async () => ({
          action: "paused",
          ...callsPause({ callIds: ["hold-call"] }),
          serializedContext: {},
          sessionState,
        })),
      );
    vi.mocked(dispatchCoordinationStep).mockImplementation(
      dispatchWork(async () => ({
        results: [],
        serializedContext: {},
        sessionState,
      })),
    );

    await expect(
      execution.runTurn({
        delivery: { kind: "deliver", payloads: [{ message: "Start Alice's deployment" }] },
      }),
    ).resolves.toMatchObject({ cancelled: true, kind: "park" });
    expect(dispatchCoordinationStep).toHaveBeenCalledTimes(1);
    expect(inbox.next).not.toHaveBeenCalled();
    expect(cancelTasksStep).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "turn-cancelled", turnCalls: true }),
    );
  });

  it("consumes the cancelling command while retaining accepted follow-ups", async () => {
    const sessionState = state("");
    const queue = new SessionInputQueue([]);
    const followUp: DeliverHookPayload = {
      kind: "deliver",
      payloads: [{ message: "Continue after cancellation." }],
      turnPolicy: "queue",
    };
    let interrupt: ((payload: SessionInboxPayload) => void) | undefined;
    const inbox: SessionInbox = {
      claimedTokens: [],
      ownerRunId: () => "run_owner",
      takeLeading: () => [],
      claimSessionHook: vi.fn(),
      claimSessionHooks: vi.fn(),
      drain: vi
        .fn()
        .mockReturnValueOnce([followUp, { deliveryId: "cancel-delivery", kind: "cancel" }])
        .mockReturnValue([]),
      hasPending: vi.fn(() => false),
      whenPending: () => new Promise<void>(() => {}),
      next: vi.fn(() => new Promise<never>(() => {})),
      onDelivery: vi.fn(() => () => {}),
      onInterrupt: vi.fn((handler) => {
        interrupt = handler;
        return () => {};
      }),
      restore: vi.fn(),
    };
    const execution = createExecution({ inbox, queue, sessionState });
    vi.mocked(turnStep).mockImplementationOnce(
      turnStepWork(async (input) => {
        interrupt?.({ deliveryId: "cancel-delivery", kind: "cancel" });
        await vi.waitFor(() => expect(input.abortSignal?.aborted).toBe(true));
        return {
          action: "cancelled",
          serializedContext: input.serializedContext,
          sessionState: input.sessionState,
        };
      }),
    );

    await expect(
      execution.runTurn({
        delivery: { kind: "deliver", payloads: [{ message: "Start the work." }] },
      }),
    ).resolves.toEqual({
      cancelled: true,
      cancelledBy: { deliveryId: "cancel-delivery" },
      kind: "park",
    });

    expect(inbox.restore).not.toHaveBeenCalled();
    expect(queue.takeNext(undefined)).toMatchObject({ delivery: followUp, kind: "turn" });
  });

  it("keeps the superseded-task note on a follow-up that a cancelled turn never took", async () => {
    const sessionState = stateWithBlockingRun();
    const queue = new SessionInputQueue([]);
    const note = "Subagent task deploy (task-1) was stopped.";
    const followUp: DeliverHookPayload = {
      kind: "deliver",
      payloads: [{ message: "Skip the deploy and say hello." }],
    };
    let interrupt: ((payload: SessionInboxPayload) => void) | undefined;
    const inbox: SessionInbox = {
      claimedTokens: [],
      ownerRunId: () => "run_owner",
      takeLeading: () => [],
      claimSessionHook: vi.fn(),
      claimSessionHooks: vi.fn(),
      drain: vi.fn().mockReturnValueOnce([followUp]).mockReturnValue([]),
      hasPending: vi.fn(() => false),
      whenPending: () => new Promise<void>(() => {}),
      next: vi.fn(() => new Promise<never>(() => {})),
      onDelivery: vi.fn(() => () => {}),
      onInterrupt: vi.fn((handler) => {
        interrupt = handler;
        return () => {};
      }),
      restore: vi.fn(),
    };
    vi.mocked(ingestDelivery).mockImplementation(
      routeWork(async ({ delivery, serializedContext, sessionState: current }) => {
        interrupt?.({ deliveryId: "cancel-delivery", kind: "cancel" });
        return { context: note, delivery, kind: "steer", serializedContext, sessionState: current };
      }),
    );
    vi.mocked(turnStep)
      .mockReset()
      .mockImplementation(
        turnStepWork(async () => ({
          action: "paused",
          ...callsPause({ callIds: ["hold-call"] }),
          serializedContext: {},
          sessionState,
        })),
      );
    vi.mocked(dispatchCoordinationStep).mockImplementation(
      dispatchWork(async () => ({ results: [], serializedContext: {}, sessionState })),
    );
    const execution = createExecution({ inbox, queue, sessionState });

    await expect(
      execution.runTurn({
        delivery: { kind: "deliver", payloads: [{ message: "Delegate Alice's deploy" }] },
      }),
    ).resolves.toMatchObject({ cancelled: true, kind: "park" });

    expect(ingestDelivery).toHaveBeenCalledWith(expect.objectContaining({ delivery: followUp }));
    expect(queue.takeNext(undefined)).toMatchObject({
      context: [note],
      delivery: followUp,
      kind: "turn",
    });
  });

  it("applies steering accepted during a blocking action before its result continues the turn", async () => {
    const sessionState = state("");
    const steering: DeliverHookPayload = {
      kind: "deliver",
      payloads: [{ message: "Include Alice's update." }],
    };
    const actionResult = {
      callId: "hold-call",
      kind: "tool-result" as const,
      output: { deployed: true },
      toolName: "deploy",
    };
    const inbox: SessionInbox = {
      claimedTokens: [],
      ownerRunId: () => "run_owner",
      takeLeading: () => [],
      claimSessionHook: vi.fn(),
      claimSessionHooks: vi.fn(),
      drain: vi.fn().mockReturnValueOnce([steering]).mockReturnValue([]),
      hasPending: vi.fn(() => false),
      whenPending: () => new Promise<void>(() => {}),
      next: vi.fn(() => new Promise<never>(() => {})),
      onDelivery: vi.fn(() => () => {}),
      onInterrupt: vi.fn(() => () => {}),
      restore: vi.fn(),
    };
    const execution = createExecution({ inbox, sessionState });
    vi.mocked(turnStep)
      .mockReset()
      .mockImplementationOnce(
        turnStepWork(async () => ({
          action: "paused",
          ...callsPause({ callIds: ["hold-call"] }),
          serializedContext: {},
          sessionState,
        })),
      )
      .mockImplementationOnce(
        turnStepWork(async () => ({
          action: "done",
          output: "done",
          serializedContext: {},
          sessionState,
        })),
      );
    vi.mocked(dispatchCoordinationStep)
      .mockReset()
      .mockImplementation(
        dispatchWork(async () => ({
          results: [actionResult],
          serializedContext: {},
          sessionState,
        })),
      );

    await expect(
      execution.runTurn({
        delivery: { kind: "deliver", payloads: [{ message: "Start the work." }] },
      }),
    ).resolves.toMatchObject({ kind: "done", output: "done" });

    expect(turnStep).toHaveBeenCalledTimes(2);
    expect(vi.mocked(turnStep).mock.calls[1]?.[0].input).toMatchObject({
      delivery: steering,
      runtimeResults: { results: [actionResult] },
    });
    expect(dispatchCoordinationStep).toHaveBeenCalledTimes(1);
  });

  it("treats input that arrives after a settled turn as the next turn", async () => {
    const followUp: DeliverHookPayload = {
      kind: "deliver",
      payloads: [{ message: "One more thing." }],
    };
    const queue = new SessionInputQueue([]);
    const inbox: SessionInbox = {
      claimedTokens: [],
      ownerRunId: () => "run_owner",
      takeLeading: () => [],
      claimSessionHook: vi.fn(),
      claimSessionHooks: vi.fn(),
      drain: vi.fn().mockReturnValueOnce([followUp]).mockReturnValue([]),
      hasPending: vi.fn(() => false),
      whenPending: () => new Promise<void>(() => {}),
      next: vi.fn(() => new Promise<never>(() => {})),
      onDelivery: vi.fn(() => () => {}),
      onInterrupt: vi.fn(() => () => {}),
      restore: vi.fn(),
    };
    const execution = createExecution({ inbox, queue, sessionState: state("") });
    vi.mocked(turnStep)
      .mockReset()
      .mockImplementation(
        turnStepWork(async (input) => ({
          action: "parked",
          serializedContext: input.serializedContext,
          sessionState: input.sessionState,
          settled: { output: "Done." },
        })),
      );

    await expect(
      execution.runTurn({
        delivery: { kind: "deliver", payloads: [{ message: "Start the work." }] },
      }),
    ).resolves.toMatchObject({
      kind: "park",
      settled: { output: "Done." },
    });

    expect(turnStep).toHaveBeenCalledTimes(1);
    expect(queue.pendingCount).toBe(1);
  });

  it.each([
    { capabilities: undefined, holds: false, serializedContext: {} },
    { capabilities: { requestInput: true }, holds: true, serializedContext: {} },
    {
      capabilities: { requestInput: true },
      holds: true,
      serializedContext: { "eve.scheduleId": "daily-summary" },
    },
    {
      capabilities: { requestInput: true },
      holds: false,
      serializedContext: { "eve.scheduleId": "workflows", "eve.scheduleInstance": "daily-summary" },
    },
    {
      capabilities: undefined,
      holds: true,
      serializedContext: { "eve.sessionCallback": { callId: "call_1", token: "parent" } },
    },
  ])(
    "holds on pending input only when someone can answer it: %o",
    async ({ capabilities, holds, serializedContext }) => {
      const inbox: SessionInbox = {
        claimedTokens: [],
        ownerRunId: () => "run_owner",
        takeLeading: () => [],
        claimSessionHook: vi.fn(),
        claimSessionHooks: vi.fn(),
        drain: vi.fn(() => []),
        hasPending: vi.fn(() => false),
        whenPending: () => new Promise<void>(() => {}),
        next: vi.fn(() => new Promise<never>(() => {})),
        onDelivery: vi.fn(() => () => {}),
        onInterrupt: vi.fn(() => () => {}),
        restore: vi.fn(),
      };
      const execution = createExecution({
        capabilities,
        inbox,
        serializedContext,
        sessionState: state(""),
      });
      vi.mocked(turnStep)
        .mockReset()
        .mockImplementation(
          turnStepWork(async (input) => ({
            action: "paused",
            ...({
              attemptIds: [],
              on: "interaction",
              requestIds: ["request_1"],
            } satisfies TurnPause),
            serializedContext: input.serializedContext,
            sessionState: input.sessionState,
          })),
        );

      const turn = execution.runTurn({
        delivery: { kind: "deliver", payloads: [{ message: "Deploy the release." }] },
      });
      if (holds) {
        const outcome = await Promise.race([
          turn.then(
            () => "settled",
            () => "rejected",
          ),
          new Promise((resolve) => setTimeout(() => resolve("waiting"), 20)),
        ]);
        expect(outcome).toBe("waiting");
      } else {
        await expect(turn).rejects.toThrow("cannot request human input");
      }
    },
  );

  it("runs another step when a held approval reaches its deadline", async () => {
    const inbox: SessionInbox = {
      claimedTokens: [],
      ownerRunId: () => "run_owner",
      takeLeading: () => [],
      claimSessionHook: vi.fn(),
      claimSessionHooks: vi.fn(),
      drain: vi.fn(() => []),
      hasPending: vi.fn(() => false),
      whenPending: () => new Promise<void>(() => {}),
      next: vi.fn(() => new Promise<never>(() => {})),
      onDelivery: vi.fn(() => () => {}),
      onInterrupt: vi.fn(() => () => {}),
      restore: vi.fn(),
    };
    const deadlines: number[] = [];
    let elapse: () => void = () => {};
    const host: SessionTurnHost = {
      ...WORKFLOW_TURN_HOST,
      until: (at) => {
        deadlines.push(at);
        return new Promise<void>((resolve) => {
          elapse = resolve;
        });
      },
    };
    let woke: TurnStepInput | undefined;
    vi.mocked(turnStep)
      .mockReset()
      .mockImplementationOnce(
        turnStepWork(async (input) => ({
          action: "paused",
          ...({
            attemptIds: [],
            on: "interaction",
            requestIds: ["approval_1"],
            wakeAt: 1_060_000,
          } satisfies TurnPause),
          serializedContext: input.serializedContext,
          sessionState: input.sessionState,
        })),
      )
      .mockImplementationOnce(
        turnStepWork(async (input) => {
          woke = input;
          return {
            action: "done",
            output: "The refund approval expired.",
            serializedContext: input.serializedContext,
            sessionState: input.sessionState,
          };
        }),
      );

    const running = createExecution({
      capabilities: { requestInput: true },
      host,
      inbox,
      sessionState: state(""),
    }).runTurn({ delivery: { kind: "deliver", payloads: [{ message: "Refund ch_1." }] } });
    await vi.waitFor(() => expect(deadlines).toEqual([1_060_000]));
    expect(turnStep).toHaveBeenCalledTimes(1);
    elapse();

    await expect(running).resolves.toMatchObject({
      kind: "done",
      output: "The refund approval expired.",
    });
    expect(woke?.input).toBeUndefined();
  });

  it("aborts the approval expiry timer signal when an answer arrives before the deadline", async () => {
    const pending: SessionInboxPayload[] = [];
    let notifyPending: () => void = () => {};
    let waitingPending: Promise<void> | undefined;
    const inbox: SessionInbox = {
      claimedTokens: [],
      ownerRunId: () => "run_owner",
      takeLeading: () => [],
      claimSessionHook: vi.fn(),
      claimSessionHooks: vi.fn(),
      drain: () => pending.splice(0),
      hasPending: () => pending.length > 0,
      whenPending: () => {
        if (pending.length > 0) return Promise.resolve();
        waitingPending ??= new Promise<void>((resolve) => {
          notifyPending = resolve;
        });
        return waitingPending;
      },
      next: vi.fn(async () => {
        if (pending.length > 0) return pending.shift();
        await inbox.whenPending();
        return pending.shift();
      }),
      onDelivery: vi.fn(() => () => {}),
      onInterrupt: vi.fn(() => () => {}),
      restore: vi.fn(),
    };
    let capturedSignal: AbortSignal | undefined;
    const host: SessionTurnHost = {
      ...WORKFLOW_TURN_HOST,
      until: (_at, signal) => {
        capturedSignal = signal;
        return new Promise<void>(() => {});
      },
    };
    const answer: DeliverHookPayload = {
      kind: "deliver",
      payloads: [{ answers: [{ interactionId: "approval_1", optionId: "approve" }] }],
    };
    let resumedWith: TurnStepInput | undefined;
    vi.mocked(turnStep)
      .mockReset()
      .mockImplementationOnce(
        turnStepWork(async (input) => ({
          action: "paused",
          ...({
            attemptIds: [],
            on: "interaction",
            requestIds: ["approval_1"],
            wakeAt: 1_060_000,
          } satisfies TurnPause),
          serializedContext: input.serializedContext,
          sessionState: input.sessionState,
        })),
      )
      .mockImplementationOnce(
        turnStepWork(async (input) => {
          resumedWith = input;
          return {
            action: "done",
            output: "Refund issued.",
            serializedContext: input.serializedContext,
            sessionState: input.sessionState,
          };
        }),
      );

    const running = createExecution({
      capabilities: { requestInput: true },
      host,
      inbox,
      sessionState: state(""),
    }).runTurn({ delivery: { kind: "deliver", payloads: [{ message: "Refund ch_1." }] } });
    await vi.waitFor(() => expect(capturedSignal).toBeDefined());
    expect(capturedSignal?.aborted).toBe(false);

    pending.push(answer);
    notifyPending();

    await expect(running).resolves.toMatchObject({
      kind: "done",
      output: "Refund issued.",
    });
    expect(capturedSignal?.aborted).toBe(true);
    expect(resumedWith?.input?.delivery).toMatchObject({ payloads: answer.payloads });
  });

  it("races open interaction expiry concurrently while paused on calls without starving CallWait", async () => {
    const deadline = Date.parse("2026-01-01T00:01:00.000Z");
    let clock = deadline - 30_000;
    let elapse!: () => void;
    const waited: number[] = [];
    const baseState = stateWithBlockingRun();
    const proj = storedProjection(baseState.snapshot.session.state);
    const interactionId = "run-ask-1";
    const withRelay = writeHitlState(baseState.snapshot.session, {
      relays: {
        [interactionId]: {
          childContinuationToken: interactionId,
          runId: "hold-run",
          workflowAsk: { control: "hold-control" },
        },
      },
    });
    const openAskState: DurableSessionState = {
      ...baseState,
      hasProxyInputRequests: true,
      snapshot: {
        session: {
          ...withRelay,
          state: {
            ...withRelay.state,
            [SESSION_PROJECTION_STATE_KEY]: {
              ...proj,
              view: {
                ...proj.view,
                interactions: {
                  ...proj.view.interactions,
                  [interactionId]: {
                    interactionId,
                    introducedAt: 1,
                    request: {
                      expiresAt: new Date(deadline).toISOString(),
                      kind: "question",
                      prompt: "Proceed with rollout?",
                    },
                    startedAt: deadline - 60_000,
                    status: "open",
                    subject: { callId: "hold-call" },
                  },
                },
              },
            },
          },
        },
      },
    };
    let notifyPending: () => void = () => {};
    const pending: SessionInboxPayload[] = [];
    const inbox: SessionInbox = {
      claimedTokens: [],
      ownerRunId: () => "run_owner",
      takeLeading: () => [],
      claimSessionHook: vi.fn(),
      claimSessionHooks: vi.fn(),
      drain: () => [],
      hasPending: () => pending.length > 0,
      whenPending: () =>
        pending.length > 0
          ? Promise.resolve()
          : new Promise<void>((resolve) => {
              notifyPending = resolve;
            }),
      next: async () => pending.shift(),
      onDelivery: () => () => {},
      onInterrupt: () => () => {},
      restore: vi.fn(),
    };
    const host: SessionTurnHost = {
      ...WORKFLOW_TURN_HOST,
      now: () => clock,
      until: (at) => {
        waited.push(at);
        return new Promise<void>((resolve) => {
          elapse = resolve;
        });
      },
    };
    vi.mocked(dispatchCoordinationStep).mockImplementation(
      dispatchWork(async (input) => ({
        results: [],
        serializedContext: input.serializedContext,
        sessionState: input.sessionState,
      })),
    );
    let resumedWith: TurnStepInput | undefined;
    vi.mocked(turnStep)
      .mockReset()
      .mockImplementationOnce(
        turnStepWork(async (input) => ({
          action: "paused",
          ...callsPause({ callIds: ["hold-call"] }),
          serializedContext: input.serializedContext,
          sessionState: openAskState,
        })),
      )
      .mockImplementationOnce(
        turnStepWork(async (input) => {
          resumedWith = input;
          return {
            action: "done",
            output: "Question expired and tool finished.",
            serializedContext: input.serializedContext,
            sessionState: input.sessionState,
          };
        }),
      );

    committed.length = 0;
    const running = createExecution({ host, inbox, sessionState: openAskState }).runTurn(undefined);
    await vi.waitFor(() => expect(waited).toEqual([deadline]));

    clock = deadline;
    elapse();
    await vi.waitFor(() =>
      expect(committed).toContainEqual(
        expect.objectContaining({
          data: expect.objectContaining({ interactionId, outcome: "expired" }),
          type: "interaction.settled",
        }),
      ),
    );

    pending.push({
      from: {
        callId: "hold-call",
        input: {},
        runId: "hold-run",
        sequence: 0,
        stepIndex: 0,
        toolName: "hold",
        turnId: "turn_0",
      },
      kind: "outcome",
      result: { output: { status: "expired" }, status: "completed" },
    });
    notifyPending();

    await expect(running).resolves.toMatchObject({
      kind: "done",
      output: "Question expired and tool finished.",
    });
    expect(resumedWith?.input?.runtimeResults?.results).toEqual([
      {
        callId: "hold-call",
        kind: "tool-result",
        output: { status: "expired" },
        toolName: "hold",
      },
    ]);
  });

  it("arms interaction expiry timers while paused on background tasks", async () => {
    const deadline = Date.parse("2026-01-01T00:01:00.000Z");
    let clock = deadline - 30_000;
    let elapse!: () => void;
    const waited: number[] = [];
    const { table, taskId } = workingResearchTask();
    const baseState = stateWithTasks(table);
    const proj = storedProjection(baseState.snapshot.session.state);
    const interactionId = "task-ask-1";
    const withRelay = writeHitlState(baseState.snapshot.session, {
      relays: {
        [interactionId]: {
          childContinuationToken: interactionId,
          runId: "research-run",
          workflowAsk: { control: "research-control" },
        },
      },
    });
    const openAskState: DurableSessionState = {
      ...baseState,
      hasProxyInputRequests: true,
      snapshot: {
        session: {
          ...withRelay,
          state: {
            ...withRelay.state,
            [SESSION_PROJECTION_STATE_KEY]: {
              ...proj,
              view: {
                ...proj.view,
                interactions: {
                  ...proj.view.interactions,
                  [interactionId]: {
                    interactionId,
                    introducedAt: 1,
                    request: {
                      expiresAt: new Date(deadline).toISOString(),
                      kind: "question",
                      prompt: "Continue background task?",
                    },
                    startedAt: deadline - 60_000,
                    status: "open",
                    subject: { taskId },
                  },
                },
              },
            },
          },
        },
      },
    };
    const expiredCalls: number[] = [];
    const settledState = stateWithTasks(
      settleTaskCalls(table, {
        callIds: ["research-call"],
        outcome: { output: "done", status: "completed" },
        taskId,
      }).table,
    );
    const inbox: SessionInbox = {
      claimedTokens: [],
      ownerRunId: () => "run_owner",
      takeLeading: () => [],
      claimSessionHook: vi.fn(),
      claimSessionHooks: vi.fn(),
      drain: () => [],
      hasPending: () => false,
      whenPending: () => new Promise<void>(() => {}),
      next: () => new Promise<never>(() => {}),
      onDelivery: () => () => {},
      onInterrupt: () => () => {},
      restore: vi.fn(),
    };
    const host: SessionTurnHost = {
      ...WORKFLOW_TURN_HOST,
      expireInteractions: (input) =>
        withSessionStateDelta(input, async () => {
          expiredCalls.push(input.now ?? 0);
          return {
            serializedContext: input.serializedContext,
            sessionState: settledState,
          };
        }),
      now: () => clock,
      until: (at) => {
        waited.push(at);
        return new Promise<void>((resolve) => {
          elapse = resolve;
        });
      },
    };
    vi.mocked(turnStep)
      .mockReset()
      .mockImplementationOnce(
        turnStepWork(async (input) => ({
          action: "paused",
          on: "tasks",
          serializedContext: input.serializedContext,
          sessionState: openAskState,
          taskIds: [taskId],
        })),
      )
      .mockImplementationOnce(
        turnStepWork(async (input) => ({
          action: "done",
          output: "Background task finished after question expiry.",
          serializedContext: input.serializedContext,
          sessionState: input.sessionState,
        })),
      );

    const running = createExecution({ host, inbox, sessionState: openAskState }).runTurn(undefined);
    await vi.waitFor(() => expect(waited).toEqual([deadline]));

    clock = deadline;
    elapse();
    await expect(running).resolves.toMatchObject({
      kind: "done",
      output: "Background task finished after question expiry.",
    });
    expect(expiredCalls).toEqual([deadline]);
  });

  it.each([
    { attemptIds: [], requestIds: ["request_1"] },
    { attemptIds: ["attempt_1"], requestIds: [] },
  ])(
    "fails a turn that needs a person when its caller speaks an earlier protocol: %o",
    async (pause) => {
      const inbox: SessionInbox = {
        claimedTokens: [],
        ownerRunId: () => "run_owner",
        takeLeading: () => [],
        claimSessionHook: vi.fn(),
        claimSessionHooks: vi.fn(),
        drain: vi.fn(() => []),
        hasPending: vi.fn(() => false),
        whenPending: () => new Promise<void>(() => {}),
        next: vi.fn(() => new Promise<never>(() => {})),
        onDelivery: vi.fn(() => () => {}),
        onInterrupt: vi.fn(() => () => {}),
        restore: vi.fn(),
      };
      const execution = createExecution({
        capabilities: { requestInput: false },
        inbox,
        serializedContext: {
          "eve.earlierRemoteCaller": 2,
          "eve.sessionCallback": { callId: "call_1", token: "parent" },
        },
        sessionState: state(""),
      });
      vi.mocked(turnStep)
        .mockReset()
        .mockImplementation(
          turnStepWork(async (input) => ({
            action: "paused",
            ...({ on: "interaction", ...pause } satisfies TurnPause),
            serializedContext: input.serializedContext,
            sessionState: input.sessionState,
          })),
        );

      await expect(
        execution.runTurn({
          delivery: { kind: "deliver", payloads: [{ message: "Deploy the release." }] },
        }),
      ).rejects.toThrow("speaks eve remote agent protocol 2");
    },
  );

  it("preserves the completed turn when cancellation races its checkpoint", async () => {
    const settled = { output: "Done." };
    const followUp: DeliverHookPayload = {
      kind: "deliver",
      payloads: [{ message: "Follow up after completion." }],
    };
    const cancel = { deliveryId: "cancel-delivery", kind: "cancel", turnId: "turn_0" } as const;
    let interrupt: (payload: SessionInboxPayload) => void = () => {};
    const queue = new SessionInputQueue([]);
    const inbox: SessionInbox = {
      claimedTokens: [],
      ownerRunId: () => "run_owner",
      takeLeading: () => [],
      claimSessionHook: vi.fn(),
      claimSessionHooks: vi.fn(),
      drain: vi.fn().mockReturnValueOnce([cancel, followUp]).mockReturnValue([]),
      hasPending: () => false,
      whenPending: () => new Promise<void>(() => {}),
      next: vi.fn(),
      restore: vi.fn(),
      onDelivery: () => () => {},
      onInterrupt: (handler) => {
        interrupt = handler;
        return () => {};
      },
    };
    const completedState = state("http:completed");
    vi.mocked(publishSessionEvents).mockClear();
    const execution = createExecution({ inbox, queue, sessionState: state("") });
    vi.mocked(cancelTasksStep).mockClear();
    vi.mocked(turnStep)
      .mockReset()
      .mockImplementationOnce(
        turnStepWork(async (input) => {
          interrupt(cancel);
          expect(input.abortSignal?.aborted).toBe(true);
          return {
            action: "parked",
            serializedContext: input.serializedContext,
            sessionState: completedState,
            settled,
          };
        }),
      );
    await expect(execution.runTurn(undefined)).resolves.toMatchObject({
      kind: "park",
      settled,
    });
    expect(execution.cursor.sessionState).toEqual(completedState);
    expect(publishSessionEvents).toHaveBeenCalledWith(expect.anything(), [
      [
        {
          type: "delivery.admitted",
          data: { deliveryId: "cancel-delivery", source: { control: "cancel" } },
        },
        { type: "delivery.settled", data: { deliveryId: "cancel-delivery", outcome: "ignored" } },
      ],
    ]);
    expect(cancelTasksStep).not.toHaveBeenCalled();
    expect(queue.pendingCount).toBe(1);
  });

  it("routes a proxied answer to a descendant while waiting for runtime results", async () => {
    const sessionState = { ...state(""), hasProxyInputRequests: true };
    const answer: DeliverHookPayload = {
      kind: "deliver",
      payloads: [{ answers: [{ interactionId: "child-request", text: "blue" }] }],
    };
    const runtimePayloads = [answer, { kind: "cancel" as const, deliveryId: "cancel-delivery" }];
    const queue = new SessionInputQueue([]);
    const inbox: SessionInbox = {
      claimedTokens: [],
      ownerRunId: () => "run_owner",
      takeLeading: () => [],
      claimSessionHook: vi.fn(),
      claimSessionHooks: vi.fn(),
      drain: vi.fn(() => []),
      hasPending: vi.fn(() => false),
      whenPending: () => new Promise<void>(() => {}),
      next: vi.fn(async () => runtimePayloads.shift()),
      onDelivery: vi.fn(() => () => {}),
      onInterrupt: vi.fn(() => () => {}),
      restore: vi.fn(),
    };
    const execution = createExecution({ inbox, queue, sessionState });
    vi.mocked(turnStep).mockImplementation(
      turnStepWork(async () => ({
        action: "paused",
        ...callsPause({ callIds: ["child-call"] }),
        serializedContext: {},
        sessionState,
      })),
    );
    vi.mocked(dispatchCoordinationStep).mockImplementation(
      dispatchWork(async () => ({
        results: [],
        serializedContext: {},
        sessionState,
      })),
    );
    vi.mocked(ingestDelivery).mockImplementation(
      routeWork(async () => ({
        kind: "consumed",
        serializedContext: {},
        sessionState: { ...sessionState, hasProxyInputRequests: false },
      })),
    );

    await expect(
      execution.runTurn({
        delivery: { kind: "deliver", payloads: [{ message: "Start the work." }] },
      }),
    ).resolves.toEqual({
      cancelled: true,
      cancelledBy: { deliveryId: "cancel-delivery" },
      kind: "park",
    });

    expect(ingestDelivery).toHaveBeenCalledWith(expect.objectContaining({ delivery: answer }));
    expect(queue.pendingCount).toBe(0);
  });

  it("routes an answer to its question before the message beside it interrupts the waited call", async () => {
    const base = { ...state(""), hasProxyInputRequests: true };
    const sessionState: DurableSessionState = {
      ...base,
      snapshot: {
        session: registerWorkflowToolRun(base.snapshot.session, {
          address: { hookToken: "deploy-control", runId: "deploy-run" },
          callId: "deploy-call",
          origin: { stepIndex: 0, turnId: "turn_0" },
          toolName: "deploy",
        }),
      },
    };
    const correction: DeliverHookPayload = {
      kind: "deliver",
      payloads: [{ message: "Also include Bob's service." }],
    };
    const answerAndCorrection: DeliverHookPayload = {
      kind: "deliver",
      payloads: [
        { answers: [{ interactionId: "region", text: "us-east-1" }] },
        { message: "Also include Bob's service." },
      ],
    };
    const runtimePayloads: SessionInboxPayload[] = [
      answerAndCorrection,
      { deliveryId: "cancel-delivery", kind: "cancel" },
    ];
    const inbox: SessionInbox = {
      claimedTokens: [],
      ownerRunId: () => "run_owner",
      takeLeading: () => [],
      claimSessionHook: vi.fn(),
      claimSessionHooks: vi.fn(),
      drain: vi.fn(() => []),
      hasPending: vi.fn(() => false),
      whenPending: () => new Promise<void>(() => {}),
      next: vi.fn(async () => runtimePayloads.shift()),
      onDelivery: vi.fn(() => () => {}),
      onInterrupt: vi.fn(() => () => {}),
      restore: vi.fn(),
    };
    vi.mocked(turnStep)
      .mockReset()
      .mockImplementation(
        turnStepWork(async () => ({
          action: "paused",
          ...callsPause({ callIds: ["deploy-call"] }),
          serializedContext: {},
          sessionState,
        })),
      );
    vi.mocked(dispatchCoordinationStep)
      .mockReset()
      .mockImplementation(
        dispatchWork(async () => ({
          results: [],
          serializedContext: {},
          sessionState,
        })),
      );
    const order: string[] = [];
    vi.mocked(ingestDelivery).mockImplementation(
      routeWork(async (input) => {
        order.push("route");
        return {
          kind: "queue",
          delivery: correction,
          serializedContext: input.serializedContext,
          sessionState: input.sessionState,
        };
      }),
    );
    vi.mocked(interruptWorkflowToolRun)
      .mockReset()
      .mockImplementation(async () => {
        order.push("interrupt");
      });

    await expect(
      createExecution({ inbox, sessionState }).runTurn({
        delivery: { kind: "deliver", payloads: [{ message: "Deploy the release." }] },
      }),
    ).resolves.toEqual({
      cancelled: true,
      cancelledBy: { deliveryId: "cancel-delivery" },
      kind: "park",
    });

    expect(ingestDelivery).toHaveBeenCalledWith(
      expect.objectContaining({ delivery: answerAndCorrection }),
    );
    expect(interruptWorkflowToolRun).toHaveBeenCalledWith({
      hookToken: "deploy-control",
      runId: "deploy-run",
    });
    expect(order).toEqual(["route", "interrupt"]);
  });

  it("reports turn.waiting once when task_wait parks on a working task", async () => {
    const base = state("");
    const working = createTask(readTaskTable(undefined), {
      callId: "task-call",
      kind: "tool",
      name: "research",
      resumable: false,
      turnId: "turn_0",
    });
    const sessionState: DurableSessionState = {
      ...base,
      snapshot: { session: writeTaskTable(base.snapshot.session, working.table) },
    };
    const runtimePayloads: SessionInboxPayload[] = [
      { kind: "runtime-action-result", results: [] },
      { deliveryId: "cancel-delivery", kind: "cancel" },
    ];
    const inbox: SessionInbox = {
      claimedTokens: [],
      ownerRunId: () => "run_owner",
      takeLeading: () => [],
      claimSessionHook: vi.fn(),
      claimSessionHooks: vi.fn(),
      drain: vi.fn(() => []),
      hasPending: vi.fn(() => runtimePayloads.length > 0),
      whenPending: () => new Promise<void>(() => {}),
      next: vi.fn(async () => runtimePayloads.shift()),
      onDelivery: vi.fn(() => () => {}),
      onInterrupt: vi.fn(() => () => {}),
      restore: vi.fn(),
    };
    vi.mocked(turnStep)
      .mockReset()
      .mockImplementation(
        turnStepWork(async () => ({
          action: "paused",
          ...callsPause({
            callIds: ["wait-call"],
            dispatch: false,
            taskToolCalls: [{ callId: "wait-call", kind: "eve__task_wait", timeoutMs: 1_800_000 }],
          }),
          serializedContext: {},
          sessionState,
        })),
      );
    vi.mocked(dispatchCoordinationStep).mockClear();
    vi.mocked(cancelTasksStep).mockClear();

    await expect(
      createExecution({ inbox, sessionState }).runTurn({
        delivery: { kind: "deliver", payloads: [{ message: "Wait for the research." }] },
      }),
    ).resolves.toEqual({
      cancelled: true,
      cancelledBy: { deliveryId: "cancel-delivery" },
      kind: "park",
    });

    expect(dispatchCoordinationStep).not.toHaveBeenCalled();
    expect(cancelTasksStep).toHaveBeenCalledWith(expect.objectContaining({ turnCalls: false }));
  });

  it("admits an idle agent task's usage report while the turn waits and counts it", async () => {
    const base = state("");
    const created = createTask(readTaskTable(undefined), {
      callId: "review-call",
      kind: "agent",
      name: "reviewer",
      resumable: true,
      turnId: "turn_0",
    });
    const running = recordTaskRun(created.table, created.taskId, {
      hookToken: "reviewer-control",
      runId: "reviewer-run",
    });
    const idle = settleTaskCalls(running, {
      callIds: ["review-call"],
      outcome: { output: "The plan looks ready.", status: "completed" },
      taskId: created.taskId,
    }).table;
    const sessionState: DurableSessionState = {
      ...base,
      snapshot: { session: writeTaskTable(base.snapshot.session, idle) },
    };
    const payloads: SessionInboxPayload[] = [
      {
        from: {
          callId: "review-call",
          input: {},
          runId: "reviewer-run",
          sequence: 0,
          stepIndex: 0,
          taskId: created.taskId,
          toolName: "reviewer",
          turnId: "turn_0",
        },
        kind: "usage",
        usage: { cacheReadTokens: 0, cacheWriteTokens: 0, inputTokens: 250, outputTokens: 25 },
      },
      { deliveryId: "cancel-delivery", kind: "cancel" },
    ];
    const inbox: SessionInbox = {
      claimedTokens: [],
      ownerRunId: () => "run_owner",
      takeLeading: () => [],
      claimSessionHook: vi.fn(),
      claimSessionHooks: vi.fn(),
      drain: vi.fn(() => []),
      hasPending: vi.fn(() => false),
      whenPending: () => new Promise<void>(() => {}),
      next: vi.fn(async () => payloads.shift()),
      onDelivery: vi.fn(() => () => {}),
      onInterrupt: vi.fn(() => () => {}),
      restore: vi.fn(),
    };
    vi.mocked(turnStep)
      .mockReset()
      .mockImplementation(
        turnStepWork(async () => ({
          action: "paused",
          ...callsPause({ callIds: ["hold-call"] }),
          serializedContext: {},
          sessionState,
        })),
      );
    vi.mocked(dispatchCoordinationStep)
      .mockReset()
      .mockImplementation(
        dispatchWork(async () => ({ results: [], serializedContext: {}, sessionState })),
      );
    const cursor = new SessionStateCursor({
      history: [],
      inbox,
      serializedContext: {},
      sessionState,
      sessionWritable: new WritableStream<Uint8Array>(),
    });
    const execution = new SessionExecution({
      host: WORKFLOW_TURN_HOST,
      cursor,
      inbox,
      queue: new SessionInputQueue([]),
      sessionId: sessionState.sessionId,
    });

    await expect(
      execution.runTurn({
        delivery: { kind: "deliver", payloads: [{ message: "Hold the release." }] },
      }),
    ).resolves.toEqual({
      cancelled: true,
      cancelledBy: { deliveryId: "cancel-delivery" },
      kind: "park",
    });

    expect(committed).toContainEqual(
      expect.objectContaining({
        data: expect.objectContaining({
          kind: "delegated-late",
          usage: expect.objectContaining({ inputTokens: 250, outputTokens: 25 }),
        }),
        type: "usage.recorded",
      }),
    );
  });

  it("applies the run messages read together while the turn waits in one step, in order", async () => {
    const sessionState = state("");
    const from = (taskId?: string): WorkflowToolRunRef => ({
      callId: "triage-call",
      input: {},
      runId: "triage-run",
      sequence: 0,
      stepIndex: 0,
      ...(taskId !== undefined && { taskId }),
      toolName: "triage_issues",
      turnId: "turn_0",
    });
    const opened = (sessionId: string): SessionInboxPayload => ({
      context: { parent: { sessionId: sessionState.sessionId } } as AgentSessionContext,
      from: from(),
      kind: "agent-started",
      session: {
        continuationToken: `subagent:${sessionId}`,
        kind: "local",
        name: "reviewer",
        nodeId: "reviewer",
        sessionId,
      },
    });
    const payloads: SessionInboxPayload[] = [
      opened("child-1"),
      opened("child-2"),
      { from: from(), kind: "report", update: "Two reviewers started." },
      { deliveryId: "cancel-delivery", kind: "cancel" },
    ];
    const inbox: SessionInbox = {
      claimedTokens: [],
      ownerRunId: () => "run_owner",
      takeLeading: <T extends SessionInboxPayload>(
        accepts: (payload: SessionInboxPayload) => payload is T,
      ): T[] => {
        const taken: T[] = [];
        for (let next = payloads[0]; next !== undefined && accepts(next); next = payloads[0]) {
          taken.push(next);
          payloads.shift();
        }
        return taken;
      },
      claimSessionHook: vi.fn(),
      claimSessionHooks: vi.fn(),
      drain: vi.fn(() => []),
      hasPending: vi.fn(() => payloads.length > 0),
      whenPending: () => new Promise<void>(() => {}),
      next: vi.fn(async () => payloads.shift()),
      onDelivery: vi.fn(() => () => {}),
      onInterrupt: vi.fn(() => () => {}),
      restore: vi.fn(),
    };
    const cursor = createCursor({ inbox, sessionState });
    publishIntoContext();
    vi.mocked(turnStep)
      .mockReset()
      .mockImplementation(
        turnStepWork(async () => ({
          action: "paused",
          ...callsPause({ callIds: ["triage-call"] }),
          serializedContext: {},
          sessionState,
        })),
      );
    vi.mocked(dispatchCoordinationStep)
      .mockReset()
      .mockImplementation(
        dispatchWork(async () => ({ results: [], serializedContext: {}, sessionState })),
      );

    await expect(
      createExecution({ cursor, inbox, sessionState }).runTurn({
        delivery: { kind: "deliver", payloads: [{ message: "Triage the open issues." }] },
      }),
    ).resolves.toEqual({
      cancelled: true,
      cancelledBy: { deliveryId: "cancel-delivery" },
      kind: "park",
    });

    expect(cursor.serializedContext[PUBLISHED]).toEqual(["child-1+child-2+Two reviewers started."]);
  });

  it("applies reports the turn already admitted before those still in the inbox, and stops at the outcome", async () => {
    const sessionState = stateWithBlockingRun();
    const from: WorkflowToolRunRef = {
      callId: "hold-call",
      input: {},
      runId: "hold-run",
      sequence: 0,
      stepIndex: 0,
      toolName: "hold",
      turnId: "turn_0",
    };
    const report = (update: string): SessionInboxPayload => ({ from, kind: "report", update });
    const pending: SessionInboxPayload[] = [
      report("Third check passed."),
      { from, kind: "outcome", result: { output: "held", status: "completed" } },
    ];
    const inbox: SessionInbox = {
      claimedTokens: [],
      ownerRunId: () => "run_owner",
      takeLeading: <T extends SessionInboxPayload>(
        accepts: (payload: SessionInboxPayload) => payload is T,
      ): T[] => {
        const taken: T[] = [];
        for (let next = pending[0]; next !== undefined && accepts(next); next = pending[0]) {
          taken.push(next);
          pending.shift();
        }
        return taken;
      },
      claimSessionHook: vi.fn(),
      claimSessionHooks: vi.fn(),
      drain: vi
        .fn()
        .mockReturnValueOnce([report("First check passed."), report("Second check passed.")])
        .mockReturnValue([]),
      hasPending: vi.fn(() => pending.length > 0),
      whenPending: () => new Promise<void>(() => {}),
      next: vi.fn(async () => pending.shift() ?? new Promise<never>(() => {})),
      onDelivery: vi.fn(() => () => {}),
      onInterrupt: vi.fn(() => () => {}),
      restore: vi.fn(),
    };
    const cursor = createCursor({ inbox, sessionState });
    publishIntoContext();
    vi.mocked(turnStep)
      .mockReset()
      .mockImplementationOnce(
        turnStepWork(async () => ({
          action: "paused",
          ...callsPause({ callIds: ["hold-call"] }),
          serializedContext: {},
          sessionState,
        })),
      )
      .mockImplementationOnce(
        turnStepWork(async (input) => ({
          action: "done",
          output: "done",
          serializedContext: input.serializedContext,
          sessionState,
        })),
      );
    vi.mocked(dispatchCoordinationStep)
      .mockReset()
      .mockImplementation(
        dispatchWork(async () => ({ results: [], serializedContext: {}, sessionState })),
      );

    await expect(
      createExecution({ cursor, inbox, sessionState }).runTurn({
        delivery: {
          kind: "deliver",
          payloads: [{ message: "Hold the rollout until checks pass." }],
        },
      }),
    ).resolves.toMatchObject({ kind: "done" });

    expect(cursor.serializedContext[PUBLISHED]).toEqual([
      "First check passed.+Second check passed.+Third check passed.",
    ]);
    expect(vi.mocked(turnStep).mock.calls[1]?.[0].input?.runtimeResults?.results).toEqual([
      expect.objectContaining({ callId: "hold-call" }),
    ]);
  });

  it("hands the step each workflow run's delegated usage once, even when its outcome arrives twice", async () => {
    const base = state("");
    const tools = ["draft", "review"];
    const sessionState: DurableSessionState = {
      ...base,
      snapshot: {
        session: tools.reduce(
          (session, name) =>
            registerWorkflowToolRun(session, {
              address: { hookToken: `${name}-control`, runId: `${name}-run` },
              callId: `${name}-call`,
              origin: { stepIndex: 0, turnId: "turn_0" },
              toolName: name,
            }),
          base.snapshot.session,
        ),
      },
    };
    const spent = (inputTokens: number): TokenUsage => ({
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      inputTokens,
      outputTokens: 0,
    });
    const outcome = (name: string, inputTokens: number): SessionInboxPayload => ({
      from: {
        callId: `${name}-call`,
        input: {},
        runId: `${name}-run`,
        sequence: 0,
        stepIndex: 0,
        toolName: name,
        turnId: "turn_0",
      },
      kind: "outcome",
      result: { output: `${name} finished`, status: "completed" },
      usage: spent(inputTokens),
    });
    const payloads = [outcome("draft", 300), outcome("draft", 300), outcome("review", 500)];
    const inbox: SessionInbox = {
      claimedTokens: [],
      ownerRunId: () => "run_owner",
      takeLeading: () => [],
      claimSessionHook: vi.fn(),
      claimSessionHooks: vi.fn(),
      drain: vi.fn(() => []),
      hasPending: vi.fn(() => false),
      whenPending: () => new Promise<void>(() => {}),
      next: vi.fn(async () => payloads.shift() ?? new Promise<never>(() => {})),
      onDelivery: vi.fn(() => () => {}),
      onInterrupt: vi.fn(() => () => {}),
      restore: vi.fn(),
    };
    vi.mocked(turnStep)
      .mockReset()
      .mockImplementationOnce(
        turnStepWork(async () => ({
          action: "paused",
          ...callsPause({ callIds: tools.map((name) => `${name}-call`) }),
          serializedContext: {},
          sessionState,
        })),
      )
      .mockImplementationOnce(
        turnStepWork(async () => ({
          action: "done",
          output: "done",
          serializedContext: {},
          sessionState,
        })),
      );
    vi.mocked(dispatchCoordinationStep)
      .mockReset()
      .mockImplementation(
        dispatchWork(async () => ({ results: [], serializedContext: {}, sessionState })),
      );

    await expect(
      createExecution({ inbox, sessionState }).runTurn({
        delivery: { kind: "deliver", payloads: [{ message: "Draft the plan and review it." }] },
      }),
    ).resolves.toMatchObject({ kind: "done" });

    expect(vi.mocked(turnStep).mock.calls[1]?.[0].input?.runtimeResults?.delegatedUsage).toEqual({
      "draft-call": spent(300),
      "review-call": spent(500),
    });
  });

  it("keeps another principal's message out of a turn held on its task until the task reports", async () => {
    const alice = {
      attributes: {},
      authenticator: "slack",
      principalId: "ALICE",
      principalType: "user" as const,
    };
    const bob = { ...alice, principalId: "BOB" };
    const created = workingResearchTask();
    const sessionState = stateWithTasks(created.table);
    const reportedState = stateWithTasks(
      settleTaskCalls(created.table, {
        callIds: ["research-call"],
        outcome: { output: "Research is done.", status: "completed" },
        taskId: created.taskId,
      }).table,
    );
    const bobsMessage: DeliverHookPayload = {
      auth: bob,
      kind: "deliver",
      payloads: [{ message: "Add a meeting to my calendar." }],
    };
    const payloads: SessionInboxPayload[] = [
      bobsMessage,
      {
        from: {
          callId: "research-call",
          input: {},
          runId: "research-run",
          sequence: 0,
          stepIndex: 0,
          taskId: created.taskId,
          toolName: "research",
          turnId: "turn_0",
        },
        kind: "outcome",
        result: { output: "Research is done.", status: "completed" },
      },
    ];
    const inbox: SessionInbox = { ...idleInbox(), next: vi.fn(async () => payloads.shift()) };
    vi.mocked(applyRunMessagesStep).mockImplementation(
      stepWork(async (input: Entered<Parameters<typeof applyRunMessagesStep>[0]>) => ({
        cancelled: false,
        serializedContext: input.serializedContext,
        sessionState: reportedState,
      })),
    );
    const queue = new SessionInputQueue([]);
    const resumed: { input?: TurnStepInput["input"]; reportedTaskIds?: readonly string[] }[] = [];
    vi.mocked(turnStep)
      .mockReset()
      .mockImplementationOnce(
        turnStepWork(async (input) => ({
          action: "paused",
          on: "tasks",
          serializedContext: input.serializedContext,
          sessionState,
          taskIds: [created.taskId],
        })),
      )
      .mockImplementationOnce(
        turnStepWork(async (input) => {
          resumed.push({
            input: input.input,
            reportedTaskIds: tasksWithResults(
              readTaskTable(input.sessionState.snapshot.session.state),
            ).map((record) => record.id),
          });
          return {
            action: "parked",
            serializedContext: input.serializedContext,
            sessionState: reportedState,
            settled: { output: "Here is the research." },
          };
        }),
      );

    await expect(
      createExecution({ inbox, queue, sessionState }).runTurn({
        delivery: {
          auth: alice,
          kind: "deliver",
          payloads: [{ message: "Research the launch." }],
        },
      }),
    ).resolves.toMatchObject({ kind: "park", settled: { output: "Here is the research." } });

    expect(resumed).toEqual([{ input: undefined, reportedTaskIds: [created.taskId] }]);
    expect(queue.takeNext()).toMatchObject({ delivery: bobsMessage, kind: "turn" });
  });

  it("cancels the tasks still working when a turn ends anyway, so none outlives it", async () => {
    const created = workingResearchTask();
    const sessionState = stateWithTasks(created.table);
    const inbox: SessionInbox = { ...idleInbox(), next: vi.fn(() => new Promise<never>(() => {})) };
    vi.mocked(turnStep)
      .mockReset()
      .mockImplementation(
        turnStepWork(async (input) => ({
          action: "parked",
          serializedContext: input.serializedContext,
          sessionState,
          settled: { isError: true, output: "The model provider failed." },
        })),
      );
    vi.mocked(cancelTasksStep).mockImplementationOnce(
      stepWork(async (input: Entered<Parameters<typeof cancelTasksStep>[0]>) => ({
        serializedContext: input.serializedContext,
        sessionState: input.sessionState,
      })),
    );

    await expect(
      createExecution({ inbox, sessionState }).runTurn({
        delivery: { kind: "deliver", payloads: [{ message: "Research the launch." }] },
      }),
    ).resolves.toMatchObject({ kind: "park", settled: { isError: true } });

    expect(cancelTasksStep).toHaveBeenCalledTimes(1);
    expect(cancelTasksStep).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "turn-ended", taskIds: [created.taskId] }),
    );
  });

  it("times a task wait out at the deadline it gives the host, then hands the timeout to the model", async () => {
    const base = state("");
    const working = createTask(readTaskTable(undefined), {
      callId: "task-call",
      kind: "tool",
      name: "research",
      resumable: false,
      turnId: "turn_0",
    });
    const sessionState: DurableSessionState = {
      ...base,
      snapshot: { session: writeTaskTable(base.snapshot.session, working.table) },
    };
    const inbox: SessionInbox = {
      claimedTokens: [],
      takeLeading: () => [],
      claimSessionHook: vi.fn(),
      claimSessionHooks: vi.fn(),
      drain: vi.fn(() => []),
      hasPending: vi.fn(() => false),
      whenPending: () => new Promise<void>(() => {}),
      next: vi.fn(() => new Promise<SessionInboxPayload>(() => {})),
      onDelivery: vi.fn(() => () => {}),
      onInterrupt: vi.fn(() => () => {}),
      restore: vi.fn(),
      ownerRunId: () => "run_owner",
    };
    vi.mocked(startTaskToolCallsStep).mockResolvedValueOnce(1_000_000);
    const deadlines: number[] = [];
    let pass: () => void = () => {};
    const host: SessionTurnHost = {
      ...WORKFLOW_TURN_HOST,
      until: (at) => {
        deadlines.push(at);
        return new Promise<void>((resolve) => {
          pass = resolve;
        });
      },
    };
    let continued: unknown;
    vi.mocked(turnStep)
      .mockReset()
      .mockImplementationOnce(
        turnStepWork(async () => ({
          action: "paused",
          ...callsPause({
            callIds: ["wait-call"],
            dispatch: false,
            taskToolCalls: [{ callId: "wait-call", kind: "eve__task_wait", timeoutMs: 30_000 }],
          }),
          serializedContext: {},
          sessionState,
        })),
      )
      .mockImplementationOnce(
        turnStepWork(async (input) => {
          continued = input;
          return { action: "done", output: "done", serializedContext: {}, sessionState };
        }),
      );

    const running = createExecution({ host, inbox, sessionState }).runTurn({
      delivery: { kind: "deliver", payloads: [{ message: "Wait for the research." }] },
    });
    await vi.waitFor(() => expect(deadlines).toEqual([1_030_000]));
    pass();

    await expect(running).resolves.toMatchObject({ kind: "done" });
    expect(JSON.stringify(continued)).toContain("Stopped waiting after");
  });

  it("does not let steering that woke a wait interrupt the step that reads it", async () => {
    const base = state("");
    const working = createTask(readTaskTable(undefined), {
      callId: "task-call",
      kind: "tool",
      name: "research",
      resumable: false,
      turnId: "turn_0",
    });
    const sessionState: DurableSessionState = {
      ...base,
      snapshot: { session: writeTaskTable(base.snapshot.session, working.table) },
    };
    const steering: DeliverHookPayload = {
      kind: "deliver",
      payloads: [{ message: "Also check Bob's notes." }],
    };
    let signalDelivery: (payload: SessionInboxPayload) => void = () => {};
    const inbox: SessionInbox = {
      claimedTokens: [],
      ownerRunId: () => "run_owner",
      takeLeading: () => [],
      claimSessionHook: vi.fn(),
      claimSessionHooks: vi.fn(),
      drain: vi.fn(() => []),
      hasPending: vi.fn(() => true),
      whenPending: () => new Promise<void>(() => {}),
      next: vi.fn(async () => {
        signalDelivery(steering);
        return steering;
      }),
      onDelivery: vi.fn((handler) => {
        signalDelivery = handler;
        return () => {};
      }),
      onInterrupt: vi.fn(() => () => {}),
      restore: vi.fn(),
    };
    vi.mocked(dispatchCoordinationStep)
      .mockReset()
      .mockImplementation(
        dispatchWork(async () => ({
          results: [],
          serializedContext: {},
          sessionState,
        })),
      );
    let continuation: { delivery?: DeliverHookPayload; steered?: boolean } = {};
    vi.mocked(turnStep)
      .mockReset()
      .mockImplementationOnce(
        turnStepWork(async () => ({
          action: "paused",
          ...callsPause({
            callIds: ["wait-call"],
            dispatch: false,
            taskToolCalls: [{ callId: "wait-call", kind: "eve__task_wait", timeoutMs: 1_800_000 }],
          }),
          serializedContext: {},
          sessionState,
        })),
      )
      .mockImplementationOnce(
        turnStepWork(async (input) => {
          continuation = {
            delivery: input.input?.delivery,
            steered: input.steeringSignal?.aborted,
          };
          return { action: "done", output: "done", serializedContext: {}, sessionState };
        }),
      );

    await expect(
      createExecution({ inbox, sessionState }).runTurn({
        delivery: { kind: "deliver", payloads: [{ message: "Wait for the research." }] },
      }),
    ).resolves.toMatchObject({ kind: "done" });

    expect(continuation).toEqual({ delivery: steering, steered: false });
  });

  it("publishes and adopts consecutive boundary run messages in one step, keeping admission order", async () => {
    const { inbox, planner, progress, reviewer, writer } = boundaryRunMessages();
    const cursor = createCursor({ inbox, sessionState: state("") });
    publishIntoContext();
    vi.mocked(turnStep)
      .mockReset()
      .mockImplementationOnce(
        turnStepWork(async (input) => ({
          action: "parked",
          serializedContext: input.serializedContext,
          sessionState: input.sessionState,
          settled: { output: "Done." },
        })),
      );
    inbox.drain = vi
      .fn()
      .mockReturnValueOnce([planner, reviewer, progress, writer])
      .mockReturnValue([]);

    await expect(
      createExecution({ cursor, inbox, sessionState: cursor.sessionState }).runTurn(undefined),
    ).resolves.toMatchObject({ kind: "park", settled: { output: "Done." } });

    expect(cursor.serializedContext[PUBLISHED]).toEqual([
      "planner-session+reviewer-session+Halfway through the sources.+writer-session",
    ]);
  });

  it("announces no child when the step ends the session, whose stream it closed", async () => {
    const { inbox, planner, progress } = boundaryRunMessages();
    const sessionState = state("");
    const cursor = createCursor({ inbox, sessionState });
    publishIntoContext();
    inbox.drain = vi.fn().mockReturnValueOnce([planner, progress]).mockReturnValue([]);
    vi.mocked(turnStep)
      .mockReset()
      .mockImplementationOnce(
        turnStepWork(async () => ({ action: "done", serializedContext: {}, sessionState })),
      );

    await expect(
      createExecution({ cursor, inbox, sessionState }).runTurn(undefined),
    ).resolves.toMatchObject({ kind: "done" });

    expect(cursor.serializedContext[PUBLISHED]).toEqual(["Halfway through the sources."]);
  });

  it("announces a child opened before a cancel ahead of cancelling the turn's work", async () => {
    const { inbox, planner } = boundaryRunMessages();
    const sessionState = stateWithBlockingRun();
    let interrupt: (payload: SessionInboxPayload) => void = () => {};
    inbox.onInterrupt = (handler) => {
      interrupt = handler;
      return () => {};
    };
    inbox.next = vi.fn(async () => {
      interrupt({ deliveryId: "cancel-delivery", kind: "cancel" });
      return planner;
    });
    publishIntoContext();
    vi.mocked(turnStep)
      .mockReset()
      .mockImplementation(
        turnStepWork(async () => ({
          action: "paused",
          ...callsPause({ callIds: ["hold-call"] }),
          serializedContext: {},
          sessionState,
        })),
      );
    vi.mocked(dispatchCoordinationStep).mockImplementation(
      dispatchWork(async () => ({ results: [], serializedContext: {}, sessionState })),
    );

    await expect(createExecution({ inbox, sessionState }).runTurn(undefined)).resolves.toEqual({
      cancelled: true,
      kind: "park",
    });

    const [announced] = vi.mocked(applyRunMessagesStep).mock.invocationCallOrder;
    const [cancelled] = vi.mocked(cancelTasksStep).mock.invocationCallOrder;
    expect(announced).toBeLessThan(cancelled!);
  });

  it("cancels a paused turn when dispatch sets a pending hook session end", async () => {
    const sessionState = stateWithBlockingRun();
    vi.mocked(turnStep)
      .mockReset()
      .mockImplementationOnce(
        turnStepWork(async () => ({
          action: "paused",
          ...callsPause({ callIds: ["hold-call"] }),
          serializedContext: {},
          sessionState,
        })),
      );
    vi.mocked(dispatchCoordinationStep).mockImplementation(
      dispatchWork(async () => ({
        results: [],
        serializedContext: { "eve.reactions": { sessionEnd: { hook: "gate" } } },
        sessionState,
      })),
    );

    await expect(
      createExecution({ inbox: idleInbox(), sessionState }).runTurn(undefined),
    ).resolves.toEqual({
      cancelled: true,
      kind: "park",
    });
  });

  it("does not cancel a non-existent turn when a hook ends the session during a control step", async () => {
    const sessionState = state("");
    vi.mocked(turnStep)
      .mockReset()
      .mockImplementationOnce(
        turnStepWork(async () => ({
          action: "parked",
          serializedContext: { "eve.reactions": { sessionEnd: { hook: "after-clear" } } },
          sessionState,
        })),
      );

    await expect(
      createExecution({ inbox: idleInbox(), sessionState }).runTurn({ control: "clear" }),
    ).resolves.toEqual({
      kind: "park",
      settled: undefined,
    });
    expect(cancelTasksStep).not.toHaveBeenCalled();
  });

  it("refreshes channel status on bounded durable timers while suspended on tasks", async () => {
    const { table, taskId } = workingResearchTask();
    const sessionState = stateWithTasks(table);
    const settledState = stateWithTasks(
      settleTaskCalls(table, {
        callIds: ["research-call"],
        outcome: { output: "done", status: "completed" },
        taskId,
      }).table,
    );
    const timerGates: Array<() => void> = [];
    let releaseInbox!: () => void;
    const inboxGate = new Promise<void>((resolve) => {
      releaseInbox = resolve;
    });
    let inboxPending = false;
    const inbox: SessionInbox = {
      ...idleInbox(),
      hasPending: () => inboxPending,
      whenPending: () => inboxGate,
      next: vi.fn(async (): Promise<SessionInboxPayload> => {
        await inboxGate;
        inboxPending = false;
        return {
          from: {
            callId: "research-call",
            input: {},
            runId: "research-run",
            sequence: 0,
            stepIndex: 0,
            taskId,
            toolName: "research",
            turnId: "turn_0",
          },
          kind: "outcome",
          result: { output: "done", status: "completed" },
        };
      }),
    };
    const refreshChannelStatus = vi.fn(
      stepWork(async (input: Entered<{ serializedContext: Record<string, unknown> }>) => ({
        active: true,
        serializedContext: {
          ...input.serializedContext,
          refreshes: Number(input.serializedContext.refreshes ?? 0) + 1,
        },
      })),
    );
    const host: SessionTurnHost = {
      ...WORKFLOW_TURN_HOST,
      refreshChannelStatus,
      until: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            timerGates.push(resolve);
          }),
      ),
    };
    vi.mocked(applyRunMessagesStep)
      .mockReset()
      .mockImplementationOnce(
        stepWork(async (input) => ({
          cancelled: false,
          serializedContext: input.serializedContext,
          sessionState: settledState,
        })),
      );
    vi.mocked(turnStep)
      .mockReset()
      .mockImplementationOnce(
        turnStepWork(async () => ({
          action: "paused",
          on: "tasks",
          serializedContext: { refreshes: 0 },
          sessionState,
          statusKeepalive: { intervalMs: 1_000, maxRefreshes: 2 },
          taskIds: [taskId],
        })),
      )
      .mockImplementationOnce(
        turnStepWork(async (input) => ({
          action: "done",
          output: `refreshes=${String(input.serializedContext.refreshes)}`,
          serializedContext: input.serializedContext,
          sessionState: settledState,
        })),
      );

    const running = createExecution({ host, inbox, sessionState }).runTurn(undefined);

    await vi.waitFor(() => expect(timerGates).toHaveLength(1));
    timerGates[0]!();
    await vi.waitFor(() => expect(refreshChannelStatus).toHaveBeenCalledTimes(1));

    await vi.waitFor(() => expect(timerGates).toHaveLength(2));
    timerGates[1]!();
    await vi.waitFor(() => expect(refreshChannelStatus).toHaveBeenCalledTimes(2));

    await Promise.resolve();
    expect(timerGates).toHaveLength(2);

    inboxPending = true;
    releaseInbox();
    await expect(running).resolves.toMatchObject({
      kind: "done",
      output: "refreshes=2",
    });
  });

  it("stops suspended status keepalive early when refreshChannelStatus reports inactive", async () => {
    const { table, taskId } = workingResearchTask();
    const sessionState = stateWithTasks(table);
    const settledState = stateWithTasks(
      settleTaskCalls(table, {
        callIds: ["research-call"],
        outcome: { output: "done", status: "completed" },
        taskId,
      }).table,
    );
    const timerGates: Array<() => void> = [];
    let releaseInbox!: () => void;
    const inboxGate = new Promise<void>((resolve) => {
      releaseInbox = resolve;
    });
    let inboxPending = false;
    const inbox: SessionInbox = {
      ...idleInbox(),
      hasPending: () => inboxPending,
      whenPending: () => inboxGate,
      next: vi.fn(async (): Promise<SessionInboxPayload> => {
        await inboxGate;
        inboxPending = false;
        return {
          from: {
            callId: "research-call",
            input: {},
            runId: "research-run",
            sequence: 0,
            stepIndex: 0,
            taskId,
            toolName: "research",
            turnId: "turn_0",
          },
          kind: "outcome",
          result: { output: "done", status: "completed" },
        };
      }),
    };
    const refreshChannelStatus = vi.fn(
      stepWork(async (input: Entered<{ serializedContext: Record<string, unknown> }>) => ({
        active: false,
        serializedContext: input.serializedContext,
      })),
    );
    const host: SessionTurnHost = {
      ...WORKFLOW_TURN_HOST,
      refreshChannelStatus,
      until: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            timerGates.push(resolve);
          }),
      ),
    };
    vi.mocked(applyRunMessagesStep)
      .mockReset()
      .mockImplementationOnce(
        stepWork(async (input) => ({
          cancelled: false,
          serializedContext: input.serializedContext,
          sessionState: settledState,
        })),
      );
    vi.mocked(turnStep)
      .mockReset()
      .mockImplementationOnce(
        turnStepWork(async () => ({
          action: "paused",
          on: "tasks",
          serializedContext: {},
          sessionState,
          statusKeepalive: { intervalMs: 1_000, maxRefreshes: 5 },
          taskIds: [taskId],
        })),
      )
      .mockImplementationOnce(
        turnStepWork(async (input) => ({
          action: "done",
          output: "ok",
          serializedContext: input.serializedContext,
          sessionState: settledState,
        })),
      );

    const running = createExecution({ host, inbox, sessionState }).runTurn(undefined);

    await vi.waitFor(() => expect(timerGates).toHaveLength(1));
    timerGates[0]!();
    await vi.waitFor(() => expect(refreshChannelStatus).toHaveBeenCalledTimes(1));

    await Promise.resolve();
    expect(timerGates).toHaveLength(1);

    inboxPending = true;
    releaseInbox();
    await expect(running).resolves.toMatchObject({ kind: "done", output: "ok" });
  });
});

const PUBLISHED = "test.published";

function publishIntoContext(): void {
  const append = (context: Record<string, unknown>, entry: string) => ({
    cancelled: false,
    serializedContext: {
      ...context,
      [PUBLISHED]: [...((context[PUBLISHED] as string[] | undefined) ?? []), entry],
    },
  });
  vi.mocked(applyRunMessagesStep)
    .mockReset()
    .mockImplementation(
      stepWork(async (input: Entered<Parameters<typeof applyRunMessagesStep>[0]>) =>
        append(
          input.serializedContext,
          input.messages
            .map((message) =>
              message.kind === "agent-started"
                ? message.session.sessionId
                : message.kind === "report"
                  ? String(message.update)
                  : message.kind,
            )
            .join("+"),
        ),
      ),
    );
}

function boundaryRunMessages() {
  const from = (callId: string, taskId?: string): WorkflowToolRunRef => ({
    callId,
    input: {},
    runId: `run-${callId}`,
    sequence: 0,
    stepIndex: 0,
    ...(taskId !== undefined && { taskId }),
    toolName: "execute",
    turnId: "turn_0",
  });
  const opened = (callId: string, name: string): WorkflowToolRunMessage => ({
    context: { parent: { sessionId: "parent" } } as AgentSessionContext,
    from: from(callId),
    kind: "agent-started",
    session: {
      continuationToken: `subagent:${name}`,
      kind: "local",
      name,
      nodeId: name,
      sessionId: `${name}-session`,
    },
  });
  const inbox: SessionInbox = {
    claimedTokens: [],
    ownerRunId: () => "run_owner",
    takeLeading: () => [],
    claimSessionHook: vi.fn(),
    claimSessionHooks: vi.fn(),
    drain: () => [],
    hasPending: () => false,
    whenPending: () => new Promise<void>(() => {}),
    next: vi.fn(() => new Promise<never>(() => {})),
    restore: vi.fn(),
    onDelivery: () => () => {},
    onInterrupt: () => () => {},
  };
  return {
    inbox,
    planner: opened("call-1", "planner"),
    progress: {
      from: from("call-3", "research"),
      kind: "report",
      update: "Halfway through the sources.",
    } satisfies WorkflowToolRunMessage,
    reviewer: opened("call-2", "reviewer"),
    writer: opened("call-4", "writer"),
  };
}

function createCursor(input: {
  readonly inbox: SessionInbox;
  readonly serializedContext?: Record<string, unknown>;
  readonly sessionState: DurableSessionState;
}): SessionStateCursor {
  return new SessionStateCursor({
    history: [],
    inbox: input.inbox,
    sessionWritable: new WritableStream<Uint8Array>(),
    serializedContext: input.serializedContext ?? {},
    sessionState: input.sessionState,
  });
}

function idleInbox(): SessionInbox {
  return {
    claimedTokens: [],
    ownerRunId: () => "run_owner",
    takeLeading: () => [],
    claimSessionHook: vi.fn(),
    claimSessionHooks: vi.fn(),
    drain: () => [],
    hasPending: () => false,
    whenPending: () => new Promise<void>(() => {}),
    next: vi.fn(),
    restore: vi.fn(),
    onDelivery: () => () => {},
    onInterrupt: () => () => {},
  };
}

function createExecution(input: {
  readonly capabilities?: SessionCapabilities;
  readonly cursor?: SessionStateCursor;
  readonly host?: SessionTurnHost;
  readonly inbox: SessionInbox;
  readonly queue?: SessionInputQueue;
  readonly serializedContext?: Record<string, unknown>;
  readonly sessionState: DurableSessionState;
}): SessionExecution {
  const cursor = input.cursor ?? createCursor(input);
  return new SessionExecution({
    host: input.host ?? WORKFLOW_TURN_HOST,
    capabilities: input.capabilities,
    cursor,
    inbox: input.inbox,
    queue: input.queue ?? new SessionInputQueue([]),
    sessionId: input.sessionState.sessionId,
  });
}

function workingResearchTask(): { readonly table: TaskTable; readonly taskId: string } {
  const created = createTask(readTaskTable(undefined), {
    callId: "research-call",
    kind: "tool",
    name: "research",
    resumable: false,
    turnId: "turn_0",
  });
  const table = recordTaskRun(created.table, created.taskId, {
    hookToken: "research-control",
    runId: "research-run",
  });
  return { table, taskId: created.taskId };
}

function stateWithTasks(table: TaskTable): DurableSessionState {
  const base = state("");
  return { ...base, snapshot: { session: writeTaskTable(base.snapshot.session, table) } };
}

function stateWithBlockingRun(): DurableSessionState {
  const base = state("");
  return {
    ...base,
    snapshot: {
      session: registerWorkflowToolRun(base.snapshot.session, {
        address: { hookToken: "hold-control", runId: "hold-run" },
        callId: "hold-call",
        origin: { stepIndex: 0, turnId: "turn_0" },
        toolName: "hold",
      }),
    },
  };
}

function state(continuationToken: string): DurableSessionState {
  return createTestSessionState({
    continuationToken,
    hasProxyInputRequests: false,
    sessionId: "session-1",
  });
}

function callsPause(input: {
  readonly callIds: readonly string[];
  readonly dispatch?: boolean;
  readonly taskToolCalls?: Extract<TurnPause, { on: "calls" }>["taskToolCalls"];
}): TurnPause {
  return {
    callIds: input.callIds,
    dispatch: input.dispatch ?? true,
    on: "calls",
    taskToolCalls: input.taskToolCalls ?? [],
  };
}
