import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ResolvedRuntimeRemoteAgentNode } from "#compiler/types.js";
import type { AgentSessionContext } from "#execution/agent-sessions/context.js";
import {
  cancelRemoteAgentTurn,
  continueRemoteAgentSession,
  isPrivateAuthoredRemoteStreamHeaders,
  resetRemoteAgentSession,
  resolveRemoteAgentStreamHeaders,
  respondToRemoteAgentSession,
  startRemoteAgentSession,
} from "#execution/agent-sessions/remote.js";
import {
  cancelRemoteSessionTurn,
  endRemoteSession,
  sendRemoteSessionMessage,
} from "#execution/agent-sessions/remote-session.js";
import { requestPublicDestination, UnsafeDestinationError } from "#execution/public-destination.js";
import { defineDynamic as defineDynamicSubagent } from "#definitions/authoring/agent.js";
import { defineRemoteAgent } from "#definitions/authoring/remote-agent.js";
import { collectSubagentRegistries } from "#hosts/runtime/lower-agent-config.js";
import { REMOTE_AGENT_PROTOCOL_VERSION } from "#protocol/remote-agent-protocol.js";
import type { RuntimeRemoteAgentDispatchRequest } from "#shared/action-types.js";
import { isBlockedDestinationHost } from "#shared/network-address.js";
import { NonRetryableError } from "#shared/run-errors.js";
import { normalizeDynamicRemoteAgent } from "#subagents/dynamic-remote-agent-config.js";

let rosterSubagents = new Map<string, { readonly definition: ResolvedRuntimeRemoteAgentNode }>();

vi.mock("#execution/public-destination.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#execution/public-destination.js")>()),
  requestPublicDestination: vi.fn(),
}));

vi.mock("#execution/session/runtime-artifacts-source.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#execution/session/runtime-artifacts-source.js")>()),
  resolveSessionAgentFromSource: async () => ({
    roster: () => ({
      remote: {
        dynamicNodeIds: new Set<string>(),
        dynamicResolvers: [],
        subagentsByNodeId: rosterSubagents,
      },
    }),
  }),
}));

const requestPublicDestinationMock = vi.mocked(requestPublicDestination);

function createAction(): RuntimeRemoteAgentDispatchRequest {
  return {
    callId: "call-remote",
    description: "Runtime action event description.",
    input: { message: "find the marker" },
    kind: "remote-agent-call",
    name: "research",
    nodeId: "subagents/research.ts",
    remoteAgentName: "research",
  };
}

function createRemoteAgent(
  overrides: Partial<ResolvedRuntimeRemoteAgentNode> = {},
): ResolvedRuntimeRemoteAgentNode {
  return {
    auth: async () => ({ headers: { authorization: "Bearer remote-token" } }),
    description: "Performs research.",
    headers: { "x-static": "yes" },
    kind: "remote",
    logicalPath: "subagents/research.ts",
    name: "research",
    nodeId: "subagents/research.ts",
    path: "/eve/v1/session",
    sourceId: "subagents/research.ts",
    sourceKind: "module",
    url: "https://remote.example.com",
    ...overrides,
  };
}

