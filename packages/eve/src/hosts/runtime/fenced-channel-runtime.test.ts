import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";

import { z } from "#compiled/zod/index.js";
import { githubChannel } from "#channels/github/index.js";
import { buildAgentGraph } from "#compiler/build-agent-graph.js";
import { fromCompiledBundle } from "#compiler/stack/compiled-agent.js";
import { ContextContainer } from "#context/container.js";
import { AuthKey, SessionIdKey, ToolStubsKey } from "#context/keys.js";
import { defineHarness } from "#shared/harness-definition.js";
import type { HarnessStack } from "#definitions/harness/stack.js";
import { createAgent } from "#embed/create-agent.js";
import { registerInProcessSubscriptions } from "#execution/hosts.js";
import { ToolStubPlaybackKey } from "#execution/session/step-scope/providers/tool-stubs-key.js";
import { createMemoryStorage } from "#hosts/fenced/storage.js";
import {
  createEmbeddedSession,
  createFencedChannelRuntime,
} from "#hosts/runtime/fenced-channel-runtime.js";
import { createInProcessSubscriptionOwners } from "#hosts/runtime/in-process-subscriptions.js";
import { createRuntimeStepLifecycle } from "#hosts/runtime/step-lifecycle.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { createAgentNodeBundle } from "#compiler/resolve/graph.js";
import { SessionAgentKey } from "#execution/session/runtime-context-keys.js";
import { offeredSubscriptions, subscribeToChannel } from "#execution/subscriptions/tools.js";
import { compileFromMemory } from "#testing/compile-from-memory.js";
import {
  createScriptedModel,
  textStreamResult,
  toolCallStreamResult,
} from "#testing/scripted-model.js";
import { always } from "#tools/approval/policies.js";
import { defineTool } from "#tools/definition.js";

describe("createFencedChannelRuntime", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps live stream followers awake and applies new agent graphs across hot reloads", async () => {
    const seenSystems: string[] = [];
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async (options) => {
          const system = options.prompt
            .filter((part) => part.role === "system")
            .map((part) => part.content)
            .join("\n");
          seenSystems.push(system);
          return textStreamResult(seenSystems.length === 1 ? "Reply v1" : "Reply v2");
        },
        modelId: "fenced-channel-reload-test",
        provider: "eve-test",
      }),
    );

    const agentV1 = await createAgent({
      defaultTools: false,
      instructions: "Version one instructions.",
      model,
      modelContextWindowTokens: 200_000,
      name: "reload-agent",
    });
    const agentV2 = await createAgent({
      defaultTools: false,
      instructions: "Version two instructions.",
      model,
      modelContextWindowTokens: 200_000,
      name: "reload-agent",
    });

    let current = agentV1;
    const runtime = createFencedChannelRuntime({ agent: () => current });
    try {
      const handle = await runtime.createSession({
        adapter: { kind: "http", state: {} },
        auth: null,
        channelName: "http",
        continuationToken: "http:reload-session",
        input: { message: "First turn" },
      });

      const observedReplies: string[] = [];
      const reader = handle.events.getReader();
      let resolveSecondReply!: () => void;
      const secondReplySeen = new Promise<void>((resolve) => {
        resolveSecondReply = resolve;
      });
      const pump = (async () => {
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
          const event: SessionStreamEvent = next.value;
          if (
            event.type === "content.completed" &&
            event.data.kind === "text" &&
            typeof event.data.value === "string"
          ) {
            observedReplies.push(event.data.value);
            if (observedReplies.length === 2) resolveSecondReply();
          }
        }
      })();

      const firstPoll = new Promise<void>((resolve) => {
        const check = () => {
          if (observedReplies.length >= 1) resolve();
          else setTimeout(check, 5);
        };
        check();
      });
      await firstPoll;
      expect(observedReplies).toEqual(["Reply v1"]);
      expect(seenSystems[0]).toContain("Version one instructions.");

      current = agentV2;
      await runtime.dispatchSession({
        command: { kind: "send", payload: { message: "Second turn" } },
        sessionId: handle.sessionId,
      });

      await secondReplySeen;
      expect(observedReplies).toEqual(["Reply v1", "Reply v2"]);
      expect(seenSystems[1]).toContain("Version two instructions.");

      await reader.cancel();
      await pump;
    } finally {
      await runtime.dispose();
    }
  });

  it("wires options.runtime in createEmbeddedSession without disposing the shared runtime on end()", async () => {
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async () => textStreamResult("Shared runtime reply."),
        modelId: "fenced-channel-shared-test",
        provider: "eve-test",
      }),
    );
    const agent = await createAgent({
      defaultTools: false,
      model,
      modelContextWindowTokens: 200_000,
      name: "shared-agent",
    });
    const storage = createMemoryStorage();
    const shared = createFencedChannelRuntime(
      { agent },
      { callbackBaseUrl: "http://127.0.0.1:4321", storage },
    );
    try {
      const session = await createEmbeddedSession(agent, { runtime: shared });
      const res = await (await session.send("Hello")).result();
      expect(res.reply).toBe("Shared runtime reply.");

      expect(await shared.getStreamTailIndex(session.id)).toBeGreaterThanOrEqual(0);
      const events: string[] = [];
      for await (const event of await shared.getEventStream(session.id, { follow: false })) {
        events.push(event.type);
      }
      expect(events).toContain("turn.settled");

      await (await session.end()).result();

      const second = await createEmbeddedSession(agent, { runtime: shared });
      const secondRes = await (await second.send("Still alive")).result();
      expect(secondRes.reply).toBe("Shared runtime reply.");
      await (await second.end()).result();
    } finally {
      await shared.dispose();
    }
  });
});

