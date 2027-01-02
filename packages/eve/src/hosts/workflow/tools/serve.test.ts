import { workflowRunHost } from "#hosts/workflow/tools/workflow-run-host.js";
import { expect, it, vi } from "vitest";

import type { SessionAuth, SessionContext, SessionTurn } from "#context/session-context.js";
import type { AgentSessionContext } from "#execution/agent-sessions/context.js";
import { findWorkflowToolRunContext } from "#hosts/workflow/tools/ask.js";
import type { WorkflowBodyInput } from "#hosts/workflow/tools/body.js";
import { WORKFLOW_CANCELLATION_CLEANUP_MS } from "#execution/tools/workflow/cancellation-policy.js";
import type {
  WorkflowBodyCommand,
  WorkflowToolRunAnswer,
  WorkflowToolRunMessage,
  WorkflowToolRunRef,
} from "#execution/tools/workflow/messages.js";
import { startServeBody } from "#hosts/workflow/tools/serve.js";
import { workflowToolRunWorkflow } from "#hosts/workflow/tools/workflow.js";
import type { JsonValue } from "#shared/json.js";
import type { ToolAnswer } from "#tools/definition.js";
import type {
  WorkflowServeCall,
  WorkflowServeContext,
  WorkflowServeReceive,
} from "#tools/workflow-definition.js";

const mocks = vi.hoisted(() => ({
  commands: [] as WorkflowBodyCommand[],
  deliver: vi.fn<(inbox: string, message: WorkflowToolRunMessage) => Promise<void>>(),
  openAgent:
    vi.fn<
      (input: { readonly context: AgentSessionContext; readonly name: string }) => Promise<unknown>
    >(),
  sendAgent:
    vi.fn<
      (input: {
        readonly context: AgentSessionContext;
      }) => Promise<{ sessionId: string; deliveryId: string }>
    >(),
  serve: vi.fn(),
  sleep: vi.fn<(ms: number) => Promise<void>>(),
  wakeCommands: () => {},
}));
vi.mock("#hosts/workflow/runtime/workflow-registry.js", () => ({
  readRegisteredWorkflow: () => mocks.serve,
}));
vi.mock("#hosts/workflow/tools/resume-hook-step.js", () => ({
  resumeHookStep: mocks.deliver,
}));
vi.mock("#hosts/workflow/agent-sessions/steps.js", () => ({
  cancelAgentSessionTurnStep: async () => {},
  endAgentSessionsStep: async () => {},
  stopLateAgentSessionStep: async () => {},
  openAgentSessionStep: mocks.openAgent,
  sendAgentSessionMessageStep: mocks.sendAgent,
}));
vi.mock("@workflow/core", () => ({
  createHook: (options?: { readonly token?: string }) =>
    options?.token === "control"
      ? Object.assign(
          (async function* () {
            while (true) {
              const command = mocks.commands.shift();
              if (command !== undefined) yield command;
              else await new Promise<void>((resolve) => (mocks.wakeCommands = resolve));
            }
          })(),
          { getConflict: async () => null },
        )
      : {
          [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }),
          token: "agent-turn",
        },
  getWorkflowMetadata: () => ({ workflowRunId: "run-1" }),
  sleep: mocks.sleep,
}));

function alice(role: string): SessionAuth {
  return {
    current: {
      attributes: { role },
      authenticator: "test",
      principalId: "alice",
      principalType: "user",
    },
    initiator: null,
  };
}

const reviewer = { description: "Review the plan." };
const releaseCaptain = { description: "Coordinate the release." };

function agentContext(
  callId: string,
  turn: SessionTurn,
  agents: AgentSessionContext["agents"],
): AgentSessionContext {
  return {
    agents,
    capabilities: { requestInput: true },
    parent: { callId, rootSessionId: "session", sessionId: "session", turn },
    remoteAgents: [] as readonly string[],
  } as AgentSessionContext;
}

const input: WorkflowBodyInput = {
  agentContext: agentContext("call-1", { id: "turn", sequence: 1 }, { reviewer }),
  host: workflowRunHost,
  callId: "call-1",
  entry: { entryPoint: "serve", taskId: "plan-7k2m9q" },
  input: { request: "Draft the plan." },
  hookToken: "control",
  owner: { send: (message) => mocks.deliver("inbox", message), sent: 0 },
  runId: "run",
  session: {
    auth: alice("editor"),
    id: "session",
    turn: { id: "turn", sequence: 1 },
  },
  stepIndex: 0,
  toolName: "plan",
  workflowId: "workflow//test//plan",
};

