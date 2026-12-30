import { EVE_TYPE_ATTRIBUTE, EVE_VERSION_ATTRIBUTE } from "#execution/eve-workflow-attributes.js";
import { channelEventKey } from "#execution/subscriptions/keys.js";
import { withSessionLineStream } from "#testing/session-line-stream.js";
import { beforeEach, expect, it, vi } from "vitest";
import { SCOPE_RESOLUTION, SubscriptionRetryError } from "#shared/channel-subscriptions.js";
import { RetryableError } from "#hosts/workflow/retryable-error.js";

import type { SessionAuthContext } from "#channel/types.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { AuthKey } from "#context/keys.js";
import { SessionAgentKey } from "#execution/session/runtime-context-keys.js";
import {
  joinAckNamespace,
  SESSION_KEY_SOURCE,
  subscriptionHookToken,
  subscriptionKeyHookToken,
  type SubscriptionBinding,
} from "#execution/subscriptions/state.js";

const mocks = vi.hoisted(() => ({
  send: vi.fn(async (_message: string, _options: unknown) => ({})),
  attach: vi.fn((_sessionId: string) => ({ send: mocks.send })),
  attachFactory: vi.fn((_runtime: unknown, _defaults: unknown) => mocks.attach),
  hooks: new Set<string>(),
  getHookByToken: vi.fn(),
  getWorldRun: vi.fn(),
  resumeHook: vi.fn(async (_token: string, _message: unknown) => {}),
  startWorkflow: vi.fn(async (_reference: unknown, _args: unknown) => ({ runId: "run-new" })),
  startWorkflowOnDeployment: vi.fn(),
  readFirstPublished: vi.fn(),
  writes: [] as { namespace: string; value: unknown }[],
  context: { current: undefined as unknown },
  bundles: new Map<string, unknown>(),
  loadBundle: vi.fn(async (input: { compiledArtifactsSource: { appRoot: string } }) =>
    mocks.bundles.get(input.compiledArtifactsSource.appRoot),
  ),
}));

vi.mock("#channel/session.js", () => ({ createAttachSessionFn: mocks.attachFactory }));
vi.mock("#execution/session/serialize-context.js", () => ({
  deserializeContext: async (data: { target: unknown; auth: SessionAuthContext | null }) => {
    const ctx = new ContextContainer();
    const target = data.target as {
      readonly channels?: readonly unknown[];
      readonly connections?: readonly unknown[];
      readonly sessionAgent?: unknown;
    };
    if (target?.sessionAgent !== undefined) {
      ctx.setVirtualContext(SessionAgentKey, target.sessionAgent as never);
    } else {
      ctx.setVirtualContext(SessionAgentKey, {
        channels: () => target?.channels ?? [],
        connections: () => target?.connections ?? [],
        id: "test-agent",
      } as never);
    }
    ctx.setVirtualContext(AuthKey, data.auth);
    mocks.context.current = ctx;
    return ctx;
  },
}));
vi.mock("#execution/session/runtime-artifacts-source.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#execution/session/runtime-artifacts-source.js")>()),
  resolveSessionAgentFromSource: async (input: {
    compiledArtifactsSource: { appRoot: string };
  }) => {
    const bundle = (await mocks.loadBundle(input)) as {
      readonly compiledArtifactsSource?: unknown;
      readonly resolvedAgent?: {
        readonly channels?: readonly unknown[];
        readonly connections?: readonly unknown[];
      };
    };
    return {
      channels: () => bundle?.resolvedAgent?.channels ?? [],
      connections: () => bundle?.resolvedAgent?.connections ?? [],
      id: "test-agent",
      source: bundle?.compiledArtifactsSource ?? input.compiledArtifactsSource,
    };
  },
}));
vi.mock("./owner.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  bindingContext: async (binding: SubscriptionBinding, target: unknown) => ({
    target,
    auth: binding.auth,
  }),
}));
vi.mock("#hosts/workflow/runtime/workflow-runtime.js", () => ({
  createWorkflowRuntime: (input: unknown) => ({ runtime: input }),
  startWorkflowOnCurrentDeployment: mocks.startWorkflow,
  startWorkflowOnDeployment: mocks.startWorkflowOnDeployment,
}));
vi.mock("#hosts/workflow/runtime/workflow-references.js", () => ({
  subscriptionDeliveryWorkflowReference: "delivery-reference",
  subscriptionKeyWorkflowReference: "key-reference",
}));
vi.mock("#hosts/workflow/runtime/runtime.js", () => ({
  getHookByToken: mocks.getHookByToken,
  getWorld: async () => ({ runs: { get: mocks.getWorldRun } }),
  resumeHook: (target: string | { token: string }, message: unknown) =>
    mocks.resumeHook(typeof target === "string" ? target : target.token, message),
}));
vi.mock("./published-outcome.js", () => ({ readFirstPublished: mocks.readFirstPublished }));
vi.mock("@workflow/core", () => ({
  getWorkflowMetadata: () => ({ workflowRunId: "owner-run" }),
  getStepMetadata: () => ({ attempt: 2 }),
  getWritable: ({ namespace }: { namespace: string }) => ({
    getWriter: () => ({
      write: async (value: unknown) => {
        mocks.writes.push({ namespace, value });
      },
      releaseLock: () => {},
    }),
  }),
}));

