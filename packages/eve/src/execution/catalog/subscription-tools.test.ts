import { expect, it, vi } from "vitest";

import { ContextContainer, contextStorage } from "#context/container.js";
import { SessionIdKey, SessionKey } from "#context/keys.js";
import { resolveApprovalPolicy } from "#approval/definition.js";
import { evaluateApproval } from "#approval/evaluation.js";
import { stackOf, stepCatalog } from "#definitions/harness/stack.js";
import { isRootOnlyTool } from "#harness/execute-tool.js";
import { ensureSessionProjection } from "#harness/session-machine/current.js";
import { once } from "#tools/approval/policies.js";

import { defineJsonSchema, serializeInputSchema } from "#tools/schema.js";

import {
  createSubscriptionsHarness,
  createSubscriptionsSearchSource,
} from "#execution/subscriptions/harness.js";
import { buildStepCatalog } from "./step-catalog.js";
import { subscriptionSources } from "./subscription-tools.js";
import type { Callable } from "./step-catalog.js";
import type { Approval, ApprovalResponseContext } from "#approval/definition.js";
import { attachApprovalContext } from "#harness/tools.js";

const held = vi.hoisted(() => ({ bindings: new Map<string, unknown>() }));
vi.mock("#execution/hosts.js", () => ({
  installedSubscriptionOwners: () => ({
    find: async (id: string) => {
      const binding = held.bindings.get(id);
      return binding === undefined ? undefined : { binding };
    },
  }),
}));

const channel = (name: string) => ({
  name,
  definition: { onEvent: () => null, catalog: () => [] },
});
const tracker = {
  approval: () => "denied",
  connectionName: "tracker",
  description: "Issue tracker updates.",
  experimental_events: {},
};
const plain = { connectionName: "docs" };

const callable = (input: {
  channels?: unknown[];
  connections?: unknown[];
  subagent?: boolean;
}) => ({
  agentApproval: undefined,
  subagent: input.subagent ?? false,
  channels: (input.channels ?? []) as Callable["channels"],
  connections: (input.connections ?? []) as Callable["connections"],
  registry: {
    getClient: () => {
      throw new Error("No client in this test.");
    },
  } as never,
});
async function tools(input: Parameters<typeof callable>[0]) {
  const c = callable(input);
  const harness = createSubscriptionsHarness({ access: () => c });
  const stack = stackOf([{ harness, label: "subs" }]);
  const ctx = new ContextContainer();
  ctx.set(SessionIdKey, "sess_sub_test");
  ensureSessionProjection(ctx, undefined);
  const catalog = await contextStorage.run(ctx, () =>
    stepCatalog({
      config: { harness: stack },
      ctx,
      finalReplyOnly: false,
      session: { rootSessionId: input.subagent ? "root" : undefined },
    }),
  );
  return catalog.advertised;
}

it("offers nothing when no channel has subscriptions and no connection emits events", async () => {
  expect((await tools({})).size).toBe(0);
  expect(
    (await tools({ channels: [{ name: "slack", definition: {} }], connections: [plain] })).size,
  ).toBe(0);
});

it("offers one flat subscribe and a stop for channels and connections together", async () => {
  const offered = await tools({
    channels: [channel("github")],
    connections: [tracker, plain],
  });
  expect([...offered.keys()]).toEqual(["eve__subscribe", "eve__subscription_stop"]);

  const subscribe = offered.get("eve__subscribe")!;
  const schema = serializeInputSchema(subscribe.inputSchema as never) as {
    properties: Record<string, unknown>;
    required: string[];
  };
  expect(schema.required).toEqual(["source", "event", "input", "ttlMs"]);
  expect(schema.properties).toMatchObject({
    source: { type: "string" },
    event: { type: "string" },
    input: { type: "object" },
  });
  expect(subscribe.description).toContain("eve__search");
  expect(subscribe.description).not.toContain("github");
  expect(subscribe.description).not.toContain("tracker");
});

it("keeps eve__subscribe's schema and description the same however many events a channel emits", async () => {
  const events = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      name: `event_${index}`,
      description: `Event ${index}.`,
      inputSchema: defineJsonSchema({ type: "object" }),
    }));
  const subscribe = async (count: number) =>
    (
      await tools({
        channels: [
          { name: "github", definition: { onEvent: () => null, catalog: () => events(count) } },
        ],
      })
    ).get("eve__subscribe")!;
  const [few, many] = [await subscribe(2), await subscribe(300)];
  expect(JSON.stringify(serializeInputSchema(many.inputSchema as never))).toBe(
    JSON.stringify(serializeInputSchema(few.inputSchema as never)),
  );
  expect(many.description).toBe(few.description);
});

