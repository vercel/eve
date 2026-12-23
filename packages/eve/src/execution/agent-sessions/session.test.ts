import { workflowRunHost } from "#hosts/workflow/tools/workflow-run-host.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { RuntimeActionResultHookPayload } from "#channel/types.js";
import type { SessionAuth } from "#context/keys.js";
import type { AgentSessionContext } from "#execution/agent-sessions/context.js";
import { createAgentSessions } from "#execution/agent-sessions/session.js";
import { createRunUsageTally } from "#execution/agent-sessions/usage.js";
import { WorkflowToolRunAsks, type WorkflowToolRunContext } from "#hosts/workflow/tools/ask.js";
import type {
  WorkflowToolRunMessage,
  WorkflowToolRunRef,
} from "#execution/tools/workflow/messages.js";

interface PendingDelivery {
  readonly input: {
    readonly auth: SessionAuth;
    readonly replyId?: string;
    readonly replyTo: string;
  };
  readonly admit: () => void;
}

const mocks = vi.hoisted(() => {
  const hooks = new Map<string, { push: (value: unknown) => void }>();
  let tokens = 0;
  return {
    hooks,
    admitted: [] as string[],
    admittedReplyIds: [] as Array<string | undefined>,
    pending: [] as PendingDelivery[],
    createRemoteReplyToken: vi.fn(async () => {
      const index = tokens++;
      if (index % 2 === 1) await new Promise((resolve) => setTimeout(resolve, 0));
      return `reply-${String(index)}`;
    }),
    createHook: (options?: { readonly token?: string }) => {
      const token = options?.token ?? `reply-${String(tokens++)}`;
      const queue: unknown[] = [];
      let wake: (() => void) | undefined;
      let disposed = false;
      hooks.set(token, {
        push: (value) => {
          queue.push(value);
          wake?.();
        },
      });
      return {
        token,
        dispose: () => {
          disposed = true;
          wake?.();
        },
        async *[Symbol.asyncIterator]() {
          while (!disposed) {
            const next = queue.shift();
            if (next !== undefined) {
              yield next;
              continue;
            }
            await new Promise<void>((resolve) => (wake = resolve));
          }
        },
      };
    },
    reset: () => {
      hooks.clear();
      tokens = 0;
    },
  };
});

vi.mock("@workflow/core", () => ({ createHook: mocks.createHook }));
vi.mock("#execution/agent-sessions/requests.js", () => ({
  forwardAgentSessionRequest: vi.fn(async () => {}),
}));
vi.mock("#hosts/workflow/agent-sessions/steps.js", () => ({
  createRemoteReplyTokenStep: mocks.createRemoteReplyToken,
  cancelAgentSessionTurnStep: vi.fn(async () => {}),
  endAgentSessionsStep: vi.fn(async () => {}),
  getAgentSessionStatusStep: vi.fn(async () => ({
    status: "running" as const,
    turnId: "turn-child-1",
    waitingOn: [],
    workingTasks: [],
  })),
  stopLateAgentSessionStep: vi.fn(async () => {}),
  openAgentSessionStep: vi.fn(
    async (input: { readonly replyId?: string; readonly replyTo: string }) => {
      mocks.admitted.push(input.replyTo);
      mocks.admittedReplyIds.push(input.replyId);
      return {
        address: { kind: "local", name: "reviewer", nodeId: "reviewer", sessionId: "child" },
        deliveryId: `delivery-${input.replyTo}`,
      };
    },
  ),
  sendAgentSessionMessageStep: vi.fn(
    (input: { readonly auth: SessionAuth; readonly replyId?: string; readonly replyTo: string }) =>
      new Promise((resolve) => {
        mocks.pending.push({
          input,
          admit: () => {
            mocks.admitted.push(input.replyTo);
            mocks.admittedReplyIds.push(input.replyId);
            resolve({ deliveryId: `delivery-${input.replyTo}`, sessionId: "child" });
          },
        });
      }),
  ),
}));

