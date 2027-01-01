import { describe, expect, it, vi } from "vitest";

import type { Runtime } from "#channel/types.js";
import {
  resolveVercelOidcCurrentProject,
  withVercelOidcProjectResolver,
} from "#channel/auth/vercel-oidc-project.js";
import { buildChannelContext } from "#channel/session.js";
import type { ContextAccessor } from "#context/key.js";
import { ContinuationHookTokensKey, ContinuationTokenKey } from "#context/keys.js";
import {
  bindRequestToAgent,
  deriveHostedAgentId,
  isRequestBoundToAgent,
  requestMayReachSessionAgent,
  scopeRuntimeContinuations,
  scopeContinuationToken,
  servedAgentId,
  unscopeContinuationToken,
} from "#execution/request-agent.js";
import { eveGlobalRegistry } from "#shared/eve-global.js";

function request(): Request {
  return new Request("https://eve.test/");
}

describe("unscopeContinuationToken", () => {
  it.each(["slack:C1", "slack", "slack:C1:thread:@alpha"])(
    "undoes scopeContinuationToken for %s",
    (token) => {
      expect(
        unscopeContinuationToken(scopeContinuationToken(token, "tenant-1/alpha"), "tenant-1/alpha"),
      ).toBe(token);
    },
  );

  it("leaves a token scoped to another agent as it is", () => {
    expect(unscopeContinuationToken("slack@beta:C1", "alpha")).toBe("slack@beta:C1");
  });
});