it("reaches eve__search for an agent whose only source is a channel with events", () => {
  const withChannel = createSubscriptionsSearchSource({
    access: () => callable({ channels: [channel("github")] }),
  });
  const empty = createSubscriptionsSearchSource({ access: () => callable({}) });
  expect(withChannel.hasEntries?.()).toBe(true);
  expect(empty.hasEntries?.()).toBe(false);
});

it("offers no connection source under an allow list that names no event subscription", () => {
  const sources = (tools: unknown) =>
    subscriptionSources(callable({ connections: [{ ...tracker, tools }] })).connections;
  expect(sources({ allow: ["list_issues"] })).toEqual([]);
  expect(sources({ allow: ["list_issues", "events_subscribe_issue.created"] })).toHaveLength(1);
  expect(sources({ block: ["list_issues"] })).toHaveLength(1);
  expect(sources(undefined)).toHaveLength(1);
});

it("offers a subagent no subscription source, search result or tool", async () => {
  const input = { channels: [channel("github")], connections: [tracker], subagent: true };
  expect((await tools(input)).size).toBe(0);
  expect(subscriptionSources(callable(input))).toEqual({ channels: [], connections: [] });
  const source = createSubscriptionsSearchSource({ access: () => callable(input) });
  expect(source.hasEntries?.()).toBe(false);
});

it("rejects a source that no channel or connection offers and points to eve__search", async () => {
  const subscribe = (await tools({ channels: [channel("github")], connections: [tracker] })).get(
    "eve__subscribe",
  )!;
  const ctx = new ContextContainer();
  ctx.set(SessionIdKey, "sess_sub_test");
  ctx.set(SessionKey, { id: "sess_sub_test" } as never);
  await expect(
    async () =>
      await contextStorage.run(ctx, () =>
        subscribe.execute!(
          { source: "docs", event: "push", input: {}, ttlMs: null },
          { ctx, messages: [], toolCallId: "c" },
        ),
      ),
  ).rejects.toThrow(
    'Unknown subscription source "docs". Find sources and their events with eve__search.',
  );
});

it("marks each tool a framework tool that subagents are not offered", async () => {
  const offered = await tools({ channels: [channel("github")], connections: [tracker] });
  for (const definition of offered.values()) {
    expect(definition.frameworkTool).toBe(true);
    expect(isRootOnlyTool(definition)).toBe(true);
  }
});

const approvalContext = (id: unknown) =>
  ({
    abortSignal: new AbortController().signal,
    callId: "c1",
    toolInput: { id },
    toolName: "x",
  }) as never;

it("subscribes under the source connection's approval policy", async () => {
  const approval = (await tools({ channels: [channel("github")], connections: [tracker] })).get(
    "eve__subscribe",
  )!.approval as { request: (context: never) => unknown };
  const request = (source: string) =>
    approval.request({
      abortSignal: new AbortController().signal,
      callId: "c1",
      toolInput: { source },
      toolName: "x",
    } as never);
  expect(await request("tracker")).toBe("denied");
  expect(await request("github")).toBeUndefined();
});

it("keeps a remembered once() approval to the connection and the event or subscription it was given for", async () => {
  const gated = (name: string) => ({ ...tracker, connectionName: name, approval: once() });
  const offered = await tools({ connections: [gated("a"), gated("b")] });
  const decide = async (
    tool: string,
    toolInput: unknown,
    remembered: Record<string, { outcome: "accepted"; interactionId: string }> = {},
  ) => {
    const request = resolveApprovalPolicy(offered.get(tool)!.approval!);
    return contextStorage.run(new ContextContainer(), () =>
      evaluateApproval(
        request,
        {
          abortSignal: new AbortController().signal,
          callId: "c1",
          toolInput,
          toolName: tool,
        } as never,
        { memory: { pending: [], remembered } },
      ),
    );
  };
  const given = async (tool: string, toolInput: unknown) => {
    const asked = await decide(tool, toolInput);
    return { [asked.remember!.key]: { outcome: "accepted" as const, interactionId: "i1" } };
  };
  const subscribeA = { source: "a", event: "issue.closed", input: {}, ttlMs: null };
  const remembered = await given("eve__subscribe", subscribeA);
  expect(await decide("eve__subscribe", subscribeA, remembered)).toMatchObject({ denied: false });
  const others = [
    { ...subscribeA, source: "b" },
    { ...subscribeA, event: "issue.opened" },
  ];
  for (const other of others) {
    expect((await decide("eve__subscribe", other, remembered)).awaitsPerson).toBe(true);
  }
  held.bindings.set("sub-a", { id: "sub-a", source: { kind: "connection", name: "a" } });
  held.bindings.set("sub-a2", { id: "sub-a2", source: { kind: "connection", name: "a" } });
  held.bindings.set("sub-b", { id: "sub-b", source: { kind: "connection", name: "b" } });
  const stopped = await given("eve__subscription_stop", { id: "sub-a" });
  expect(await decide("eve__subscription_stop", { id: "sub-a" }, stopped)).toMatchObject({
    denied: false,
  });
  for (const id of ["sub-a2", "sub-b"]) {
    expect((await decide("eve__subscription_stop", { id }, stopped)).awaitsPerson).toBe(true);
  }
});