function auth(principalId: string, issuer?: string): SessionAuth {
  return {
    current: {
      attributes: {},
      authenticator: "test",
      ...(issuer !== undefined && { issuer }),
      principalId,
      principalType: "user",
    },
    initiator: null,
  };
}

let remoteAgents: readonly string[] | undefined = [];
let schedule: AgentSessionContext["schedule"];

function agentContext(callId: string): AgentSessionContext {
  return {
    agents: { reviewer: { description: "Review the plan." } },
    capabilities: { requestInput: true },
    bundle: { source: { kind: "bundled" } },
    dynamicSelections: {},
    ...(remoteAgents !== undefined && { remoteAgents }),
    schedule,
    sandbox: { sessionId: "session" },
    trace: { originAudience: "unknown" },
    parent: {
      callId,
      rootSessionId: "session",
      sessionId: "session",
      turn: { id: `turn-${callId}`, sequence: 1 },
    },
  };
}

function serveRun() {
  const sent: WorkflowToolRunMessage[] = [];
  let current = { auth: auth("alice"), callId: "call-1" };
  const run: WorkflowToolRunContext = {
    get agentContext() {
      return agentContext(current.callId);
    },
    asks: new WorkflowToolRunAsks("run"),
    host: workflowRunHost,
    get auth() {
      return current.auth;
    },
    control: "control",
    get from(): WorkflowToolRunRef {
      return {
        callId: current.callId,
        input: {},
        runId: "run",
        sequence: 1,
        stepIndex: 0,
        toolName: "review",
        turnId: `turn-${current.callId}`,
      };
    },
    owner: {
      send: async (message: WorkflowToolRunMessage) => {
        sent.push(message);
      },
      sent: 0,
    },
  };
  const usage = createRunUsageTally();
  return {
    sessions: createAgentSessions(run, usage),
    sent,
    usage,
    serve: (callId: string, principalId: string, issuer?: string) => {
      current = { auth: auth(principalId, issuer), callId };
    },
  };
}

function endChildTurn(output: string, options?: { readonly replyId?: string }): void {
  const latest = mocks.admitted.at(-1);
  if (latest === undefined) throw new Error("The child admitted no message.");
  const replyId =
    options !== undefined && "replyId" in options ? options.replyId : mocks.admittedReplyIds.at(-1);
  const payload: RuntimeActionResultHookPayload = {
    kind: "runtime-action-result",
    results: [
      {
        callId: "call-1",
        kind: "subagent-result",
        origin: "child",
        outcome: {
          kind: "parked",
          result: { kind: "succeeded", output },
          usageDelta: { cacheReadTokens: 0, cacheWriteTokens: 0, inputTokens: 1, outputTokens: 1 },
        },
        output,
        ...(replyId !== undefined && { replyId }),
        subagentName: "reviewer",
      },
    ],
  } as RuntimeActionResultHookPayload;
  mocks.hooks.get(latest)?.push(payload);
}

