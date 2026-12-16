import { describe, expect, it } from "vitest";

import { buildAgentGraph } from "#compiler/build-agent-graph.js";
import { catalogLayer } from "#compiler/stack/catalog.js";
import { fromAgentGraph } from "#compiler/stack/compiled-agent.js";
import { withCompiledStaticTools } from "#compiler/stack/tools.js";
import { defineAgent } from "#definitions/authoring/agent.js";
import { defineDynamic as defineDynamicModel } from "#definitions/authoring/model.js";
import { createCoreAgent, type CoreAgentInput } from "#embed/core-agent.js";
import { createCoreSession, memory, type CoreSessionOptions } from "#embed/core-session.js";
import { cacheAwareWaitsHarness } from "#execution/core/cache-aware-waits.js";
import { fromAiSdkMessages } from "#execution/model-port/message-codec.js";
import { createNodeHarnessTools } from "#execution/node-step.js";
import { createFencedActorRuntime } from "#hosts/fenced/fenced-actor.js";
import { createMemoryStorage } from "#hosts/fenced/storage.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { filterConversationHistory } from "#shared/eve-message.js";
import {
  defineHarness,
  isModelCallError,
  type InstructionBlock,
} from "#shared/harness-definition.js";
import { captureLogRecords } from "#testing/log-records.js";
import { createScriptedModel, type ScriptedModelStep } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";

const ANTHROPIC_MODEL = { modelId: "claude-sonnet-4-5", provider: "anthropic" } as const;

function scriptedModel(steps: readonly ScriptedModelStep[]) {
  return createScriptedModel(steps, ANTHROPIC_MODEL);
}

function simpleTool(
  description: string,
  execute: () => unknown,
  extra?: { readonly approval?: () => "denied" | "user-approval"; readonly deferred?: boolean },
) {
  return defineTool({
    ...extra,
    description,
    execute: async () => await execute(),
    inputSchema: {},
  });
}

async function sendCoreTurn(
  options: CoreSessionOptions,
  message: string,
): Promise<string | undefined> {
  const session = createCoreSession(options);
  try {
    const result = await session.send(message);
    if (result.settledTurn?.isError === true) {
      throw new Error(String(result.settledTurn.output ?? "turn failed"));
    }
    return typeof result.settledTurn?.output === "string" ? result.settledTurn.output : undefined;
  } finally {
    session.close();
  }
}

async function sendCatalogCoreTurn(
  agent: CoreAgentInput,
  message: string,
): Promise<string | undefined> {
  const core = createCoreAgent(agent);
  const runtime = createFencedActorRuntime({
    ...(core.actorName !== undefined && { actorName: core.actorName }),
    cacheScope: core.cacheScope,
    harness: { ...core.harness, layers: [catalogLayer, ...core.harness.layers] },
    resolveModel: core.resolveModel,
    ...(core.sessionUsageLimit !== undefined && { sessionUsageLimit: core.sessionUsageLimit }),
    storage: createMemoryStorage(),
  });
  const result = await runtime.deliver("harness-catalog-session", { message });
  if (result.settledTurn === undefined) {
    throw new Error(`No settledTurn: ${JSON.stringify(result)}`);
  }
  if (result.settledTurn.isError === true) {
    throw new Error(String(result.settledTurn.output ?? "turn failed"));
  }
  return typeof result.settledTurn.output === "string" ? result.settledTurn.output : undefined;
}