const promptContext = (input: Record<string, unknown>) =>
  ({ callId: "c1", input, toolName: "eve__subscribe" }) as never;

it("tells the approver the source, event, input and lifetime unless the connection authors its own prompt", async () => {
  const prompt = async (connection: unknown, input: Record<string, unknown>) =>
    (
      (await tools({ connections: [connection] })).get("eve__subscribe")!.approval as {
        prompt: (context: never) => string;
      }
    ).prompt(promptContext(input));
  const input = {
    source: "tracker",
    event: "issue.closed",
    input: { repo: "a/b" },
    ttlMs: 3_600_000,
  };
  expect(await prompt(tracker, input)).toBe(
    'Subscribe to "issue.closed" events from "tracker" for 1h, with input {"repo":"a/b"}?',
  );
  expect(await prompt(tracker, { ...input, ttlMs: null })).toContain("until stopped");
  const authored = {
    ...tracker,
    approval: {
      request: () => "denied",
      prompt: ({ toolName }: { toolName: string }) => `Allow ${toolName}?`,
    },
  };
  expect(await prompt(authored, input)).toBe("Allow eve__subscribe?");
});

it("names the subscription a stop approval is about", async () => {
  const approval = (await tools({ connections: [tracker] })).get("eve__subscription_stop")!
    .approval as { prompt: (context: never) => string };
  expect(approval.prompt(promptContext({ id: "conn-sub" }))).toBe('Stop subscription "conn-sub"?');
});

it("stops a connection's subscription under that connection's approval policy", async () => {
  held.bindings.set("conn-sub", { source: { kind: "connection", name: "tracker" } });
  held.bindings.set("chan-sub", { source: { kind: "channel", name: "github" } });
  const offered = await tools({ channels: [channel("github")], connections: [tracker] });
  const approval = offered.get("eve__subscription_stop")!.approval as {
    request: (context: never) => unknown;
  };
  expect(await approval.request(approvalContext("conn-sub"))).toBe("denied");
  expect(await approval.request(approvalContext("chan-sub"))).toBeUndefined();
  expect(await approval.request(approvalContext("unknown"))).toBeUndefined();
});

it("lets only the requester answer a management approval unless the connection's response policy says otherwise", async () => {
  held.bindings.set("conn-sub", { source: { kind: "connection", name: "tracker" } });
  const responder = { principalId: "other", principalType: "user", authenticator: "a" };
  const context = (requester: unknown) =>
    ({
      request: { callId: "c1", principal: requester, toolInput: { id: "conn-sub" }, toolName: "x" },
      response: { decision: "approve", principal: responder },
    }) as never;
  const response = (
    (await tools({ connections: [tracker] })).get("eve__subscription_stop")!.approval as {
      response: (context: never) => Promise<{ status: string }>;
    }
  ).response;
  expect(await response(context(responder))).toEqual({ status: "allowed" });
  expect(await response(context({ ...responder, principalId: "requester" }))).toMatchObject({
    status: "rejected",
  });
});