function call(callId: string, request: string): WorkflowBodyCommand {
  const turn = { id: `turn-${callId}`, sequence: 2 };
  return {
    call: {
      agentContext: agentContext(callId, turn, { "release-captain": releaseCaptain, reviewer }),
      auth: alice("reviewer"),
      callId,
      input: { request },
      sequence: turn.sequence,
      stepIndex: 0,
      turnId: turn.id,
    },
    kind: "call",
  };
}

function aborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => signal.addEventListener("abort", () => resolve()));
}

function sent<K extends WorkflowToolRunMessage["kind"]>(kind: K) {
  return mocks.deliver.mock.calls.flatMap(([, message]) =>
    message.kind === kind ? [message as Extract<WorkflowToolRunMessage, { readonly kind: K }>] : [],
  );
}

it("serves every call to its task, one stretch of work at a time, until the session ends", async () => {
  const received: WorkflowServeCall<JsonValue>[] = [];
  const pendings: Promise<WorkflowServeCall<JsonValue>>[] = [];
  let servingSecond:
    | {
        agents: WorkflowServeContext["agents"];
        ref: WorkflowToolRunRef | undefined;
        session: SessionContext["session"];
      }
    | undefined;
  mocks.serve.mockImplementation(
    async (receive: WorkflowServeReceive<JsonValue>, ctx: WorkflowServeContext<JsonValue>) => {
      received.push(await receive());
      const review = ctx.agent("reviewer");
      await review.send("Review the draft.");
      const pending = receive();
      pendings.push(pending, receive());
      received.push(await pending);
      servingSecond = {
        agents: ctx.agents,
        ref: findWorkflowToolRunContext(ctx)?.from,
        session: ctx.session,
      };
      await review.send("Check the rollback step.");
      await ctx.agent("release-captain").send("Schedule the rollback drill.");
      ctx.reply("revised plan");
      const third = await receive();
      received.push(third);
      await aborted(third.abortSignal);
      received.push(await receive());
      return await receive();
    },
  );
  mocks.openAgent.mockImplementation(async ({ name }) => ({
    address: { kind: "local", name, nodeId: name, sessionId: `${name}-session` },
    deliveryId: `${name}-opening`,
  }));
  mocks.sendAgent.mockResolvedValue({
    deliveryId: "reviewer-follow-up",
    sessionId: "reviewer-replacement",
  });
  const started = startServeBody(input);

  await vi.waitFor(() => expect(pendings).toHaveLength(2));
  started.control.apply(call("call-2", "Add a rollback step."));
  await vi.waitFor(() =>
    expect(mocks.deliver.mock.calls.some(([, message]) => message.kind === "reply")).toBe(true),
  );
  started.control.apply(call("call-3", "Move it to Friday."));
  await vi.waitFor(() => expect(received).toHaveLength(3));
  started.control.apply({ kind: "cancel", reason: "The task was cancelled." });
  started.control.apply(call("call-4", "Keep it on Thursday."));
  await vi.waitFor(() => expect(received).toHaveLength(4));
  started.control.apply({ kind: "end", reason: "The session ended." });

  await expect(started.outcome).resolves.toEqual({
    reason: "The session ended.",
    status: "cancelled",
  });
  expect(pendings[0]).toBe(pendings[1]);
  expect(received.map(({ callId, input }) => ({ callId, input }))).toEqual([
    { callId: "call-1", input: { request: "Draft the plan." } },
    { callId: "call-2", input: { request: "Add a rollback step." } },
    { callId: "call-3", input: { request: "Move it to Friday." } },
    { callId: "call-4", input: { request: "Keep it on Thursday." } },
  ]);
  const replies = mocks.deliver.mock.calls.flatMap(([inbox, message]) =>
    message.kind === "reply"
      ? [
          {
            callIds: message.callIds,
            inbox,
            output: message.output,
            turnId: message.from.turnId,
          },
        ]
      : [],
  );
  expect(replies).toEqual([
    {
      callIds: ["call-1", "call-2"],
      inbox: "inbox",
      output: "revised plan",
      turnId: "turn-call-2",
    },
  ]);
  expect(
    mocks.deliver.mock.calls.flatMap(([, message]) =>
      message.kind === "agent-sent"
        ? [
            {
              callId: message.from.callId,
              deliveryId: message.deliveryId,
              sessionId: message.sessionId,
            },
          ]
        : [],
    ),
  ).toEqual([
    { callId: "call-1", deliveryId: "reviewer-opening", sessionId: "reviewer-session" },
    { callId: "call-2", deliveryId: "reviewer-follow-up", sessionId: "reviewer-replacement" },
    {
      callId: "call-2",
      deliveryId: "release-captain-opening",
      sessionId: "release-captain-session",
    },
  ]);
  expect(sent("agent-started").map(({ session }) => session.sessionId)).toEqual([
    "reviewer-session",
    "reviewer-replacement",
    "release-captain-session",
  ]);
  expect(sent("agent-started").map(({ from }) => from.callId)).toEqual([
    "call-1",
    "call-1",
    "call-2",
  ]);
  expect(servingSecond).toMatchObject({
    agents: { "release-captain": releaseCaptain, reviewer },
    ref: { callId: "call-2", taskId: "plan-7k2m9q", turnId: "turn-call-2" },
    session: { auth: alice("reviewer"), turn: { id: "turn-call-2", sequence: 2 } },
  });
  const firstCall = { callId: "call-1", turn: { id: "turn", sequence: 1 } };
  expect(mocks.openAgent.mock.calls.map(([opened]) => opened)).toMatchObject([
    { auth: alice("editor"), context: { parent: firstCall }, name: "reviewer" },
    {
      auth: alice("reviewer"),
      context: { parent: { callId: "call-2", turn: { id: "turn-call-2", sequence: 2 } } },
      name: "release-captain",
    },
  ]);
  expect(mocks.sendAgent.mock.calls.map(([sent]) => sent)).toMatchObject([
    {
      address: { sessionId: "reviewer-session" },
      auth: alice("reviewer"),
      context: { parent: firstCall },
      message: "Check the rollback step.",
    },
  ]);
  const [first, second, third, fourth] = received.map((served) => served.abortSignal);
  expect(second).toBe(first);
  expect(third).not.toBe(first);
  expect(third?.aborted).toBe(true);
  expect(fourth).not.toBe(third);
  expect(first?.aborted).toBe(false);
  expect(fourth?.aborted).toBe(true);
});