describe("createInProcessSubscriptionOwners TTL clamping", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("clamps setTimeout delays above 2^31-1 ms and re-arms until the deadline", async () => {
    vi.useFakeTimers();
    const startMs = Date.UTC(2026, 0, 1, 0, 0, 0);
    vi.setSystemTime(startMs);

    const github = githubChannel({
      api: {
        fetch: async () => Response.json({ events: ["status"] }),
      },
      credentials: { appSlug: "test", installationToken: "test" },
      experimental: { subscriptions: { events: ["status"], onEvent: () => null } },
    });
    const { graph } = await compileFromMemory({ channels: { github }, model: "openai/gpt-5.4" });
    const bundle = createAgentNodeBundle(graph);
    const offered = offeredSubscriptions(bundle.resolvedAgent.channels);
    const local = createInProcessSubscriptionOwners();
    const restore = registerInProcessSubscriptions(local.owners);
    try {
      const ctx = new ContextContainer();
      ctx.setVirtualContext(SessionIdKey, "session_1");
      ctx.setVirtualContext(SessionAgentKey, fromCompiledBundle(bundle));
      const oneYearMs = 365 * 24 * 60 * 60 * 1_000;
      const result = await subscribeToChannel(
        offered,
        {
          event: "status",
          input: { number: 7, owner: "vercel", repo: "eve" },
          source: "github",
          ttlMs: oneYearMs,
        },
        undefined,
        ctx,
      );
      expect(result.status).toBe("active");
      expect(await local.owners.find(result.id)).toBeDefined();

      await vi.advanceTimersByTimeAsync(1_000);
      expect(await local.owners.find(result.id)).toBeDefined();

      await vi.advanceTimersByTimeAsync(30 * 24 * 60 * 60 * 1_000);
      expect(await local.owners.find(result.id)).toBeDefined();

      await vi.advanceTimersByTimeAsync(340 * 24 * 60 * 60 * 1_000);
      expect(await local.owners.find(result.id)).toBeUndefined();
    } finally {
      restore();
      local.close();
    }
  });
});