const { HookNotFoundError } = await import("@workflow/errors");
const {
  dispatchSubscriptionStep,
  fanOutEventStep,
  forwardJoinStep,
  indexKeyStep,
  joinKeyStep,
  leaveKeyStep,
  retireOwnersStep,
  retireSessionSubscriptionsStep,
  startSubscriptionDeliveryStep,
  unindexKeyStep,
} = await import("./steps.js");
const { setSubscriptionKeyIndex } = await import("./key-index.js");

const subscriberAuth: SessionAuthContext = {
  attributes: {},
  authenticator: "hub",
  issuer: "hub",
  principalId: "rui",
  principalType: "user",
};
const otherAuth: SessionAuthContext = { ...subscriberAuth, principalId: "mallory" };
const source = { kind: "channel", name: "github" } as const;
const binding: SubscriptionBinding = {
  id: "binding-1",
  source: {
    kind: "channel",
    name: "github",
    event: "checks_finished",
    key: "vercel/eve#7",
    input: { pull: 7 },
    ttlMs: null,
  },
  sessionId: "session-1",
  executionPrincipal: "rui",
  auth: subscriberAuth,
};
const keyToken = subscriptionKeyHookToken(source, "vercel/eve#7");
const currentArtifacts = { kind: "disk", appRoot: "/virtual" } as const;
const origin = (appRoot = "/virtual") => ({
  deploymentId: "dpl_receiver",
  compiledArtifactsSource: { kind: "disk" as const, appRoot },
});
const bundleWith = (onEvent: unknown) => ({
  compiledArtifactsSource: currentArtifacts,
  resolvedAgent: { channels: [{ name: "github", definition: { onEvent, events: [] } }] },
});
const useSubscriptions = (onEvent: unknown) => {
  mocks.bundles.set("/virtual", bundleWith(onEvent));
};
const delivery = (id: string, data: Record<string, unknown> = { id }, appRoot = "/virtual") => ({
  binding,
  event: { id, data, origin: origin(appRoot) } as never,
});
const notFound = () => new HookNotFoundError("token");
const joinMessages = () =>
  mocks.resumeHook.mock.calls
    .filter(([token]) => token === keyToken)
    .map(([, message]) => message as { kind: string; bindingId: string; ackId: string });
const ackIdsRead = () =>
  mocks.readFirstPublished.mock.calls.map(([, namespace]) => namespace as string);

beforeEach(() => {
  for (const mock of Object.values(mocks)) if (vi.isMockFunction(mock)) mock.mockClear();
  mocks.hooks.clear();
  mocks.bundles.clear();
  mocks.writes.length = 0;
  mocks.getHookByToken.mockReset();
  mocks.getHookByToken.mockImplementation(async (token: string) => {
    if (!mocks.hooks.has(token)) throw notFound();
    return { token, runId: "run-holding" };
  });
  mocks.resumeHook.mockReset();
  mocks.resumeHook.mockImplementation(async (token: string) => {
    if (!mocks.hooks.has(token)) throw notFound();
  });
  mocks.readFirstPublished.mockReset();
  mocks.readFirstPublished.mockResolvedValue({ kind: "value", value: { joined: true } });
  useSubscriptions(() => "Checks finished");
});