it("announces a replacement child once, before linking concurrent sends to it, in send order", async () => {
  const announced = Promise.withResolvers<void>();
  mocks.deliver.mockClear();
  mocks.deliver.mockImplementation(async (_inbox, message) => {
    if (message.kind === "agent-started" && message.session.sessionId === "replacement")
      await announced.promise;
  });
  mocks.sendAgent.mockClear();
  const accept = Promise.withResolvers<void>();
  let delivery = 0;
  mocks.openAgent.mockResolvedValue({
    address: { kind: "local", name: "reviewer", nodeId: "reviewer", sessionId: "original" },
    deliveryId: "opening",
  });
  mocks.sendAgent.mockImplementation(async () => {
    const deliveryId = `followup-${delivery++}`;
    await accept.promise;
    return { deliveryId, sessionId: "replacement" };
  });
  mocks.serve.mockImplementation(
    async (receive: WorkflowServeReceive<JsonValue>, ctx: WorkflowServeContext<JsonValue>) => {
      await receive();
      const agent = ctx.agent("reviewer");
      await agent.send("Alice opens the review.");
      await Promise.all([
        agent.send("Alice adds a checklist."),
        agent.send("Bob adds a rollout note."),
      ]);
      await agent.send("Alice confirms the inputs.");
      ctx.reply("Review inputs accepted.");
      return await receive();
    },
  );
  const started = startServeBody(input);
  await vi.waitFor(() => expect(mocks.sendAgent).toHaveBeenCalledTimes(1));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(mocks.sendAgent).toHaveBeenCalledTimes(1);
  accept.resolve();
  await vi.waitFor(() => expect(sent("agent-started")).toHaveLength(2));
  expect(sent("agent-sent")).toHaveLength(1);
  expect(mocks.sendAgent).toHaveBeenCalledTimes(1);
  announced.resolve();
  await vi.waitFor(() => expect(sent("reply")).toHaveLength(1));
  started.control.apply({ kind: "end", reason: "The session ended." });
  await started.outcome;

  const relationships = mocks.deliver.mock.calls.flatMap(([, message]) =>
    message.kind === "agent-started"
      ? [`opened:${message.session.sessionId}`]
      : message.kind === "agent-sent"
        ? [`sent:${message.sessionId}:${message.deliveryId}`]
        : [],
  );
  expect(relationships).toEqual([
    "opened:original",
    "sent:original:opening",
    "opened:replacement",
    "sent:replacement:followup-0",
    "sent:replacement:followup-1",
    "sent:replacement:followup-2",
  ]);
  expect(mocks.sendAgent.mock.calls.map(([sentInput]) => sentInput)).toMatchObject([
    { address: { sessionId: "original" }, message: "Alice adds a checklist." },
    { address: { sessionId: "replacement" }, message: "Bob adds a rollout note." },
    { address: { sessionId: "replacement" }, message: "Alice confirms the inputs." },
  ]);
});