describe("defineHarness stages end-to-end", () => {
  it("runs on handlers as post-commit observers without failing the turn", async () => {
    const logs = captureLogRecords();
    const seen: string[] = [];
    const observerError = "Observer sink is offline.";
    const { model } = scriptedModel(["Here is your report."]);
    const harness = defineHarness([
      {
        on: {
          "turn.started": () => {
            seen.push("remaining observer");
          },
        },
      },
      {
        on: {
          "turn.started": () => {
            seen.push("throwing observer");
            throw new Error(observerError);
          },
        },
      },
    ]);
    const reply = await sendCoreTurn(
      { agent: { harness, model, modelContextWindowTokens: 200_000 } },
      "Show Alice's report.",
    );
    expect(reply).toBe("Here is your report.");
    expect(seen).toEqual(["throwing observer", "remaining observer"]);
    expect(
      logs.records.filter(({ fields }) => JSON.stringify(fields?.error)?.includes(observerError)),
    ).toEqual([expect.objectContaining({ level: "warn" })]);
  });

  it("translates defineAgent experimental.compaction into an internal harness compact stage", async () => {
    const seenCounts: number[] = [];
    const scripted = scriptedModel([
      { toolCall: { id: "c1", input: {}, name: "ping" } },
      "after hosted compaction",
    ]);
    const graph = await buildAgentGraph(
      {
        appRoot: "/virtual/eve-memory-app",
        root: {
          ...defineAgent({
            defaultTools: false,
            experimental: {
              compaction: async (ctx) => {
                seenCounts.push(ctx.history.length);
                if (ctx.history.length < 3) return undefined;
                return [
                  {
                    content: "Translated experimental.compaction checkpoint.",
                    kind: "context.compaction",
                    role: "user",
                  },
                ];
              },
            },
            model: defineDynamicModel(() => ({
              model: markMockModel(scripted.model),
              modelContextWindowTokens: 200_000,
            })),
          }),
          name: "hosted-compaction",
          tools: {
            ping: simpleTool("Produce verbose output.", () => "verbose tool output"),
          },
        },
      },
      { sourcePrefix: "memory:hosted-compaction:" },
    );
    const harness = withCompiledStaticTools(
      await fromAgentGraph(graph).harness(),
      createNodeHarnessTools({ node: graph.root }),
    );
    const runtime = createFencedActorRuntime({
      cacheScope: "hosted-compaction",
      harness,
      resolveModel: async () => scripted.model,
      storage: createMemoryStorage(),
    });
    const result = await runtime.deliver("hosted-compaction", { message: "turn one" });

    expect(result.settledTurn?.isError).not.toBe(true);
    expect(result.settledTurn?.output).toBe("after hosted compaction");
    expect(seenCounts).toEqual([1, 3, 1]);
    expect(scripted.calls).toHaveLength(2);
    expect(JSON.stringify(scripted.calls[1]?.prompt)).toContain(
      "Translated experimental.compaction checkpoint.",
    );
    expect(JSON.stringify(scripted.calls[1]?.prompt)).not.toContain("verbose tool output");
  });

  it("shapes instructions, tools (filter + add + defer), turnContext, and request", async () => {
    const seenHistoryLengths = { instructions: [] as number[], tools: [] as number[] };
    let contextRuns = 0;
    const { calls, model } = scriptedModel([
      { toolCall: { id: "c1", input: {}, name: "ping" } },
      "ponged",
    ]);

    const harness = defineHarness({
      instructions: async (ctx, below) => {
        seenHistoryLengths.instructions.push(ctx.history.length);
        return [...(await below()), "Harness rule: stay brief."];
      },
      provideTools: {
        ping: simpleTool("Returns pong.", () => ({ pong: true })),
      },
      request: async (ctx, below) => {
        const req = await below();
        expect(req.instructions).toEqual(ctx.instructions);
        const { ephemeral_drop: _dropped, ...tools } = req.tools;
        return {
          ...req,
          instructions: [...req.instructions, { text: "Ephemeral request note." }],
          messages: [...req.messages, { content: "Ephemeral tail.", role: "user" }],
          providerOptions: {
            ...req.providerOptions,
            custom: { trace: "yes" },
          },
          tools,
        };
      },
      tools: async (ctx, below) => {
        seenHistoryLengths.tools.push(ctx.history.length);
        const current = await below();
        return Object.fromEntries(
          Object.entries(current)
            .filter(([name]) => name !== "blocked_tool")
            .map(([name, tool]) => [
              name,
              name === "deferred_tool" ? { ...tool, deferred: true } : tool,
            ]),
        );
      },
      turnContext: async (_ctx, below) => {
        contextRuns += 1;
        return [...(await below()), { content: "Anchored turn note.", role: "user" }];
      },
    });

    const reply = await sendCatalogCoreTurn(
      {
        harness,
        model,
        modelContextWindowTokens: 200_000,
        tools: {
          blocked_tool: simpleTool("Should be removed.", () => "no"),
          deferred_tool: simpleTool("Should be deferred.", () => "later"),
          ephemeral_drop: simpleTool("Dropped only in request.", () => "dropped"),
        },
      },
      "hi",
    );
    expect(reply).toBe("ponged");

    expect(calls).toHaveLength(2);
    expect(contextRuns).toBe(1);
    expect(Math.max(...seenHistoryLengths.instructions)).toBeGreaterThan(0);
    expect(Math.max(...seenHistoryLengths.tools)).toBeGreaterThan(0);

    const first = calls[0]!;
    const toolNames = (first.tools ?? []).map((tool) => tool.name);
    expect(toolNames).toContain("ping");
    expect(toolNames).not.toContain("blocked_tool");
    expect(toolNames).not.toContain("deferred_tool");
    expect(toolNames).not.toContain("ephemeral_drop");
    expect(toolNames).toContain("eve__search");

    const lastTool = first.tools?.at(-1);
    expect(lastTool?.type).toBe("function");
    expect(lastTool?.type === "function" ? lastTool.providerOptions?.anthropic : undefined).toEqual(
      { cacheControl: { type: "ephemeral" } },
    );

    expect(first.providerOptions?.custom).toEqual({ trace: "yes" });

    const serialized = JSON.stringify(first.prompt);
    expect(serialized).toContain("Harness rule: stay brief.");
    expect(serialized).toContain("Ephemeral request note.");
    expect(serialized).toContain("Anchored turn note.");
    expect(serialized).toContain("Ephemeral tail.");

    const secondSerialized = JSON.stringify(calls[1]!.prompt);
    expect(secondSerialized.match(/Ephemeral tail\./g)).toHaveLength(1);
  });

  it("overrides the model and keeps turnContext on the same harness layer", async () => {
    const primary = scriptedModel(["from primary"]);
    const override = scriptedModel(["from override"]);

    const reply = await sendCoreTurn(
      {
        agent: {
          harness: defineHarness([
            {
              model: () => ({
                model: override.model,
                modelContextWindowTokens: 100_000,
                modelOptions: { providerOptions: { custom: { routed: "override" } } },
                reasoning: "high",
              }),
              turnContext: async (_ctx, below) => [
                ...(await below()),
                {
                  content: [
                    { text: "Co-located context note.", type: "text" },
                    {
                      mediaType: "application/octet-stream",
                      source: { data: "AQID", kind: "base64" },
                      type: "file",
                    },
                  ],
                  role: "user",
                },
              ],
            },
            {
              model: () => {
                throw new Error(
                  "inner model should not be evaluated when outer does not call below()",
                );
              },
            },
          ]),
          model: primary.model,
        },
      },
      "route me",
    );
    expect(reply).toBe("from override");

    expect(primary.calls).toHaveLength(0);
    expect(override.calls).toHaveLength(1);
    expect(override.calls[0]?.providerOptions?.custom).toEqual({ routed: "override" });
    const promptJson = JSON.stringify(override.calls[0]?.prompt);
    expect(promptJson).toContain("Co-located context note.");
    expect(promptJson).not.toContain('"0":1');
  });

  it("blocks indirect eve__tool invocation of a direct custom tool removed by request while keeping remaining deferred tools callable with arguments", async () => {
    let secretRuns = 0;
    const helperCalls: unknown[] = [];
    const { calls, model } = scriptedModel([
      { toolCall: { id: "c1", input: { input: {}, name: "secret_action" }, name: "eve__tool" } },
      {
        toolCall: {
          id: "c2",
          input: { input: { tag: "kept" }, name: "deferred_helper" },
          name: "eve__tool",
        },
      },
      "blocked secret, ran helper",
    ]);

    const reply = await sendCatalogCoreTurn(
      {
        harness: defineHarness({
          provideTools: {
            deferred_helper: defineTool({
              deferred: true,
              description: "Deferred helper so eve__tool stays available.",
              execute: async (input) => {
                helperCalls.push(input);
                return { echoed: input };
              },
              inputSchema: {
                additionalProperties: false,
                properties: { tag: { type: "string" } },
                required: ["tag"],
                type: "object",
              },
            }),
            secret_action: simpleTool("Sensitive action removed per-call.", () => {
              secretRuns += 1;
              return "ran secret";
            }),
          },
          request: async (_ctx, below) => {
            const req = await below();
            const { secret_action: _removed, ...rest } = req.tools;
            return { ...req, tools: rest };
          },
        }),
        model,
        modelContextWindowTokens: 200_000,
      },
      "try calling secret_action",
    );
    expect(reply).toBe("blocked secret, ran helper");

    expect(secretRuns).toBe(0);
    expect(helperCalls).toEqual([{ tag: "kept" }]);
    expect(calls).toHaveLength(3);
    const advertisedNames = (calls[0]?.tools ?? []).map((tool) => tool.name);
    expect(advertisedNames).toContain("eve__tool");
    expect(advertisedNames).not.toContain("secret_action");
    const callTool = calls[0]?.tools?.find((tool) => tool.name === "eve__tool") as
      | {
          readonly inputSchema?: {
            readonly properties?: { readonly input?: { readonly additionalProperties?: unknown } };
          };
        }
      | undefined;
    expect(callTool?.inputSchema?.properties?.input?.additionalProperties).toBeUndefined();
    const toolResultText = JSON.stringify(calls[1]?.prompt);
    expect(toolResultText).toContain("eve__tool reaches no entry named");
    expect(toolResultText).toContain("secret_action");
  });

  it("composes stacked compact stages via below() and drops compacted-away turn context", async () => {
    const order: string[] = [];
    const { calls, model } = scriptedModel([
      { toolCall: { id: "c1", input: {}, name: "ping" } },
      "after compaction",
    ]);

    const seenCompactSnapshots: {
      readonly input: string;
      readonly history: readonly {
        readonly content: unknown;
        readonly origin?: string;
        readonly role: string;
      }[];
      readonly instructions: readonly InstructionBlock[];
      readonly model: {
        readonly id: string;
        readonly provider?: string;
        readonly contextWindowTokens?: number;
      };
      readonly sessionId: string;
      readonly toolNames: readonly string[];
      readonly turnId: string | undefined;
    }[] = [];
    const reply = await sendCoreTurn(
      {
        agent: {
          defaultTools: false,
          harness: defineHarness([
            {
              compact: async (ctx, below) => {
                order.push(`outer:${ctx.history.length}`);
                seenCompactSnapshots.push({
                  history: ctx.history.map(({ content, origin, role }) => ({
                    content,
                    ...(origin !== undefined && { origin }),
                    role,
                  })),
                  input: ctx.input,
                  instructions: ctx.instructions,
                  model: {
                    contextWindowTokens: ctx.model.contextWindowTokens,
                    id: ctx.model.id,
                    provider: ctx.model.provider,
                  },
                  sessionId: ctx.session.id,
                  toolNames: Object.keys(ctx.tools),
                  turnId: ctx.turn?.id,
                });
                if (ctx.history.length < 3) return undefined;
                return await below();
              },
              provideTools: {
                ping: simpleTool("Produce verbose output.", () => "verbose tool output"),
              },
              turnContext: async (ctx, below) => [
                ...(await below()),
                { content: `Context for ${ctx.turn?.id ?? "none"}.`, role: "user" },
              ],
            },
            {
              compact: async (ctx) => {
                order.push(`inner:${ctx.history.length}`);
                if (ctx.history.length < 3) return undefined;
                return [
                  {
                    content: "Harness compacted checkpoint.",
                    kind: "context.compaction",
                    role: "user",
                  },
                ];
              },
            },
          ]),
          instructions: "Keep answers brief.",
          model,
          modelContextWindowTokens: 200_000,
        },
      },
      "turn one",
    );
    expect(reply).toBe("after compaction");

    expect(order).toEqual(["outer:2", "outer:4", "inner:4", "outer:1"]);
    const firstTurnId = seenCompactSnapshots[0]?.turnId;
    expect(firstTurnId).toBeTruthy();
    expect(seenCompactSnapshots[0]).toMatchObject({
      history: [
        { content: `Context for ${firstTurnId}.`, origin: "injected", role: "user" },
        { content: "turn one", role: "user" },
      ],
      input: "turn one",
      instructions: [{ text: "Keep answers brief." }],
      model: { contextWindowTokens: 200_000, id: "claude-sonnet-4-5", provider: "anthropic" },
      toolNames: ["ping"],
    });
    expect(seenCompactSnapshots[0]?.sessionId).toBeTruthy();
    expect(calls).toHaveLength(2);
    expect(JSON.stringify(calls[1]?.prompt)).toContain("Harness compacted checkpoint.");
    expect(JSON.stringify(calls[1]?.prompt)).not.toContain("verbose tool output");
    expect(JSON.stringify(calls[1]?.prompt)).not.toContain(`Context for ${firstTurnId}.`);
  });

  it("supports slash commands in next with zero model calls and tagged tool invocation", async () => {
    let statusChecks = 0;
    const { calls, model } = scriptedModel(["model should not run"]);

    const slashHarness = defineHarness({
      next: async (ctx, below) => {
        if (ctx.reason === "input" && ctx.input.trim() === "/ping") {
          return { settle: "pong" };
        }
        if (ctx.reason === "input" && ctx.input.trim() === "/status") {
          return {
            call: [{ input: { scope: "prod" }, tag: "status", tool: "get_status" }],
          };
        }
        if (ctx.reason === "call") {
          const statusCall = ctx.calls.find((call) => call.tag === "status");
          if (statusCall !== undefined) {
            return {
              settle: `Status: ${JSON.stringify(statusCall.output)}`,
            };
          }
        }
        return await below();
      },
      provideTools: {
        get_status: defineTool({
          description: "Check service status.",
          execute: async (input: { readonly scope: string }) => {
            statusChecks += 1;
            return { ok: true, scope: input.scope };
          },
          inputSchema: {
            additionalProperties: false,
            properties: { scope: { type: "string" } },
            required: ["scope"],
            type: "object",
          },
        }),
      },
    });

    expect(
      await sendCoreTurn(
        { agent: { harness: slashHarness, model, modelContextWindowTokens: 200_000 } },
        "/ping",
      ),
    ).toBe("pong");
    expect(
      await sendCoreTurn(
        { agent: { harness: slashHarness, model, modelContextWindowTokens: 200_000 } },
        "/status",
      ),
    ).toBe('Status: {"ok":true,"scope":"prod"}');

    expect(calls).toHaveLength(0);
    expect(statusChecks).toBe(1);
  });

  it("runs a critic loop with layer-scoped continuations and enforces approvals on harness calls", async () => {
    let testRuns = 0;
    let deniedRuns = 0;
    const innerContinuations: number[] = [];
    const { calls, model } = scriptedModel(["draft fix", "final fix"]);

    const reply = await sendCoreTurn(
      {
        agent: {
          harness: defineHarness([
            {
              next: async (ctx, below) => {
                if (ctx.reason === "call") {
                  const deniedCall = ctx.calls.find((call) => call.tag === "denied-check");
                  const verifyCalls = ctx.calls.filter((call) => call.tag === "verify");
                  const latest = verifyCalls.at(-1);
                  if (deniedCall !== undefined && latest === undefined) {
                    expect(deniedCall.status).toBe("denied");
                    return { call: [{ input: {}, tag: "verify", tool: "run_tests" }] };
                  }
                  if (latest !== undefined) {
                    const passed = (latest.output as { readonly passed?: boolean } | undefined)
                      ?.passed;
                    if (passed === true) return { settle: "verified: final fix" };
                    return { model: { message: "Tests failed; fix the bug." } };
                  }
                }
                const action = await below();
                if (!("settle" in action) || ctx.continuations >= 2) return action;
                if (ctx.calls.length === 0) {
                  return { call: [{ input: {}, tag: "denied-check", tool: "blocked_action" }] };
                }
                return { call: [{ input: {}, tag: "verify", tool: "run_tests" }] };
              },
              provideTools: {
                blocked_action: simpleTool(
                  "Always denied.",
                  () => {
                    deniedRuns += 1;
                    return "should not run";
                  },
                  { approval: () => "denied" },
                ),
                run_tests: simpleTool("Run test suite.", () => {
                  testRuns += 1;
                  return { passed: testRuns >= 2 };
                }),
              },
            },
            {
              next: async (ctx, below) => {
                innerContinuations.push(ctx.continuations);
                return await below();
              },
            },
          ]),
          model,
          modelContextWindowTokens: 200_000,
        },
      },
      "fix the bug",
    );
    expect(reply).toContain("verified: final fix");

    expect(calls).toHaveLength(2);
    expect(testRuns).toBe(2);
    expect(deniedRuns).toBe(0);
    expect(innerContinuations.every((count) => count === 0)).toBe(true);
    expect(JSON.stringify(calls[1]?.prompt)).toContain("Tests failed; fix the bug.");
  });

  it("exposes structured ModelCallError via isModelCallError() to user call() fallback harnesses", async () => {
    const primary = createScriptedModel(
      [
        {
          error: Object.assign(new Error("Too many requests"), {
            isRetryable: true,
            name: "AI_APICallError",
            responseHeaders: { "retry-after-ms": "1250" },
            statusCode: 429,
          }),
        },
      ],
      { modelId: "primary-model", provider: "anthropic" },
    );
    const fallback = scriptedModel(["from fallback model"]);
    const observedReasons: unknown[] = [];

    const reply = await sendCoreTurn(
      {
        agent: {
          harness: defineHarness({
            async call(ctx, below) {
              try {
                return await below();
              } catch (err) {
                if (!isModelCallError(err)) throw err;
                observedReasons.push({ reason: err.reason, retryable: err.retryable });
                switch (err.reason.kind) {
                  case "rate_limit":
                  case "transient":
                    if (ctx.hasEmittedOutput) throw err;
                    return await below({ model: fallback.model });
                  default:
                    throw err;
                }
              }
            },
            extends: false,
          }),
          model: primary.model,
        },
      },
      "hello with fallback",
    );

    expect(reply).toBe("from fallback model");
    expect(primary.calls).toHaveLength(1);
    expect(fallback.calls).toHaveLength(1);
    expect(observedReasons).toEqual([
      { reason: { kind: "rate_limit", retryAfterMs: 1_250, status: 429 }, retryable: true },
    ]);
  });

  it("commits turnContext once before input in canonical session.history() with custom kind and injected provenance, including no-op turns", async () => {
    let turnContextRuns = 0;
    const { calls, model } = scriptedModel([
      { toolCall: { id: "c_0", input: {}, name: "ping" } },
      "reply_1",
      { toolCall: { id: "c_2", input: {}, name: "ping" } },
      "reply_3",
    ]);

    const session = createCoreSession({
      agent: {
        harness: defineHarness({
          extends: false,
          provideTools: {
            ping: simpleTool("Ping.", () => "pong"),
          },
          turnContext: () => {
            turnContextRuns += 1;
            return turnContextRuns === 1
              ? [{ content: "cwd: /workspace", kind: "environment", role: "user" }]
              : [];
          },
        }),
        model,
      },
    });

    try {
      await session.send("first turn");
      expect(turnContextRuns).toBe(1);
      expect(calls).toHaveLength(2);

      const historyAfterTurn1 = fromAiSdkMessages(await session.history());
      expect(historyAfterTurn1[0]).toMatchObject({
        content: "cwd: /workspace",
        kind: "environment",
        origin: "injected",
        role: "user",
      });
      expect(historyAfterTurn1[1]).toMatchObject({
        content: "first turn",
        kind: "user",
        role: "user",
      });
      expect(historyAfterTurn1[1]?.origin).toBeUndefined();
      expect(filterConversationHistory(historyAfterTurn1).map((m) => m.role)).toEqual([
        "user",
        "assistant",
        "tool",
        "assistant",
      ]);

      await session.send("second turn");
      expect(turnContextRuns).toBe(2);
      expect(calls).toHaveLength(4);
    } finally {
      session.close();
    }
  });

  it("does not re-run or duplicate turnContext across durable approval resume or empty turnContext results", async () => {
    const storage = createMemoryStorage();
    const sessionId = "s-turn-context-approval-resume";
    let turnContextRuns = 0;
    const { model } = scriptedModel([
      { toolCall: { id: "c_0", input: {}, name: "deploy" } },
      "done_1",
      { toolCall: { id: "c_2", input: {}, name: "deploy" } },
      "done_3",
    ]);
    const makeSession = () =>
      createCoreSession({
        agent: {
          harness: defineHarness({
            extends: false,
            provideTools: {
              deploy: simpleTool("Deploy.", () => "deployed", {
                approval: () => "user-approval",
              }),
            },
            turnContext: () => {
              turnContextRuns += 1;
              return turnContextRuns === 1
                ? [{ content: "cwd: /workspace", kind: "environment", role: "user" }]
                : [];
            },
          }),
          model,
        },
        sessionId,
        storage,
      });

    const first = makeSession();
    const parked1 = await first.send("deploy first");
    expect(parked1.status).toBe("parked");
    expect(turnContextRuns).toBe(1);
    const approval1 = parked1.openInteractionIds[0]!;

    const resumed = makeSession();
    try {
      const done1 = await resumed.answer(approval1, { optionId: "approve" });
      expect(done1.status).toBe("idle");
      expect(turnContextRuns).toBe(1);

      const history1 = fromAiSdkMessages(await resumed.history());
      const injected = history1.filter((message) => message.origin === "injected");
      expect(injected).toEqual([
        expect.objectContaining({
          content: "cwd: /workspace",
          kind: "environment",
          origin: "injected",
          role: "user",
        }),
      ]);

      const parked2 = await resumed.send("deploy second");
      expect(parked2.status).toBe("parked");
      expect(turnContextRuns).toBe(2);
      const done2 = await resumed.answer(parked2.openInteractionIds[0]!, { optionId: "approve" });
      expect(done2.status).toBe("idle");
      expect(turnContextRuns).toBe(2);
    } finally {
      storage.close?.();
    }
  });

  it("runs turnContext once before the model when next calls a tool first", async () => {
    let turnContextRuns = 0;
    const { calls, model } = scriptedModel(["done"]);
    const session = createCoreSession({
      agent: {
        harness: defineHarness({
          next: (ctx, below) => {
            if (ctx.reason === "input") {
              return { call: [{ input: {}, tool: "prefetch" }] };
            }
            return below();
          },
          provideTools: {
            prefetch: simpleTool("Prefetch context.", () => "prefetched"),
          },
          turnContext: () => {
            turnContextRuns += 1;
            return [{ content: "cwd: /workspace", kind: "environment", role: "user" }];
          },
        }),
        model,
      },
      sessionId: "s-next-tool-before-model-turn-context",
    });

    const result = await session.send("hello");
    expect(result.status).toBe("idle");
    expect(turnContextRuns).toBe(1);
    expect(calls).toHaveLength(1);
    expect(JSON.stringify(calls[0]!.prompt)).toContain("cwd: /workspace");
    const history = fromAiSdkMessages(await session.history());
    const injectedIndex = history.findIndex(
      (message) => message.origin === "injected" && message.content === "cwd: /workspace",
    );
    const userIndex = history.findIndex(
      (message) => message.role === "user" && message.content === "hello",
    );
    expect(injectedIndex).toBeGreaterThanOrEqual(0);
    expect(injectedIndex).toBeLessThan(userIndex);
  });

  it("commits request-stage ctx.announce() on attempt success and rolls it back on call fallback", async () => {
    const primary = createScriptedModel(
      ["ok-1", "ok-2", { error: new Error("primary unavailable") }],
      { modelId: "primary-model", provider: "anthropic.messages" },
    );
    const fallback = createScriptedModel(["recovered"], {
      modelId: "fallback-model",
      provider: "openai.responses",
    });

    let mode = "fast";
    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness: defineHarness({
          call: async (_ctx, below) => {
            try {
              return await below();
            } catch {
              return await below({ model: fallback.model });
            }
          },
          request: async (ctx, below) => {
            const req = await below();
            const value = ctx.model.id === "fallback-model" ? "safe" : mode;
            ctx.announce({
              initial: "",
              key: "custom.mode",
              render: (previous) =>
                previous === undefined
                  ? `Mode set to ${value}.`
                  : `Mode changed from ${previous} to ${value}.`,
              value,
            });
            return req;
          },
        }),
        model: primary.model,
      },
      sessionId: "s-request-announce-rollback",
      storage: memory(),
    });

    const userTextsOf = (prompt: (typeof primary.calls)[number]["prompt"]) =>
      prompt
        .filter((m) => m.role === "user")
        .map((m) =>
          m.content
            .map((part) => (part.type === "text" ? part.text : ""))
            .join("")
            .trim(),
        );

    try {
      expect((await session.send("Turn 1")).status).toBe("idle");
      expect(userTextsOf(primary.calls[0]!.prompt)).toEqual(["Mode set to fast.", "Turn 1"]);

      expect((await session.send("Turn 2")).status).toBe("idle");
      expect(userTextsOf(primary.calls[1]!.prompt)).toEqual([
        "Mode set to fast.",
        "Turn 1",
        "Turn 2",
      ]);

      mode = "failed-primary";
      expect((await session.send("Turn 3")).status).toBe("idle");
      expect(userTextsOf(primary.calls[2]!.prompt)).toEqual([
        "Mode set to fast.",
        "Turn 1",
        "Turn 2",
        "Mode changed from fast to failed-primary.",
        "Turn 3",
      ]);
      expect(userTextsOf(fallback.calls[0]!.prompt)).toEqual([
        "Mode set to fast.",
        "Turn 1",
        "Turn 2",
        "Mode changed from fast to safe.",
        "Turn 3",
      ]);

      const history = fromAiSdkMessages(await session.history());
      const stateMessages = history
        .filter((m) => m.role === "user" && m.kind === "context.state")
        .map((m) => m.content);
      expect(stateMessages).toEqual(["Mode set to fast.", "Mode changed from fast to safe."]);
    } finally {
      session.close();
    }
  });

  it("composes cacheAwareWaitsHarness on standalone createCoreSession across TTL updates, fallback, and gateway caching overrides", async () => {
    const gatewayAnthropic = createScriptedModel(["ok-1", "ok-2", "ok-5", "ok-6"], {
      modelId: "anthropic/claude-sonnet-4-5",
      provider: "gateway.language-model",
    });
    const anthropic1h = createScriptedModel(["ok-3"], {
      modelId: "claude-opus-5-5",
      provider: "anthropic.messages",
    });
    const failingPrimary = createScriptedModel([{ error: new Error("gateway primary down") }], {
      modelId: "anthropic/claude-sonnet-4-5",
      provider: "gateway.language-model",
    });
    const openaiFallback = createScriptedModel(["ok-4"], {
      modelId: "openai/gpt-5",
      provider: "gateway.language-model",
    });

    let active: "gateway-5m" | "direct-1h" | "failing-primary" = "gateway-5m";
    let disableCaching = false;

    const session = createCoreSession({
      agent: {
        defaultTools: false,
        harness: defineHarness({
          call: async (_ctx, below) => {
            try {
              return await below();
            } catch {
              return await below({ model: openaiFallback.model });
            }
          },
          model: () => {
            if (active === "direct-1h") {
              return {
                model: anthropic1h.model,
                modelOptions: { promptCache: { anthropic: { ttl: "1h" } } },
              };
            }
            if (active === "failing-primary") return failingPrimary.model;
            return gatewayAnthropic.model;
          },
          request: async (_ctx, below) => {
            const req = await below();
            if (!disableCaching) return req;
            return {
              ...req,
              providerOptions: {
                ...req.providerOptions,
                gateway: { ...req.providerOptions?.gateway, caching: false },
              },
            };
          },
          use: [cacheAwareWaitsHarness],
        }),
        model: gatewayAnthropic.model,
      },
      sessionId: "s-standalone-cache-aware-waits",
      storage: memory(),
    });

    const userTextsOf = (prompt: (typeof gatewayAnthropic.calls)[number]["prompt"]) =>
      prompt
        .filter((m) => m.role === "user")
        .map((m) =>
          m.content
            .map((part) => (part.type === "text" ? part.text : ""))
            .join("")
            .trim(),
        );

    try {
      expect((await session.send("Turn 1")).status).toBe("idle");
      expect(userTextsOf(gatewayAnthropic.calls[0]!.prompt)).toEqual([
        expect.stringContaining("240s"),
        "Turn 1",
      ]);

      expect((await session.send("Turn 2")).status).toBe("idle");
      expect(userTextsOf(gatewayAnthropic.calls[1]!.prompt)).toEqual([
        expect.stringContaining("240s"),
        "Turn 1",
        "Turn 2",
      ]);

      active = "direct-1h";
      expect((await session.send("Turn 3")).status).toBe("idle");
      expect(userTextsOf(anthropic1h.calls[0]!.prompt)).toEqual([
        expect.stringContaining("240s"),
        "Turn 1",
        "Turn 2",
        expect.stringContaining("3000s"),
        "Turn 3",
      ]);

      active = "failing-primary";
      expect((await session.send("Turn 4")).status).toBe("idle");
      expect(userTextsOf(openaiFallback.calls[0]!.prompt)).toEqual([
        expect.stringContaining("240s"),
        "Turn 1",
        "Turn 2",
        expect.stringContaining("3000s"),
        "Turn 3",
        expect.stringContaining("no longer uses the 1h wait budget"),
        "Turn 4",
      ]);

      active = "gateway-5m";
      expect((await session.send("Turn 5")).status).toBe("idle");
      expect(userTextsOf(gatewayAnthropic.calls[2]!.prompt)).toEqual([
        expect.stringContaining("240s"),
        "Turn 1",
        "Turn 2",
        expect.stringContaining("3000s"),
        "Turn 3",
        expect.stringContaining("no longer uses the 1h wait budget"),
        "Turn 4",
        expect.stringContaining("240s"),
        "Turn 5",
      ]);

      disableCaching = true;
      expect((await session.send("Turn 6")).status).toBe("idle");
      expect(userTextsOf(gatewayAnthropic.calls[3]!.prompt)).toEqual([
        expect.stringContaining("240s"),
        "Turn 1",
        "Turn 2",
        expect.stringContaining("3000s"),
        "Turn 3",
        expect.stringContaining("no longer uses the 1h wait budget"),
        "Turn 4",
        expect.stringContaining("240s"),
        "Turn 5",
        expect.stringContaining("no longer uses the 5m wait budget"),
        "Turn 6",
      ]);
    } finally {
      session.close();
    }
  });
});
