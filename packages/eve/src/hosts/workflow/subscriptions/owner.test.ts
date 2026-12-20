import { beforeEach, describe, expect, it, vi } from "vitest";

import { HookNotFoundError } from "#compiled/@workflow/errors/index.js";
import type { SubscriptionKeyIndex } from "./key-index.js";
import type { SubscriptionRuntimeTarget } from "#execution/subscriptions/runtime-target.js";
import type { SubscriptionBinding, SubscriptionOutcome } from "#execution/subscriptions/state.js";

const { hooks, runs, started, resumed, lookedUp, resumeTargets, deploymentLookups } = vi.hoisted(
  () => ({
    lookedUp: vi.fn((_token: string) => {}),
    resumeTargets: [] as unknown[],
    deploymentLookups: vi.fn(() => {}),
    hooks: new Map<string, { runId: string; metadata: unknown }>(),
    runs: new Map<string, { published: unknown[]; outcome: Promise<unknown> }>(),
    started: vi.fn(async (_reference: unknown, _args: unknown[]) => ({ runId: "start-run" })),
    resumed: vi.fn(async (_token: string, _value: unknown) => ({})),
  }),
);
vi.mock("#hosts/workflow/runtime/runtime.js", () => ({
  async getHookByToken(token: string) {
    lookedUp(token);
    const hook = hooks.get(token);
    if (hook === undefined) throw new HookNotFoundError(token);
    return { token, runId: hook.runId, metadata: Promise.resolve(hook.metadata) };
  },
  async resumeHook(target: string | { token: string }, value: unknown) {
    resumeTargets.push(target);
    const token = typeof target === "string" ? target : target.token;
    if (!hooks.has(token)) throw new HookNotFoundError(token);
    return resumed(token, value);
  },
  getRun(runId: string) {
    const run = runs.get(runId)!;
    return {
      getReadable: () =>
        Object.assign(
          new ReadableStream({
            async pull(controller) {
              controller.enqueue(await run.outcome);
              controller.close();
            },
          }),
          { getTailIndex: async () => run.published.length - 1 },
        ),
    };
  },
}));
vi.mock("#hosts/workflow/runtime/workflow-references.js", () => ({
  subscriptionWorkflowReference: { workflowId: "subscription" },
}));
vi.mock("#hosts/workflow/runtime/workflow-runtime.js", () => ({
  startWorkflowOnCurrentDeployment: started,
  resolveCurrentWorkflowDeploymentId: async () => {
    deploymentLookups();
    return "dpl_current";
  },
}));

const {
  deliverSubscriptionEvent,
  emitSubscriptionEvent,
  findSubscriptionOwner,
  retireSubscriptionOwner,
  startSubscriptionOwner,
} = await import("./owner.js");
const { subscriptionHookToken, subscriptionKeyHookToken } =
  await import("#execution/subscriptions/state.js");
const { setSubscriptionKeyIndex } = await import("./key-index.js");

const binding: SubscriptionBinding = {
  id: "binding-1",
  source: {
    kind: "channel",
    name: "github",
    event: "checks_finished",
    key: "vercel/eve#7",
    input: {},
    ttlMs: null,
  },
  sessionId: "session-1",
  executionPrincipal: "rui",
  auth: null,
};
const token = subscriptionHookToken(binding.id);
const bundle: SubscriptionRuntimeTarget = {
  channels: [],
  compiledArtifactsSource: { kind: "disk", appRoot: "/virtual/subscriptions" },
  connections: [],
};
const opened = { key: "vercel/eve#7", expiresAt: null };

function holdRun(runId: string) {
  let publish!: (value: unknown) => void;
  const run = {
    published: [] as unknown[],
    outcome: new Promise((resolve) => (publish = resolve)),
  };
  runs.set(runId, run);
  return (value: SubscriptionOutcome) => {
    run.published.push(value);
    publish(value);
  };
}

beforeEach(() => {
  hooks.clear();
  runs.clear();
  started.mockClear();
  resumed.mockClear();
  lookedUp.mockClear();
  deploymentLookups.mockClear();
  resumeTargets.length = 0;
  setSubscriptionKeyIndex(undefined);
});