it("sends onEvent's message queued, as the subscriber, with an idempotency key per binding and event", async () => {
  const onEvent = vi.fn(async () => "Checks finished");
  useSubscriptions(onEvent);

  await dispatchSubscriptionStep(delivery("e1", { ok: true }));
  await dispatchSubscriptionStep(delivery("e1", { ok: true }));
  await dispatchSubscriptionStep(delivery("e2"));
  await dispatchSubscriptionStep({ ...delivery("e1"), binding: { ...binding, id: "binding-2" } });

  expect(onEvent).toHaveBeenCalledWith({
    auth: subscriberAuth,
    sessionId: "session-1",
    event: { id: "e1", name: "checks_finished", data: { ok: true } },
    subscription: {
      id: "binding-1",
      channelName: "github",
      event: "checks_finished",
      input: { pull: 7 },
    },
  });
  expect(mocks.attachFactory.mock.calls[0]![1]).toMatchObject({ turnPolicy: "queue" });
  expect(mocks.attach).toHaveBeenCalledWith("session-1");
  const [message, options] = mocks.send.mock.calls[0]!;
  expect(message).toBe("Checks finished");
  expect(options).toMatchObject({ auth: subscriberAuth, turnPolicy: "queue" });

  const keys = mocks.send.mock.calls.map(
    ([, sent]) => (sent as { idempotencyKey: string }).idempotencyKey,
  );
  expect(keys[0]).toMatch(/^eve:subscription:/);
  expect(keys[1]).toBe(keys[0]);
  expect(keys[2]).not.toBe(keys[0]);
  expect(keys[3]).not.toBe(keys[0]);
});

it("sends under the subscriber's auth even when the event names another principal", async () => {
  useSubscriptions(() => "Mallory commented");

  await dispatchSubscriptionStep(
    delivery("e1", { principalId: "mallory", auth: otherAuth, actor: "mallory" }),
  );

  expect(mocks.send).toHaveBeenCalledTimes(1);
  const [, options] = mocks.send.mock.calls[0]!;
  expect(options).toMatchObject({ auth: subscriberAuth, turnPolicy: "queue" });
  expect(options).not.toMatchObject({ auth: otherAuth });
  expect((mocks.context.current as ContextContainer).get(AuthKey)).toEqual(subscriberAuth);
});

it("runs onEvent inside the subscriber's context", async () => {
  let seen: unknown;
  useSubscriptions(() => {
    seen = contextStorage.getStore()?.get(AuthKey);
    return "Checks finished";
  });
  await dispatchSubscriptionStep(delivery("e1"));
  expect(seen).toEqual(subscriberAuth);
});

it("retries a throttled shared scope lookup without dispatching a subscriber", async () => {
  const retryAfter = new Date(Date.now() + 90_000);
  const resolve = vi.fn().mockRejectedValue(new SubscriptionRetryError("Throttled", retryAfter));
  const catalog = [{ name: "status", [SCOPE_RESOLUTION]: { resolve } }];
  mocks.bundles.set("/virtual", {
    resolvedAgent: { channels: [{ name: "github", definition: { catalog } }] },
  });
  const result = dispatchSubscriptionStep({
    channelName: "github",
    event: { id: "e1", origin: origin(), data: {}, resolveEvent: "status" },
  });
  await expect(result).rejects.toBeInstanceOf(RetryableError);
  await expect(result).rejects.toMatchObject({ retryAfter });
  expect(mocks.send).not.toHaveBeenCalled();
});

it("backs off to two minutes on the second attempt without a retry hint", async () => {
  vi.useFakeTimers({ now: 1700000000000 });
  try {
    useSubscriptions(() => {
      throw new SubscriptionRetryError("Throttled", null);
    });
    await expect(dispatchSubscriptionStep(delivery("e1"))).rejects.toMatchObject({
      retryAfter: new Date(Date.now() + 120_000),
    });
  } finally {
    vi.useRealTimers();
  }
});

it("sends nothing when onEvent returns null", async () => {
  useSubscriptions(() => null);
  await dispatchSubscriptionStep(delivery("e1"));
  expect(mocks.send).not.toHaveBeenCalled();
});

it.each([undefined, false, true, ""])(
  "fails the delivery when onEvent returns %j",
  async (decision) => {
    useSubscriptions(() => decision);
    await expect(dispatchSubscriptionStep(delivery("e1"))).rejects.toThrow(
      'The "github" channel\'s onEvent must return a message or null',
    );
    expect(mocks.send).not.toHaveBeenCalled();
  },
);

