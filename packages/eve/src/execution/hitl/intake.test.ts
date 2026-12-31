import { jsonSchema } from "ai";
import { expect, it, vi } from "vitest";

import { ContextContainer, contextStorage, loadContext } from "#context/container.js";
import { SessionKey } from "#context/keys.js";
import { resolveCoreHost, withCoreHost } from "#context/core-host.js";
import { weighResponders } from "#harness/hitl/responders.js";
import {
  type AuthorizationChallenge,
  type AuthorizationResult,
  SignInCompletedKey,
} from "#harness/authorization.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { applyHumanDecisions } from "#execution/hitl/intake.js";
import { eventsOf } from "#harness/publication.js";
import type { ApprovedCall, Batch } from "#harness/session-machine/state.js";
import type { SessionView } from "#harness/session-machine/view.js";
import type { SessionStore, StepRuntime } from "#execution/core/step-session.js";
import type { KernelConfig } from "#execution/core/step-wait.js";
import type { HarnessSession } from "#harness/types.js";
import { initialSessionProjection } from "#protocol/session-projection.js";
import { emptySessionView } from "#protocol/session-projection/fold.js";
import type { InteractionRow } from "#protocol/session-projection/tables.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { coreToolDefinition } from "#definitions/harness/context.js";
import {
  BUILTIN_DURABLE_CONTINUATION_KIND,
  createResumableToolDriver,
} from "#hosts/fenced/durable-tools.js";
import { createDurableSleepTool } from "#testing/workflow-fixtures/durable-sleep-tool.js";

const catalog = vi.hoisted(() => ({ tools: new Map<string, unknown>() }));

vi.mock("#definitions/harness/stack.js", async (original) => ({
  ...(await original<typeof import("#definitions/harness/stack.js")>()),
  stepCatalog: async () => catalog.tools,
}));

function tool(name: string, execute: () => Promise<unknown>): HarnessToolDefinition {
  return {
    description: name,
    execute,
    inputSchema: jsonSchema({ type: "object" }),
    name,
  } as HarnessToolDefinition;
}

function challenge(attemptId: string): AuthorizationChallenge {
  return {
    attemptId,
    challenge: { kind: "redirect", url: `https://example.test/${attemptId}` },
    hookUrl: `https://example.test/hook/${attemptId}`,
    name: "github",
  } as AuthorizationChallenge;
}

function completion(attemptId: string): AuthorizationResult {
  return {
    attemptId,
    callback: { params: {} },
    hookUrl: `https://example.test/hook/${attemptId}`,
  } as AuthorizationResult;
}

function signInRow(interactionId: string): InteractionRow {
  return {
    interactionId,
    introducedAt: 0,
    startedAt: "1970-01-01T00:00:00.000Z",
    request: { kind: "sign-in", prompt: "Sign in to GitHub", signIn: { name: "github" } },
    status: "open",
    subject: { callId: `call-${interactionId}` },
  };
}

function call(callId: string, attemptId?: string): ApprovedCall {
  return {
    call: { callId, input: {}, toolName: callId },
    interactionId: `approval-${callId}`,
    ...(attemptId !== undefined && { signIns: [challenge(attemptId)] }),
  };
}

function parked(stepIndex: number): Batch {
  return {
    assistant: [],
    key: { sequence: 1, stepIndex, turnId: "turn-1" },
    work: {},
  };
}

function intakeStep(attemptIds: readonly string[], fails?: (event: SessionEvent) => boolean) {
  const published: SessionEvent[] = [];
  const projection = {
    ...initialSessionProjection(),
    view: {
      ...emptySessionView(),
      interactions: Object.fromEntries(attemptIds.map((id) => [id, signInRow(id)])),
    },
  };
  const view = (): SessionView => ({
    projection,
    relayedRequestIds: new Set(),
    responders: {},
    signIns: [],
    turn: { batches: [], remembered: {} },
  });
  const publish: SessionStore["publish"] = async (publication) => {
    const events = eventsOf(publication);
    if (fails !== undefined && events.some(fails)) throw new Error("publish failed");
    published.push(...events);
  };
  const session = { history: [] } as Partial<HarnessSession> as HarnessSession;
  const runtime = {
    config: { abortSignal: undefined } as KernelConfig,
    ctx: new ContextContainer(),
    hostPorts: resolveCoreHost({}),
    instrumentation: undefined,
    isFrameworkTool: () => false,
    setFrameworkTools: () => {},
  } as Partial<StepRuntime> as StepRuntime;
  const store = {
    apply: async () => {},
    publish,
    session: () => session,
    setSession: () => {},
    view,
  } as Partial<SessionStore> as SessionStore;
  const settled = (attemptId: string) =>
    published.filter(
      (event) => event.type === "interaction.settled" && event.data.interactionId === attemptId,
    ).length;
  return { runtime, settled, store };
}

async function completeSignIn(attemptId: string): Promise<void> {
  await loadContext().get(SignInCompletedKey)?.(completion(attemptId));
}