it("starts the owner workflow and returns what the source opened once the outcome stream publishes it", async () => {
  holdRun("start-run")({ opened });

  expect(await startSubscriptionOwner(binding, bundle)).toEqual(opened);

  expect(started).toHaveBeenCalledExactlyOnceWith({ workflowId: "subscription" }, [
    { binding, serializedContext: expect.any(Object) },
  ]);
});

it("follows an ownerRunId outcome to the run that already owns the subscription", async () => {
  holdRun("start-run")({ ownerRunId: "owner-run" });
  holdRun("owner-run")({ opened });

  expect(await startSubscriptionOwner(binding, bundle)).toEqual(opened);
});

it("returns undefined when the caller stops waiting before the source answers", async () => {
  holdRun("start-run");
  const caller = new AbortController();
  const starting = startSubscriptionOwner(binding, bundle, caller.signal);
  caller.abort();
  expect(await starting).toBeUndefined();
});

it("throws the source's refusal with its status", async () => {
  holdRun("start-run")({ error: "not allowed", status: 403 });

  const refusal = await startSubscriptionOwner(binding, bundle).catch((error: unknown) => error);

  expect(refusal).toBeInstanceOf(Error);
  expect(refusal).toMatchObject({ message: "not allowed", status: 403 });
});

it("reports no owner when the subscription's hook is gone", async () => {
  expect(await findSubscriptionOwner(binding.id)).toBeUndefined();
});

it("reports a subscription still opening, then its later result", async () => {
  const publish = holdRun("owner-run");
  hooks.set(token, { runId: "owner-run", metadata: binding });

  expect(await findSubscriptionOwner(binding.id)).toEqual({ binding, opened: undefined });

  publish({ opened });
  expect(await findSubscriptionOwner(binding.id)).toEqual({ binding, opened });
});

it("hides an owner whose open was refused", async () => {
  holdRun("owner-run")({ error: "not allowed", status: 403 });
  hooks.set(token, { runId: "owner-run", metadata: binding });

  expect(await findSubscriptionOwner(binding.id)).toBeUndefined();
});

it("asks a running owner to retire, and reports one that has ended", async () => {
  expect(await retireSubscriptionOwner(binding.id)).toBe(false);
  hooks.set(token, { runId: "owner-run", metadata: binding });
  expect(await retireSubscriptionOwner(binding.id)).toBe(true);
  expect(resumed).toHaveBeenCalledExactlyOnceWith(token, { kind: "retire" });
});

const artifacts = { kind: "disk", appRoot: "/virtual/subscriptions" } as const;
const origin = { deploymentId: "dpl_current", compiledArtifactsSource: artifacts };

it("hands an event to the run holding the key, and reports a key nobody holds", async () => {
  const source = { kind: "channel", name: "github" } as const;
  const occurrence = { id: "e1", data: { ok: true } };
  expect(await emitSubscriptionEvent(source.name, ["vercel/eve#7"], occurrence, artifacts)).toBe(
    false,
  );

  const keyToken = subscriptionKeyHookToken(source, "vercel/eve#7");
  hooks.set(keyToken, { runId: "key-run", metadata: undefined });
  expect(await emitSubscriptionEvent(source.name, ["vercel/eve#7"], occurrence, artifacts)).toBe(
    true,
  );
  expect(resumed).toHaveBeenCalledExactlyOnceWith(keyToken, {
    kind: "emit",
    event: { ...occurrence, origin },
  });
  expect(await emitSubscriptionEvent(source.name, ["vercel/eve#8"], occurrence, artifacts)).toBe(
    false,
  );
});

it("hands an event straight to a watch's own hook, and reports a watch that has ended", async () => {
  const occurrence = { id: "e1", data: { ok: true } };
  const from = { kind: "channel", name: "github" } as const;
  expect(await deliverSubscriptionEvent(binding.id, from, occurrence, artifacts)).toBe(false);

  hooks.set(token, { runId: "owner-run", metadata: binding });
  expect(await deliverSubscriptionEvent(binding.id, from, occurrence, artifacts)).toBe(true);
  expect(resumed).toHaveBeenCalledExactlyOnceWith(token, {
    kind: "delivery",
    event: { ...occurrence, origin },
  });
});