async function landNewestFirst(): Promise<void> {
  await vi.waitFor(() => expect(mocks.pending.length).toBeGreaterThan(0));
  while (mocks.pending.length > 0) {
    mocks.pending.pop()?.admit();
    for (let tick = 0; tick < 10; tick += 1) await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

beforeEach(() => {
  mocks.admitted.length = 0;
  mocks.admittedReplyIds.length = 0;
  mocks.pending.length = 0;
  mocks.createRemoteReplyToken.mockClear();
  mocks.reset();
  remoteAgents = [];
});

describe.each([
  { agent: "a local agent", remote: false },
  { agent: "a remote agent", remote: true },
])("messages to $agent", ({ remote }) => {
  beforeEach(() => {
    remoteAgents = remote ? ["reviewer"] : [];
  });

  it("settles every message a turn read when concurrent deliveries could land out of order", async () => {
    const { sessions } = serveRun();
    const reviewer = sessions.open("reviewer");
    const seed = await reviewer.send("seed");
    const sends = Promise.all([reviewer.send("left"), reviewer.send("right")]);
    await landNewestFirst();
    const [left, right] = await sends;

    endChildTurn("reviewed all three");
    const settled = await Promise.race([
      Promise.all([seed.result(), left.result(), right.result()]),
      new Promise<"unsettled">((resolve) => setTimeout(() => resolve("unsettled"), 500)),
    ]);
    expect(settled).not.toBe("unsettled");
    expect(settled).toMatchObject([
      { reply: "reviewed all three", status: "completed" },
      { reply: "reviewed all three", status: "completed" },
      { reply: "reviewed all three", status: "completed" },
    ]);
    expect(mocks.admitted).toEqual(["reply-0", "reply-1", "reply-2"]);
    expect(mocks.createRemoteReplyToken).toHaveBeenCalledTimes(remote ? 3 : 0);
  });

  it("sends a steering message on the running turn's call, and a new turn on its own", async () => {
    const { sessions, serve } = serveRun();
    const reviewer = sessions.open("reviewer");
    const seed = await reviewer.send("Alice opens the review.");
    serve("call-2", "alice");
    const correction = reviewer.send("Alice corrects the plan.");
    await landNewestFirst();
    await correction;
    endChildTurn("first turn");
    await seed.result();
    serve("call-3", "bob");
    const resumed = reviewer.send("Bob asks for a second look.");
    await landNewestFirst();
    await resumed;

    const { sendAgentSessionMessageStep } = await import("#hosts/workflow/agent-sessions/steps.js");
    expect(
      vi
        .mocked(sendAgentSessionMessageStep)
        .mock.calls.map(([input]) => [input.message, input.callId]),
    ).toEqual([
      ["Alice corrects the plan.", "call-1"],
      ["Bob asks for a second look.", "call-3"],
    ]);
  });

  it("keeps a different principal's queued message on its own call while a turn is pending", async () => {
    const { sessions, serve } = serveRun();
    const reviewer = sessions.open("reviewer");
    await reviewer.send("Alice opens the review.");
    serve("call-2", "alice", "https://other.issuer.example");
    const otherIssuer = reviewer.send("Alice from another issuer requests a separate turn.");
    serve("call-3", "bob");
    const bobs = reviewer.send("Bob requests a separate turn.");
    serve("call-4", "bob");
    const bobsFollowUp = reviewer.send("Bob adds a note to his queued turn.");
    await landNewestFirst();
    await Promise.all([otherIssuer, bobs, bobsFollowUp]);

    const { sendAgentSessionMessageStep } = await import("#hosts/workflow/agent-sessions/steps.js");
    expect(
      vi
        .mocked(sendAgentSessionMessageStep)
        .mock.calls.map(([input]) => [input.message, input.callId]),
    ).toEqual([
      ["Alice from another issuer requests a separate turn.", "call-2"],
      ["Bob requests a separate turn.", "call-3"],
      ["Bob adds a note to his queued turn.", "call-3"],
    ]);
  });

  it("sends a later call's message without the schedule that opened the session", async () => {
    schedule = { definition: "workflows", instance: "daily-summary" };
    const { sessions, serve } = serveRun();
    const reviewer = sessions.open("reviewer");
    await reviewer.send("The scheduled run opens the review.");
    schedule = undefined;
    serve("call-2", "bob");
    const bobs = reviewer.send("Bob continues the review.");
    await landNewestFirst();
    await bobs;

    const { sendAgentSessionMessageStep } = await import("#hosts/workflow/agent-sessions/steps.js");
    expect(
      vi.mocked(sendAgentSessionMessageStep).mock.calls.map(([input]) => input.context.schedule),
    ).toEqual([undefined]);
  });

  it("delivers and records each message for the call and auth it was sent with", async () => {
    const { sessions, sent, serve } = serveRun();
    const reviewer = sessions.open("reviewer");
    await reviewer.send("Alice opens the review.");
    const alices = reviewer.send("Alice adds a checklist.");
    serve("call-2", "bob");
    const bobs = reviewer.send("Bob adds a rollout note.");
    await landNewestFirst();
    await Promise.all([alices, bobs]);

    const { sendAgentSessionMessageStep } = await import("#hosts/workflow/agent-sessions/steps.js");
    expect(
      vi
        .mocked(sendAgentSessionMessageStep)
        .mock.calls.map(([input]) => [input.message, input.auth.current?.principalId]),
    ).toEqual([
      ["Alice adds a checklist.", "alice"],
      ["Bob adds a rollout note.", "bob"],
    ]);
    expect(
      sent.flatMap((message) =>
        message.kind === "agent-sent" ? [[message.deliveryId, message.from.callId]] : [],
      ),
    ).toEqual([
      ["delivery-reply-0", "call-1"],
      ["delivery-reply-1", "call-1"],
      ["delivery-reply-2", "call-2"],
    ]);
  });
});

it("keeps naming reply hooks by the step once a call found the agent remote", async () => {
  remoteAgents = ["reviewer"];
  const { sessions, serve } = serveRun();
  const reviewer = sessions.open("reviewer");
  await reviewer.send("Alice opens the review.");
  remoteAgents = [];
  serve("call-2", "bob");
  const bobs = reviewer.send("Bob adds a rollout note.");
  await landNewestFirst();
  await bobs;

  expect(mocks.createRemoteReplyToken).toHaveBeenCalledTimes(2);
});

it("names the reply hook by the step for a call that doesn't say which agents are remote", async () => {
  remoteAgents = undefined;
  const { sessions } = serveRun();

  await sessions.open("reviewer").send("Alice opens the review.");

  expect(mocks.createRemoteReplyToken).toHaveBeenCalledTimes(1);
});

it("fails only the message whose remote reply hook could not be named", async () => {
  remoteAgents = ["reviewer"];
  const { sessions } = serveRun();
  const reviewer = sessions.open("reviewer");
  const seed = await reviewer.send("seed");
  mocks.createRemoteReplyToken.mockRejectedValueOnce(new Error("The naming step failed."));
  const left = reviewer.send("left");
  const right = reviewer.send("right");

  await expect(left).rejects.toThrow("The naming step failed.");
  await landNewestFirst();
  const sent = await right;
  endChildTurn("reviewed both");
  await expect(Promise.all([seed.result(), sent.result()])).resolves.toMatchObject([
    { reply: "reviewed both", status: "completed" },
    { reply: "reviewed both", status: "completed" },
  ]);
});

it("leaves a message the child admitted after the turn ended pending for the next turn", async () => {
  const { sessions } = serveRun();
  const reviewer = sessions.open("reviewer");
  const seed = await reviewer.send("seed");
  endChildTurn("first turn");
  await expect(seed.result()).resolves.toMatchObject({ reply: "first turn" });

  const later = reviewer.send("later");
  await landNewestFirst();
  const pending = await later;
  let settled = false;
  void pending.result().then(() => (settled = true));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(settled).toBe(false);
  endChildTurn("second turn");
  await expect(pending.result()).resolves.toMatchObject({ reply: "second turn" });
});

it("reuses one reply hook across sequential turns to a local agent and disposes it on close", async () => {
  const { sessions } = serveRun();
  const reviewer = sessions.open("reviewer");

  const first = await reviewer.send("first");
  endChildTurn("first reply");
  await expect(first.result()).resolves.toMatchObject({ reply: "first reply" });

  const secondSend = reviewer.send("second");
  await landNewestFirst();
  const second = await secondSend;
  endChildTurn("second reply");
  await expect(second.result()).resolves.toMatchObject({ reply: "second reply" });

  expect(mocks.admitted).toEqual(["reply-0", "reply-0"]);
  await sessions.close();
});

it("allocates a fresh local reply hook after a forwarding failure kills the previous reader", async () => {
  const { forwardAgentSessionRequest } = await import("#execution/agent-sessions/requests.js");
  vi.mocked(forwardAgentSessionRequest).mockRejectedValueOnce(new Error("relay failed"));
  const { sessions } = serveRun();
  const reviewer = sessions.open("reviewer");

  const first = await reviewer.send("first");
  mocks.hooks.get("reply-0")?.push({
    callId: "call-1",
    childSessionId: "child",
    events: [],
    kind: "subagent-interaction",
    subagentName: "reviewer",
  });
  await expect(first.result()).rejects.toThrow("relay failed");

  const secondSend = reviewer.send("second");
  await landNewestFirst();
  const second = await secondSend;
  endChildTurn("second reply");
  await expect(second.result()).resolves.toMatchObject({ reply: "second reply" });

  expect(mocks.admitted).toEqual(["reply-0", "reply-1"]);
  await sessions.close();
});

it("retires the reusable local hook when a concurrent send settles it so a later send does not hang", async () => {
  const { sessions } = serveRun();
  const reviewer = sessions.open("reviewer");
  const first = await reviewer.send("first");
  const secondSend = reviewer.send("second");
  await landNewestFirst();
  const second = await secondSend;

  endChildTurn("combined reply");
  await expect(Promise.all([first.result(), second.result()])).resolves.toMatchObject([
    { reply: "combined reply", status: "completed" },
    { reply: "combined reply", status: "completed" },
  ]);

  const thirdSend = reviewer.send("third");
  await landNewestFirst();
  const third = await thirdSend;
  endChildTurn("third reply");
  await expect(third.result()).resolves.toMatchObject({
    reply: "third reply",
    status: "completed",
  });
  expect(mocks.admitted).toEqual(["reply-0", "reply-1", "reply-2"]);
  await sessions.close();
});

it("retires the reusable local hook when delivery fails so a subsequent send does not hang", async () => {
  const { sendAgentSessionMessageStep } = await import("#hosts/workflow/agent-sessions/steps.js");
  const { sessions } = serveRun();
  const reviewer = sessions.open("reviewer");

  const first = await reviewer.send("first");
  endChildTurn("first reply");
  await expect(first.result()).resolves.toMatchObject({ reply: "first reply" });

  vi.mocked(sendAgentSessionMessageStep).mockRejectedValueOnce(new Error("delivery blip"));
  await expect(reviewer.send("failed")).rejects.toThrow("delivery blip");

  const nextSend = reviewer.send("after blip");
  await landNewestFirst();
  const next = await nextSend;
  endChildTurn("recovered reply");
  await expect(next.result()).resolves.toMatchObject({ reply: "recovered reply" });
  expect(mocks.admitted).toEqual(["reply-0", "reply-1"]);
  await sessions.close();
});

it("ignores a duplicate reply from an earlier turn delivered to the reused local hook", async () => {
  const { sessions, usage } = serveRun();
  const reviewer = sessions.open("reviewer");

  const first = await reviewer.send("first");
  const firstReplyId = mocks.admittedReplyIds.at(-1);
  endChildTurn("first reply", { replyId: firstReplyId });
  await expect(first.result()).resolves.toMatchObject({ reply: "first reply" });

  endChildTurn("first reply", { replyId: firstReplyId });

  const secondSend = reviewer.send("second");
  await landNewestFirst();
  const second = await secondSend;
  endChildTurn("second reply");
  await expect(second.result()).resolves.toMatchObject({ reply: "second reply" });

  expect(mocks.admitted).toEqual(["reply-0", "reply-0"]);
  expect(usage.total()).toMatchObject({ inputTokens: 2, outputTokens: 2 });
  await sessions.close();
});

it("scopes each opened handle key to the agent name so speculative branches opening different agents do not collide", async () => {
  const { openAgentSessionStep } = await import("#hosts/workflow/agent-sessions/steps.js");
  vi.mocked(openAgentSessionStep).mockClear();

  const first = serveRun();
  const second = serveRun();
  await first.sessions.open("reviewer").send("review");
  await second.sessions.open("auditor").send("audit");
  await Promise.all([first.sessions.close(), second.sessions.close()]);

  const [reviewerOpen, auditorOpen] = vi
    .mocked(openAgentSessionStep)
    .mock.calls.map(([input]) => input.key);
  expect(reviewerOpen).toBe("run:0:reviewer");
  expect(auditorOpen).toBe("run:0:auditor");
});

it("exposes sessionId, status(), and cancel() on AgentSession before and after opening", async () => {
  const { cancelAgentSessionTurnStep, getAgentSessionStatusStep } =
    await import("#hosts/workflow/agent-sessions/steps.js");
  vi.mocked(cancelAgentSessionTurnStep).mockClear();
  vi.mocked(getAgentSessionStatusStep).mockClear();

  const { sessions } = serveRun();
  const reviewer = sessions.open("reviewer");

  expect(reviewer.sessionId).toBeUndefined();
  await expect(reviewer.status()).resolves.toEqual({ status: "idle" });
  await reviewer.cancel();
  expect(getAgentSessionStatusStep).not.toHaveBeenCalled();
  expect(cancelAgentSessionTurnStep).not.toHaveBeenCalled();

  await reviewer.send("Start remote work");
  expect(reviewer.sessionId).toBe("child");

  const status = await reviewer.status();
  expect(status).toEqual({
    status: "running",
    turnId: "turn-child-1",
    waitingOn: [],
    workingTasks: [],
  });
  expect(getAgentSessionStatusStep).toHaveBeenCalledWith(
    expect.objectContaining({
      address: expect.objectContaining({ sessionId: "child" }),
    }),
  );

  await reviewer.cancel({ turnId: "turn-child-1" });
  expect(cancelAgentSessionTurnStep).toHaveBeenCalledWith(
    expect.objectContaining({
      address: expect.objectContaining({ sessionId: "child" }),
      turnId: "turn-child-1",
    }),
  );
  await sessions.close();
});

it("keeps an idle-expiry listener alive after concurrent local sends so AgentSession.ended resolves on timeout", async () => {
  const { SESSION_EXPIRED_REPLY_ID } = await import("#execution/agent-sessions/reply-ids.js");
  const { sessions } = serveRun();
  const reviewer = sessions.open("reviewer");
  const first = await reviewer.send("first");
  const secondSend = reviewer.send("second");
  await landNewestFirst();
  const second = await secondSend;

  endChildTurn("combined reply");
  await expect(Promise.all([first.result(), second.result()])).resolves.toMatchObject([
    { reply: "combined reply", sessionEnded: false, status: "completed" },
    { reply: "combined reply", sessionEnded: false, status: "completed" },
  ]);

  let ended = false;
  void reviewer.ended.then(() => {
    ended = true;
  });
  await Promise.resolve();
  expect(ended).toBe(false);

  mocks.hooks.get("reply-1")?.push({
    kind: "runtime-action-result",
    results: [
      {
        callId: "call-1",
        kind: "subagent-result",
        origin: "child",
        outcome: {
          kind: "terminal",
          result: { kind: "succeeded", output: "" },
          usageDelta: { cacheReadTokens: 0, cacheWriteTokens: 0, inputTokens: 0, outputTokens: 0 },
        },
        output: "",
        replyId: SESSION_EXPIRED_REPLY_ID,
        subagentName: "reviewer",
      },
    ],
  } satisfies RuntimeActionResultHookPayload);

  await expect(reviewer.ended).resolves.toBeUndefined();
  await sessions.close();
});

it("resolves AgentSession.ended when a parked remote child later expires", async () => {
  const { SESSION_EXPIRED_REPLY_ID } = await import("#execution/agent-sessions/reply-ids.js");
  remoteAgents = ["reviewer"];
  const { sessions } = serveRun();
  const reviewer = sessions.open("reviewer");

  const first = await reviewer.send("first remote");
  endChildTurn("remote parked reply");
  await expect(first.result()).resolves.toMatchObject({
    reply: "remote parked reply",
    sessionEnded: false,
    status: "completed",
  });

  let ended = false;
  void reviewer.ended.then(() => {
    ended = true;
  });
  await Promise.resolve();
  expect(ended).toBe(false);

  const remoteToken = mocks.admitted.at(-1)!;
  mocks.hooks.get(remoteToken)?.push({
    kind: "runtime-action-result",
    results: [
      {
        callId: "call-1",
        kind: "subagent-result",
        origin: "child",
        outcome: {
          kind: "terminal",
          result: { kind: "succeeded", output: "" },
          usageDelta: { cacheReadTokens: 0, cacheWriteTokens: 0, inputTokens: 0, outputTokens: 0 },
        },
        output: "",
        replyId: SESSION_EXPIRED_REPLY_ID,
        subagentName: "reviewer",
      },
    ],
  } satisfies RuntimeActionResultHookPayload);

  await expect(reviewer.ended).resolves.toBeUndefined();
  await sessions.close();
});

it("does not let a retired local hook pump fail a newer send when disposal finishes asynchronously", async () => {
  let nextToken = 0;
  const hooks = new Map<string, { push: (value: unknown) => void; finishDispose: () => void }>();
  const customHost: typeof workflowRunHost = {
    ...workflowRunHost,
    createHook: <T>(token?: string) => {
      const id = token ?? `async-reply-${String(nextToken++)}`;
      const queue: unknown[] = [];
      let wake: (() => void) | undefined;
      let disposed = false;
      const disposeGate = Promise.withResolvers<void>();
      hooks.set(id, {
        finishDispose: () => {
          disposed = true;
          wake?.();
          disposeGate.resolve();
        },
        push: (value) => {
          queue.push(value);
          wake?.();
        },
      });
      return {
        claim: async () => true,
        dispose: async () => {
          await disposeGate.promise;
        },
        token: id,
        async *[Symbol.asyncIterator]() {
          while (!disposed) {
            const next = queue.shift();
            if (next !== undefined) {
              yield next as T;
              continue;
            }
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
          }
        },
      };
    },
  };
  const usage = createRunUsageTally();
  const run: WorkflowToolRunContext = {
    agentContext: agentContext("call-1"),
    asks: new WorkflowToolRunAsks("run"),
    auth: auth("alice"),
    control: "control",
    from: {
      callId: "call-1",
      input: {},
      runId: "run",
      sequence: 1,
      stepIndex: 0,
      toolName: "reviewer",
      turnId: "turn-call-1",
    },
    host: customHost,
    owner: { send: async () => {}, sent: 0 },
  };
  const sessions = createAgentSessions(run, usage);

  const reviewer = sessions.open("reviewer");
  const first = await reviewer.send("first");
  const secondSend = reviewer.send("second");
  await landNewestFirst();
  const second = await secondSend;

  hooks.get("async-reply-1")?.push({
    kind: "runtime-action-result",
    results: [
      {
        callId: "call-1",
        kind: "subagent-result",
        origin: "child",
        outcome: {
          kind: "parked",
          result: { kind: "succeeded", output: "combined" },
          usageDelta: { cacheReadTokens: 0, cacheWriteTokens: 0, inputTokens: 1, outputTokens: 1 },
        },
        output: "combined",
        subagentName: "reviewer",
      },
    ],
  } satisfies RuntimeActionResultHookPayload);
  await expect(Promise.all([first.result(), second.result()])).resolves.toMatchObject([
    { reply: "combined", status: "completed" },
    { reply: "combined", status: "completed" },
  ]);

  const thirdSend = reviewer.send("third");
  await landNewestFirst();
  const third = await thirdSend;

  hooks.get("async-reply-0")?.finishDispose();
  await Promise.resolve();
  await Promise.resolve();

  hooks.get("async-reply-2")?.push({
    kind: "runtime-action-result",
    results: [
      {
        callId: "call-1",
        kind: "subagent-result",
        origin: "child",
        outcome: {
          kind: "parked",
          result: { kind: "succeeded", output: "third ok" },
          usageDelta: { cacheReadTokens: 0, cacheWriteTokens: 0, inputTokens: 1, outputTokens: 1 },
        },
        output: "third ok",
        replyId: mocks.admittedReplyIds.at(-1),
        subagentName: "reviewer",
      },
    ],
  } satisfies RuntimeActionResultHookPayload);

  await expect(third.result()).resolves.toMatchObject({
    reply: "third ok",
    status: "completed",
  });
  for (const h of hooks.values()) h.finishDispose();
  await sessions.close();
});