it("reports a connection subscription unknown when the session has no such connection", async () => {
  held.bindings.set("gone-sub", { source: { kind: "connection", name: "gone" } });
  const offered = await tools({ connections: [tracker] });
  const ctx = new ContextContainer();
  ctx.set(SessionIdKey, "sess_sub_test");
  ctx.set(SessionKey, { id: "sess_sub_test" } as never);
  await expect(
    contextStorage.run(ctx, () =>
      offered.get("eve__subscription_stop")!.execute!(
        { id: "gone-sub" } as never,
        { ctx, messages: [], toolCallId: "c" } as never,
      ),
    ),
  ).rejects.toThrow("Unknown subscription for this caller.");
});

async function serverSubscriptionTools(input: {
  agentApproval?: Approval;
  channels?: unknown[];
  connections?: unknown[];
}) {
  const c = callable(input);
  const harness = createSubscriptionsHarness({ access: () => c });
  const stack = stackOf([{ harness, label: "subs" }]);
  const ctx = new ContextContainer();
  ctx.set(SessionIdKey, "sess_sub_server_test");
  ensureSessionProjection(ctx, undefined);
  const baseCatalog = await contextStorage.run(ctx, () =>
    stepCatalog({
      config: { harness: stack },
      ctx,
      finalReplyOnly: false,
      session: { rootSessionId: undefined },
    }),
  );
  const built = buildStepCatalog({
    ctx,
    endsTurn: false,
    session: { rootSessionId: undefined },
    table: {
      ...(input.agentApproval !== undefined && { agentApproval: input.agentApproval }),
      channels: c.channels,
      connections: c.connections,
      entries: new Map(
        [...baseCatalog.advertised].map(([name, definition]) => [name, { definition }]),
      ),
      skills: new Map(),
    },
  });
  return { catalog: built, ctx };
}

it("evaluates agent approval exactly once on eve__subscribe and eve__subscription_stop while preserving connection memory scoping and pins", async () => {
  let agentRequestCalls = 0;
  let connRequestCalls = 0;
  const onceAgent = once();
  const countingAgent: Approval = (approvalCtx) => {
    agentRequestCalls += 1;
    return onceAgent(approvalCtx);
  };
  let trackerInstance = "inst-1";
  const trackedConn = (name: string) => ({
    ...tracker,
    approval: () => {
      connRequestCalls += 1;
      return "approved" as const;
    },
    connectionName: name,
    get instanceId() {
      return trackerInstance;
    },
  });
  const { catalog, ctx } = await serverSubscriptionTools({
    agentApproval: countingAgent,
    channels: [channel("github")],
    connections: [trackedConn("a"), trackedConn("b")],
  });

  const evalCall = (
    toolName: string,
    callId: string,
    toolInput: unknown,
    remembered: Record<string, { outcome: "accepted"; interactionId: string }> = {},
  ) =>
    contextStorage.run(ctx, () =>
      evaluateApproval(
        resolveApprovalPolicy(catalog.get(toolName)!.approval!),
        attachApprovalContext(
          {
            abortSignal: new AbortController().signal,
            callId,
            toolInput,
            toolName,
          } as never,
          ctx,
        ),
        { memory: { pending: [], remembered } },
      ),
    );

  const subA = { source: "a", event: "issue.closed", input: {}, ttlMs: null };
  const askedSubA = await evalCall("eve__subscribe", "call-sub-a", subA);
  expect(askedSubA.awaitsPerson).toBe(true);
  expect(agentRequestCalls).toBe(1);
  expect(connRequestCalls).toBe(1);

  const rememberedSubA = {
    [askedSubA.remember!.key]: { outcome: "accepted" as const, interactionId: "i1" },
  };
  const reusedSubA = await evalCall("eve__subscribe", "call-sub-a-2", subA, rememberedSubA);
  expect(reusedSubA.awaitsPerson).toBeFalsy();
  expect(reusedSubA.denied).toBe(false);
  expect(agentRequestCalls).toBe(2);
  expect(connRequestCalls).toBe(2);

  const subB = { ...subA, source: "b" };
  expect((await evalCall("eve__subscribe", "call-sub-b", subB, rememberedSubA)).awaitsPerson).toBe(
    true,
  );
  expect(agentRequestCalls).toBe(3);

  const subOtherEvent = { ...subA, event: "issue.opened" };
  expect(
    (await evalCall("eve__subscribe", "call-sub-ev", subOtherEvent, rememberedSubA)).awaitsPerson,
  ).toBe(true);
  expect(agentRequestCalls).toBe(4);

  const chanSub = { source: "github", event: "push", input: {}, ttlMs: null };
  expect((await evalCall("eve__subscribe", "call-chan", chanSub)).awaitsPerson).toBe(true);
  expect(agentRequestCalls).toBe(5);
  expect(connRequestCalls).toBe(4);

  held.bindings.set("sub-pin", { id: "sub-pin", source: { kind: "connection", name: "a" } });
  held.bindings.set("sub-other", { id: "sub-other", source: { kind: "connection", name: "a" } });
  const askedStop = await evalCall("eve__subscription_stop", "call-stop-1", { id: "sub-pin" });
  expect(askedStop.awaitsPerson).toBe(true);
  expect(agentRequestCalls).toBe(6);
  expect(connRequestCalls).toBe(5);

  const rememberedStop = {
    [askedStop.remember!.key]: { outcome: "accepted" as const, interactionId: "i2" },
  };
  expect(
    (await evalCall("eve__subscription_stop", "call-stop-2", { id: "sub-pin" }, rememberedStop))
      .awaitsPerson,
  ).toBeFalsy();
  expect(
    (await evalCall("eve__subscription_stop", "call-stop-3", { id: "sub-other" }, rememberedStop))
      .awaitsPerson,
  ).toBe(true);
  expect(agentRequestCalls).toBe(8);

  trackerInstance = "inst-2";
  const agentResp = {
    request: () => "user-approval" as const,
    response: () => ({ status: "allowed" as const }),
  };
  const pinned = await serverSubscriptionTools({
    agentApproval: agentResp,
    connections: [trackedConn("a")],
  });
  const subscribeApproval = pinned.catalog.get("eve__subscribe")!.approval as {
    request: (c: never) => Promise<unknown>;
    response: (c: ApprovalResponseContext) => Promise<{ status: string; reason?: string }>;
  };
  await contextStorage.run(pinned.ctx, () =>
    subscribeApproval.request(
      attachApprovalContext(
        {
          abortSignal: new AbortController().signal,
          callId: "call-pin",
          toolInput: subA,
          toolName: "eve__subscribe",
        } as never,
        pinned.ctx,
      ) as never,
    ),
  );
  const alice = { principalId: "alice", principalType: "user" as const, authenticator: "a" };
  const makeRespCtx = (callId: string, toolInput: unknown) =>
    attachApprovalContext(
      {
        request: { callId, principal: alice, toolInput, toolName: "eve__subscribe" },
        response: { decision: "approve" as const, principal: alice },
      } as never,
      pinned.ctx,
    );
  expect(await subscribeApproval.response(makeRespCtx("call-pin", subA))).toEqual({
    status: "allowed",
  });
  trackerInstance = "inst-3";
  expect(await subscribeApproval.response(makeRespCtx("call-pin", subA))).toMatchObject({
    status: "rejected",
  });
});