it("settles each asking step's sign-in while its call still holds", async () => {
  const { runtime, settled, store } = intakeStep(["attempt-a", "attempt-b"]);
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const seenWhileHeld: Record<string, number> = {};
  const holding = (attemptId: string) => async () => {
    await completeSignIn(attemptId);
    seenWhileHeld[attemptId] = settled(attemptId);
    await held;
    return "done";
  };
  catalog.tools = new Map([
    ["call-a", tool("call-a", holding("attempt-a"))],
    ["call-b", tool("call-b", holding("attempt-b"))],
  ]);

  const applied = contextStorage.run(runtime.ctx, () =>
    applyHumanDecisions(runtime, store, {
      approved: [
        { approval: call("call-a", "attempt-a"), batch: parked(0) },
        { approval: call("call-b", "attempt-b"), batch: parked(1) },
      ],
      settledApprovals: false,
    }),
  );
  await vi.waitFor(() => expect(Object.keys(seenWhileHeld)).toHaveLength(2));
  release();
  await applied;

  expect(seenWhileHeld).toEqual({ "attempt-a": 1, "attempt-b": 1 });
  expect(settled("attempt-a")).toBe(1);
  expect(settled("attempt-b")).toBe(1);
  expect(runtime.ctx.get(SignInCompletedKey)).toBeUndefined();
});

it("keeps the reporter for a step still running after another step's calls fail", async () => {
  const failsA = (event: SessionEvent) =>
    "callId" in event.data && event.data.callId === "call-a" && event.type === "call.settled";
  let failedA = () => {};
  const aFailed = new Promise<void>((resolve) => {
    failedA = resolve;
  });
  const { runtime, settled, store } = intakeStep(["attempt-b"], (event) => {
    const failing = failsA(event);
    if (failing) failedA();
    return failing;
  });
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let seenWhileHeld: number | undefined;
  catalog.tools = new Map([
    ["call-a", tool("call-a", async () => "done")],
    [
      "call-b",
      tool("call-b", async () => {
        await aFailed;
        await new Promise((resolve) => setImmediate(resolve));
        await completeSignIn("attempt-b");
        seenWhileHeld = settled("attempt-b");
        await held;
        return "done";
      }),
    ],
  ]);

  const applied = contextStorage.run(runtime.ctx, () =>
    applyHumanDecisions(runtime, store, {
      approved: [
        { approval: call("call-a"), batch: parked(0) },
        { approval: call("call-b", "attempt-b"), batch: parked(1) },
      ],
      settledApprovals: false,
    }),
  );
  const outcome = applied.then(
    () => undefined,
    (error: unknown) => error,
  );
  await vi.waitFor(() => expect(seenWhileHeld).toBeDefined());
  release();

  expect(await outcome).toEqual(new Error("publish failed"));
  expect(seenWhileHeld).toBe(1);
  expect(settled("attempt-b")).toBe(1);
  expect(runtime.ctx.get(SignInCompletedKey)).toBeUndefined();
});

it("gives approval response policies an editable copy of frozen tool input", async () => {
  const frozenInput = Object.freeze({ items: Object.freeze(["b", "a"]) });
  const responder = Object.freeze({
    attributes: Object.freeze({}),
    authenticator: "test",
    principalId: "bob",
    principalType: "user" as const,
  });
  let sorted: string[] | undefined;
  const definition: HarnessToolDefinition = {
    approval: {
      request: () => "user-approval",
      response: ({ request }) => {
        sorted = (request.toolInput as { items: string[] }).items.sort();
        return { status: "allowed" };
      },
    },
    description: "sorter",
    execute: async () => "done",
    inputSchema: jsonSchema({ type: "object" }),
    name: "sorter",
  } as HarnessToolDefinition;

  const tables = emptySessionView();
  (tables.responses as Record<string, unknown>)["resp-1"] = {
    interactionId: "ask-1",
    introducedAt: 1,
    responseId: "resp-1",
    status: "submitted",
    value: { optionId: "approve" },
  };
  const view: SessionView = {
    projection: { ...initialSessionProjection(), view: tables },
    relayedRequestIds: new Set(),
    responders: { "resp-1": { expiresAt: 10_000, responder } },
    signIns: [],
    turn: {
      batches: [
        Object.freeze({
          ...parked(0),
          work: Object.freeze({
            "call-1": Object.freeze({
              call: Object.freeze({ input: frozenInput, toolName: "sorter" }),
              phase: Object.freeze({
                approval: Object.freeze({
                  interactionId: "ask-1",
                  request: { kind: "approval" as const, prompt: "Approve?" },
                  responseAuth: true as const,
                }),
                kind: "awaiting_approval" as const,
              }),
            }),
          }),
        }),
      ],
      remembered: {},
    },
  };
  const ctx = new ContextContainer();
  ctx.set(SessionKey, {
    auth: { current: responder, initiator: responder },
    sessionId: "session-1",
    turn: { id: "turn-0", sequence: 0 },
  });

  const weighed = await contextStorage.run(ctx, () =>
    weighResponders(view, {
      ctx,
      now: 100,
      tools: async () => new Map([["sorter", definition]]),
    }),
  );

  expect(sorted).toEqual(["a", "b"]);
  expect(frozenInput).toEqual({ items: ["b", "a"] });
  expect(weighed.events.map((event) => event.type)).toEqual(["response.admitted"]);
});