describe("deriveHostedAgentId", () => {
  it("keeps distinct route prefixes collision-free including /eve/eve, /eve/sales, and /sales", () => {
    const ids = [
      deriveHostedAgentId({ agentName: "sales", publicRoutePrefix: "/eve/eve" }),
      deriveHostedAgentId({ agentName: "sales", publicRoutePrefix: "/eve/sales" }),
      deriveHostedAgentId({ agentName: "sales", publicRoutePrefix: "/sales/" }),
      deriveHostedAgentId({ agentName: "sales", workspaceMember: true }),
    ];
    expect(ids).toEqual(["route:/eve/eve", "route:/eve/sales", "route:/sales", "workspace:sales"]);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("returns undefined for standalone builds without a distinct prefix or workspaceMember", () => {
    expect(deriveHostedAgentId({ agentName: "beta" })).toBeUndefined();
    expect(deriveHostedAgentId({ agentName: "beta", publicRoutePrefix: "/eve" })).toBeUndefined();
    expect(deriveHostedAgentId({ agentName: "  ", workspaceMember: true })).toBeUndefined();
  });
});

describe("servedAgentId", () => {
  it("names a materialized agent by its reference, not by where its files are", () => {
    expect(
      servedAgentId({ appRoot: "/tmp/a", kind: "disk", materializationRef: "agent-1@v2" }),
    ).toBe(servedAgentId({ appRoot: "/tmp/b", kind: "disk", materializationRef: "agent-1@v2" }));
  });

  it("keeps the name an agent is given across republished snapshots", () => {
    const v1 = servedAgentId({
      agentId: "tenant-1/alpha",
      appRoot: "/tmp/v1",
      kind: "disk",
      materializationRef: "alpha@v1",
    });
    const v2 = servedAgentId({
      agentId: "tenant-1/alpha",
      appRoot: "/tmp/v2",
      kind: "disk",
      materializationRef: "alpha@v2",
    });

    expect(v1).toBe("tenant-1/alpha");
    expect(v2).toBe(v1);
  });

  it("names an agent without a reference by its directory", () => {
    expect(servedAgentId({ appRoot: "/agents/a", kind: "disk" })).not.toBe(
      servedAgentId({ appRoot: "/agents/b", kind: "disk" }),
    );
  });
});

describe("requestMayReachSessionAgent", () => {
  it("does not check a request no route bound to an agent", () => {
    expect(requestMayReachSessionAgent(request(), "ref:other")).toBe(true);
  });

  it("admits a served request only to sessions of its own agent", () => {
    const bound = request();
    bindRequestToAgent(bound, "ref:served");

    expect(requestMayReachSessionAgent(bound, "ref:served")).toBe(true);
    expect(requestMayReachSessionAgent(bound, "ref:other")).toBe(false);
    expect(requestMayReachSessionAgent(bound, undefined)).toBe(false);
  });

  it("admits the deployment's own request only to sessions recorded with no served agent", () => {
    const bound = request();
    bindRequestToAgent(bound, undefined);

    expect(requestMayReachSessionAgent(bound, undefined)).toBe(true);
    expect(requestMayReachSessionAgent(bound, "ref:served")).toBe(false);
  });

  it("shares request agent and OIDC project bindings through eveGlobalRegistry across module boundaries", async () => {
    const bound = request();
    bindRequestToAgent(bound, "alpha");

    const sharedAgents = eveGlobalRegistry().get("eve.request-agents") as
      | WeakMap<Request, { readonly agent: string | undefined }>
      | undefined;
    expect(sharedAgents).toBeInstanceOf(WeakMap);
    expect(sharedAgents?.get(bound)).toEqual({ agent: "alpha" });
    expect(isRequestBoundToAgent(bound)).toBe(true);
    expect(requestMayReachSessionAgent(bound, undefined)).toBe(false);
    expect(requestMayReachSessionAgent(bound, "alpha")).toBe(true);

    const project = { projectId: "prj_shared", teamId: "team_shared" };
    await withVercelOidcProjectResolver(
      { request: bound, resolveCurrentProject: () => project },
      async () => {
        const sharedResolvers = eveGlobalRegistry().get("eve.vercel-oidc-project-resolvers") as
          | WeakMap<Request, unknown>
          | undefined;
        expect(sharedResolvers).toBeInstanceOf(WeakMap);
        expect(sharedResolvers?.has(bound)).toBe(true);
        expect(await resolveVercelOidcCurrentProject(bound)).toEqual(project);
      },
    );
    expect(await resolveVercelOidcCurrentProject(bound)).toBeUndefined();
  });
});

describe("scopeRuntimeContinuations", () => {
  it("keeps one agent's continuation tokens apart from another's", async () => {
    const runtime = {
      createSession: vi.fn(),
      dispatchContinuation: vi.fn(),
      dispatchSession: vi.fn(),
      getEventStream: vi.fn(),
      getLineStream: vi.fn(),
      getStreamTailIndex: vi.fn(),
      resolveContinuation: vi.fn(),
    } satisfies Runtime;
    const scoped = scopeRuntimeContinuations(runtime, "ref:served");

    await scoped.resolveContinuation("slack:thread-1", { runnable: true });
    await scoped.dispatchContinuation({
      command: { kind: "end" } as never,
      continuationToken: "slack:thread-1",
      successor: { continuationToken: "slack:thread-1" } as never,
    });
    await scoped.createSession({ continuationToken: "slack:thread-1" } as never);
    await scoped.createSession({} as never);

    const token = "slack@ref%3Aserved:thread-1";
    expect(runtime.resolveContinuation).toHaveBeenCalledWith(token, { runnable: true });
    expect(runtime.dispatchContinuation).toHaveBeenCalledWith({
      command: { kind: "end" },
      continuationToken: token,
      successor: { continuationToken: token },
    });
    expect(runtime.createSession).toHaveBeenNthCalledWith(1, { continuationToken: token });
    expect(runtime.createSession).toHaveBeenNthCalledWith(2, {});
  });

  it("keeps the scope and the namespace on an alias a channel adds", async () => {
    const runtime = {
      createSession: vi.fn(),
      dispatchContinuation: vi.fn(),
      dispatchSession: vi.fn(),
      getEventStream: vi.fn(),
      getLineStream: vi.fn(),
      getStreamTailIndex: vi.fn(),
      resolveContinuation: vi.fn(),
    } satisfies Runtime;
    await scopeRuntimeContinuations(runtime, "ref:served").createSession({
      continuationToken: "slack:thread-1",
    } as never);
    const started = vi.mocked(runtime.createSession).mock.calls[0]![0].continuationToken!;

    const values = new Map<unknown, unknown>([[ContinuationTokenKey, started]]);
    const accessor = {
      get: (key: unknown) => values.get(key),
      set: (key: unknown, update: unknown) => {
        const next = typeof update === "function" ? update(values.get(key)) : update;
        values.set(key, next);
        return next;
      },
    } as ContextAccessor;
    buildChannelContext(accessor).continuation?.alias("thread-2");

    expect(values.get(ContinuationTokenKey)).toBe("slack@ref%3Aserved:thread-2");
    expect(values.get(ContinuationHookTokensKey)).toEqual([
      "slack@ref%3Aserved:thread-1",
      "slack@ref%3Aserved:thread-2",
    ]);
    const scoped = scopeRuntimeContinuations(runtime, "ref:served");
    await scoped.resolveContinuation("slack:thread-2", { runnable: true });
    expect(runtime.resolveContinuation).toHaveBeenCalledWith("slack@ref%3Aserved:thread-2", {
      runnable: true,
    });
  });

  it("does not scope a token twice", async () => {
    const runtime = {
      createSession: vi.fn(),
      dispatchContinuation: vi.fn(),
      dispatchSession: vi.fn(),
      getEventStream: vi.fn(),
      getLineStream: vi.fn(),
      getStreamTailIndex: vi.fn(),
      resolveContinuation: vi.fn(),
    } satisfies Runtime;
    const scoped = scopeRuntimeContinuations(runtime, "tenant-1/alpha");

    await scoped.resolveContinuation("slack:thread-1", { runnable: true });
    const token = vi.mocked(runtime.resolveContinuation).mock.calls[0]![0];
    await scoped.resolveContinuation(token, { runnable: true });

    expect(token).toBe("slack@tenant-1%2Falpha:thread-1");
    expect(runtime.resolveContinuation).toHaveBeenLastCalledWith(token, { runnable: true });
  });

  it("finds a thread and admits its session after the agent's snapshot is republished", async () => {
    const v1 = servedAgentId({
      agentId: "tenant-1/alpha",
      appRoot: "/tmp/v1",
      kind: "disk",
      materializationRef: "alpha@v1",
    });
    const v2 = servedAgentId({
      agentId: "tenant-1/alpha",
      appRoot: "/tmp/v2",
      kind: "disk",
      materializationRef: "alpha@v2",
    });
    const runtime = {
      createSession: vi.fn(),
      dispatchContinuation: vi.fn(),
      dispatchSession: vi.fn(),
      getEventStream: vi.fn(),
      getLineStream: vi.fn(),
      getStreamTailIndex: vi.fn(),
      resolveContinuation: vi.fn(),
    } satisfies Runtime;

    await scopeRuntimeContinuations(runtime, v1).createSession({
      continuationToken: "slack:thread-1",
    } as never);
    await scopeRuntimeContinuations(runtime, v2).resolveContinuation("slack:thread-1", {
      runnable: true,
    });
    const started = vi.mocked(runtime.createSession).mock.calls[0]![0].continuationToken;
    expect(runtime.resolveContinuation).toHaveBeenCalledWith(started, { runnable: true });

    const republished = request();
    bindRequestToAgent(republished, v2);
    expect(requestMayReachSessionAgent(republished, v1)).toBe(true);

    const other = request();
    bindRequestToAgent(
      other,
      servedAgentId({ agentId: "tenant-2/alpha", appRoot: "/tmp/v2", kind: "disk" }),
    );
    expect(requestMayReachSessionAgent(other, v1)).toBe(false);
    await scopeRuntimeContinuations(runtime, "tenant-2/alpha").resolveContinuation(
      "slack:thread-1",
      { runnable: true },
    );
    expect(vi.mocked(runtime.resolveContinuation).mock.calls[1]![0]).not.toBe(started);
  });
});
