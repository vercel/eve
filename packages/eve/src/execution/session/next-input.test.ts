import { createTestSessionState } from "#testing/session-state.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { DeliverHookPayload, SessionAuthContext } from "#channel/types.js";
import { nextTurnDelivery } from "#execution/session/next-input.js";
import { SessionInputQueue } from "#execution/session/input-queue.js";
import { ingestDelivery } from "#execution/session/ingest-delivery.js";
import type {
  SessionInbox,
  SessionInboxHandle,
  SessionInboxPayload,
} from "#execution/session-inbox/inbox.js";
import { SessionStateCursor } from "#execution/session/state-cursor.js";
import { pendingContinuation } from "#definitions/continuation.js";

vi.mock("@workflow/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@workflow/core")>()),
  getWorkflowMetadata: () => ({ workflowRunId: "owner-1" }),
}));
vi.mock("#execution/session/ingest-delivery.js", () => ({
  ingestDelivery: vi.fn(),
}));
vi.mock("#definitions/continuation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#definitions/continuation.js")>()),
  pendingContinuation: vi.fn(),
}));

beforeEach(() => {
  vi.mocked(ingestDelivery).mockReset();
  vi.mocked(pendingContinuation).mockReset();
});

interface ScriptedRead {
  readonly result: IteratorResult<SessionInboxPayload>;
}

type MockInbox = SessionInbox &
  Pick<SessionInboxHandle, "awaitingHandover" | "whenArrival" | "whenHandoverSettled">;

function createMockInbox(reads: readonly ScriptedRead[]): MockInbox {
  const remaining = [...reads];

  return {
    awaitingHandover: false,
    async whenHandoverSettled() {},
    claimedTokens: [],
    ownerRunId: () => "owner-1",
    takeLeading: () => [],
    async claimSessionHook() {},
    async claimSessionHooks() {},
    drain() {
      return remaining.splice(0).map((read) => read.result.value);
    },
    hasPending() {
      return remaining.length > 0;
    },
    whenArrival: () => new Promise<void>(() => {}),
    whenPending: () => new Promise<void>(() => {}),
    async next() {
      const read = remaining.shift();
      if (read === undefined) throw new Error("Mock inbox exhausted.");
      if (read.result.done) return undefined;
      return read.result.value;
    },
    onDelivery() {
      return () => {};
    },
    onInterrupt() {
      return () => {};
    },
    restore() {},
  };
}

const authorizationCallbackPayload = {
  kind: "authorization-callback",
  payloads: [
    {
      authorizationCallback: {
        attemptId: "attempt-1",
        callback: { method: "GET", params: { code: "abc" } },
        connectionName: "weather",
      },
    },
  ],
} satisfies SessionInboxPayload;

function authorizationRead(): ScriptedRead {
  return { result: { done: false, value: authorizationCallbackPayload } };
}

function messageRead(message: string): ScriptedRead {
  return {
    result: { done: false, value: { kind: "send", payload: { message } } },
  };
}

const sessionState = createTestSessionState({ sessionId: "ses-parked-wait" });

type WaitInput = {
  -readonly [K in keyof Parameters<typeof nextTurnDelivery>[0]]: Parameters<
    typeof nextTurnDelivery
  >[0][K];
};

function waitInput(inbox: MockInbox): WaitInput {
  const cursor = createCursor(inbox);
  return {
    hasWorkingTasks: () => false,
    ignore: async () => {},
    inbox: inbox,
    cursor,
    queue: new SessionInputQueue([]),
  };
}

function createCursor(
  inbox: Pick<SessionInbox, "claimSessionHooks">,
  state = sessionState,
): SessionStateCursor {
  return new SessionStateCursor({
    history: [],
    inbox: inbox,
    sessionWritable: new WritableStream<Uint8Array>(),
    serializedContext: {},
    sessionState: state,
  });
}

function queueOf(...deliveries: DeliverHookPayload[]): SessionInputQueue {
  const queue = new SessionInputQueue([]);
  for (const delivery of deliveries) queue.enqueueDelivery(delivery);
  return queue;
}