it("evaluates subscription response policies once across the agent x connection responder matrix", async () => {
  const alice = { principalId: "alice", principalType: "user" as const, authenticator: "a" };
  const bob = { principalId: "bob", principalType: "user" as const, authenticator: "a" };
  const subConn = { source: "tracker", event: "issue.closed", input: {}, ttlMs: null };
  const subChan = { source: "github", event: "push", input: {}, ttlMs: null };

  const runCase = async (options: {
    agentDecision?: "allowed" | "rejected";
    connDecision?: "allowed" | "rejected";
    responder: typeof alice;
    toolInput: unknown;
  }) => {
    let agentRespCalls = 0;
    let connRespCalls = 0;
    const agentApproval: Approval =
      options.agentDecision === undefined
        ? () => "user-approval"
        : {
            request: () => "user-approval",
            response: () => {
              agentRespCalls += 1;
              return options.agentDecision === "allowed"
                ? { status: "allowed" }
                : { reason: "agent rejected", status: "rejected" };
            },
          };
    const connApproval: Approval =
      options.connDecision === undefined
        ? () => "user-approval"
        : {
            request: () => "user-approval",
            response: () => {
              connRespCalls += 1;
              return options.connDecision === "allowed"
                ? { status: "allowed" }
                : { reason: "conn rejected", status: "rejected" };
            },
          };
    const { catalog, ctx } = await serverSubscriptionTools({
      agentApproval,
      channels: [channel("github")],
      connections: [{ ...tracker, approval: connApproval, instanceId: "i1" }],
    });
    const approval = catalog.get("eve__subscribe")!.approval as {
      request: (c: never) => Promise<unknown>;
      response: (c: ApprovalResponseContext) => Promise<{ status: string; reason?: string }>;
    };
    await contextStorage.run(ctx, () =>
      approval.request(
        attachApprovalContext(
          {
            abortSignal: new AbortController().signal,
            callId: "c-matrix",
            toolInput: options.toolInput,
            toolName: "eve__subscribe",
          } as never,
          ctx,
        ) as never,
      ),
    );
    const result = await approval.response(
      attachApprovalContext(
        {
          request: {
            callId: "c-matrix",
            principal: alice,
            toolInput: options.toolInput,
            toolName: "eve__subscribe",
          },
          response: { decision: "approve" as const, principal: options.responder },
        } as never,
        ctx,
      ),
    );
    return { agentRespCalls, connRespCalls, result };
  };

  const neitherOther = await runCase({ responder: bob, toolInput: subConn });
  expect(neitherOther).toMatchObject({
    agentRespCalls: 0,
    connRespCalls: 0,
    result: { status: "rejected" },
  });

  const agentOnlyOther = await runCase({
    agentDecision: "allowed",
    responder: bob,
    toolInput: subConn,
  });
  expect(agentOnlyOther).toEqual({
    agentRespCalls: 1,
    connRespCalls: 0,
    result: { status: "allowed" },
  });

  const connOnlyOther = await runCase({
    connDecision: "allowed",
    responder: bob,
    toolInput: subConn,
  });
  expect(connOnlyOther).toEqual({
    agentRespCalls: 0,
    connRespCalls: 1,
    result: { status: "allowed" },
  });

  const bothAllow = await runCase({
    agentDecision: "allowed",
    connDecision: "allowed",
    responder: bob,
    toolInput: subConn,
  });
  expect(bothAllow).toEqual({
    agentRespCalls: 1,
    connRespCalls: 1,
    result: { status: "allowed" },
  });

  const agentRejects = await runCase({
    agentDecision: "rejected",
    connDecision: "allowed",
    responder: alice,
    toolInput: subConn,
  });
  expect(agentRejects).toEqual({
    agentRespCalls: 1,
    connRespCalls: 0,
    result: { reason: "agent rejected", status: "rejected" },
  });

  const connRejects = await runCase({
    agentDecision: "allowed",
    connDecision: "rejected",
    responder: alice,
    toolInput: subConn,
  });
  expect(connRejects).toEqual({
    agentRespCalls: 1,
    connRespCalls: 1,
    result: { reason: "conn rejected", status: "rejected" },
  });

  const channelAgentOnly = await runCase({
    agentDecision: "allowed",
    responder: bob,
    toolInput: subChan,
  });
  expect(channelAgentOnly).toEqual({
    agentRespCalls: 1,
    connRespCalls: 0,
    result: { status: "allowed" },
  });
});