it("starts the continuation of an approved durable tool instead of reporting it unavailable", async () => {
  const durable = createDurableSleepTool();
  const durableDef = coreToolDefinition("durable-sleep", durable.tool);
  catalog.tools = new Map([["durable-sleep", durableDef]]);
  const batch: Batch = {
    assistant: [],
    key: { sequence: 1, stepIndex: 0, turnId: "turn-1" },
    work: {
      "call-1": {
        call: { input: { ms: 1_000 }, toolName: "durable-sleep", version: durableDef.version },
        phase: { interactionId: "approval-call-1", kind: "ready" },
      },
    },
  };
  let turn: SessionView["turn"] = { batches: [batch], remembered: {} };
  const published: SessionEvent[] = [];
  const view = (): SessionView => ({
    projection: initialSessionProjection(),
    relayedRequestIds: new Set(),
    responders: {},
    signIns: [],
    turn,
  });
  const runtime = {
    config: {
      abortSignal: undefined,
      continuations: [createResumableToolDriver({ "durable-sleep": durable.spec })],
    } as Partial<KernelConfig> as KernelConfig,
    ctx: new ContextContainer(),
    hostPorts: resolveCoreHost({}),
    instrumentation: undefined,
    isFrameworkTool: () => false,
    setFrameworkTools: () => {},
  } as Partial<StepRuntime> as StepRuntime;
  const session = { history: [] } as Partial<HarnessSession> as HarnessSession;
  const store = {
    apply: async (transition: { readonly turn?: SessionView["turn"] }) => {
      turn = transition.turn ?? turn;
    },
    publish: async (publication) => {
      published.push(...eventsOf(publication));
    },
    session: () => session,
    setSession: () => {},
    view,
  } as Partial<SessionStore> as SessionStore;

  await contextStorage.run(runtime.ctx, () =>
    applyHumanDecisions(runtime, store, {
      approved: [
        {
          approval: {
            call: {
              callId: "call-1",
              input: { ms: 1_000 },
              toolName: "durable-sleep",
              version: durableDef.version,
            },
            interactionId: "approval-call-1",
          },
          batch,
        },
      ],
      settledApprovals: false,
    }),
  );

  expect(published.filter((event) => event.type === "call.settled")).toEqual([]);
  expect(turn.batches[0]?.work["call-1"]?.phase).toMatchObject({
    driver: { kind: BUILTIN_DURABLE_CONTINUATION_KIND, state: { toolName: "durable-sleep" } },
    kind: "running_driver",
  });
});

it("lets a response policy approve on the responder's identity when no full eve host is registered", async () => {
  const responder = {
    attributes: {},
    authenticator: "test",
    principalId: "bob",
    principalType: "user" as const,
  };
  const definition = {
    approval: {
      request: () => "user-approval",
      response: ({ response }) =>
        response.principal.principalId === "bob"
          ? { status: "allowed" }
          : { reason: "Only Bob approves.", status: "rejected" },
    },
    description: "deploy",
    execute: async () => "done",
    inputSchema: jsonSchema({ type: "object" }),
    name: "deploy",
  } as HarnessToolDefinition;
  const tables = emptySessionView();
  (tables.responses as Record<string, unknown>)["resp-1"] = {
    interactionId: "ask-1",
    introducedAt: 1,
    responseId: "resp-1",
    status: "submitted",
    value: { optionId: "approve" },
  };
  const view: SessionView = {
    projection: { ...initialSessionProjection(), view: tables },
    relayedRequestIds: new Set(),
    responders: { "resp-1": { expiresAt: 10_000, responder } },
    signIns: [],
    turn: {
      batches: [
        {
          ...parked(0),
          work: {
            "call-1": {
              call: { input: {}, toolName: "deploy" },
              phase: {
                approval: {
                  interactionId: "ask-1",
                  request: { kind: "approval", prompt: "Deploy?" },
                  responseAuth: true,
                },
                kind: "awaiting_approval",
              },
            },
          },
        },
      ],
      remembered: {},
    },
  };
  const ctx = new ContextContainer();
  ctx.set(SessionKey, {
    auth: { current: responder, initiator: responder },
    sessionId: "session-1",
    turn: { id: "turn-0", sequence: 0 },
  });
  const weighed = await withCoreHost({}, () =>
    contextStorage.run(ctx, () =>
      weighResponders(view, {
        ctx,
        now: 100,
        tools: async () => new Map([["deploy", definition]]),
      }),
    ),
  );
  expect(weighed.events.map((event) => event.type)).toEqual(["response.admitted"]);
});