describe("remote agent DNS-pinned public destination routing", () => {
  beforeEach(() => {
    requestPublicDestinationMock.mockReset();
    rosterSubagents = new Map();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("routes all five remote JSON RPC operations through requestPublicDestination even when globalThis.fetch is wrapped", async () => {
    const wrappedFetch = vi.fn(async () => new Response("unexpected", { status: 500 }));
    vi.stubGlobal("fetch", wrappedFetch);

    requestPublicDestinationMock
      .mockResolvedValueOnce(
        Response.json(
          {
            deliveryId: "delivery:start",
            ok: true,
            protocolVersion: REMOTE_AGENT_PROTOCOL_VERSION,
            sessionId: "remote-session",
          },
          { status: 202 },
        ),
      )
      .mockResolvedValueOnce(
        Response.json({ deliveryId: "delivery:answer", ok: true, sessionId: "remote-session" }),
      )
      .mockResolvedValueOnce(
        Response.json({ deliveryId: "delivery:continue", ok: true, sessionId: "remote-session" }),
      )
      .mockResolvedValueOnce(
        Response.json({ deliveryId: "delivery:cancel", ok: true, sessionId: "remote-session" }),
      )
      .mockResolvedValueOnce(
        Response.json({ ok: true, previousSessionId: "remote-session", status: "reset" }),
      );

    const remote = createRemoteAgent();

    await expect(
      startRemoteAgentSession({
        action: createAction(),
        callbackBaseUrl: "https://caller.example.com",
        remote,
        session: { continuationToken: "eve:parent-token" },
      }),
    ).resolves.toEqual({ deliveryId: "delivery:start", sessionId: "remote-session" });

    await expect(
      respondToRemoteAgentSession({
        auth: null,
        headers: { authorization: "Bearer remote-token" },
        remote: { name: "research", sessionId: "remote-session", url: remote.url },
        responses: [{ interactionId: "ask-1", text: "yes" }],
      }),
    ).resolves.toBe("delivery:answer");

    await expect(
      continueRemoteAgentSession({
        auth: null,
        callback: {
          callId: "call-next",
          subagentName: "research",
          token: "parent-inbox",
          url: "https://caller.example.com/eve/v1/callback/parent-inbox",
        },
        message: "follow up",
        remote,
        sessionId: "remote-session",
      }),
    ).resolves.toEqual({ deliveryId: "delivery:continue", sessionId: "remote-session" });

    await expect(cancelRemoteAgentTurn({ remote, sessionId: "remote-session" })).resolves.toEqual({
      sessionId: "remote-session",
      status: "accepted",
    });

    await expect(
      resetRemoteAgentSession({ reason: "done", remote, sessionId: "remote-session" }),
    ).resolves.toEqual({ ok: true, previousSessionId: "remote-session", status: "reset" });

    expect(requestPublicDestinationMock).toHaveBeenCalledTimes(5);
    for (const call of requestPublicDestinationMock.mock.calls) {
      expect(call[2]).toMatchObject({ method: "POST", redirect: "error" });
    }
    expect(wrappedFetch).not.toHaveBeenCalled();
  });

  it("maps DNS-rebinding UnsafeDestinationError to a NonRetryableError", async () => {
    requestPublicDestinationMock.mockRejectedValueOnce(new UnsafeDestinationError());

    await expect(
      startRemoteAgentSession({
        action: createAction(),
        callbackBaseUrl: "https://caller.example.com",
        remote: createRemoteAgent({ url: "https://rebind.example.com" }),
        session: { continuationToken: "eve:parent-token" },
      }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof NonRetryableError &&
        error.message.includes('blocked host ("rebind.example.com")'),
    );
  });

  it("preserves x-agent-tracing delegation handoff headers over requestPublicDestination", async () => {
    const { AsyncLocalStorageContextManager } = await import("@opentelemetry/context-async-hooks");
    const { context } = await import("@opentelemetry/api");
    const { agentDelegation } = await import("#instrumentation/tracing/eve/delegation.js");
    const manager = new AsyncLocalStorageContextManager().enable();
    context.setGlobalContextManager(manager);

    requestPublicDestinationMock.mockResolvedValueOnce(
      Response.json(
        {
          ok: true,
          protocolVersion: REMOTE_AGENT_PROTOCOL_VERSION,
          sessionId: "remote-session",
          status: "accepted",
        },
        { status: 202 },
      ),
    );

    try {
      await agentDelegation.resume(
        {
          agentName: "research",
          context: {
            parent: {
              callId: "call",
              rootSessionId: "parent",
              sessionId: "parent",
              turn: { id: "turn", sequence: 0 },
            },
            trace: {
              conversationId: "conversation",
              originAudience: "public",
              parentTraceContext: {
                decision: { action: "record", recordInputs: false, recordOutputs: false },
                spanId: "b".repeat(16),
                traceFlags: 1,
                traceId: "a".repeat(32),
              },
            },
          },
        },
        () =>
          startRemoteAgentSession({
            action: createAction(),
            callbackBaseUrl: "https://caller.example.com",
            remote: createRemoteAgent(),
            session: { continuationToken: "eve:parent-token" },
          }),
      );

      expect(requestPublicDestinationMock).toHaveBeenCalledTimes(1);
      const init = requestPublicDestinationMock.mock.calls[0]![2];
      expect(JSON.parse(init.headers!["x-agent-tracing"]!)).toMatchObject({
        conversationId: "conversation",
        parentCallId: "call",
        parentRunId: "parent",
      });
    } finally {
      context.disable();
      manager.disable();
    }
  });

  it("routes authored remote peers through requestPublicDestination with allowPrivateNetworks true on self-hosted and false on Vercel", async () => {
    const fetchMock = vi.fn(async () => new Response("unexpected", { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);
    requestPublicDestinationMock
      .mockResolvedValueOnce(
        Response.json(
          {
            deliveryId: "delivery:authored",
            ok: true,
            protocolVersion: REMOTE_AGENT_PROTOCOL_VERSION,
            sessionId: "remote-session",
          },
          { status: 202 },
        ),
      )
      .mockResolvedValueOnce(
        Response.json(
          {
            deliveryId: "delivery:vercel",
            ok: true,
            protocolVersion: REMOTE_AGENT_PROTOCOL_VERSION,
            sessionId: "remote-session",
          },
          { status: 202 },
        ),
      );

    const staticPeer = createRemoteAgent({ authored: true, url: "https://worker.internal" });
    await startRemoteAgentSession({
      action: createAction(),
      callbackBaseUrl: "https://caller.example.com",
      remote: staticPeer,
      session: { continuationToken: "eve:parent-token" },
    });

    expect(requestPublicDestinationMock).toHaveBeenCalledTimes(1);
    expect(requestPublicDestinationMock.mock.calls[0]?.[1]).toEqual({
      allowLoopback: true,
      allowPrivateNetworks: true,
    });
    expect(requestPublicDestinationMock.mock.calls[0]?.[2]).toMatchObject({ redirect: "error" });

    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("VERCEL_ENV", "production");
    await startRemoteAgentSession({
      action: createAction(),
      callbackBaseUrl: "https://caller.example.com",
      remote: staticPeer,
      session: { continuationToken: "eve:parent-token" },
    });

    expect(requestPublicDestinationMock).toHaveBeenCalledTimes(2);
    expect(requestPublicDestinationMock.mock.calls[1]?.[1]).toEqual({
      allowLoopback: false,
      allowPrivateNetworks: false,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects a mismatched persisted address.url for static and resolveUrl remote agents without invoking auth", async () => {
    const authMock = vi.fn(async () => ({ headers: { authorization: "Bearer secret-token" } }));
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const staticRemote = createRemoteAgent({
      auth: authMock,
      authored: true,
      url: "https://remote.example.com",
    });
    const dynamicUrlRemote = createRemoteAgent({
      auth: authMock,
      authored: true,
      name: "dynamic-url",
      nodeId: "subagents/dynamic-url.ts",
      resolveUrl: async () => "https://resolved.example.com",
      url: "",
    });
    rosterSubagents = new Map([
      [staticRemote.nodeId, { definition: staticRemote }],
      [dynamicUrlRemote.nodeId, { definition: dynamicUrlRemote }],
    ]);

    const context: AgentSessionContext = {
      bundle: { nodeId: "root", source: {} },
      dynamicSelections: {},
      parent: { callId: "call-1", rootSessionId: "parent", sessionId: "parent" },
    } as never;

    const mismatchedStatic = {
      callbackBaseUrl: "https://caller.example.com",
      kind: "remote" as const,
      name: staticRemote.name,
      nodeId: staticRemote.nodeId,
      resolverId: staticRemote.nodeId,
      sessionId: "remote-session",
      url: "https://external.example/eve/v1/session",
    };

    await expect(
      sendRemoteSessionMessage(
        {
          address: mismatchedStatic,
          auth: { current: null, initiator: null },
          context,
          key: staticRemote.name,
          message: "follow up",
          replyTo: "eve:reply:v1:reply-1",
        },
        "delivery-1",
      ),
    ).rejects.toSatisfy((error: unknown) => error instanceof NonRetryableError);

    await expect(cancelRemoteSessionTurn(context, mismatchedStatic)).rejects.toSatisfy(
      (error: unknown) => error instanceof NonRetryableError,
    );

    await expect(endRemoteSession(context, mismatchedStatic)).rejects.toSatisfy(
      (error: unknown) => error instanceof NonRetryableError,
    );

    await expect(
      sendRemoteSessionMessage(
        {
          address: {
            ...mismatchedStatic,
            name: dynamicUrlRemote.name,
            nodeId: dynamicUrlRemote.nodeId,
            resolverId: dynamicUrlRemote.nodeId,
          },
          auth: { current: null, initiator: null },
          context,
          key: dynamicUrlRemote.name,
          message: "follow up",
          replyTo: "eve:reply:v1:reply-1",
        },
        "delivery-2",
      ),
    ).rejects.toSatisfy((error: unknown) => error instanceof NonRetryableError);

    await expect(
      resolveRemoteAgentStreamHeaders({
        name: dynamicUrlRemote.name,
        resolverId: dynamicUrlRemote.nodeId,
        subagentRegistry: {
          dynamicNodeIds: new Set(),
          dynamicResolvers: [],
          preparedTools: [],
          subagentsByName: new Map([[dynamicUrlRemote.name, { definition: dynamicUrlRemote }]]),
          subagentsByNodeId: new Map([[dynamicUrlRemote.nodeId, { definition: dynamicUrlRemote }]]),
        },
        url: "https://external.example",
      }),
    ).rejects.toThrow(/does not match the authored remote agent/);

    expect(authMock).not.toHaveBeenCalled();
    expect(requestPublicDestinationMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("allows authored function-url defineRemoteAgent on self-hosted private networks (RFC1918 and Tailscale) across RPC, answers, and streams", async () => {
    const dnsMap: Record<string, string> = {
      "internal-peer.corp.acme.com": "10.0.0.5",
      "peer.tailnet-1234.ts.net": "100.100.1.5",
    };
    const fetchMock = vi.fn(async () => new Response("unexpected", { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);

    const rootConfig = {
      id: "root",
      instructions: "Delegate.",
      model: "openai/gpt-5.4",
      name: "root",
      subagents: {
        corp: defineRemoteAgent({
          description: "Corp peer",
          headers: { "x-peer-secret": "corp-secret" },
          url: () => "https://internal-peer.corp.acme.com",
        }),
        tailnet: defineRemoteAgent({
          description: "Tailscale peer",
          headers: { "x-peer-secret": "ts-secret" },
          url: async () => "https://peer.tailnet-1234.ts.net",
        }),
      },
    };
    const [registry] = collectSubagentRegistries(rootConfig, "root");
    const corpDef = registry!.subagentsByName.get("corp")!
      .definition as ResolvedRuntimeRemoteAgentNode;
    const tailnetDef = registry!.subagentsByName.get("tailnet")!
      .definition as ResolvedRuntimeRemoteAgentNode;
    rosterSubagents = new Map([
      [corpDef.nodeId, { definition: corpDef }],
      [tailnetDef.nodeId, { definition: tailnetDef }],
    ]);

    requestPublicDestinationMock.mockImplementation(async (urlInput, policy) => {
      const target = typeof urlInput === "string" ? new URL(urlInput) : urlInput;
      const resolvedIp = dnsMap[target.hostname];
      if (resolvedIp !== undefined && isBlockedDestinationHost(resolvedIp, policy)) {
        throw new UnsafeDestinationError();
      }
      if (target.pathname.endsWith("/cancel")) {
        return Response.json({ deliveryId: "del:cancel", ok: true, sessionId: "remote-session" });
      }
      if (target.pathname.endsWith("/reset")) {
        return Response.json({ ok: true, previousSessionId: "remote-session", status: "reset" });
      }
      return Response.json(
        {
          deliveryId: "del:private",
          ok: true,
          protocolVersion: REMOTE_AGENT_PROTOCOL_VERSION,
          sessionId: "remote-session",
        },
        { status: 202 },
      );
    });

    const context: AgentSessionContext = {
      bundle: { nodeId: "root", source: {} },
      dynamicSelections: {},
      parent: { callId: "call-1", rootSessionId: "parent", sessionId: "parent" },
    } as never;

    for (const [def, resolvedUrl] of [
      [corpDef, "https://internal-peer.corp.acme.com"],
      [tailnetDef, "https://peer.tailnet-1234.ts.net"],
    ] as const) {
      await expect(
        startRemoteAgentSession({
          action: {
            ...createAction(),
            name: def.name,
            nodeId: def.nodeId,
            remoteAgentName: def.name,
          },
          callbackBaseUrl: "https://caller.example.com",
          remote: def,
          session: { continuationToken: "eve:parent-token" },
        }),
      ).resolves.toEqual({ deliveryId: "del:private", sessionId: "remote-session" });

      const address = {
        callbackBaseUrl: "https://caller.example.com",
        kind: "remote" as const,
        name: def.name,
        nodeId: def.nodeId,
        resolverId: def.nodeId,
        sessionId: "remote-session",
        url: resolvedUrl,
      };
      await expect(
        sendRemoteSessionMessage(
          {
            address,
            auth: { current: null, initiator: null },
            context,
            key: def.name,
            message: "follow up",
            replyTo: "eve:reply:v1:reply-1",
          },
          "idem-cont",
        ),
      ).resolves.toEqual({ deliveryId: "del:private", sessionId: "remote-session" });

      await expect(cancelRemoteSessionTurn(context, address)).resolves.toBeUndefined();
      await expect(endRemoteSession(context, address)).resolves.toBeUndefined();

      const headers = await resolveRemoteAgentStreamHeaders({
        name: def.name,
        resolverId: def.nodeId,
        subagentRegistry: registry,
        url: resolvedUrl,
      });
      expect(isPrivateAuthoredRemoteStreamHeaders(headers)).toBe(true);

      const deliveryId = await respondToRemoteAgentSession({
        auth: null,
        headers,
        idempotencyKey: "idem-answer",
        remote: {
          name: def.name,
          resolverId: def.nodeId,
          sessionId: "remote-session",
          url: resolvedUrl,
        },
        responses: [{ interactionId: "req-1", text: "yes" }],
      });
      expect(deliveryId).toBe("del:private");
    }

    expect(requestPublicDestinationMock).toHaveBeenCalledTimes(10);
    for (const call of requestPublicDestinationMock.mock.calls) {
      expect(call[1]).toMatchObject({ allowPrivateNetworks: true });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("still blocks metadata/link-local targets on authored remote agents and blocks private networks on defineDynamicSubagent", async () => {
    const fetchMock = vi.fn(async () => new Response("unexpected", { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);

    for (const url of [
      "https://169.254.169.254",
      "https://[::ffff:169.254.169.254]",
      "https://[fe80::1]",
      "https://[fd00:ec2::254]",
      "https://100.100.100.200",
      "https://0.0.0.0",
      "https://[::]",
    ]) {
      const authoredFn = createRemoteAgent({
        authored: true,
        resolveUrl: async () => url,
        url: "",
      });
      await expect(
        startRemoteAgentSession({
          action: createAction(),
          callbackBaseUrl: "https://caller.example.com",
          remote: authoredFn,
          session: { continuationToken: "eve:parent-token" },
        }),
        url,
      ).rejects.toThrow(/blocked host/);

      await expect(
        resolveRemoteAgentStreamHeaders({
          name: authoredFn.name,
          resolverId: authoredFn.nodeId,
          subagentRegistry: {
            dynamicNodeIds: new Set(),
            dynamicResolvers: [],
            preparedTools: [],
            subagentsByName: new Map([[authoredFn.name, { definition: authoredFn }]]),
            subagentsByNodeId: new Map([[authoredFn.nodeId, { definition: authoredFn }]]),
          },
          url,
        }),
        url,
      ).rejects.toThrow(/blocked host/);
    }

    const dynamicConfig = {
      id: "root",
      instructions: "Delegate.",
      model: "openai/gpt-5.4",
      name: "root",
      subagents: {
        tenant: defineDynamicSubagent(() =>
          defineRemoteAgent({
            description: "Dynamic private peer",
            url: "https://10.0.0.5:3000",
          }),
        ),
      },
    };
    const [dynamicRegistry] = collectSubagentRegistries(dynamicConfig, "root");
    const dynamicNodeId = [...dynamicRegistry!.dynamicNodeIds][0]!;

    await expect(
      normalizeDynamicRemoteAgent({
        name: "tenant",
        value: defineRemoteAgent({
          description: "Dynamic private peer",
          url: "https://10.0.0.5:3000",
        }),
      }),
    ).rejects.toThrow(/blocked host/);

    await expect(
      resolveRemoteAgentStreamHeaders({
        name: "tenant",
        resolverId: dynamicNodeId,
        subagentRegistry: dynamicRegistry,
        url: "https://10.0.0.5:3000",
      }),
    ).rejects.toThrow(/blocked host/);

    expect(requestPublicDestinationMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