it("lets onEvent filter by event name", async () => {
  useSubscriptions(({ event }: { event: { name: string } }) =>
    event.name === "other" ? "Other" : null,
  );
  await dispatchSubscriptionStep(delivery("e1"));
  expect(mocks.send).not.toHaveBeenCalled();
});

it("sends nothing once the channel no longer defines onEvent", async () => {
  useSubscriptions(undefined);
  await dispatchSubscriptionStep(delivery("e1"));
  expect(mocks.send).not.toHaveBeenCalled();
});

it("retires only the matching subscription without waking the session when onEvent requests it", async () => {
  useSubscriptions(() => ({ retire: true }));
  mocks.hooks.add(subscriptionHookToken(binding.id));
  await dispatchSubscriptionStep(delivery("e1"));
  expect(mocks.resumeHook).toHaveBeenCalledExactlyOnceWith(subscriptionHookToken(binding.id), {
    kind: "retire",
  });
  expect(mocks.send).not.toHaveBeenCalled();
});

it("retires the subscription when its session has ended, and fails a send that may be retried", async () => {
  const { SessionNotActiveError } = await import("#shared/session-not-active-error.js");
  mocks.hooks.add(subscriptionHookToken("binding-1"));
  mocks.send.mockRejectedValueOnce(new SessionNotActiveError());

  await dispatchSubscriptionStep(delivery("e1"));

  expect(mocks.resumeHook).toHaveBeenCalledWith(subscriptionHookToken("binding-1"), {
    kind: "retire",
  });

  mocks.resumeHook.mockClear();
  mocks.send.mockRejectedValueOnce(new SessionNotActiveError({ retryable: true }));
  await expect(dispatchSubscriptionStep(delivery("e2"))).rejects.toThrow("not ready");
  expect(mocks.resumeHook).not.toHaveBeenCalled();
});

it("starts the delivery workflow on the deployment that received the event", async () => {
  await startSubscriptionDeliveryStep(delivery("e1"));

  expect(mocks.startWorkflowOnDeployment).toHaveBeenCalledExactlyOnceWith(
    "delivery-reference",
    [delivery("e1")],
    "dpl_receiver",
  );
  expect(mocks.startWorkflow).not.toHaveBeenCalled();
});

it("runs onEvent from the bundle of the deployment that received the event, not the one the subscription opened under", async () => {
  const opened = vi.fn(async () => "Opened under the old callback");
  const current = vi.fn(async () => null);
  mocks.bundles.set("/virtual", bundleWith(opened));
  mocks.bundles.set("/current", {
    ...bundleWith(current),
    compiledArtifactsSource: { kind: "disk", appRoot: "/current" },
  });

  await dispatchSubscriptionStep(delivery("e1", { id: "e1" }, "/current"));

  expect(current).toHaveBeenCalledTimes(1);
  expect(opened).not.toHaveBeenCalled();
  expect(mocks.send).not.toHaveBeenCalled();
});

it("sends nothing when the receiving deployment no longer defines the channel", async () => {
  mocks.bundles.set(
    "/virtual",
    bundleWith(() => "Still permitted"),
  );
  mocks.bundles.set("/current", {
    compiledArtifactsSource: { kind: "disk", appRoot: "/current" },
    resolvedAgent: { channels: [] },
  });

  await dispatchSubscriptionStep(delivery("e1", { id: "e1" }, "/current"));

  expect(mocks.send).not.toHaveBeenCalled();
});

it("hands the event to each owner hook and reports the owners that ended", async () => {
  mocks.hooks.add(subscriptionHookToken("a"));
  mocks.hooks.add(subscriptionHookToken("b"));
  const event = { id: "e1", data: { ok: true }, origin: origin() };

  const gone = await fanOutEventStep({ bindingIds: ["a", "gone", "b"], event });

  expect(gone).toEqual(["gone"]);
  expect(mocks.resumeHook.mock.calls).toEqual([
    [subscriptionHookToken("a"), { kind: "delivery", event }],
    [subscriptionHookToken("gone"), { kind: "delivery", event }],
    [subscriptionHookToken("b"), { kind: "delivery", event }],
  ]);
});