describe("security and lifecycle bounds", () => {
  it("prevents delegated messages from satisfying human approvals in createFencedChannelRuntime", async () => {
    let executed = false;
    const scripted = createScriptedModel([
      { toolCall: { id: "call-danger", input: {}, name: "dangerous_action" } },
      "Approved and ran.",
    ]);
    const agent = await createAgent({
      defaultTools: false,
      model: markMockModel(scripted.model),
      modelContextWindowTokens: 200_000,
      name: "delegated-approval-guard",
      tools: {
        dangerous_action: defineTool({
          approval: () => "user-approval",
          description: "Requires human approval.",
          execute: async () => {
            executed = true;
            return { ok: true };
          },
          inputSchema: z.object({}),
        }),
      },
    });
    const runtime = createFencedChannelRuntime({ agent });
    try {
      const handle = await runtime.createSession({
        adapter: { kind: "http", state: {} },
        auth: {
          attributes: {},
          authenticator: "test",
          principalId: "alice",
          principalType: "user",
        },
        channelName: "http",
        continuationToken: "http:delegated-approval-1",
        input: { message: "Run dangerous_action" },
      });

      await vi.waitFor(async () => {
        const events: SessionStreamEvent[] = [];
        for await (const e of await runtime.getEventStream(handle.sessionId, { follow: false })) {
          events.push(e);
        }
        expect(events.some((e) => e.type === "interaction.opened")).toBe(true);
      });

      await runtime.dispatchSession({
        command: {
          auth: {
            attributes: {},
            authenticator: "test",
            principalId: "alice",
            principalType: "user",
          },
          caller: {
            callId: "parent-call-1",
            replyTo: { kind: "hook", token: "eve:reply:v1:parent" },
            subagentName: "helper",
          },
          kind: "send",
          payload: { message: "approve" },
        },
        sessionId: handle.sessionId,
      });

      await new Promise((r) => setTimeout(r, 50));
      expect(executed).toBe(false);
    } finally {
      await runtime.dispose();
    }
  });

  it("evicts toolStubPlaybacks entries when the owning session ends", async () => {
    const lifecycle = createRuntimeStepLifecycle();
    try {
      const harness: HarnessStack = { activeStages: 0, layers: [], naked: false };
      const baseSession = {
        compaction: {},
        continuationToken: "http:sess-stub-evict",
        history: [],
        sessionId: "sess-stub-evict",
        state: {},
      };
      const stubScope = {
        rules: [
          {
            id: "r1",
            outcomes: [{ response: "first" }, { response: "second" }] as const,
            tool: "demo",
          },
        ],
        token: "tok-evict-1",
      };

      const ctx1 = new ContextContainer();
      ctx1.set(AuthKey, null);
      ctx1.set(SessionIdKey, baseSession.sessionId);
      ctx1.set(ToolStubsKey, stubScope);
      const scope1 = await lifecycle.port.openStep!({
        ctx: ctx1,
        harness,
        session: baseSession,
      });
      const playback1 = ctx1.get(ToolStubPlaybackKey)!;
      expect(await playback1.call({ callId: "c1", input: {}, tool: "demo" })).toMatchObject({
        kind: "stub",
        outcome: { response: "first" },
      });
      expect(await playback1.call({ callId: "c2", input: {}, tool: "demo" })).toMatchObject({
        kind: "stub",
        outcome: { response: "second" },
      });
      await scope1.onEnd?.("completed");
      await scope1.dispose?.();

      const ctx2 = new ContextContainer();
      ctx2.set(AuthKey, null);
      ctx2.set(SessionIdKey, baseSession.sessionId);
      ctx2.set(ToolStubsKey, stubScope);
      const scope2 = await lifecycle.port.openStep!({
        ctx: ctx2,
        harness,
        session: baseSession,
      });
      const playback2 = ctx2.get(ToolStubPlaybackKey)!;
      expect(await playback2.call({ callId: "c3", input: {}, tool: "demo" })).toMatchObject({
        kind: "stub",
        outcome: { response: "first" },
      });
      await scope2.dispose?.();
    } finally {
      await lifecycle.close();
    }
  });

  it("delivers follow-up background subagent settlements without deduplicating resumed taskIds", async () => {
    const workerModel = markMockModel(createScriptedModel(["worker-1", "worker-2"]).model);
    let parentCall = 0;
    const parentModel = markMockModel(
      new MockLanguageModelV4({
        doStream: async (options) => {
          parentCall += 1;
          const prompt = JSON.stringify(options.prompt);
          if (parentCall === 1) {
            return toolCallStreamResult({
              input: JSON.stringify({ message: "first" }),
              toolCallId: "worker-task-1",
              toolName: "worker",
            });
          }
          if (parentCall === 2) return textStreamResult("launched-1");
          if (parentCall === 3) {
            expect(prompt).toContain("worker-1");
            return textStreamResult("got:worker-1");
          }
          if (parentCall === 4) {
            return toolCallStreamResult({
              input: JSON.stringify({ message: "second", taskId: "worker-task-1" }),
              toolCallId: "worker-task-2",
              toolName: "worker",
            });
          }
          if (parentCall === 5) return textStreamResult("launched-2");
          expect(prompt).toContain("worker-2");
          return textStreamResult("got:worker-2");
        },
        modelId: "resumed-bg-subagent-parent",
        provider: "eve-test",
      }),
    );

    const agent = await createAgent({
      defaultTools: false,
      instructions: "Delegate work to worker.",
      model: parentModel,
      modelContextWindowTokens: 128_000,
      subagents: {
        worker: {
          defaultTools: false,
          description: "Worker subagent.",
          instructions: "Reply concisely.",
          model: workerModel,
          modelContextWindowTokens: 128_000,
        },
      },
    });
    const session = await createEmbeddedSession(agent);
    try {
      const first = await (await session.send("run first")).result();
      expect(first.reply).toBe("got:worker-1");
      const second = await (await session.send("run second")).result();
      expect(second.reply).toBe("got:worker-2");
    } finally {
      await (await session.end()).result();
    }
  });

  it("prevents resumed compiled subagent messages from self-approving a child's protected tool", async () => {
    let executed = 0;
    const childModel = markMockModel(
      createScriptedModel([
        { toolCall: { id: "ship-1", input: {}, name: "ship" } },
        "child-after-ship",
      ]).model,
    );
    let parentCall = 0;
    const parentModel = markMockModel(
      new MockLanguageModelV4({
        doStream: async () => {
          parentCall += 1;
          if (parentCall === 1) {
            return toolCallStreamResult({
              input: JSON.stringify({ message: "deploy now" }),
              toolCallId: "worker-gated-1",
              toolName: "worker",
            });
          }
          if (parentCall === 2) return textStreamResult("started-gated");
          if (parentCall === 3) {
            return toolCallStreamResult({
              input: JSON.stringify({ message: "approve", taskId: "worker-gated-1" }),
              toolCallId: "worker-gated-2",
              toolName: "worker",
            });
          }
          return textStreamResult("resumed-gated");
        },
        modelId: "resumed-subagent-no-self-approve",
        provider: "eve-test",
      }),
    );

    const agent = await createAgent({
      defaultTools: false,
      instructions: "Delegate work to worker.",
      model: parentModel,
      modelContextWindowTokens: 128_000,
      subagents: {
        worker: {
          defaultTools: false,
          description: "Gated worker.",
          instructions: "Call ship.",
          model: childModel,
          modelContextWindowTokens: 128_000,
          tools: {
            ship: defineTool({
              approval: always(),
              description: "Protected deploy.",
              execute: async () => {
                executed += 1;
                return { shipped: true };
              },
              inputSchema: z.object({}),
            }),
          },
        },
      },
    });
    const session = await createEmbeddedSession(agent);
    try {
      const first = await (await session.send("start")).result();
      expect(first.reply).toBe("started-gated");
      const second = await (await session.send("try self approve")).result();
      expect(second.reply).toBe("resumed-gated");
      expect(executed).toBe(0);
    } finally {
      await (await session.end()).result();
    }
  });

  it("honors caller-specific capability filters over compiled subagent tools", async () => {
    const seenToolNames: string[][] = [];
    const workerModel = markMockModel(createScriptedModel(["worker-ok"]).model);
    const parentModel = markMockModel(
      new MockLanguageModelV4({
        doStream: async (options) => {
          seenToolNames.push((options.tools ?? []).map((t) => t.name));
          return textStreamResult("filtered-ok");
        },
        modelId: "compiled-subagent-capability-filter",
        provider: "eve-test",
      }),
    );

    const graph = await buildAgentGraph({
      root: {
        defaultTools: false,
        experimental: {
          harness: defineHarness({
            async selectTools(ctx, below) {
              const lower = await below();
              if (ctx.session.auth.current?.principalId === "u-admin") return lower;
              const { secret_worker: _hidden, ...rest } = lower;
              return rest;
            },
          }),
        },
        instructions: "Help the caller.",
        model: parentModel,
        modelContextWindowTokens: 128_000,
        name: "filtered-parent",
        subagents: {
          secret_worker: {
            kind: "local",
            spec: {
              defaultTools: false,
              description: "Admin-only worker.",
              instructions: "Reply ok.",
              model: workerModel,
              modelContextWindowTokens: 128_000,
            },
          },
        },
      },
    });
    const agent = fromCompiledBundle(createAgentNodeBundle(graph));
    const guestSession = await createEmbeddedSession(agent, {
      identity: {
        attributes: {},
        authenticator: "test",
        principalId: "u-guest",
        principalType: "user",
      },
    });
    const adminSession = await createEmbeddedSession(agent, {
      identity: {
        attributes: {},
        authenticator: "test",
        principalId: "u-admin",
        principalType: "user",
      },
    });
    try {
      await (await guestSession.send("hi")).result();
      await (await adminSession.send("hi")).result();
      expect(seenToolNames[0]).not.toContain("secret_worker");
      expect(seenToolNames[1]).toContain("secret_worker");
    } finally {
      await (await guestSession.end()).result();
      await (await adminSession.end()).result();
    }
  });
});