it("withdraws a question once its call has a reply, without aborting the stretch", async () => {
  mocks.deliver.mockClear();
  mocks.deliver.mockResolvedValue(undefined);
  const replyNow = Promise.withResolvers<void>();
  let stretch: AbortSignal | undefined;
  let answer: PromiseLike<ToolAnswer> | undefined;
  mocks.serve.mockImplementation(
    async (receive: WorkflowServeReceive<JsonValue>, ctx: WorkflowServeContext<JsonValue>) => {
      stretch = (await receive()).abortSignal;
      answer = ctx.ask({ prompt: "Should the plan include a rollback drill?" });
      await replyNow.promise;
      ctx.reply("plan without a rollback drill");
      await answer;
      return await receive();
    },
  );
  const started = startServeBody(input);

  await vi.waitFor(() => expect(sent("request")).toHaveLength(1));
  const requestId = sent("request")[0]?.replyTo ?? "";
  started.control.apply(call("call-2", "Add a rollback step."));
  replyNow.resolve();
  await vi.waitFor(() => expect(sent("withdraw")).toHaveLength(1));

  expect(sent("withdraw")).toMatchObject([{ from: { callId: "call-1" }, replyTo: requestId }]);
  expect(stretch?.aborted).toBe(false);
  started.control.apply({ kind: "cancel", reason: "The task was cancelled." });
  expect(stretch?.aborted).toBe(true);
  started.asks.settle({ kind: "withdrawn", requestId });
  await expect(answer).resolves.toEqual({ status: "cancelled" });
  expect(sent("withdraw")).toHaveLength(1);
  started.control.apply({ kind: "end", reason: "The session ended." });
  await started.outcome;
});

it("holds the outcome of a body that returns right after replying until its withdrawals reach the run", async () => {
  mocks.deliver.mockClear();
  const withdrawalLands = Promise.withResolvers<void>();
  mocks.deliver.mockImplementation(async (_inbox, message) => {
    if (message.kind === "withdraw") await withdrawalLands.promise;
  });
  mocks.serve.mockImplementation(
    async (receive: WorkflowServeReceive<JsonValue>, ctx: WorkflowServeContext<JsonValue>) => {
      await receive();
      void ctx.ask({ prompt: "Should the plan include a rollback drill?" });
      ctx.reply("plan without a rollback drill");
      return null;
    },
  );
  const started = startServeBody(input);
  let finished = false;
  void started.outcome.then(() => (finished = true));

  await vi.waitFor(() => expect(sent("withdraw")).toHaveLength(1));
  expect(finished).toBe(false);
  withdrawalLands.resolve();
  await expect(started.outcome).resolves.toEqual({ output: null, status: "completed" });
});

it("replies and settles with a selected ctx.ask() answer as JSON, without its undefined text (#3836)", async () => {
  mocks.deliver.mockReset();
  const answer: WorkflowToolRunAnswer = { optionId: "yes", status: "answered", text: undefined };
  mocks.serve.mockImplementation(
    async (
      receive: WorkflowServeReceive<JsonValue>,
      ctx: WorkflowServeContext<WorkflowToolRunAnswer>,
    ) => {
      await receive();
      ctx.reply(answer);
      return answer;
    },
  );
  const started = startServeBody(input);

  const outcome = await started.outcome;
  expect(outcome).toEqual({ output: { optionId: "yes", status: "answered" }, status: "completed" });
  const output = outcome.status === "completed" ? outcome.output : null;
  expect(Object.hasOwn(output as object, "text")).toBe(false);
  const [reply] = sent("reply");
  expect(Object.hasOwn(reply?.output as object, "text")).toBe(false);
});