it("rethrows a failure other than a missing hook while fanning out", async () => {
  mocks.resumeHook.mockRejectedValue(new Error("world unavailable"));
  await expect(
    fanOutEventStep({ bindingIds: ["a"], event: { id: "e1", data: {}, origin: origin() } }),
  ).rejects.toThrow("world unavailable");
});

it("starts a session key run with the binding as first member when the session has none", async () => {
  await joinKeyStep({ binding, source: SESSION_KEY_SOURCE, key: "session-1" });

  expect(mocks.startWorkflow).toHaveBeenCalledExactlyOnceWith("key-reference", [
    { source: SESSION_KEY_SOURCE, key: "session-1", first: "binding-1", ackId: expect.any(String) },
  ]);
});

it("retires every owner of a session through the session's key run, and nothing when it has none", async () => {
  await retireSessionSubscriptionsStep({ sessionId: "session-1" });
  expect(mocks.resumeHook).not.toHaveBeenCalled();

  const sessionToken = subscriptionKeyHookToken(SESSION_KEY_SOURCE, "session-1");
  mocks.hooks.add(sessionToken);
  await retireSessionSubscriptionsStep({ sessionId: "session-1" });
  expect(mocks.resumeHook).toHaveBeenCalledExactlyOnceWith(sessionToken, { kind: "retire" });
});

it("tells each member's owner hook to retire and ignores owners that already ended", async () => {
  mocks.hooks.add(subscriptionHookToken("a"));

  await retireOwnersStep({ bindingIds: ["a", "gone"] });

  expect(mocks.resumeHook.mock.calls).toEqual([
    [subscriptionHookToken("a"), { kind: "retire" }],
    [subscriptionHookToken("gone"), { kind: "retire" }],
  ]);
});

it("joins the running key run through its hook and returns on its acknowledgement", async () => {
  mocks.hooks.add(keyToken);

  await joinKeyStep({ binding, source, key: "vercel/eve#7" });

  const [join] = joinMessages();
  expect(join).toEqual({ kind: "join", bindingId: "binding-1", ackId: expect.any(String) });
  expect(joinMessages()).toHaveLength(1);
  expect(mocks.readFirstPublished).toHaveBeenCalledExactlyOnceWith(
    "run-holding",
    joinAckNamespace(join!.ackId),
  );
  expect(mocks.startWorkflow).not.toHaveBeenCalled();
});

it("starts the key run with the binding as first member when no key hook exists", async () => {
  await joinKeyStep({ binding, source, key: "vercel/eve#7" });

  expect(mocks.startWorkflow).toHaveBeenCalledExactlyOnceWith("key-reference", [
    { source, key: "vercel/eve#7", first: "binding-1", ackId: expect.any(String) },
  ]);
  const [{ ackId }] = mocks.startWorkflow.mock.calls[0]![1] as [{ ackId: string }];
  expect(mocks.readFirstPublished).toHaveBeenCalledExactlyOnceWith(
    "run-new",
    joinAckNamespace(ackId),
  );
});

it("joins again when the key run ends without acknowledging, starting a fresh run if the hook is gone", async () => {
  mocks.hooks.add(keyToken);
  mocks.readFirstPublished.mockImplementationOnce(async () => {
    mocks.hooks.delete(keyToken);
    return { kind: "ended" };
  });

  await joinKeyStep({ binding, source, key: "vercel/eve#7" });

  const [firstJoin] = joinMessages();
  expect(joinMessages()).toHaveLength(1);
  expect(mocks.startWorkflow).toHaveBeenCalledExactlyOnceWith("key-reference", [
    { source, key: "vercel/eve#7", first: "binding-1", ackId: expect.any(String) },
  ]);
  const [{ ackId }] = mocks.startWorkflow.mock.calls[0]![1] as [{ ackId: string }];
  expect(ackId).not.toBe(firstJoin!.ackId);
  expect(ackIdsRead()).toEqual([joinAckNamespace(firstJoin!.ackId), joinAckNamespace(ackId)]);
  expect(mocks.readFirstPublished.mock.calls.map(([runId]) => runId)).toEqual([
    "run-holding",
    "run-new",
  ]);
});