it("refuses a delivery that names a source other than the one that owns the watch", async () => {
  const occurrence = { id: "e1", data: { ok: true } };
  hooks.set(token, { runId: "owner-run", metadata: binding });
  for (const from of [
    { kind: "connection", name: "github" },
    { kind: "channel", name: "slack" },
  ] as const)
    expect(await deliverSubscriptionEvent(binding.id, from, occurrence, artifacts)).toBe(false);
  expect(resumed).not.toHaveBeenCalled();
});

it("stamps the emitting deployment and bundle on the event, whatever the occurrence carries", async () => {
  const source = { kind: "channel", name: "github" } as const;
  const keyToken = subscriptionKeyHookToken(source, "vercel/eve#7");
  hooks.set(keyToken, { runId: "key-run", metadata: undefined });
  const forged = {
    id: "e1",
    data: { origin: { deploymentId: "dpl_attacker" } },
    origin: {
      deploymentId: "dpl_attacker",
      compiledArtifactsSource: { kind: "disk", appRoot: "/x" },
    },
  };

  await emitSubscriptionEvent(source.name, ["vercel/eve#7"], forged, artifacts);

  expect(resumed).toHaveBeenCalledExactlyOnceWith(keyToken, {
    kind: "emit",
    event: { ...forged, origin },
  });
});