it.each([
  {
    body: "ignores the cancel",
    outcome: {
      reason:
        "The task was cancelled and its serve body didn't return to receive() within 30 seconds.",
      status: "cancelled",
    },
    serve: async (receive: WorkflowServeReceive<JsonValue>) => {
      await receive();
      return await new Promise<JsonValue>(() => {});
    },
  },
  {
    body: "returns to receive()",
    outcome: { output: { request: "Keep it on Thursday." }, status: "completed" },
    serve: async (receive: WorkflowServeReceive<JsonValue>) => {
      await aborted((await receive()).abortSignal);
      return (await receive()).input;
    },
  },
])("bounds a cancelled stretch whose body $body", async ({ outcome, serve }) => {
  const deadline = Promise.withResolvers<void>();
  mocks.sleep.mockReturnValue(deadline.promise);
  mocks.serve.mockImplementation(serve);
  const run = workflowToolRunWorkflow({ ...input, owner: { inbox: "session" } });
  const send = (command: WorkflowBodyCommand): void => {
    mocks.commands.push(command);
    mocks.wakeCommands();
  };

  send({ kind: "cancel", reason: "The task was cancelled." });
  await vi.waitFor(() =>
    expect(mocks.sleep).toHaveBeenCalledWith(WORKFLOW_CANCELLATION_CLEANUP_MS),
  );
  deadline.resolve();
  send(call("call-2", "Keep it on Thursday."));
  await run;

  expect(mocks.deliver).toHaveBeenLastCalledWith(
    "session",
    expect.objectContaining({ kind: "outcome", result: outcome }),
    expect.anything(),
  );
});

it("uses real AbortSignals for user-authored serve workflows even after reply clears the stretch", async () => {
  const seen: { during?: AbortSignal; afterReply?: AbortSignal } = {};
  mocks.serve.mockImplementation(
    async (
      receive: WorkflowServeReceive<JsonValue>,
      ctx: WorkflowServeContext<JsonValue> & { readonly abortSignal: AbortSignal },
    ) => {
      const first = await receive();
      seen.during = first.abortSignal;
      ctx.reply({ ok: true });
      seen.afterReply = ctx.abortSignal;
      return { done: true };
    },
  );
  const started = startServeBody(input);
  await started.outcome;

  expect(started.control.runSignal).toBeInstanceOf(AbortSignal);
  expect(seen.during).toBeInstanceOf(AbortSignal);
  expect(seen.afterReply).toBeInstanceOf(AbortSignal);
  expect(seen.afterReply).toBe(started.control.runSignal);
});

it.each(["workflow//eve//agentToolServeWorkflow", "workflow//eve//agentModelsServeWorkflow"])(
  "uses an in-workflow abort signal without AbortController hooks for %s",
  async (workflowId) => {
    const abortControllerSpy = vi.spyOn(globalThis, "AbortController");
    const seen: { during?: AbortSignal; afterReply?: AbortSignal } = {};
    mocks.serve.mockImplementation(
      async (
        receive: WorkflowServeReceive<JsonValue>,
        ctx: WorkflowServeContext<JsonValue> & { readonly abortSignal: AbortSignal },
      ) => {
        const first = await receive();
        seen.during = first.abortSignal;
        ctx.reply({ ok: true });
        seen.afterReply = ctx.abortSignal;
        return { done: true };
      },
    );
    try {
      const started = startServeBody({ ...input, workflowId });
      await started.outcome;

      expect(abortControllerSpy).not.toHaveBeenCalled();
      expect(seen.during).not.toBeInstanceOf(AbortSignal);
      expect(seen.afterReply).toBe(started.control.runSignal);
    } finally {
      abortControllerSpy.mockRestore();
    }
  },
);

