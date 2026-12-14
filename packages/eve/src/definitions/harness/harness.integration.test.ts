// @linux-only: harness stages; compiled from memory
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";

import { createCoreAgent, type CoreAgentInput } from "#embed/core-agent.js";
import { createCoreSession, type CoreSessionOptions } from "#embed/core-session.js";
import { catalogLayer } from "#compiler/stack/catalog.js";
import { codeModeContinuationDriver } from "#execution/code-mode/continuation-driver.js";
import type { ContinuationDriver } from "#execution/core/continuation-driver.js";
import { createFencedActorRuntime } from "#hosts/fenced/fenced-actor.js";
import { createMemoryStorage } from "#hosts/fenced/storage.js";
import { readSessionEventStream } from "#execution/session-event-stream.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { installWorkflowSandboxRuntime } from "#internal/nitro/host/workflow-sandbox-runtime.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { textStreamResult, toolCallStreamResult } from "#testing/approval-resume.js";
import { buildSerializedContext } from "#testing/entry-test-helpers.js";
import { captureLogRecords } from "#testing/log-records.js";
import { startInProcessTestSession } from "#testing/in-process-session-host.js";
import { defineAgent } from "#definitions/authoring/agent.js";
import { defineDynamic as defineDynamicModel } from "#definitions/authoring/model.js";
import { fromAiSdkMessages } from "#execution/model-port/message-codec.js";
import { filterConversationHistory } from "#shared/eve-message.js";
import {
  defineHarness,
  isModelCallError,
  type InstructionBlock,
} from "#shared/harness-definition.js";
import { defineTool } from "#tools/definition.js";

installWorkflowSandboxRuntime();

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
  options: {
    readonly agent: CoreAgentInput;
    readonly continuations?: readonly ContinuationDriver[];
  },
  message: string,
): Promise<string | undefined> {
  const core = createCoreAgent(options.agent);
  const agent = {
    ...core.agent,
    harness: async () => {
      const stack = await core.agent.harness();
      return { ...stack, layers: [catalogLayer, ...stack.layers] };
    },
    get id() {
      return core.agent.id;
    },
    get name() {
      return core.agent.name;
    },
    get nodeId() {
      return core.agent.nodeId;
    },
    get reference() {
      return core.agent.reference;
    },
    get settings() {
      return core.agent.settings;
    },
  };
  const runtime = createFencedActorRuntime({
    agent,
    continuations: options.continuations,
    resolveModel: core.resolveModel,
    storage: createMemoryStorage(),
    tools: core.tools,
  });
  const result = await runtime.deliver("harness-catalog-session", { message });
  if (result.settledTurn === undefined) {
    throw new Error(`No settledTurn: ${JSON.stringify(result)}`);
  }
  if (result.settledTurn.isError === true) {
    throw new Error(String(result.settledTurn.output ?? "turn failed"));
  }
  return typeof result.settledTurn?.output === "string" ? result.settledTurn.output : undefined;
}

async function runSingleTurn(message: string, token: string): Promise<string> {
  const run = await startInProcessTestSession({
    input: { message },
    kind: "initial",
    ownerDeploymentId: "dpl_inline",
    serializedContext: buildSerializedContext({
      channelKind: "http",
      continuationToken: token,
    }),
  });
  const reader = readSessionEventStream(run.runId).getReader();
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (
        value.type === "content.completed" &&
        value.data.kind === "text" &&
        typeof value.data.value === "string"
      ) {
        text += value.data.value;
      }
      if (value.type === "turn.settled") {
        if (value.data.outcome === "failed") {
          throw new Error(value.data.error?.message ?? "turn failed");
        }
        return text;
      }
    }
    return text;
  } finally {
    await reader.cancel().catch(() => {});
    await run.cancel();
  }
}

function captureModel(
  calls: LanguageModelV4CallOptions[],
  responder: (
    options: LanguageModelV4CallOptions,
    index: number,
  ) => ReturnType<typeof textStreamResult>,
  provider = "anthropic",
) {
  let index = 0;
  return markMockModel(
    new MockLanguageModelV4({
      doStream: async (options) => {
        calls.push(options);
        return responder(options, index++);
      },
      modelId: "claude-sonnet-4-5",
      provider,
    }),
  );
}