describe("with a subscription key index", () => {
  const channel = { kind: "channel", name: "github" } as const;
  const occurrence = { id: "e1", data: { ok: true } };
  const keyToken = subscriptionKeyHookToken(channel, "vercel/eve#7");

  function indexOf(active: readonly string[], overrides: Partial<SubscriptionKeyIndex> = {}) {
    const index = {
      isReady: vi.fn(async () => true),
      add: vi.fn(async (_token: string) => {}),
      remove: vi.fn(async (_token: string) => {}),
      filterActive: vi.fn(async (tokens: readonly string[]) =>
        tokens.filter((token) => active.includes(token)),
      ),
      ...overrides,
    } satisfies SubscriptionKeyIndex;
    setSubscriptionKeyIndex(index);
    return index;
  }

  it("answers an event for a key nobody holds with no hook lookup and no deployment lookup", async () => {
    const index = indexOf([]);

    expect(await emitSubscriptionEvent("github", ["vercel/eve#7"], occurrence, artifacts)).toBe(
      false,
    );

    expect(index.filterActive).toHaveBeenCalledExactlyOnceWith([keyToken]);
    expect(lookedUp).not.toHaveBeenCalled();
    expect(deploymentLookups).not.toHaveBeenCalled();
    expect(resumed).not.toHaveBeenCalled();
  });

  it("delivers to a key the moment it is added, from the same index every container shares", async () => {
    const active = new Set<string>();
    indexOf([], {
      filterActive: async (tokens) => tokens.filter((token) => active.has(token)),
    });
    expect(await emitSubscriptionEvent("github", ["vercel/eve#7"], occurrence, artifacts)).toBe(
      false,
    );

    active.add(keyToken);
    hooks.set(keyToken, { runId: "key-run", metadata: undefined });
    expect(await emitSubscriptionEvent("github", ["vercel/eve#7"], occurrence, artifacts)).toBe(
      true,
    );
    expect(resumed).toHaveBeenCalledExactlyOnceWith(keyToken, {
      kind: "emit",
      event: { ...occurrence, origin },
    });
  });

  it("looks the hook up once for a matched event and resumes that hook, not its token", async () => {
    indexOf([keyToken]);
    hooks.set(keyToken, { runId: "key-run", metadata: undefined });

    expect(await emitSubscriptionEvent("github", ["vercel/eve#7"], occurrence, artifacts)).toBe(
      true,
    );

    expect(lookedUp).toHaveBeenCalledExactlyOnceWith(keyToken);
    expect(resumeTargets).toEqual([expect.objectContaining({ token: keyToken, runId: "key-run" })]);
  });

  it("resumes a matched event with one hook lookup when no index is configured", async () => {
    hooks.set(keyToken, { runId: "key-run", metadata: undefined });

    expect(await emitSubscriptionEvent("github", ["vercel/eve#7"], occurrence, artifacts)).toBe(
      true,
    );

    expect(lookedUp).toHaveBeenCalledExactlyOnceWith(keyToken);
    expect(resumeTargets).toEqual([expect.objectContaining({ token: keyToken })]);
  });

  it("drops the event for a key the index lists but whose hook is gone, without touching the index", async () => {
    const index = indexOf([keyToken]);

    expect(await emitSubscriptionEvent("github", ["vercel/eve#7"], occurrence, artifacts)).toBe(
      false,
    );

    expect(lookedUp).toHaveBeenCalledExactlyOnceWith(keyToken);
    expect(index.remove).not.toHaveBeenCalled();
    expect(deploymentLookups).not.toHaveBeenCalled();
  });

  it("keeps a key that a new run adds while an event for the old run's key is still being dropped", async () => {
    const active = new Set([keyToken]);
    indexOf([], {
      filterActive: async (tokens) => tokens.filter((token) => active.has(token)),
      remove: async (token) => {
        active.delete(token);
      },
    });
    lookedUp.mockImplementationOnce(() => active.add(keyToken));

    expect(await emitSubscriptionEvent("github", ["vercel/eve#7"], occurrence, artifacts)).toBe(
      false,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(active.has(keyToken)).toBe(true);
  });

  it("asks the index about every key of an emit at once and looks up only the live ones", async () => {
    const other = subscriptionKeyHookToken(channel, "vercel/eve");
    const third = subscriptionKeyHookToken(channel, "vercel");
    const index = indexOf([keyToken]);
    hooks.set(keyToken, { runId: "key-run", metadata: undefined });

    expect(
      await emitSubscriptionEvent(
        "github",
        ["vercel/eve#7", "vercel/eve", "vercel"],
        occurrence,
        artifacts,
      ),
    ).toBe(true);

    expect(index.filterActive).toHaveBeenCalledExactlyOnceWith([keyToken, other, third]);
    expect(lookedUp).toHaveBeenCalledExactlyOnceWith(keyToken);
    expect(deploymentLookups).toHaveBeenCalledOnce();
  });

  it("looks up every key of an emit when no index is configured, and builds the event once", async () => {
    setSubscriptionKeyIndex(undefined);
    hooks.set(keyToken, { runId: "key-run", metadata: undefined });
    hooks.set(subscriptionKeyHookToken(channel, "vercel/eve"), {
      runId: "other-run",
      metadata: undefined,
    });

    expect(
      await emitSubscriptionEvent(
        "github",
        ["vercel/eve#7", "vercel/eve", "vercel"],
        occurrence,
        artifacts,
      ),
    ).toBe(true);

    expect(lookedUp).toHaveBeenCalledTimes(3);
    expect(resumed).toHaveBeenCalledTimes(2);
    expect(deploymentLookups).toHaveBeenCalledOnce();
  });

  it.each([
    ["reports it is not ready", { isReady: async (): Promise<boolean> => false }, false],
    [
      "throws while filtering",
      {
        filterActive: async (): Promise<readonly string[]> => {
          throw new Error("redis down");
        },
      },
      true,
    ],
    [
      "throws while reporting readiness",
      {
        isReady: async (): Promise<boolean> => {
          throw new Error("redis down");
        },
      },
      true,
    ],
  ] as const)("falls back to the hook lookup when the index %s", async (_name, overrides, logs) => {
    const logging = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      indexOf([], overrides);
      hooks.set(keyToken, { runId: "key-run", metadata: undefined });

      expect(await emitSubscriptionEvent("github", ["vercel/eve#7"], occurrence, artifacts)).toBe(
        true,
      );
      expect(await emitSubscriptionEvent("github", ["vercel/eve#8"], occurrence, artifacts)).toBe(
        false,
      );

      expect(lookedUp).toHaveBeenCalledTimes(2);
      expect(logging.mock.calls.length > 0).toBe(logs);
    } finally {
      logging.mockRestore();
    }
  });
});