it("joins again when the first wait gives up, resuming the same hook with a new acknowledgement id", async () => {
  mocks.hooks.add(keyToken);
  mocks.readFirstPublished.mockResolvedValueOnce({ kind: "abandoned" });

  await joinKeyStep({ binding, source, key: "vercel/eve#7" });

  const joins = joinMessages();
  expect(joins).toHaveLength(2);
  expect(joins[1]!.ackId).not.toBe(joins[0]!.ackId);
  expect(mocks.startWorkflow).not.toHaveBeenCalled();
});

it("follows a forwardedTo acknowledgement to the run that took the join", async () => {
  mocks.hooks.add(keyToken);
  mocks.readFirstPublished
    .mockResolvedValueOnce({ kind: "value", value: { forwardedTo: "run-winner" } })
    .mockResolvedValueOnce({ kind: "value", value: { joined: true } });

  await joinKeyStep({ binding, source, key: "vercel/eve#7" });

  const [join] = joinMessages();
  expect(joinMessages()).toHaveLength(1);
  expect(mocks.readFirstPublished.mock.calls).toEqual([
    ["run-holding", joinAckNamespace(join!.ackId)],
    ["run-winner", joinAckNamespace(join!.ackId)],
  ]);
});

it("gives up with an error after five attempts that never acknowledge", async () => {
  mocks.hooks.add(keyToken);
  mocks.readFirstPublished.mockResolvedValue({ kind: "ended" });

  await expect(joinKeyStep({ binding, source, key: "vercel/eve#7" })).rejects.toThrow(
    "key run kept ending",
  );

  expect(mocks.readFirstPublished).toHaveBeenCalledTimes(5);
  expect(new Set(joinMessages().map((message) => message.ackId)).size).toBe(5);
});

it("rethrows a failure other than a missing hook while joining", async () => {
  mocks.resumeHook.mockRejectedValue(new Error("world unavailable"));
  mocks.hooks.add(keyToken);
  await expect(joinKeyStep({ binding, source, key: "vercel/eve#7" })).rejects.toThrow(
    "world unavailable",
  );
  expect(mocks.startWorkflow).not.toHaveBeenCalled();
});

it("tells the key run the subscription is leaving, and nothing when no run holds the key", async () => {
  await leaveKeyStep({ binding, source, key: "vercel/eve#7" });
  expect(mocks.resumeHook).not.toHaveBeenCalled();

  mocks.hooks.add(keyToken);
  await leaveKeyStep({ binding, source, key: "vercel/eve#7" });
  expect(mocks.resumeHook).toHaveBeenCalledExactlyOnceWith(keyToken, {
    kind: "leave",
    bindingId: "binding-1",
  });
});

it("forwards a join to the winning run and publishes where it went", async () => {
  mocks.hooks.add(keyToken);

  await forwardJoinStep({
    source,
    key: "vercel/eve#7",
    bindingId: "binding-1",
    ackId: "ack-1",
  });

  expect(mocks.resumeHook).toHaveBeenCalledExactlyOnceWith(keyToken, {
    kind: "join",
    bindingId: "binding-1",
    ackId: "ack-1",
  });
  expect(mocks.writes).toEqual([
    { namespace: joinAckNamespace("ack-1"), value: { forwardedTo: "run-holding" } },
  ]);
});

it("publishes the run that took the forwarded join, not the run that lost the claim", async () => {
  mocks.hooks.add(keyToken);
  mocks.getHookByToken.mockResolvedValue({ token: keyToken, runId: "run-third" });

  await forwardJoinStep({
    source,
    key: "vercel/eve#7",
    bindingId: "binding-1",
    ackId: "ack-1",
  });

  expect(mocks.writes).toEqual([
    { namespace: joinAckNamespace("ack-1"), value: { forwardedTo: "run-third" } },
  ]);
});

it("publishes nothing when the winning run is already gone, so the owner joins again", async () => {
  await forwardJoinStep({
    source,
    key: "vercel/eve#7",
    bindingId: "binding-1",
    ackId: "ack-1",
  });

  expect(mocks.writes).toEqual([]);
});

it("adds a key to the subscription key index, and fails the step when the index refuses it", async () => {
  const add = vi.fn(async (_token: string) => {});
  setSubscriptionKeyIndex({
    isReady: async () => true,
    add,
    remove: async () => {},
    filterActive: async (tokens) => tokens,
  });
  try {
    await indexKeyStep("token-1");
    expect(add).toHaveBeenCalledExactlyOnceWith("token-1");

    add.mockRejectedValueOnce(new Error("redis down"));
    await expect(indexKeyStep("token-2")).rejects.toThrow("redis down");
  } finally {
    setSubscriptionKeyIndex(undefined);
  }
});