describe("nextTurnDelivery", () => {
  const continuation: DeliverHookPayload = {
    idempotencyKey: "ses:continue:turn_0",
    kind: "deliver",
    payloads: [{ message: "Keep going." }],
    turnPolicy: "queue",
  };

  it("admits a hook's continuation once nothing else waits", async () => {
    vi.mocked(pendingContinuation).mockReturnValue(continuation);
    const input = batchingInputFor([]);

    await expect(nextTurnDelivery(input)).resolves.toMatchObject({
      delivery: { payloads: [{ message: "Keep going." }] },
      kind: "turn",
    });
  });

  it("returns end ahead of queued deliveries and continuations when a hook ended the session", async () => {
    vi.mocked(pendingContinuation).mockReturnValue(continuation);
    const input = batchingInputFor([{ kind: "deliver", payloads: [{ message: "Queued." }] }]);
    input.cursor.serializedContext["eve.reactions"] = { sessionEnd: { hook: "finish-job" } };

    await expect(nextTurnDelivery(input)).resolves.toEqual({ hook: "finish-job", kind: "end" });
  });

  it("returns end when ingestDelivery ends the session before starting the routed turn", async () => {
    const inbox = createMockInbox([messageRead("parent follow-up")]);
    vi.mocked(ingestDelivery).mockResolvedValueOnce({
      kind: "queue",
      delivery: { kind: "deliver", payloads: [{ message: "parent follow-up" }] },
      stateDelta: {
        serializedContext: {
          kind: "value",
          value: { "eve.reactions": { sessionEnd: { hook: "route-end" } } },
        },
      },
    });

    await expect(nextTurnDelivery(waitInput(inbox))).resolves.toEqual({
      hook: "route-end",
      kind: "end",
    });
  });

  it("holds a continuation behind input an awaited handover still holds back", async () => {
    vi.mocked(pendingContinuation).mockReturnValue(continuation);
    let settled = false;
    const reads = [messageRead("Alice asks for the appendix.")];
    const inbox = {
      ...createMockInbox(reads),
      get awaitingHandover() {
        return !settled;
      },
      hasPending: () => settled && reads.length > 0,
      async next() {
        return reads.shift()?.result.value;
      },
      async whenHandoverSettled() {
        settled = true;
      },
    };

    await expect(nextTurnDelivery({ ...batchingInputFor([]), inbox })).resolves.toMatchObject({
      delivery: { payloads: [{ message: "Alice asks for the appendix." }] },
      kind: "turn",
    });
  });

  it("retains an accepted cancel's identity when background tasks must stop", async () => {
    const inbox = createMockInbox([
      { result: { done: false, value: { kind: "cancel", deliveryId: "cancel-tasks" } } },
    ]);
    const input = waitInput(inbox);
    input.hasWorkingTasks = () => true;
    expect(await nextTurnDelivery(input)).toEqual({
      kind: "cancel-working-tasks",
      origin: { deliveryId: "cancel-tasks" },
    });
  });

  it("batches one principal's adjacent queued deliveries only when their full auth contexts match", async () => {
    const auth: SessionAuthContext = {
      attributes: { scopes: ["read"], team: "support" },
      authenticator: "slack",
      issuer: "workspace",
      principalId: "bob",
      principalType: "user",
      subject: "bob-subject",
    };
    const sameAuth = { ...auth, attributes: { scopes: ["read"], team: "support" } };
    const refreshed = { ...auth, attributes: { scopes: ["read", "write"], team: "support" } };
    const first = authenticatedDelivery("first", auth);
    const second = authenticatedDelivery("second", sameAuth);
    const third = authenticatedDelivery("third", refreshed);
    const input = batchingInputFor([first, second, third]);

    const next = await nextTurnDelivery(input);

    expect(next).toMatchObject({
      kind: "turn",
      delivery: {
        auth: sameAuth,
        payloads: [...first.payloads, ...second.payloads],
        deliveryMetadata: [
          first.deliveryMetadata![0],
          { ...second.deliveryMetadata![0], payloadIndex: 1 },
        ],
      },
    });
    expect(input.queue.pendingCount).toBe(1);
    const separate = await nextTurnDelivery(input);
    expect(separate).toMatchObject({
      kind: "turn",
      delivery: {
        auth: refreshed,
        payloads: third.payloads,
      },
    });
  });

  it("hands the next turn a queued follow-up together with its superseded-task note", async () => {
    const followUp: DeliverHookPayload = {
      kind: "deliver",
      payloads: [{ message: "Skip the deploy and say hello." }],
    };
    const input = batchingInputFor([]);
    const admitted = input.queue.enqueueDelivery(followUp)!;
    input.queue.replaceDelivery(admitted.sequence, followUp, "Subagent task deploy was stopped.");

    await expect(nextTurnDelivery(input)).resolves.toMatchObject({
      context: ["Subagent task deploy was stopped."],
      delivery: followUp,
      kind: "turn",
    });
  });

  it("reports a sole conversation delivery with its single admission", async () => {
    const delivery: DeliverHookPayload = {
      kind: "deliver",
      payloads: [{ message: "continue on the accepting deployment" }],
    };
    const input = batchingInputFor([delivery]);

    await expect(nextTurnDelivery(input)).resolves.toMatchObject({
      delivery,
      handoffEligible: false,
      kind: "turn",
    });
  });

  it("considers a sole pumped delivery an idle handoff candidate", async () => {
    const input = batchingInputFor([]);
    const inbox = createMockInbox([messageRead("next turn")]);

    await expect(nextTurnDelivery({ ...input, inbox })).resolves.toMatchObject({
      kind: "turn",
      handoffEligible: true,
      delivery: { payloads: [{ message: "next turn" }] },
    });
  });

  it("does not hand off the first delivery in a buffered burst", async () => {
    const input = batchingInputFor([]);
    const inbox = createMockInbox([messageRead("first"), messageRead("second")]);

    await expect(nextTurnDelivery({ ...input, inbox })).resolves.toMatchObject({
      kind: "turn",
      handoffEligible: false,
      delivery: { payloads: [{ message: "first" }] },
    });
  });

  it("keeps different principals in FIFO turns without regrouping later messages", async () => {
    const alice = slackAuth("alice");
    const bob = slackAuth("bob");
    const deliveries = [
      authenticatedDelivery("alice-1", alice),
      authenticatedDelivery("alice-2", alice),
      authenticatedDelivery("bob", bob),
      authenticatedDelivery("alice-3", alice),
    ];
    const input = batchingInputFor(deliveries);

    await expect(nextTurnDelivery(input)).resolves.toMatchObject({
      delivery: { payloads: [{ message: "alice-1" }, { message: "alice-2" }] },
      kind: "turn",
    });
    await expect(nextTurnDelivery(input)).resolves.toMatchObject({
      delivery: { payloads: [{ message: "bob" }] },
      kind: "turn",
    });
    await expect(nextTurnDelivery(input)).resolves.toMatchObject({
      delivery: { payloads: [{ message: "alice-3" }] },
      kind: "turn",
    });
    expect(input.queue.pendingCount).toBe(0);
  });

  it("batches one delegated call's queued messages and stops at another call", async () => {
    const auth = slackAuth("alice");
    const fromCall = (message: string, callId: string): DeliverHookPayload => ({
      ...authenticatedDelivery(message, auth),
      caller: {
        callId,
        replyTo: { kind: "hook", token: `${message}-reply` },
        subagentName: "keeper",
      },
    });
    const input = batchingInputFor([
      fromCall("first", "call-1"),
      fromCall("correction", "call-1"),
      fromCall("other", "call-2"),
    ]);

    await expect(nextTurnDelivery(input)).resolves.toMatchObject({
      delivery: {
        caller: { callId: "call-1", replyTo: { token: "correction-reply" } },
        payloads: [{ message: "first" }, { message: "correction" }],
      },
      kind: "turn",
    });
    await expect(nextTurnDelivery(input)).resolves.toMatchObject({
      delivery: { caller: { callId: "call-2" }, payloads: [{ message: "other" }] },
      kind: "turn",
    });
  });

  it.each([{ authenticator: "other" }, { issuer: "other" }, { principalType: "service" }])(
    "does not batch when the principal changes: %j",
    async (change) => {
      const auth = slackAuth("alice");
      const first = authenticatedDelivery("first", auth);
      const second = authenticatedDelivery("second", { ...auth, ...change });
      const input = batchingInputFor([first, second]);

      await expect(nextTurnDelivery(input)).resolves.toMatchObject({
        delivery: first,
        kind: "turn",
      });
      expect(input.queue.pendingCount).toBe(1);
    },
  );

  it.each([null, undefined])("does not batch deliveries with auth %j", async (auth) => {
    const first: DeliverHookPayload = { auth, kind: "deliver", payloads: [{ message: "first" }] };
    const second: DeliverHookPayload = { auth, kind: "deliver", payloads: [{ message: "second" }] };
    const input = batchingInputFor([first, second]);

    await expect(nextTurnDelivery(input)).resolves.toMatchObject({ delivery: first, kind: "turn" });
    expect(input.queue.pendingCount).toBe(1);
  });

  it("drops a sign-in callback that arrives between turns and waits for the next message", async () => {
    const inbox = createMockInbox([authorizationRead(), messageRead("next question")]);

    const next = await nextTurnDelivery({ ...batchingInputFor([]), inbox });

    expect(next).toMatchObject({
      delivery: { payloads: [{ message: "next question" }] },
      kind: "turn",
    });
  });

  it("reports session closure while parked", async () => {
    const inbox = createMockInbox([{ result: { done: true, value: undefined } }]);

    const next = await nextTurnDelivery(waitInput(inbox));

    expect(next).toMatchObject({ kind: "closed" });
  });

  it("carries retired proxy state through fully routed parked deliveries", async () => {
    const retiredState = { ...sessionState, hasProxyInputRequests: false };
    const inbox = createMockInbox([messageRead("child response"), messageRead("parent turn")]);
    vi.mocked(ingestDelivery)
      .mockResolvedValueOnce({
        kind: "consumed",
        stateDelta: { sessionState: { kind: "value", value: retiredState } },
      })
      .mockResolvedValueOnce({
        kind: "queue",
        delivery: { kind: "deliver", payloads: [{ message: "parent turn" }] },
        stateDelta: {},
      });

    const next = await nextTurnDelivery(waitInput(inbox));

    expect(vi.mocked(ingestDelivery).mock.calls[1]?.[0].sessionState).toBe(retiredState);
    expect(next).toMatchObject({
      delivery: { payloads: [{ message: "parent turn" }] },
      kind: "turn",
    });
  });

  it("returns transferred from beforeConsume before reading the arrived payload", async () => {
    const inbox = createMockInbox([messageRead("arrived")]);
    const nextSpy = vi.spyOn(inbox, "next");
    const beforeConsume = vi.fn(async () => "transferred" as const);

    await expect(nextTurnDelivery({ ...waitInput(inbox), beforeConsume })).resolves.toEqual({
      kind: "transferred",
    });
    expect(beforeConsume).toHaveBeenCalledOnce();
    expect(nextSpy).not.toHaveBeenCalled();
  });

  it("returns transferred immediately when whileWaiting transfers ownership", async () => {
    const inbox = createMockInbox([]);
    const whileWaiting = vi.fn(async () => "transferred" as const);

    await expect(nextTurnDelivery({ ...waitInput(inbox), whileWaiting })).resolves.toEqual({
      kind: "transferred",
    });
    expect(whileWaiting).toHaveBeenCalledOnce();
  });

  it("wakes on partial takeover via whenArrival, runs beforeConsume, and resumes waiting if inbox stays empty", async () => {
    const arrival = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<void>();
    const reads: { result: IteratorResult<SessionInboxPayload> }[] = [];
    let arrivalWaits = 0;
    const inbox = {
      ...createMockInbox([]),
      hasPending: () => reads.length > 0,
      async next() {
        const read = reads.shift();
        if (read === undefined) throw new Error("Mock inbox exhausted.");
        if (read.result.done) return undefined;
        return read.result.value;
      },
      whenArrival: () => {
        arrivalWaits += 1;
        return arrivalWaits === 1 ? arrival.promise : new Promise<void>(() => {});
      },
      whenPending: () => pending.promise,
    };
    vi.mocked(ingestDelivery).mockResolvedValueOnce({
      delivery: { kind: "deliver", payloads: [{ message: "after recovery" }] },
      kind: "queue",
      stateDelta: {},
    });
    const beforeConsume = vi.fn(async () => "continue" as const);
    const nextPromise = nextTurnDelivery({ ...waitInput(inbox), beforeConsume });

    arrival.resolve();
    await vi.waitFor(() => expect(beforeConsume).toHaveBeenCalledTimes(1));

    reads.push(messageRead("after recovery"));
    pending.resolve();
    await expect(nextPromise).resolves.toMatchObject({
      delivery: { payloads: [{ message: "after recovery" }] },
      kind: "turn",
    });
    expect(beforeConsume.mock.calls.length).toBeGreaterThanOrEqual(2);
  });
});

function slackAuth(principalId: string): SessionAuthContext {
  return {
    attributes: { scopes: ["read"], team: "support" },
    authenticator: "slack",
    issuer: "workspace",
    principalId,
    principalType: "user",
    subject: principalId,
  };
}

function authenticatedDelivery(message: string, auth: SessionAuthContext): DeliverHookPayload {
  return {
    auth,
    deliveryMetadata: [
      {
        channelKind: "slack",
        channelName: "slack",
        deliveryId: message,
        payloadIndex: 0,
      },
    ],
    kind: "deliver",
    payloads: [{ message }],
    turnPolicy: "queue",
  };
}

function batchingInputFor(bufferedDeliveries: DeliverHookPayload[]) {
  const input = waitInput(createMockInbox([]));
  vi.mocked(ingestDelivery).mockImplementation(async ({ delivery }) => ({
    kind: "queue",
    delivery: delivery,
    stateDelta: {},
  }));
  return { ...input, queue: queueOf(...bufferedDeliveries) };
}