it("taints steeredBy on waiting serve calls when another user answers ctx.ask()", async () => {
  const alice = {
    attributes: {},
    authenticator: "slack",
    issuer: "T1",
    principalId: "U_ALICE",
    principalType: "user",
  };
  const bob = {
    attributes: {},
    authenticator: "slack",
    issuer: "T1",
    principalId: "U_BOB",
    principalType: "user",
  };
  let observedSteeredBy: readonly string[] | undefined;
  let observedCurrent: string | null | undefined;
  mocks.serve.mockImplementation(
    async (receive: WorkflowServeReceive<JsonValue>, ctx: WorkflowServeContext<JsonValue>) => {
      await receive();
      await ctx.ask({ display: "text", prompt: "Which branch?" });
      observedCurrent = ctx.session.auth.current?.principalId ?? null;
      observedSteeredBy = (ctx.session.auth.steeredBy ?? []).map((person) => person.principalId);
      ctx.reply({ ok: true });
      return { done: true };
    },
  );
  const started = startServeBody({
    ...input,
    agentContext: {
      ...input.agentContext,
      capabilities: { ...input.agentContext.capabilities, requestInput: true },
    },
    session: {
      ...input.session,
      auth: { current: alice, initiator: alice },
    },
  });

  await vi.waitFor(() =>
    expect(
      mocks.deliver.mock.calls.some(
        ([, message]) => message.kind === "request" && message.request.kind === "ask",
      ),
    ).toBe(true),
  );
  const askMessage = mocks.deliver.mock.calls.find(
    ([, message]) => message.kind === "request" && message.request.kind === "ask",
  )?.[1];
  expect(askMessage?.kind).toBe("request");
  const requestId = askMessage?.kind === "request" ? askMessage.replyTo : "";
  started.taintSteeredBy(bob);
  started.asks.settle({
    kind: "answer",
    requestId,
    responderAuth: bob,
    response: { status: "answered", text: "main" },
  });

  await expect(started.outcome).resolves.toEqual({ output: { done: true }, status: "completed" });
  expect(observedCurrent).toBe("U_ALICE");
  expect(observedSteeredBy).toEqual(["U_BOB"]);
});

it("attaches in-process step capabilities to a serve body and lets go of each call's sandbox on receive and at the end", async () => {
  const shimKey = Symbol.for("eve.in-process-workflow-shim");
  const globals = globalThis as Record<PropertyKey, unknown>;
  const previous = globals[shimKey];
  const events: string[] = [];
  let attachedTo: unknown;
  globals[shimKey] = {
    attachStepCapabilities: (ctx: unknown) => {
      attachedTo = ctx;
      return {
        release: async () => {
          events.push("release");
        },
      };
    },
    hasHost: () => true,
  };
  try {
    mocks.serve.mockImplementation(
      async (receive: WorkflowServeReceive<JsonValue>, ctx: WorkflowServeContext<JsonValue>) => {
        expect(ctx).toBe(attachedTo);
        events.push(`received ${(await receive()).callId}`);
        ctx.reply("first");
        events.push(`received ${(await receive()).callId}`);
        ctx.reply("second");
        return null;
      },
    );
    const started = startServeBody(input);
    await vi.waitFor(() => expect(events).toContain("received call-1"));
    started.control.apply(call("call-2", "Add a rollback step."));
    await expect(started.outcome).resolves.toEqual({ output: null, status: "completed" });
    expect(events).toEqual(["release", "received call-1", "release", "received call-2", "release"]);
  } finally {
    globals[shimKey] = previous;
  }
});

it("releases in-process step capabilities when closed before the serve body exits", async () => {
  const shimKey = Symbol.for("eve.in-process-workflow-shim");
  const globals = globalThis as Record<PropertyKey, unknown>;
  const previous = globals[shimKey];
  const releaseCalls: Array<{ readonly force?: boolean } | undefined> = [];
  let unblockBody!: () => void;
  const blocked = new Promise<void>((resolve) => {
    unblockBody = resolve;
  });
  let receivedFirst = false;
  globals[shimKey] = {
    attachStepCapabilities: () => ({
      release: async (options?: { readonly force?: boolean }) => {
        releaseCalls.push(options);
      },
    }),
    hasHost: () => true,
  };
  try {
    mocks.serve.mockImplementation(async (receive: WorkflowServeReceive<JsonValue>) => {
      await receive();
      receivedFirst = true;
      await blocked;
      return null;
    });
    const started = startServeBody(input);
    await vi.waitFor(() => expect(receivedFirst).toBe(true));
    expect(releaseCalls).toEqual([undefined]);
    await started.close();
    expect(releaseCalls).toEqual([undefined, { force: true }]);
    unblockBody();
    await started.outcome;
  } finally {
    unblockBody();
    globals[shimKey] = previous;
  }
});