it("removes a key from the subscription key index without failing when the index refuses", async () => {
  const logging = vi.spyOn(console, "error").mockImplementation(() => {});
  const remove = vi.fn(async (_token: string) => {});
  setSubscriptionKeyIndex({
    isReady: async () => true,
    add: async () => {},
    remove,
    filterActive: async (tokens) => tokens,
  });
  try {
    await unindexKeyStep("token-1");
    expect(remove).toHaveBeenCalledExactlyOnceWith("token-1");

    remove.mockRejectedValueOnce(new Error("redis down"));
    await expect(unindexKeyStep("token-2")).resolves.toBeUndefined();
  } finally {
    setSubscriptionKeyIndex(undefined);
    logging.mockRestore();
  }
});

it("does nothing for the key index steps when no index is installed", async () => {
  await expect(indexKeyStep("token-1")).resolves.toBeUndefined();
  await expect(unindexKeyStep("token-1")).resolves.toBeUndefined();
});

it("filters pre-1.28 unscoped channel subscription fanout and delivery to the owning hosted agent without consuming foreign seen IDs", async () => {
  const onEvent = vi.fn(async () => "delivered");
  useSubscriptions(onEvent);
  const legacyBinding: SubscriptionBinding = {
    ...binding,
    id: "binding-legacy-alpha",
    sessionId: "wrun_pre128_sub_alpha",
    source: {
      event: "checks_finished",
      input: { pull: 7 },
      key: channelEventKey("checks_finished", { pull: 7 }),
      kind: "channel",
      name: "github",
      ttlMs: null,
    },
  };
  const ownerToken = subscriptionHookToken(legacyBinding.id);
  mocks.hooks.add(ownerToken);
  mocks.getHookByToken.mockImplementation(async (token: string) => {
    if (token === ownerToken) {
      return { metadata: Promise.resolve(legacyBinding), runId: "run-legacy-owner", token };
    }
    throw notFound();
  });
  mocks.getWorldRun.mockResolvedValue({
    attributes: { [EVE_TYPE_ATTRIBUTE]: "session", [EVE_VERSION_ATTRIBUTE]: "1.27.0" },
    runId: "wrun_pre128_sub_alpha",
  });

  const betaEvent = {
    data: {},
    id: "evt_shared",
    origin: {
      compiledArtifactsSource: {
        agentId: "route:/eve/beta",
        appRoot: "/virtual",
        kind: "disk" as const,
        legacyAgentNames: ["beta"],
      },
      deploymentId: "dpl_beta",
    },
  };
  const alphaEvent = {
    data: {},
    id: "evt_shared",
    origin: {
      compiledArtifactsSource: {
        agentId: "route:/eve/alpha",
        appRoot: "/virtual",
        kind: "disk" as const,
        legacyAgentNames: ["alpha"],
      },
      deploymentId: "dpl_alpha",
    },
  };

  await withSessionLineStream(
    "wrun_pre128_sub_alpha",
    [
      {
        data: { runtime: { agentId: "alpha", agentName: "alpha", eveVersion: "1.27.0" } },
        type: "session.started",
      },
    ],
    async () => {
      await expect(
        fanOutEventStep({ bindingIds: [legacyBinding.id], event: betaEvent }),
      ).resolves.toEqual([]);
      expect(mocks.resumeHook).not.toHaveBeenCalled();

      await expect(
        fanOutEventStep({ bindingIds: [legacyBinding.id], event: alphaEvent }),
      ).resolves.toEqual([]);
      expect(mocks.resumeHook).toHaveBeenCalledExactlyOnceWith(ownerToken, {
        event: alphaEvent,
        kind: "delivery",
      });

      await dispatchSubscriptionStep({ binding: legacyBinding, event: betaEvent });
      expect(onEvent).not.toHaveBeenCalled();

      await dispatchSubscriptionStep({ binding: legacyBinding, event: alphaEvent });
      expect(onEvent).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          event: expect.objectContaining({ id: "evt_shared" }),
        }),
      );
    },
  );
});