it("keeps defaultSubscribePrompt for channel sources when agent approval defines a prompt", async () => {
  const agentApproval: Approval = {
    prompt: () => "Agent generic prompt?",
    request: () => "user-approval",
  };
  const customConnection = {
    ...tracker,
    approval: {
      prompt: () => "Connection custom prompt?",
      request: () => "user-approval" as const,
    },
    connectionName: "custom",
    instanceId: "i-custom",
  };
  const plainConnection = {
    ...tracker,
    approval: () => "user-approval" as const,
    connectionName: "plain",
    instanceId: "i-plain",
  };
  const { catalog, ctx } = await serverSubscriptionTools({
    agentApproval,
    channels: [channel("github")],
    connections: [customConnection, plainConnection],
  });
  const subscribeApproval = catalog.get("eve__subscribe")!.approval;
  if (typeof subscribeApproval !== "object" || subscribeApproval.prompt === undefined) {
    throw new Error("Expected subscribe tool approval with a prompt.");
  }
  const { prompt } = subscribeApproval;
  const promptFor = (input: Record<string, unknown>) =>
    contextStorage.run(ctx, () =>
      prompt({ callId: "c-prompt", input, toolName: "eve__subscribe" }),
    );

  expect(promptFor({ event: "push", input: { repo: "eve" }, source: "github", ttlMs: null })).toBe(
    'Subscribe to "push" events from "github" until stopped, with input {"repo":"eve"}?',
  );
  expect(promptFor({ event: "issue.opened", input: {}, source: "plain", ttlMs: null })).toBe(
    "Agent generic prompt?",
  );
  expect(promptFor({ event: "issue.opened", input: {}, source: "custom", ttlMs: null })).toBe(
    "Connection custom prompt?",
  );
});