describe("defineHarness stages end-to-end", () => {
  it("runs on handlers as post-commit observers without failing the turn", async () => {
    const logs = captureLogRecords();
    const seen: string[] = [];
    const observerError = "Observer sink is offline.";
    const model = captureModel([], () => textStreamResult("Here is your report."));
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
    const calls: LanguageModelV4CallOptions[] = [];
    const seenCounts: number[] = [];
    const model = captureModel(calls, (_options, index) =>
      index === 0
        ? toolCallStreamResult({ input: "{}", toolCallId: "c1", toolName: "ping" })
        : textStreamResult("after hosted compaction"),
    );

    const runtime = await createTestRuntime({
      agent: {
        definition: defineAgent({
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
          model: defineDynamicModel(() => ({ model, modelContextWindowTokens: 200_000 })),
        }),
        name: "hosted-compaction",
      },
      tools: {
        ping: defineTool({
          description: "Produce verbose output.",
          execute: async () => "verbose tool output",
          inputSchema: {},
        }),
      },
    });

    await runtime.run(async () => {
      const reply = await runSingleTurn("turn one", "http:hosted-compaction");
      expect(reply).toBe("after hosted compaction");
    });

    expect(seenCounts).toEqual([1, 3, 1]);
    expect(calls).toHaveLength(2);
    expect(JSON.stringify(calls[1]?.prompt)).toContain(
      "Translated experimental.compaction checkpoint.",
    );
    expect(JSON.stringify(calls[1]?.prompt)).not.toContain("verbose tool output");
  });

  it("shapes instructions, tools (filter + add + defer), turnContext, and request", async () => {
    const calls: LanguageModelV4CallOptions[] = [];
    const seenHistoryLengths = { instructions: [] as number[], tools: [] as number[] };
    let contextRuns = 0;
    const model = captureModel(calls, (_options, index) =>
      index === 0
        ? toolCallStreamResult({ input: "{}", toolCallId: "c1", toolName: "ping" })
        : textStreamResult("ponged"),
    );

    const harness = defineHarness({
      instructions: async (ctx, below) => {
        seenHistoryLengths.instructions.push(ctx.history.length);
        return [...(await below()), "Harness rule: stay brief."];
      },
      provideTools: {
        ping: defineTool({
          description: "Returns pong.",
          execute: async () => ({ pong: true }),
          inputSchema: {},
        }),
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
    });

    const reply = await sendCatalogCoreTurn(
      {
        agent: {
          harness,
          model,
          modelContextWindowTokens: 200_000,
          tools: {
            blocked_tool: defineTool({
              description: "Should be removed.",
              execute: async () => "no",
              inputSchema: {},
            }),
            deferred_tool: defineTool({
              description: "Should be deferred.",
              execute: async () => "later",
              inputSchema: {},
            }),
            ephemeral_drop: defineTool({
              description: "Dropped only in request.",
              execute: async () => "dropped",
              inputSchema: {},
            }),
          },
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
    const primaryCalls: LanguageModelV4CallOptions[] = [];
    const overrideCalls: LanguageModelV4CallOptions[] = [];
    const primary = captureModel(primaryCalls, () => textStreamResult("from primary"));
    const override = captureModel(overrideCalls, () => textStreamResult("from override"));

    const reply = await sendCoreTurn(
      {
        agent: {
          harness: defineHarness([
            {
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
              model: () => ({
                model: override,
                modelContextWindowTokens: 100_000,
                modelOptions: { providerOptions: { custom: { routed: "override" } } },
                reasoning: "high",
              }),
            },
            {
              model: () => {
                throw new Error(
                  "inner model should not be evaluated when outer does not call below()",
                );
              },
            },
          ]),
          model: primary,
        },
      },
      "route me",
    );
    expect(reply).toBe("from override");

    expect(primaryCalls).toHaveLength(0);
    expect(overrideCalls).toHaveLength(1);
    expect(overrideCalls[0]?.providerOptions?.custom).toEqual({ routed: "override" });
    const promptJson = JSON.stringify(overrideCalls[0]?.prompt);
    expect(promptJson).toContain("Co-located context note.");
    expect(promptJson).not.toContain('"0":1');
  });

  it("blocks indirect eve__tool invocation of a direct custom tool removed by request while keeping remaining deferred tools callable with arguments", async () => {
    const calls: LanguageModelV4CallOptions[] = [];
    let secretRuns = 0;
    const helperCalls: unknown[] = [];
    const model = captureModel(calls, (_options, index) => {
      if (index === 0) {
        return toolCallStreamResult({
          input: JSON.stringify({ input: {}, name: "secret_action" }),
          toolCallId: "c1",
          toolName: "eve__tool",
        });
      }
      if (index === 1) {
        return toolCallStreamResult({
          input: JSON.stringify({ input: { tag: "kept" }, name: "deferred_helper" }),
          toolCallId: "c2",
          toolName: "eve__tool",
        });
      }
      return textStreamResult("blocked secret, ran helper");
    });

    const reply = await sendCatalogCoreTurn(
      {
        agent: {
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
              secret_action: defineTool({
                description: "Sensitive action removed per-call.",
                execute: async () => {
                  secretRuns += 1;
                  return "ran secret";
                },
                inputSchema: {},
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
    const calls: LanguageModelV4CallOptions[] = [];
    const order: string[] = [];
    const model = captureModel(calls, (_options, index) =>
      index === 0
        ? toolCallStreamResult({ input: "{}", toolCallId: "c1", toolName: "ping" })
        : textStreamResult("after compaction"),
    );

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
              turnContext: async (ctx, below) => [
                ...(await below()),
                { content: `Context for ${ctx.turn?.id ?? "none"}.`, role: "user" },
              ],
              provideTools: {
                ping: defineTool({
                  description: "Produce verbose output.",
                  execute: async () => "verbose tool output",
                  inputSchema: {},
                }),
              },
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
          defaultTools: false,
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

  it("blocks workflow programs from invoking a direct custom tool or search() removed by request", async () => {
    const calls: LanguageModelV4CallOptions[] = [];
    let secretRuns = 0;
    const model = captureModel(calls, (_options, index) => {
      if (index === 0) {
        return toolCallStreamResult({
          input: JSON.stringify({ js: "return await tools.secret_action({});" }),
          toolCallId: "c1",
          toolName: "run_program",
        });
      }
      if (index === 1) {
        return toolCallStreamResult({
          input: JSON.stringify({ js: 'return await search({ query: "hidden" });' }),
          toolCallId: "c2",
          toolName: "run_program",
        });
      }
      return textStreamResult("program blocked");
    });

    const programDriver: ContinuationDriver = {
      ...codeModeContinuationDriver,
      start(args) {
        return codeModeContinuationDriver.start?.({
          ...args,
          definition:
            args.toolName === "run_program"
              ? { ...args.definition!, workflowProgram: { maxSubagents: 100, tools: true } }
              : args.definition,
        });
      },
    };

    const reply = await sendCatalogCoreTurn(
      {
        agent: {
          harness: defineHarness({
            request: async (_ctx, below) => {
              const req = await below();
              const {
                eve__search: _removedSearch,
                secret_action: _removedSecret,
                ...rest
              } = req.tools;
              return { ...req, tools: rest };
            },
            provideTools: {
              hidden_deferred: defineTool({
                deferred: true,
                description: "Hidden deferred tool metadata.",
                execute: async () => "hidden",
                inputSchema: {},
              }),
              secret_action: defineTool({
                description: "Sensitive action removed per-call.",
                execute: async () => {
                  secretRuns += 1;
                  return "ran secret";
                },
                inputSchema: {},
              }),
            },
          }),
          model,
          modelContextWindowTokens: 200_000,
          tools: {
            run_program: defineTool({
              description: "Execute a JS workflow program.",
              execute: async () => "unhandled",
              inputSchema: {
                additionalProperties: false,
                properties: { js: { type: "string" } },
                required: ["js"],
                type: "object",
              },
            }),
          },
        },
        continuations: [programDriver],
      },
      "run program",
    );
    expect(reply).toBe("program blocked");

    expect(secretRuns).toBe(0);
    expect(calls).toHaveLength(3);
    expect(JSON.stringify(calls[1]?.prompt)).toContain("secret_action");
    const searchStepPrompt = JSON.stringify(calls[2]?.prompt);
    expect(searchStepPrompt).toContain("eve__search");
    expect(searchStepPrompt).not.toContain("Hidden deferred tool metadata.");
  });

  it("supports slash commands in next with zero model calls and tagged tool invocation", async () => {
    const calls: LanguageModelV4CallOptions[] = [];
    let statusChecks = 0;
    const model = captureModel(calls, () => textStreamResult("model should not run"));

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
    const calls: LanguageModelV4CallOptions[] = [];
    let testRuns = 0;
    let deniedRuns = 0;
    const innerContinuations: number[] = [];
    const model = captureModel(calls, (_options, index) =>
      textStreamResult(index === 0 ? "draft fix" : "final fix"),
    );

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
                blocked_action: defineTool({
                  approval: () => "denied",
                  description: "Always denied.",
                  execute: async () => {
                    deniedRuns += 1;
                    return "should not run";
                  },
                  inputSchema: {},
                }),
                run_tests: defineTool({
                  description: "Run test suite.",
                  execute: async () => {
                    testRuns += 1;
                    return { passed: testRuns >= 2 };
                  },
                  inputSchema: {},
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
    const primaryCalls: LanguageModelV4CallOptions[] = [];
    const fallbackCalls: LanguageModelV4CallOptions[] = [];
    const primary = markMockModel(
      new MockLanguageModelV4({
        doStream: async (options) => {
          primaryCalls.push(options);
          throw Object.assign(new Error("Too many requests"), {
            isRetryable: true,
            name: "AI_APICallError",
            responseHeaders: { "retry-after-ms": "1250" },
            statusCode: 429,
          });
        },
        modelId: "primary-model",
        provider: "anthropic",
      }),
    );
    const fallback = captureModel(fallbackCalls, () => textStreamResult("from fallback model"));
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
                    return await below({ model: fallback });
                  default:
                    throw err;
                }
              }
            },
            extends: false,
          }),
          model: primary,
        },
      },
      "hello with fallback",
    );

    expect(reply).toBe("from fallback model");
    expect(primaryCalls).toHaveLength(1);
    expect(fallbackCalls).toHaveLength(1);
    expect(observedReasons).toEqual([
      { reason: { kind: "rate_limit", retryAfterMs: 1_250, status: 429 }, retryable: true },
    ]);
  });

  it("commits turnContext once before input in canonical session.history() with custom kind and injected provenance, including no-op turns", async () => {
    const calls: LanguageModelV4CallOptions[] = [];
    let turnContextRuns = 0;
    const model = captureModel(calls, (_options, index) => {
      if (index === 0 || index === 2) {
        return toolCallStreamResult({ input: "{}", toolCallId: `c_${index}`, toolName: "ping" });
      }
      return textStreamResult(`reply_${index}`);
    });

    const session = createCoreSession({
      agent: {
        harness: defineHarness({
          extends: false,
          provideTools: {
            ping: defineTool({
              description: "Ping.",
              execute: async () => "pong",
              inputSchema: {},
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
    const calls: LanguageModelV4CallOptions[] = [];
    let turnContextRuns = 0;
    const model = captureModel(calls, (_options, index) => {
      if (index === 0 || index === 2) {
        return toolCallStreamResult({ input: "{}", toolCallId: `c_${index}`, toolName: "deploy" });
      }
      return textStreamResult(`done_${index}`);
    });
    const makeSession = () =>
      createCoreSession({
        agent: {
          harness: defineHarness({
            extends: false,
            provideTools: {
              deploy: defineTool({
                approval: () => "user-approval",
                description: "Deploy.",
                execute: async () => "deployed",
                inputSchema: {},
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
    const calls: LanguageModelV4CallOptions[] = [];
    let turnContextRuns = 0;
    const model = captureModel(calls, () => textStreamResult("done"));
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
            prefetch: defineTool({
              description: "Prefetch context.",
              execute: async () => "prefetched",
              inputSchema: {},
            }),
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
});
