import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";

import { turnSteeredMessage } from "#connections/runtime/identity-hold.js";
import { defineAgent } from "#definitions/authoring/agent.js";
import { defineDynamic } from "#dynamic/definition.js";
import { defineInstructions } from "#definitions/authoring/instructions.js";
import { registerCodeWorkflow } from "#execution/tools/workflow/code-workflows.js";
import { createServerAgent } from "#hosts/runtime/server-runtime.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { eveGlobal } from "#shared/eve-global.js";
import { NonRetryableError } from "#shared/run-errors.js";
import { EVE_SESSION_ROUTE_PATH } from "#protocol/routes.js";
import { createScriptedModel, textStreamResult } from "#testing/scripted-model.js";
import type { StubScope } from "#tool-stubs/types.js";
import { defineWorkflowTool, type WorkflowToolContext } from "#tools/workflow-definition.js";
import { createInProcessWorkflowRunsPort } from "./in-process-runs.js";

vi.mock("#execution/public-destination.js", () => ({
  UnsafeDestinationError: class UnsafeDestinationError extends Error {},
  requestPublicDestination: vi.fn((url: string | URL, _policy: unknown, init?: RequestInit) =>
    fetch(url, init),
  ),
}));

describe("createInProcessWorkflowRunsPort", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("posts remote child sessions to the remote session route rather than a source filename", async () => {
    const requestedUrls: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      requestedUrls.push(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      return new Response(
        JSON.stringify({ deliveryId: "del_1", ok: true, sessionId: "remote_sess_1" }),
        {
          headers: { "content-type": "application/json", "x-eve-remote-protocol": "2" },
          status: 202,
        },
      );
    });
    const workflowId = `test:remote-path:${crypto.randomUUID()}`;
    registerCodeWorkflow(workflowId, async (_input: unknown, ctx: WorkflowToolContext) => {
      await ctx.agent("worker").send("hello");
      return "done";
    });
    const { close, port } = createInProcessWorkflowRunsPort({
      agentRuntime: {
        agents: { worker: { description: "Remote worker" } },
        callbackBaseUrl: () => "https://caller.example",
        cancel: async () => undefined,
        end: async () => undefined,
        remoteAgents: {
          worker: {
            description: "Remote worker",
            name: "worker",
            url: "https://worker.example",
          },
        },
        send: async () => ({ status: "completed" }),
      },
      onWake: () => undefined,
    });
    try {
      await port.start({
        auth: { current: null, initiator: null },
        callId: "call-remote-1",
        entry: { entryPoint: "execute" },
        hookToken: `hook:${crypto.randomUUID()}`,
        input: {},
        sequence: 0,
        sessionId: "sess-remote-1",
        stepIndex: 0,
        toolName: "delegate_remote",
        turnId: "turn_0",
        workflowId,
      });
      await vi.waitFor(() => {
        expect(requestedUrls.length).toBeGreaterThan(0);
      });
      expect(requestedUrls[0]).toBe(`https://worker.example${EVE_SESSION_ROUTE_PATH}`);
      expect(requestedUrls[0]).not.toContain("subagents/worker.ts");
    } finally {
      await close();
      fetchSpy.mockRestore();
    }
  });

  it("forwards extended toolStubs scope to workflow-launched child agents", async () => {
    const receivedStubs: Array<StubScope | undefined> = [];
    const workflowId = `test:child-stubs:${crypto.randomUUID()}`;
    registerCodeWorkflow(workflowId, async (_input: unknown, ctx: WorkflowToolContext) => {
      const turn = await ctx.agent("worker").send("check");
      return await turn.result();
    });
    const parentStubs: StubScope = {
      agentPath: "parent",
      rootSessionId: "sess-stubs-1",
      rules: [
        {
          id: "rule-1",
          outcome: { response: { stubbed: true } },
          tool: "worker/send_email",
        },
      ],
      token: "stub-token-1",
    };
    const { close, port } = createInProcessWorkflowRunsPort({
      agentRuntime: {
        agents: { worker: { description: "Local worker" } },
        cancel: async () => undefined,
        end: async () => undefined,
        readToolStubs: async () => parentStubs,
        send: async (_sessionId, _message, options) => {
          receivedStubs.push(options?.toolStubs);
          return { reply: "ok", status: "completed" };
        },
      },
      onWake: () => undefined,
    });
    try {
      await port.start({
        auth: { current: null, initiator: null },
        callId: "call-stubs-1",
        entry: { entryPoint: "execute" },
        hookToken: `hook:${crypto.randomUUID()}`,
        input: {},
        sequence: 0,
        sessionId: "sess-stubs-1",
        stepIndex: 0,
        toolName: "delegate_local",
        turnId: "turn_0",
        workflowId,
      });
      await vi.waitFor(() => {
        expect(receivedStubs).toHaveLength(1);
      });
      expect(receivedStubs[0]).toEqual({
        ...parentStubs,
        agentPath: "parent/worker",
      });
    } finally {
      await close();
    }
  });

  it("pins remote cancel and reset cleanup to the opened session URL when resolveUrl changes", async () => {
    let activeUrl = "https://deploy-a.example";
    const requestedUrls: string[] = [];
    const cancelled = Promise.withResolvers<void>();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requestedUrls.push(url);
      if (url.endsWith("/cancel")) {
        cancelled.resolve();
        return new Response(JSON.stringify({ sessionId: "remote_sess_a", status: "accepted" }), {
          headers: { "content-type": "application/json" },
          status: 200,
        });
      }
      if (url.endsWith("/reset")) {
        return new Response(
          JSON.stringify({ previousSessionId: "remote_sess_a", status: "reset" }),
          {
            headers: { "content-type": "application/json" },
            status: 200,
          },
        );
      }
      return new Response(
        JSON.stringify({
          deliveryId: "del_a",
          ok: true,
          protocolVersion: 3,
          sessionId: "remote_sess_a",
        }),
        {
          headers: { "content-type": "application/json" },
          status: 202,
        },
      );
    });
    const controller = new AbortController();
    const workflowId = `test:remote-pin:${crypto.randomUUID()}`;
    registerCodeWorkflow(workflowId, async (_input: unknown, ctx: WorkflowToolContext) => {
      const worker = ctx.agent("worker");
      await worker.send("hello", { signal: controller.signal });
      activeUrl = "https://deploy-b.example";
      controller.abort();
      await cancelled.promise;
      return "cancelled";
    });
    const { close, port } = createInProcessWorkflowRunsPort({
      agentRuntime: {
        agents: { worker: { description: "Remote worker" } },
        callbackBaseUrl: () => "https://caller.example",
        cancel: async () => undefined,
        end: async () => undefined,
        remoteAgents: {
          worker: {
            description: "Remote worker",
            name: "worker",
            resolveUrl: () => activeUrl,
            url: "",
          },
        },
        send: async () => ({ status: "completed" }),
      },
      onWake: () => undefined,
    });
    try {
      await port.start({
        auth: { current: null, initiator: null },
        callId: "call-pin-1",
        entry: { entryPoint: "execute" },
        hookToken: `hook:${crypto.randomUUID()}`,
        input: {},
        sequence: 0,
        sessionId: "sess-pin-1",
        stepIndex: 0,
        toolName: "delegate_remote",
        turnId: "turn_0",
        workflowId,
      });
      await vi.waitFor(() => {
        expect(requestedUrls).toEqual([
          `https://deploy-a.example${EVE_SESSION_ROUTE_PATH}`,
          `https://deploy-a.example${EVE_SESSION_ROUTE_PATH}/remote_sess_a/cancel`,
          `https://deploy-a.example${EVE_SESSION_ROUTE_PATH}/remote_sess_a/reset`,
        ]);
      });
    } finally {
      await close();
      fetchSpy.mockRestore();
    }
  });

  it("preserves ctx.session.parent for workflow-launched subagents and resolves targets for resolver-backed createAgent", async () => {
    const workflowId = `test:resolver-parent:${crypto.randomUUID()}`;
    const workflowFn = Object.assign(
      async (_input: Record<string, unknown>, ctx: WorkflowToolContext) => {
        const turn = await ctx.agent("worker").send("ping");
        const reply = await turn.result();
        return { workerReply: reply };
      },
      { workflowId },
    );
    registerCodeWorkflow(workflowId, workflowFn);

    const observedParents: Array<
      { readonly rootSessionId: string; readonly sessionId: string } | undefined
    > = [];
    const parentModel = createScriptedModel([
      { toolCall: { id: "call_wf_1", input: {}, name: "run_worker" } },
      { text: "Parent done." },
    ]);
    const workerModel = createScriptedModel([{ text: "pong" }]);

    const agent = createServerAgent(
      async () => ({
        defaultTools: false,
        model: parentModel.model,
        modelContextWindowTokens: 128_000,
        subagents: {
          worker: {
            defaultTools: false,
            description: "Worker subagent.",
            instructions: defineDynamic((ctx) => {
              observedParents.push(
                ctx.session.parent !== undefined
                  ? {
                      rootSessionId: ctx.session.parent.rootSessionId,
                      sessionId: ctx.session.parent.sessionId,
                    }
                  : undefined,
              );
              return defineInstructions({ content: "Reply with pong." });
            }),
            model: workerModel.model,
            modelContextWindowTokens: 128_000,
          },
        },
        tools: {
          run_worker: defineWorkflowTool({
            description: "Delegate to worker.",
            execute: workflowFn,
            inputSchema: { properties: {}, type: "object" },
          }),
        },
      }),
      {},
      { workflowRuns: true },
    );
    try {
      const result = await (await agent.session("parent-sess-1").send("Go")).result();
      expect(result.status).toBe("completed");
      expect(result.reply).toBe("Parent done.");
      expect(observedParents).toEqual([
        { rootSessionId: "parent-sess-1", sessionId: "parent-sess-1" },
      ]);
    } finally {
      await agent.close();
    }
  });

  it("preserves costUsd and marketCostUsd from workflow child usage in parent usage", async () => {
    const workflowId = `test:child-cost:${crypto.randomUUID()}`;
    const workflowFn = Object.assign(
      async (_input: Record<string, unknown>, ctx: WorkflowToolContext) => {
        const turn = await ctx.agent("worker").send("price check");
        return { reply: await turn.result() };
      },
      { workflowId },
    );
    registerCodeWorkflow(workflowId, workflowFn);

    const parentModel = createScriptedModel([
      { toolCall: { id: "call_cost_1", input: {}, name: "run_worker" } },
      { text: "Priced." },
    ]);
    const workerModel = markMockModel(
      new MockLanguageModelV4({
        doStream: async () => {
          const base = textStreamResult("quoted");
          const reader = base.stream.getReader();
          return {
            ...base,
            stream: new ReadableStream({
              async pull(controller) {
                const next = await reader.read();
                if (next.done) {
                  controller.close();
                  return;
                }
                if (next.value.type === "finish") {
                  controller.enqueue({
                    ...next.value,
                    providerMetadata: { gateway: { cost: "1.25", marketCost: "1.50" } },
                  });
                } else {
                  controller.enqueue(next.value);
                }
              },
            }),
          };
        },
        modelId: "cost-worker",
        provider: "eve-test",
      }),
    );

    const agent = createServerAgent(
      {
        defaultTools: false,
        model: parentModel.model,
        modelContextWindowTokens: 128_000,
        subagents: {
          worker: {
            defaultTools: false,
            description: "Costed worker.",
            model: workerModel,
            modelContextWindowTokens: 128_000,
          },
        },
        tools: {
          run_worker: defineWorkflowTool({
            description: "Run costed worker.",
            execute: workflowFn,
            inputSchema: { properties: {}, type: "object" },
          }),
        },
      },
      {},
      { workflowRuns: true },
    );
    try {
      const delivery = await agent.session("cost-parent-1").send("Go");
      const result = await delivery.result();
      expect(result.status).toBe("completed");
      let observedCostUsd = 0;
      let observedMarketCostUsd = 0;
      for await (const event of delivery.stream()) {
        if (event.type === "usage.recorded") {
          observedCostUsd += event.data.usage.costUsd ?? 0;
          observedMarketCostUsd += event.data.usage.marketCostUsd ?? 0;
        }
      }
      expect(observedCostUsd).toBeCloseTo(1.25, 6);
      expect(observedMarketCostUsd).toBeCloseTo(1.5, 6);
    } finally {
      await agent.close();
    }
  });

  it("evicts and closes resolver-scoped child runtimes after workflow children end", async () => {
    const workflowId = `test:resolver-evict:${crypto.randomUUID()}`;
    const workflowFn = Object.assign(
      async (_input: Record<string, unknown>, ctx: WorkflowToolContext) => {
        const turn = await ctx.agent("worker").send("ping");
        return { reply: await turn.result() };
      },
      { workflowId },
    );
    registerCodeWorkflow(workflowId, workflowFn);

    const routeCount = (): number =>
      eveGlobal<{ readonly routes?: Set<unknown> }>("eve.hosts", () => ({})).routes?.size ?? 0;

    const seenResolverIds: string[] = [];
    const baselineBeforeAgent = routeCount();
    const agent = createServerAgent(
      async (sessionId) => {
        seenResolverIds.push(sessionId);
        const parentModel = createScriptedModel([
          { toolCall: { id: `call_${sessionId}`, input: {}, name: "run_worker" } },
          { text: `done:${sessionId}` },
        ]);
        const workerModel = createScriptedModel([{ text: `pong:${sessionId}` }]);
        return {
          defaultTools: false,
          model: parentModel.model,
          modelContextWindowTokens: 128_000,
          subagents: {
            worker: {
              defaultTools: false,
              description: "Worker.",
              model: workerModel.model,
              modelContextWindowTokens: 128_000,
            },
          },
          tools: {
            run_worker: defineWorkflowTool({
              description: "Delegate to worker.",
              execute: workflowFn,
              inputSchema: { properties: {}, type: "object" },
            }),
          },
        };
      },
      {},
      { workflowRuns: true },
    );
    try {
      for (let i = 1; i <= 5; i += 1) {
        const res = await (await agent.session(`parent-${i}`).send("Go")).result();
        expect(res.status).toBe("completed");
      }
      await vi.waitFor(() => {
        expect(routeCount()).toBe(baselineBeforeAgent + 2);
      });
      expect(seenResolverIds).toEqual(["parent-1", "parent-2", "parent-3", "parent-4", "parent-5"]);
    } finally {
      await agent.close();
    }
    expect(routeCount()).toBe(baselineBeforeAgent);
  });

  it("returns delivered receipt or gone from sendRemoteAnswer without throwing on 404", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ deliveryId: "child-del-1", ok: true, sessionId: "remote-sess-1" }),
          {
            headers: { "content-type": "application/json" },
            status: 202,
          },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "Session not found", ok: false }), {
          headers: { "content-type": "application/json" },
          status: 404,
        }),
      );
    const { close, port } = createInProcessWorkflowRunsPort({
      agentRuntime: {
        agents: { worker: { description: "Remote worker" } },
        cancel: async () => undefined,
        end: async () => undefined,
        remoteAgents: {
          worker: {
            description: "Remote worker",
            name: "worker",
            url: "https://worker.example",
          },
        },
        send: async () => ({ status: "completed" }),
      },
      onWake: () => undefined,
    });
    try {
      const remote = {
        name: "worker",
        sessionId: "remote-sess-1",
        url: "https://worker.example",
      };
      const delivered = await port.sendRemoteAnswer!(
        { hookToken: "remote-answer:run-1", runId: "run-1" },
        {
          idempotencyKey: "resp-1",
          remote,
          response: { interactionId: "ask-1", optionId: "approve" },
        },
      );
      expect(delivered).toEqual({ kind: "delivered", receipt: "child-del-1" });

      const gone = await port.sendRemoteAnswer!(
        { hookToken: "remote-answer:run-1", runId: "run-1" },
        {
          idempotencyKey: "resp-2",
          remote,
          response: { interactionId: "ask-1", optionId: "approve" },
        },
      );
      expect(gone).toEqual({ kind: "gone" });
    } finally {
      await close();
      fetchSpy.mockRestore();
    }
  });

  it("submits relayed child answers separately with each responder's own auth and null when absent", async () => {
    const alice = {
      attributes: {},
      authenticator: "test",
      issuer: "test",
      principalId: "alice",
      principalType: "user" as const,
    };
    const bob = {
      attributes: {},
      authenticator: "test",
      issuer: "test",
      principalId: "bob",
      principalType: "user" as const,
    };
    const respondCalls: Array<{
      readonly answers: readonly { readonly interactionId: string; readonly optionId?: string }[];
      readonly auth: unknown;
    }> = [];
    const relayTokens: string[] = [];
    const workflowId = `test:child-relay-auth:${crypto.randomUUID()}`;
    registerCodeWorkflow(workflowId, async (_input: unknown, ctx: WorkflowToolContext) => {
      const turn = await ctx.agent("worker").send("run gated");
      return await turn.result();
    });
    const { close, port } = createInProcessWorkflowRunsPort({
      agentRuntime: {
        agents: { worker: { description: "Worker" } },
        cancel: async () => undefined,
        end: async () => undefined,
        respond: async (_sessionId, answers, opts) => {
          respondCalls.push({ answers, auth: opts?.auth });
          return respondCalls.length < 3
            ? { interactions: [], status: "awaiting-input" }
            : { reply: "done", status: "completed" };
        },
        send: async (childSessionId) => ({
          interactions: [
            {
              data: {
                interactionId: "int-1",
                origin: { interactionId: "int-1", sessionId: childSessionId },
                request: { kind: "approval", prompt: "Approve 1?" },
                subject: { callId: "c1" },
              },
              meta: { at: new Date().toISOString(), position: { index: 0, line: 0 } },
              scope: { turnId: "turn_0" },
              type: "interaction.opened",
            },
            {
              data: {
                interactionId: "int-2",
                origin: { interactionId: "int-2", sessionId: childSessionId },
                request: { kind: "approval", prompt: "Approve 2?" },
                subject: { callId: "c2" },
              },
              meta: { at: new Date().toISOString(), position: { index: 1, line: 0 } },
              scope: { turnId: "turn_0" },
              type: "interaction.opened",
            },
          ],
          status: "awaiting-input",
        }),
      },
      onWake: (_sessionId, wake) => {
        const msg = wake.payload as {
          readonly kind?: string;
          readonly request?: {
            readonly event?: {
              readonly route?: { readonly childSessionInbox?: { readonly inbox?: string } };
            };
            readonly kind?: string;
          };
        };
        if (msg.kind === "request" && msg.request?.kind === "relay") {
          const inbox = msg.request.event?.route?.childSessionInbox?.inbox;
          if (inbox) relayTokens.push(inbox);
        }
      },
    });
    try {
      const addr = await port.start({
        auth: { current: alice, initiator: alice },
        callId: "call-relay-1",
        entry: { entryPoint: "execute" },
        hookToken: `hook:${crypto.randomUUID()}`,
        input: {},
        sequence: 0,
        sessionId: "sess-relay-auth",
        stepIndex: 0,
        toolName: "delegate",
        turnId: "turn_0",
        workflowId,
      });
      await vi.waitFor(() => {
        expect(relayTokens.length).toBe(1);
      });
      await port.send(
        { hookToken: relayTokens[0]!, runId: addr.runId },
        {
          kind: "answer",
          requestId: "int-1",
          responderAuth: bob,
          response: { optionId: "approve" },
        },
      );
      await port.send(
        { hookToken: relayTokens[0]!, runId: addr.runId },
        {
          kind: "answer",
          requestId: "int-2",
          response: { optionId: "approve" },
        },
      );
      await port.send(
        { hookToken: relayTokens[0]!, runId: addr.runId },
        {
          kind: "answer",
          requestId: "int-1",
          responderAuth: alice,
          response: { optionId: "approve" },
        },
      );
      await vi.waitFor(() => {
        expect(respondCalls).toHaveLength(3);
      });
      expect(respondCalls[0]).toEqual({
        answers: [{ interactionId: "int-1", optionId: "approve" }],
        auth: bob,
      });
      expect(respondCalls[1]).toEqual({
        answers: [{ interactionId: "int-2", optionId: "approve" }],
        auth: null,
      });
      expect(respondCalls[2]).toEqual({
        answers: [{ interactionId: "int-1", optionId: "approve" }],
        auth: alice,
      });
    } finally {
      await close();
    }
  });

  it("preserves initiator, steeredBy, and delegated classification into workflow runs and child dispatches", async () => {
    const alice = {
      attributes: {},
      authenticator: "test",
      issuer: "test",
      principalId: "alice",
      principalType: "user" as const,
    };
    const bob = {
      attributes: {},
      authenticator: "test",
      issuer: "test",
      principalId: "bob",
      principalType: "user" as const,
    };
    const sentOpts: Array<{
      readonly auth?: unknown;
      readonly initiator?: unknown;
      readonly steeredBy?: unknown;
    }> = [];
    const workflowId = `test:steer-delegated:${crypto.randomUUID()}`;
    let seenWorkflowSteered: readonly unknown[] | undefined;
    registerCodeWorkflow(workflowId, async (_input: unknown, ctx: WorkflowToolContext) => {
      seenWorkflowSteered = ctx.session.auth.steeredBy;
      const turn = await ctx.agent("worker").send("hi");
      return await turn.result();
    });
    const { close, port } = createInProcessWorkflowRunsPort({
      agentRuntime: {
        agents: { worker: { description: "Worker" } },
        cancel: async () => undefined,
        end: async () => undefined,
        send: async (_id, _msg, opts) => {
          sentOpts.push({
            auth: opts?.auth,
            initiator: opts?.initiator,
            steeredBy: opts?.steeredBy,
          });
          return { reply: "ok", status: "completed" };
        },
      },
      onWake: () => undefined,
    });
    try {
      await port.start({
        auth: { current: alice, initiator: alice, steeredBy: [bob] },
        callId: "call-steer-1",
        delegated: true,
        entry: { entryPoint: "execute" },
        hookToken: `hook:${crypto.randomUUID()}`,
        input: {},
        sequence: 0,
        sessionId: "sess-steer-1",
        stepIndex: 0,
        toolName: "delegate",
        turnId: "turn_0",
        workflowId,
      });
      await vi.waitFor(() => {
        expect(sentOpts).toHaveLength(1);
      });
      expect(seenWorkflowSteered).toEqual([bob]);
      expect(sentOpts[0]).toEqual({ auth: alice, initiator: alice, steeredBy: [bob] });
    } finally {
      await close();
    }
  });

  it("keeps resolver-backed self-delegation on the parent session ID and releases held agents on session end", async () => {
    const heldAgentsMap = () =>
      (
        eveGlobal("eve.held-session-agents", () => new Map<string, unknown>()) as Map<
          string,
          unknown
        >
      ).size;
    const seenResolverIds: string[] = [];
    let childResultReply: string | undefined;
    const sharedModel = createScriptedModel([
      { toolCall: { id: "call-tenant-parent", input: {}, name: "delegate" } },
      "Self-copy reply.",
      "Parent done.",
    ]);
    const workflowId = `test:resolver-self-copy:${crypto.randomUUID()}`;
    const workflowFn = Object.assign(
      async (_input: Record<string, unknown>, ctx: WorkflowToolContext) => {
        const turn = await ctx.agent("agent").send("Ping self");
        const outcome = await turn.result();
        childResultReply = outcome.reply;
        return { reply: outcome.reply };
      },
      { workflowId },
    );
    registerCodeWorkflow(workflowId, workflowFn);

    const baselineHeld = heldAgentsMap();
    const agent = createServerAgent(
      (sessionId) => {
        seenResolverIds.push(sessionId);
        return {
          defaultTools: false,
          instructions: `Tenant ${sessionId}`,
          model: sharedModel.model,
          modelContextWindowTokens: 128_000,
          tools: {
            delegate: defineWorkflowTool({
              description: "Delegate to self",
              execute: workflowFn,
              inputSchema: { properties: {}, type: "object" },
            }),
          },
        };
      },
      {},
      { workflowRuns: true },
    );
    try {
      const res = await (await agent.session("tenant-parent").send("Go")).result();
      expect(res.status).toBe("completed");
      expect(childResultReply).toBe("Self-copy reply.");
      expect(seenResolverIds.length).toBeGreaterThanOrEqual(2);
      expect(seenResolverIds.every((id) => id === "tenant-parent")).toBe(true);
      expect(heldAgentsMap()).toBeGreaterThan(baselineHeld);
      await (await agent.session("tenant-parent").end()).result();
      expect(heldAgentsMap()).toBe(baselineHeld);
    } finally {
      await agent.close();
    }
    expect(heldAgentsMap()).toBe(baselineHeld);
  });

  it("resolves dynamic local subagents before constructing workflow children", async () => {
    const parentModel = createScriptedModel([
      { toolCall: { id: "call-dyn-wf", input: {}, name: "run_dyn" } },
      "Parent finished.",
    ]);
    const dynamicChildModel = createScriptedModel(["Dynamic child reply."]);
    const workflowId = `test:dynamic-local-child:${crypto.randomUUID()}`;
    let workflowReply: string | undefined;
    const workflowFn = Object.assign(
      async (_input: Record<string, unknown>, ctx: WorkflowToolContext) => {
        const turn = await ctx.agent("specialist").send("Work");
        const outcome = await turn.result();
        workflowReply = outcome.reply;
        return { reply: outcome.reply };
      },
      { workflowId },
    );
    registerCodeWorkflow(workflowId, workflowFn);

    const resolvedModelIds: string[] = [];
    const agent = createServerAgent(
      {
        defaultTools: false,
        instructions: "Root agent.",
        model: parentModel.model,
        modelContextWindowTokens: 128_000,
        subagents: {
          specialist: defineDynamic(() =>
            defineAgent({
              description: "Dynamic local specialist",
              model: "mock/dynamic-specialist",
              modelContextWindowTokens: 128_000,
              reasoning: "high",
            }),
          ),
        },
        tools: {
          run_dyn: defineWorkflowTool({
            description: "Run dynamic local child",
            execute: workflowFn,
            inputSchema: { properties: {}, type: "object" },
          }),
        },
      },
      {
        resolveModel: (id) => {
          resolvedModelIds.push(id);
          return id === "mock/dynamic-specialist" ? dynamicChildModel.model : parentModel.model;
        },
      },
      { workflowRuns: true },
    );
    try {
      const res = await (await agent.session("dyn-parent").send("Go")).result();
      expect(res.status).toBe("completed");
      expect(workflowReply).toBe("Dynamic child reply.");
      expect(resolvedModelIds).toContain("mock/dynamic-specialist");
      expect(dynamicChildModel.calls).toHaveLength(1);
    } finally {
      await agent.close();
    }
  });

  it("clears captured dynamic local subagent selections when selector transitions to null", async () => {
    let allowSpecialist = true;
    const parentModel = createScriptedModel([
      { toolCall: { id: "call-dyn-1", input: {}, name: "run_dyn" } },
      "First turn done.",
      { toolCall: { id: "call-dyn-2", input: {}, name: "run_dyn" } },
      "Second turn done.",
    ]);
    const dynamicChildModel = createScriptedModel(["Dynamic child reply."]);
    const workflowId = `test:dynamic-local-clear:${crypto.randomUUID()}`;
    const outcomes: string[] = [];
    const workflowFn = Object.assign(
      async (_input: Record<string, unknown>, ctx: WorkflowToolContext) => {
        try {
          const turn = await ctx.agent("specialist").send("Work");
          const outcome = await turn.result();
          outcomes.push(`${outcome.status}:${outcome.reply ?? ""}`);
          return { reply: outcome.reply };
        } catch (error) {
          outcomes.push(`err:${error instanceof Error ? error.message : String(error)}`);
          return { error: true };
        }
      },
      { workflowId },
    );
    registerCodeWorkflow(workflowId, workflowFn);

    const agent = createServerAgent(
      {
        defaultTools: false,
        instructions: "Root agent.",
        model: parentModel.model,
        modelContextWindowTokens: 128_000,
        subagents: {
          specialist: defineDynamic(() =>
            allowSpecialist
              ? defineAgent({
                  description: "Dynamic local specialist",
                  model: "mock/dynamic-specialist",
                  modelContextWindowTokens: 128_000,
                })
              : null,
          ),
        },
        tools: {
          run_dyn: defineWorkflowTool({
            description: "Run dynamic local child",
            execute: workflowFn,
            inputSchema: { properties: {}, type: "object" },
          }),
        },
      },
      {
        resolveModel: (id) =>
          id === "mock/dynamic-specialist" ? dynamicChildModel.model : parentModel.model,
      },
      { workflowRuns: true },
    );
    try {
      const first = await (await agent.session("dyn-toggle").send("Turn 1")).result();
      expect(first.status).toBe("completed");
      allowSpecialist = false;
      const second = await (await agent.session("dyn-toggle").send("Turn 2")).result();
      expect(second.status).toBe("completed");
      expect(outcomes[0]).toBe("completed:Dynamic child reply.");
      expect(outcomes[1]).toMatch(/^(?:err|failed):/);
      expect(dynamicChildModel.calls).toHaveLength(1);
    } finally {
      await agent.close();
    }
  });

  it("blocks forwardPrincipal remote session open and send when turn is steered by another principal", async () => {
    const alice = {
      attributes: {},
      authenticator: "test",
      issuer: "test",
      principalId: "alice",
      principalType: "user" as const,
    };
    const bob = {
      attributes: {},
      authenticator: "test",
      issuer: "test",
      principalId: "bob",
      principalType: "user" as const,
    };
    const requestedUrls: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requestedUrls.push(url);
      if (url.endsWith("/reset")) {
        return new Response(
          JSON.stringify({ previousSessionId: "remote_sess_fp", status: "reset" }),
          { headers: { "content-type": "application/json" }, status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          deliveryId: "del_fp",
          ok: true,
          protocolVersion: 3,
          sessionId: "remote_sess_fp",
        }),
        { headers: { "content-type": "application/json" }, status: 202 },
      );
    });

    let openError: unknown;
    const openWorkflowId = `test:remote-fp-open:${crypto.randomUUID()}`;
    registerCodeWorkflow(openWorkflowId, async (_input: unknown, ctx: WorkflowToolContext) => {
      try {
        await ctx.agent("worker").send("hello");
      } catch (error) {
        openError = error;
      }
      return "done";
    });

    let sendError: unknown;
    const sendWorkflowId = `test:remote-fp-send:${crypto.randomUUID()}`;
    registerCodeWorkflow(sendWorkflowId, async (_input: unknown, ctx: WorkflowToolContext) => {
      const worker = ctx.agent("worker");
      await worker.send("first");
      await ctx.ask({ display: "text", prompt: "Continue?" });
      try {
        await worker.send("second");
      } catch (error) {
        sendError = error;
      }
      return "done";
    });

    let askRequestId: string | undefined;
    const { close, port } = createInProcessWorkflowRunsPort({
      agentRuntime: {
        agents: { worker: { description: "Remote worker" } },
        callbackBaseUrl: () => "https://caller.example",
        cancel: async () => undefined,
        end: async () => undefined,
        remoteAgents: {
          worker: {
            description: "Remote worker",
            forwardPrincipal: true,
            name: "worker",
            url: "https://worker.example",
          },
        },
        send: async () => ({ status: "completed" }),
      },
      onWake: (_sessionId, wake) => {
        const message = wake.payload as {
          readonly kind?: string;
          readonly replyTo?: string;
          readonly request?: { readonly kind?: string };
        };
        if (message.kind === "request" && message.request?.kind === "ask") {
          askRequestId = message.replyTo;
        }
      },
    });
    try {
      await port.start({
        auth: { current: alice, initiator: alice, steeredBy: [bob] },
        callId: "call-fp-open",
        entry: { entryPoint: "execute" },
        hookToken: `hook:${crypto.randomUUID()}`,
        input: {},
        sequence: 0,
        sessionId: "sess-fp-open",
        stepIndex: 0,
        toolName: "delegate_remote",
        turnId: "turn_0",
        workflowId: openWorkflowId,
      });
      await vi.waitFor(() => {
        expect(openError).toBeDefined();
      });
      expect(openError).toBeInstanceOf(NonRetryableError);
      expect((openError as Error).message).toBe(turnSteeredMessage('remote agent "worker"'));
      expect(requestedUrls).toEqual([]);

      const sendAddress = await port.start({
        auth: { current: alice, initiator: alice },
        callId: "call-fp-send",
        capabilities: { requestInput: true },
        entry: { entryPoint: "execute" },
        hookToken: `hook:${crypto.randomUUID()}`,
        input: {},
        sequence: 0,
        sessionId: "sess-fp-send",
        stepIndex: 0,
        toolName: "delegate_remote",
        turnId: "turn_0",
        workflowId: sendWorkflowId,
      });
      await vi.waitFor(() => {
        expect(askRequestId).toBeDefined();
      });
      expect(requestedUrls).toEqual([`https://worker.example${EVE_SESSION_ROUTE_PATH}`]);
      await port.send(sendAddress, {
        kind: "answer",
        requestId: askRequestId!,
        responderAuth: bob,
        response: { status: "answered", text: "yes" },
      });
      await vi.waitFor(() => {
        expect(sendError).toBeDefined();
      });
      expect(sendError).toBeInstanceOf(NonRetryableError);
      expect((sendError as Error).message).toBe(turnSteeredMessage('remote agent "worker"'));
      expect(requestedUrls.filter((url) => !url.endsWith("/reset"))).toEqual([
        `https://worker.example${EVE_SESSION_ROUTE_PATH}`,
      ]);
    } finally {
      await close();
      fetchSpy.mockRestore();
    }
  });

  it("deduplicates concurrent start() calls with the same hookToken before async preparation settles", async () => {
    let executions = 0;
    const workflowId = `test:concurrent-start:${crypto.randomUUID()}`;
    registerCodeWorkflow(
      workflowId,
      Object.assign(
        async () => {
          executions += 1;
          return { ok: true };
        },
        { workflowId },
      ),
    );
    let releasePrep!: () => void;
    const prepBarrier = new Promise<void>((resolve) => {
      releasePrep = resolve;
    });
    const wakeKinds: string[] = [];
    const { close, port } = createInProcessWorkflowRunsPort({
      agentRuntime: {
        cancel: async () => undefined,
        end: async () => undefined,
        async readSandboxState() {
          await prepBarrier;
          return undefined;
        },
        send: async () => ({ status: "completed" }),
      },
      onWake: (_sessionId, wake) => {
        const kind = (wake.payload as { readonly kind?: string }).kind;
        if (kind !== undefined) wakeKinds.push(kind);
      },
    });
    try {
      const hookToken = `hook:concurrent:${crypto.randomUUID()}`;
      const req = {
        auth: { current: null, initiator: null },
        callId: "call-concurrent",
        entry: { entryPoint: "execute" as const },
        hookToken,
        input: {},
        sequence: 0,
        sessionId: "sess-concurrent",
        stepIndex: 0,
        toolName: "concurrent_tool",
        turnId: "turn_0",
        workflowId,
      };
      const p1 = port.start(req);
      const p2 = port.start(req);
      releasePrep();
      const [first, second] = await Promise.all([p1, p2]);
      expect(second.runId).toBe(first.runId);
      await vi.waitFor(() => {
        expect(wakeKinds).toContain("outcome");
      });
      expect(executions).toBe(1);
    } finally {
      await close();
    }

    let rejectPrep!: (error: Error) => void;
    const failingPrep = new Promise<undefined>((_resolve, reject) => {
      rejectPrep = reject;
    });
    const failing = createInProcessWorkflowRunsPort({
      agentRuntime: {
        cancel: async () => undefined,
        end: async () => undefined,
        readSandboxState: () => failingPrep,
        send: async () => ({ status: "completed" }),
      },
      onWake: () => undefined,
    });
    try {
      const failReq = {
        auth: { current: null, initiator: null },
        callId: "call-concurrent-fail",
        entry: { entryPoint: "execute" as const },
        hookToken: `hook:concurrent-fail:${crypto.randomUUID()}`,
        input: {},
        sequence: 0,
        sessionId: "sess-concurrent-fail",
        stepIndex: 0,
        toolName: "concurrent_tool",
        turnId: "turn_0",
        workflowId,
      };
      const f1 = failing.port.start(failReq);
      const f2 = failing.port.start(failReq);
      rejectPrep(new Error("prep boom"));
      await expect(f1).rejects.toThrow("prep boom");
      await expect(f2).rejects.toThrow("prep boom");
    } finally {
      await failing.close();
    }
  });
});
