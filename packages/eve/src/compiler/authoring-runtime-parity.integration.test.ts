import { APICallError, type LanguageModel } from "ai";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { ContextContainer } from "#context/container.js";
import { mergeCoreHost } from "#context/core-host.js";
import { defineDynamic as defineDynamicModel } from "#definitions/authoring/model.js";
import { createCoreSession, memory } from "#embed/core-session.js";
import { registrationOf } from "#execution/core/tool-registration.js";
import { createFencedActorRuntime } from "#hosts/fenced/fenced-actor.js";
import { createEveCoreHost } from "#hosts/register-eve-host.js";
import type { RuntimeAgentDefinition } from "#hosts/runtime/blueprint.js";
import {
  sessionAgentFromConfig,
  toServerCoreAgentInput,
} from "#hosts/runtime/lower-agent-config.js";
import { createRuntimeStepLifecycle } from "#hosts/runtime/step-lifecycle.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { createModelMetadata } from "#internal/model-catalog.js";
import { defineModel } from "#models/definition.js";
import { call } from "#public/events/index.js";
import { defineMemory, defineMemoryProvider } from "#public/memory/index.js";
import {
  defineHarness,
  isModelCallError,
  type Harness,
  type HarnessModelSnapshot,
} from "#shared/harness-definition.js";
import { toolResultValue, withAuthPorts, withMockSandbox } from "#testing/core-session.js";
import { createScriptedModel, type ScriptedModelHandle } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";
import { defineDynamic as defineDynamicTool } from "#tools/dynamic.js";
import { bash, type BashToolOutput } from "#tools/provided/bash.js";
import { toolResultFrom } from "#tools/result.js";

const MODEL_METADATA = createModelMetadata({
  catalog: {
    models: [
      {
        providers: [
          {
            contextWindowTokens: 1_000_000,
            maxOutputTokens: 65_536,
            provider: "google",
            providerModelId: "gemini-4-neon",
          },
        ],
        slug: "google/gemini-4-neon",
      },
      {
        providers: [
          {
            contextWindowTokens: 400_000,
            maxOutputTokens: 32_768,
            provider: "openai",
            providerModelId: "gpt-5.4",
          },
        ],
        slug: "openai/gpt-5.4",
      },
      {
        providers: [
          {
            contextWindowTokens: 200_000,
            maxOutputTokens: 16_384,
            provider: "anthropic",
            providerModelId: "claude-opus-5.5",
          },
        ],
        slug: "anthropic/claude-opus-5.5",
      },
    ],
    providerAliases: {},
  },
  fetchedAt: "2026-12-28T00:00:00.000Z",
});

const loadMetadata = async () => MODEL_METADATA;

interface ObservedRequest {
  readonly attempt: number;
  readonly instructions: readonly string[];
  readonly messageCount: number;
  readonly model: HarnessModelSnapshot;
  readonly purpose: "compaction" | "turn";
  readonly tools: readonly string[];
}

interface ObservedCompact {
  readonly model: HarnessModelSnapshot;
  readonly requested: boolean;
}

function createObservationHarness(extra?: Harness) {
  const requests: ObservedRequest[] = [];
  const compactions: ObservedCompact[] = [];
  const observer = defineHarness({
    compact: async (ctx, below) => {
      compactions.push({ model: ctx.model, requested: ctx.requested });
      return await below();
    },
    request: async (ctx, below) => {
      const req = await below();
      requests.push({
        attempt: ctx.attempt,
        instructions: req.instructions.map((block) => block.text),
        messageCount: req.messages.length,
        model: ctx.model,
        purpose: ctx.purpose,
        tools: Object.keys(req.tools).sort(),
      });
      return req;
    },
  });
  return {
    compactions,
    harness: extra === undefined ? observer : defineHarness({ use: [observer, extra] }),
    requests,
  };
}

function authError(message: string): APICallError {
  return new APICallError({
    isRetryable: false,
    message,
    requestBodyValues: {},
    responseBody: JSON.stringify({ error: { message } }),
    statusCode: 401,
    url: "https://example.invalid/v1/messages",
  });
}

describe("authoring-to-runtime parity matrix", () => {
  describe("Axis 1: model authoring parity", () => {
    interface ModelCell {
      readonly expectedContextWindowTokens: number;
      readonly expectedId: string;
      readonly expectedMaxOutputTokens: number;
      readonly label: string;
      readonly setup: () => {
        readonly auth?: boolean;
        readonly def: RuntimeAgentDefinition;
        readonly resolveModel?: (ref: { readonly id: string }) => Promise<LanguageModel>;
        readonly targetHandle: ScriptedModelHandle;
      };
    }

    const turnCells: readonly ModelCell[] = [
      {
        expectedContextWindowTokens: 1_000_000,
        expectedId: "google/gemini-4-neon",
        expectedMaxOutputTokens: 65_536,
        label: "static slug string",
        setup: () => {
          const targetHandle = createScriptedModel(["static-ok"], {
            modelId: "google/gemini-4-neon",
            provider: "gateway",
          });
          return {
            def: {
              defaultTools: false,
              instructions: "Respond concisely.",
              model: "google/gemini-4-neon",
            },
            resolveModel: async () => targetHandle.model,
            targetHandle,
          };
        },
      },
      {
        expectedContextWindowTokens: 1_000_000,
        expectedId: "google/gemini-4-neon",
        expectedMaxOutputTokens: 65_536,
        label: "direct AI SDK LanguageModel",
        setup: () => {
          const targetHandle = createScriptedModel(["direct-sdk-ok"], {
            modelId: "gemini-4-neon",
            provider: "google.generative-ai",
          });
          return {
            def: {
              defaultTools: false,
              instructions: "Respond concisely.",
              model: targetHandle.model,
            },
            targetHandle,
          };
        },
      },
      {
        expectedContextWindowTokens: 1_000_000,
        expectedId: "google/gemini-4-neon",
        expectedMaxOutputTokens: 65_536,
        label: "gateway-wrapped LanguageModel",
        setup: () => {
          const targetHandle = createScriptedModel(["gateway-sdk-ok"], {
            modelId: "google/gemini-4-neon",
            provider: "gateway",
          });
          return {
            def: {
              defaultTools: false,
              instructions: "Respond concisely.",
              model: targetHandle.model,
            },
            targetHandle,
          };
        },
      },
      {
        expectedContextWindowTokens: 200_000,
        expectedId: "anthropic/claude-opus-5.5",
        expectedMaxOutputTokens: 16_384,
        label: "defineModel()",
        setup: () => {
          const targetHandle = createScriptedModel(["defined-model-ok"], {
            modelId: "claude-opus-5.5",
            provider: "anthropic",
          });
          const defined = defineModel({
            auth: {
              getToken: async () => ({ token: "test-token" }),
              vercelConnect: { connector: "anthropic/parity" },
            },
            create: () => targetHandle.model,
            id: "anthropic/claude-opus-5.5",
          });
          return {
            auth: true,
            def: {
              defaultTools: false,
              instructions: "Respond concisely.",
              model: defined,
            },
            targetHandle,
          };
        },
      },
      {
        expectedContextWindowTokens: 400_000,
        expectedId: "openai/gpt-5.4",
        expectedMaxOutputTokens: 32_768,
        label: "defineDynamic() returning slug string",
        setup: () => {
          const targetHandle = createScriptedModel(["dynamic-slug-ok"], {
            modelId: "openai/gpt-5.4",
            provider: "gateway",
          });
          return {
            def: {
              defaultTools: false,
              instructions: "Respond concisely.",
              model: defineDynamicModel(() => "openai/gpt-5.4"),
            },
            resolveModel: async () => targetHandle.model,
            targetHandle,
          };
        },
      },
      {
        expectedContextWindowTokens: 1_000_000,
        expectedId: "google/gemini-4-neon",
        expectedMaxOutputTokens: 65_536,
        label: "defineDynamic() returning gateway LanguageModel",
        setup: () => {
          const targetHandle = createScriptedModel(["dynamic-gateway-ok"], {
            modelId: "google/gemini-4-neon",
            provider: "gateway",
          });
          markMockModel(targetHandle.model);
          return {
            def: {
              defaultTools: false,
              instructions: "Respond concisely.",
              model: defineDynamicModel(() => ({
                model: targetHandle.model,
                reasoning: "low",
              })),
            },
            targetHandle,
          };
        },
      },
      {
        expectedContextWindowTokens: 400_000,
        expectedId: "openai/gpt-5.4",
        expectedMaxOutputTokens: 32_768,
        label: "defineHarness({ model }) override",
        setup: () => {
          const targetHandle = createScriptedModel(["harness-override-ok"], {
            modelId: "openai/gpt-5.4",
            provider: "gateway",
          });
          return {
            def: {
              defaultTools: false,
              harness: defineHarness({
                model: async (_ctx, below) => {
                  const lower = await below();
                  expect(lower).toMatchObject({
                    model: "google/gemini-4-neon",
                    modelContextWindowTokens: 1_000_000,
                  });
                  return { model: "openai/gpt-5.4", reasoning: "medium" };
                },
              }),
              instructions: "Respond concisely.",
              model: "google/gemini-4-neon",
            },
            resolveModel: async (ref) => {
              expect(ref.id).toBe("openai/gpt-5.4");
              return targetHandle.model;
            },
            targetHandle,
          };
        },
      },
    ];

    it.each(turnCells)(
      "hydrates contextWindowTokens, maxOutputTokens, and canonical model ID through real session.send() for $label",
      async ({
        expectedContextWindowTokens,
        expectedId,
        expectedMaxOutputTokens,
        label,
        setup,
      }) => {
        const { auth, def, resolveModel, targetHandle } = setup();
        const observed = createObservationHarness(def.harness as Harness | undefined);
        const coreInput = toServerCoreAgentInput(
          { ...def, harness: observed.harness },
          `parity-${label}`,
          undefined,
          undefined,
          {
            modelMetadata: loadMetadata,
            ...(resolveModel !== undefined && { resolveModel }),
          },
        );
        const session = createCoreSession({
          agent: coreInput,
          ...(auth === true && { hostPorts: withAuthPorts() }),
          storage: memory(),
        });
        try {
          const turn = await session.send("Verify parity.");
          expect(turn.status).toBe("idle");
          expect(turn.settledTurn?.isError).not.toBe(true);
          expect(targetHandle.calls).toHaveLength(1);
          expect(JSON.stringify(targetHandle.calls[0]!.prompt)).toContain("Verify parity.");
          expect(observed.requests).toHaveLength(1);
          expect(observed.requests[0]).toMatchObject({
            attempt: 1,
            model: {
              contextWindowTokens: expectedContextWindowTokens,
              id: expectedId,
              maxOutputTokens: expectedMaxOutputTokens,
            },
            purpose: "turn",
          });
          expect(observed.requests[0]!.messageCount).toBeGreaterThanOrEqual(1);
          expect(observed.compactions).toHaveLength(1);
          expect(observed.compactions[0]!.model).toMatchObject({
            contextWindowTokens: expectedContextWindowTokens,
            maxOutputTokens: expectedMaxOutputTokens,
          });
        } finally {
          await session.close();
        }
      },
    );

    it("hydrates compaction.model separately from the turn model during real session.compact()", async () => {
      const turnModel = createScriptedModel(["Initial answer."], {
        modelId: "google/gemini-4-neon",
        provider: "gateway",
      });
      const compactModel = createScriptedModel(["Compacted summary."], {
        modelId: "openai/gpt-5.4",
        provider: "gateway",
      });
      const observed = createObservationHarness(
        defineHarness({
          compact: async (ctx, below) => {
            if (!ctx.requested) return await below();
            const summary = await ctx.call({
              messages: [{ content: "Summarize prior turn.", role: "user" }],
            });
            return [{ content: summary.text, kind: "user", role: "user" }];
          },
        }),
      );
      const coreInput = toServerCoreAgentInput(
        {
          compaction: { model: "openai/gpt-5.4" },
          defaultTools: false,
          harness: observed.harness,
          instructions: "Keep answers short.",
          model: "google/gemini-4-neon",
        },
        "parity-compaction-model",
        undefined,
        undefined,
        {
          modelMetadata: loadMetadata,
          resolveModel: async (ref) =>
            ref.id === "openai/gpt-5.4" ? compactModel.model : turnModel.model,
        },
      );
      const session = createCoreSession({ agent: coreInput, storage: memory() });
      try {
        expect((await session.send("Turn one.")).status).toBe("idle");
        expect((await session.compact()).status).toBe("idle");

        expect(turnModel.calls).toHaveLength(1);
        expect(compactModel.calls).toHaveLength(1);
        const turnReq = observed.requests.find((entry) => entry.purpose === "turn");
        const compactReq = observed.requests.find((entry) => entry.purpose === "compaction");
        expect(turnReq?.model).toMatchObject({
          contextWindowTokens: 1_000_000,
          id: "google/gemini-4-neon",
          maxOutputTokens: 65_536,
        });
        expect(compactReq?.model).toMatchObject({
          contextWindowTokens: 400_000,
          id: "openai/gpt-5.4",
          maxOutputTokens: 32_768,
        });
      } finally {
        await session.close();
      }
    });

    it("hydrates mounted subagent model overrides in both createCoreSession and sessionAgentFromConfig", async () => {
      const parentModel = createScriptedModel(
        [
          {
            toolCall: {
              id: "call-auditor",
              input: { prompt: "Check release notes." },
              name: "ops__auditor",
            },
          },
          "Parent finished with auditor reply.",
        ],
        { modelId: "google/gemini-4-neon", provider: "gateway" },
      );
      const childModel = createScriptedModel(["AUDITOR-PASSED"], {
        modelId: "anthropic/claude-opus-5.5",
        provider: "gateway",
      });
      const parentObserved = createObservationHarness();
      const childObserved = createObservationHarness();
      const rootDef: RuntimeAgentDefinition = {
        defaultTools: false,
        extensions: {
          ops: {
            subagents: {
              auditor: {
                defaultTools: false,
                description: "Audits release notes.",
                harness: childObserved.harness,
                instructions: "Audit thoroughly.",
                model: "anthropic/claude-opus-5.5",
              },
            },
          },
        },
        harness: parentObserved.harness,
        instructions: "Delegate release checks to ops__auditor.",
        model: "google/gemini-4-neon",
      };
      const resolveBySlug = async (ref: { readonly id: string }) =>
        ref.id === "anthropic/claude-opus-5.5" ? childModel.model : parentModel.model;

      const lifecycle = createRuntimeStepLifecycle();
      const session = createCoreSession({
        agent: toServerCoreAgentInput(rootDef, "parity-subagent-root", lifecycle, undefined, {
          modelMetadata: loadMetadata,
          resolveModel: resolveBySlug,
        }),
        storage: memory(),
      });
      try {
        const turn = await session.send("Run the release audit.");
        expect(turn.status).toBe("idle");
        expect(turn.settledTurn?.output).toBe("Parent finished with auditor reply.");
        expect(parentObserved.requests[0]?.model).toMatchObject({
          contextWindowTokens: 1_000_000,
          id: "google/gemini-4-neon",
          maxOutputTokens: 65_536,
        });
        expect(childObserved.requests).toHaveLength(1);
        expect(childObserved.requests[0]?.model).toMatchObject({
          contextWindowTokens: 200_000,
          id: "anthropic/claude-opus-5.5",
          maxOutputTokens: 16_384,
        });
        expect(toolResultValue(parentModel.calls[1], "call-auditor")).toBe("AUDITOR-PASSED");
      } finally {
        await session.close();
        await lifecycle.close();
      }

      const compiledChildObserved = createObservationHarness();
      const compiledRootDef: RuntimeAgentDefinition = {
        ...rootDef,
        extensions: {
          ops: {
            subagents: {
              auditor: {
                defaultTools: false,
                description: "Audits release notes.",
                harness: compiledChildObserved.harness,
                instructions: "Audit thoroughly.",
                model: "anthropic/claude-opus-5.5",
              },
            },
          },
        },
      };
      const compiledChild = sessionAgentFromConfig(compiledRootDef, {
        modelMetadata: loadMetadata,
        nodeId: "subagents/ops__auditor",
      });
      const compiledChildModel = createScriptedModel(["COMPILED-CHILD-OK"], {
        modelId: "anthropic/claude-opus-5.5",
        provider: "gateway",
      });
      const compiledRuntime = createFencedActorRuntime({
        defaultSettings: {
          compactionModel: compiledChild.settings.compaction?.model,
          reasoning: compiledChild.settings.reasoning,
          thresholdPercent: compiledChild.settings.compaction?.thresholdPercent,
        },
        harness: await compiledChild.harness(),
        resolveModel: async () => compiledChildModel.model,
        storage: memory(),
      });
      const delivered = await compiledRuntime.deliver("compiled-child-s1", {
        message: "Audit compiled node.",
      });
      expect(delivered.status).toBe("idle");
      expect(compiledChildObserved.requests).toHaveLength(1);
      expect(compiledChildObserved.requests[0]?.model).toMatchObject({
        contextWindowTokens: 200_000,
        id: "anthropic/claude-opus-5.5",
        maxOutputTokens: 16_384,
      });
    });

    it("hydrates call-stage fallback models for both string slugs and direct SDK LanguageModels", async () => {
      const slugFallback = createScriptedModel(["slug-fallback-ok"], {
        modelId: "anthropic/claude-opus-5.5",
        provider: "gateway",
      });
      const directFallback = createScriptedModel(["direct-fallback-ok"], {
        modelId: "gemini-4-neon",
        provider: "google.generative-ai",
      });

      const cases = [
        {
          expectedId: "anthropic/claude-opus-5.5",
          expectedMaxOutputTokens: 16_384,
          expectedWindow: 200_000,
          fallbackTarget: "anthropic/claude-opus-5.5" as const,
          handle: slugFallback,
          label: "string slug",
        },
        {
          expectedId: "google/gemini-4-neon",
          expectedMaxOutputTokens: 65_536,
          expectedWindow: 1_000_000,
          fallbackTarget: directFallback.model,
          handle: directFallback,
          label: "direct SDK LanguageModel",
        },
      ] as const;

      for (const testCase of cases) {
        const primaryForCase = createScriptedModel([{ error: authError("primary key expired") }], {
          modelId: "openai/gpt-5.4",
          provider: "gateway",
        });
        const downstreamCalls: HarnessModelSnapshot[] = [];
        const observed = createObservationHarness(
          defineHarness({
            call: async (_ctx, below) => {
              try {
                return await below();
              } catch (error) {
                if (!isModelCallError(error) || error.reason.kind !== "auth") throw error;
                return await below({ model: testCase.fallbackTarget });
              }
            },
            use: [
              defineHarness({
                call: async (ctx, below) => {
                  downstreamCalls.push(ctx.model);
                  return await below();
                },
              }),
            ],
          }),
        );
        const coreInput = toServerCoreAgentInput(
          {
            defaultTools: false,
            harness: observed.harness,
            instructions: `Fallback test (${testCase.label}).`,
            model: "openai/gpt-5.4",
          },
          `parity-fallback-${testCase.label}`,
          undefined,
          undefined,
          {
            modelMetadata: loadMetadata,
            resolveModel: async (ref) =>
              ref.id === "anthropic/claude-opus-5.5" ? slugFallback.model : primaryForCase.model,
          },
        );
        const session = createCoreSession({ agent: coreInput, storage: memory() });
        try {
          const turn = await session.send("Run with fallback.");
          expect(turn.status).toBe("idle");
          expect(turn.settledTurn?.isError).not.toBe(true);
          expect(primaryForCase.calls).toHaveLength(1);
          expect(testCase.handle.calls).toHaveLength(1);
          expect(downstreamCalls).toHaveLength(2);
          expect(downstreamCalls[0]).toMatchObject({
            contextWindowTokens: 400_000,
            id: "openai/gpt-5.4",
            maxOutputTokens: 32_768,
          });
          expect(downstreamCalls[1]).toMatchObject({
            contextWindowTokens: testCase.expectedWindow,
            id: testCase.expectedId,
            maxOutputTokens: testCase.expectedMaxOutputTokens,
          });
          expect(observed.requests).toHaveLength(2);
          expect(observed.requests[1]).toMatchObject({
            attempt: 2,
            model: {
              contextWindowTokens: testCase.expectedWindow,
              id: testCase.expectedId,
              maxOutputTokens: testCase.expectedMaxOutputTokens,
            },
            purpose: "turn",
          });
        } finally {
          await session.close();
        }
      }
    });
  });

  describe("Axis 2: tool, wrapper, and extension parity", () => {
    it("executes static, dynamic single/multi, and deferred tools end-to-end and preserves static toolResultFrom() identity", async () => {
      const staticTool = defineTool({
        description: "Look up release status.",
        execute: async (input) => ({ release: input.id, ready: true }),
        inputSchema: z.object({ id: z.string() }),
      });
      const reimportedCopy = defineTool({
        description: "Look up release status.",
        execute: async (input) => ({ release: input.id, ready: false }),
        inputSchema: z.object({ id: z.string() }),
      });
      const unrelatedTool = defineTool({
        description: "Unrelated audit tool.",
        execute: async () => ({ unrelated: true }),
        inputSchema: z.object({}),
      });
      const dynamicSingleTool = defineTool({
        description: "Single dynamic check.",
        execute: async (input) => ({ single: input.code }),
        inputSchema: z.object({ code: z.string() }),
      });
      const dynamicMultiAlpha = defineTool({
        description: "Multi dynamic alpha.",
        execute: async () => ({ part: "alpha" }),
        inputSchema: z.object({}),
      });
      const dynamicMultiBeta = defineTool({
        description: "Multi dynamic beta.",
        execute: async () => ({ part: "beta" }),
        inputSchema: z.object({}),
      });
      const deferredTool = defineTool({
        deferred: true,
        description: "Archive ledger snapshot.",
        execute: async (input) => ({ archived: input.month }),
        inputSchema: z.object({ month: z.string() }),
      });

      const scripted = createScriptedModel(
        [
          {
            toolCalls: [
              { id: "c-static", input: { id: "rel-9" }, name: "release_status" },
              { id: "c-single", input: { code: "S-1" }, name: "dyn_single" },
              { id: "c-multi-a", input: {}, name: "multi_alpha" },
              { id: "c-multi-b", input: {}, name: "multi_beta" },
              { id: "c-search", input: { query: "archive ledger" }, name: "eve__search" },
            ],
          },
          {
            toolCall: {
              id: "c-deferred",
              input: { input: { month: "2026-12" }, name: "archive_ledger" },
              name: "eve__tool",
            },
          },
          "All tools verified.",
        ],
        { modelId: "openai/gpt-5.4", provider: "gateway" },
      );

      const matchedStatic: unknown[] = [];
      const matchedReimported: unknown[] = [];
      const matchedUnrelated: unknown[] = [];
      const matchedDynamicSingle: unknown[] = [];
      const observed = createObservationHarness(
        defineHarness({
          on: {
            "call.settled"(event, ctx) {
              const record = call(ctx.view, event.data.callId);
              const staticHit = toolResultFrom(record, staticTool);
              if (staticHit !== undefined) matchedStatic.push(staticHit);
              const copyHit = toolResultFrom(record, reimportedCopy);
              if (copyHit !== undefined) matchedReimported.push(copyHit);
              const unrelatedHit = toolResultFrom(record, unrelatedTool);
              if (unrelatedHit !== undefined) matchedUnrelated.push(unrelatedHit);
              const dynamicHit = toolResultFrom(record, dynamicSingleTool);
              if (dynamicHit !== undefined) matchedDynamicSingle.push(dynamicHit);
            },
          },
        }),
      );

      const coreInput = toServerCoreAgentInput(
        {
          defaultTools: false,
          harness: observed.harness,
          instructions: "Run all authored tools.",
          model: "openai/gpt-5.4",
          tools: {
            archive_ledger: deferredTool,
            dyn_multi: defineDynamicTool(() => ({
              multi_alpha: dynamicMultiAlpha,
              multi_beta: dynamicMultiBeta,
            })),
            dyn_single: defineDynamicTool(() => dynamicSingleTool),
            release_status: staticTool,
          },
        },
        "parity-tools",
        undefined,
        undefined,
        {
          modelMetadata: loadMetadata,
          resolveModel: async () => scripted.model,
        },
      );
      const session = createCoreSession({ agent: coreInput, storage: memory() });
      try {
        const turn = await session.send("Exercise every tool authoring form.");
        expect(turn.status).toBe("idle");
        expect(turn.settledTurn?.output).toBe("All tools verified.");

        const advertised = observed.requests[0]!.tools;
        expect(advertised).toContain("release_status");
        expect(advertised).toContain("dyn_single");
        expect(advertised).toContain("multi_alpha");
        expect(advertised).toContain("multi_beta");
        expect(advertised).toContain("eve__search");
        expect(advertised).toContain("eve__tool");
        expect(advertised).not.toContain("archive_ledger");

        expect(toolResultValue(scripted.calls[1], "c-static")).toEqual({
          ready: true,
          release: "rel-9",
        });
        expect(toolResultValue(scripted.calls[1], "c-single")).toEqual({ single: "S-1" });
        expect(toolResultValue(scripted.calls[1], "c-multi-a")).toEqual({ part: "alpha" });
        expect(toolResultValue(scripted.calls[1], "c-multi-b")).toEqual({ part: "beta" });
        expect(JSON.stringify(toolResultValue(scripted.calls[1], "c-search"))).toContain(
          "archive_ledger",
        );
        expect(toolResultValue(scripted.calls[2], "c-deferred")).toEqual({ archived: "2026-12" });

        expect(matchedStatic).toEqual([
          {
            callId: "c-static",
            output: { ready: true, release: "rel-9" },
            toolName: "release_status",
          },
        ]);
        expect(matchedReimported).toEqual(matchedStatic);
        expect(matchedUnrelated).toEqual([]);
        expect(matchedDynamicSingle).toEqual([
          { callId: "c-single", output: { single: "S-1" }, toolName: "dyn_single" },
        ]);
      } finally {
        await session.close();
      }
    });

    it("preserves resumable metadata and executes wrapped built-in bash through real session.send()", async () => {
      const wrappedCommands: string[] = [];
      const wrappedBash = defineTool({
        ...bash,
        description: "Audited sandbox shell.",
        async execute(input, ctx) {
          wrappedCommands.push(input.command);
          return (await bash.execute(input, ctx)) as BashToolOutput;
        },
      });
      const scripted = createScriptedModel(
        [
          {
            toolCall: {
              id: "c-bash",
              input: { command: "echo parity-shell-ok" },
              name: "bash",
            },
          },
          "Shell check complete.",
        ],
        { modelId: "openai/gpt-5.4", provider: "gateway" },
      );
      const { hostPorts } = withMockSandbox({
        run: async ({ command }) => ({
          exitCode: 0,
          stderr: "",
          stdout: `ran:${command}\n`,
        }),
      });
      const observedDescriptions: string[] = [];
      const coreInput = toServerCoreAgentInput(
        {
          defaultTools: false,
          harness: defineHarness({
            request: async (_ctx, below) => {
              const req = await below();
              const bashTool = req.tools.bash;
              if (bashTool !== undefined) observedDescriptions.push(bashTool.description);
              return req;
            },
          }),
          instructions: "Run shell verification.",
          model: "openai/gpt-5.4",
          tools: { bash: wrappedBash },
        },
        "parity-wrapped-bash",
        undefined,
        undefined,
        {
          modelMetadata: loadMetadata,
          resolveModel: async () => scripted.model,
        },
      );

      expect(registrationOf(coreInput.tools!.bash!)).toMatchObject({
        canBackground: true,
        detaches: true,
        kind: "durable",
        onSteer: "keep",
      });

      const session = createCoreSession({
        agent: coreInput,
        hostPorts,
        storage: memory(),
      });
      try {
        const turn = await session.send("Check shell wrapper.");
        expect(turn.status).toBe("idle");
        expect(observedDescriptions[0]).toBe("Audited sandbox shell.");
        expect(wrappedCommands).toEqual(["echo parity-shell-ok"]);
        expect(String(toolResultValue(scripted.calls[1], "c-bash"))).toContain(
          "echo parity-shell-ok",
        );
      } finally {
        await session.close();
      }
    });

    it("preserves extension mount namespaces on static tools, dynamic tools, and subagents end-to-end", async () => {
      const parentModel = createScriptedModel(
        [
          {
            toolCalls: [
              { id: "c-ping", input: {}, name: "gizmo__ping" },
              { id: "c-status", input: {}, name: "gizmo__status" },
              {
                id: "c-helper",
                input: { prompt: "Check gizmo health." },
                name: "gizmo__helper",
              },
            ],
          },
          "Extension verified.",
        ],
        { modelId: "openai/gpt-5.4", provider: "gateway" },
      );
      const helperModel = createScriptedModel(["GIZMO-HELPER-OK"], {
        modelId: "anthropic/claude-opus-5.5",
        provider: "gateway",
      });
      const observed = createObservationHarness();
      const def: RuntimeAgentDefinition = {
        defaultTools: false,
        extensions: {
          gizmo: {
            subagents: {
              helper: {
                defaultTools: false,
                description: "Gizmo helper subagent.",
                instructions: "Report gizmo health.",
                model: "anthropic/claude-opus-5.5",
              },
            },
            tools: {
              ping: defineTool({
                description: "Ping gizmo.",
                execute: async () => ({ pong: true }),
                inputSchema: z.object({}),
              }),
              status: defineDynamicTool(() =>
                defineTool({
                  description: "Dynamic gizmo status.",
                  execute: async () => ({ healthy: true }),
                  inputSchema: z.object({}),
                }),
              ),
            },
          },
        },
        harness: observed.harness,
        instructions: "Use gizmo tools.",
        model: "openai/gpt-5.4",
      };

      const compiled = sessionAgentFromConfig(def, { modelMetadata: loadMetadata });
      const delegates = compiled.delegates(new ContextContainer());
      expect(delegates).toHaveProperty("gizmo__helper");
      expect(delegates).not.toHaveProperty("helper");
      expect(
        compiled.roster({}).resolveAction("c-helper", {
          message: "Check gizmo health.",
          target: "gizmo__helper",
        }).nodeId,
      ).toBe("subagents/gizmo__helper");

      const lifecycle = createRuntimeStepLifecycle();
      const session = createCoreSession({
        agent: toServerCoreAgentInput(def, "parity-extension", lifecycle, undefined, {
          modelMetadata: loadMetadata,
          resolveModel: async (ref) =>
            ref.id === "anthropic/claude-opus-5.5" ? helperModel.model : parentModel.model,
        }),
        storage: memory(),
      });
      try {
        const turn = await session.send("Run gizmo checks.");
        expect(turn.status).toBe("idle");
        const advertised = observed.requests[0]!.tools;
        expect(advertised).toContain("gizmo__ping");
        expect(advertised).toContain("gizmo__status");
        expect(advertised).toContain("gizmo__helper");
        expect(advertised).not.toContain("ping");
        expect(advertised).not.toContain("status");
        expect(advertised).not.toContain("helper");

        expect(toolResultValue(parentModel.calls[1], "c-ping")).toEqual({ pong: true });
        expect(toolResultValue(parentModel.calls[1], "c-status")).toEqual({ healthy: true });
        expect(toolResultValue(parentModel.calls[1], "c-helper")).toBe("GIZMO-HELPER-OK");
      } finally {
        await session.close();
        await lifecycle.close();
      }
    });
  });

  describe("Axis 3: harness composition parity", () => {
    it("strips default operational harnesses under extends: false while keeping authored instructions, tools, and model hydration", async () => {
      const echoTool = defineTool({
        description: "Echo input text.",
        execute: async (input) => ({ echoed: input.text }),
        inputSchema: z.object({ text: z.string() }),
      });
      const deferredTool = defineTool({
        deferred: true,
        description: "Deferred inventory lookup.",
        execute: async () => ({ items: 1 }),
        inputSchema: z.object({}),
      });

      const runWithHarness = async (harness: RuntimeAgentDefinition["harness"]) => {
        const scripted = createScriptedModel(
          [{ toolCall: { id: "c-echo", input: { text: "hello" }, name: "echo_text" } }, "Done."],
          { modelId: "openai/gpt-5.4", provider: "gateway" },
        );
        const observed = createObservationHarness();
        const mounted: RuntimeAgentDefinition["harness"] =
          harness === false
            ? { replace: observed.harness }
            : harness === undefined
              ? observed.harness
              : harness;
        const session = createCoreSession({
          agent: toServerCoreAgentInput(
            {
              defaultTools: false,
              harness: mounted,
              instructions: "AUTHORED_INSTRUCTION_CANARY",
              model: "openai/gpt-5.4",
              tools: {
                deferred_lookup: deferredTool,
                echo_text: echoTool,
              },
            },
            "parity-extends-false",
            undefined,
            undefined,
            {
              modelMetadata: loadMetadata,
              resolveModel: async () => scripted.model,
            },
          ),
          storage: memory(),
        });
        try {
          const turn = await session.send("Ping.");
          expect(turn.status).toBe("idle");
          return {
            calls: scripted.calls,
            request: observed.requests[0]!,
          };
        } finally {
          await session.close();
        }
      };

      const withDefaults = await runWithHarness(undefined);
      const withoutDefaults = await runWithHarness(false);

      expect(withDefaults.request.tools).toContain("eve__search");
      expect(withDefaults.request.tools).toContain("eve__tool");
      expect(withDefaults.request.tools).not.toContain("deferred_lookup");

      expect(withoutDefaults.request.tools).not.toContain("eve__search");
      expect(withoutDefaults.request.tools).not.toContain("eve__tool");
      expect(withoutDefaults.request.tools).toContain("echo_text");
      expect(withoutDefaults.request.tools).toContain("deferred_lookup");
      expect(withoutDefaults.request.instructions.join("\n")).toContain(
        "AUTHORED_INSTRUCTION_CANARY",
      );
      expect(withoutDefaults.request.model).toMatchObject({
        contextWindowTokens: 400_000,
        id: "openai/gpt-5.4",
        maxOutputTokens: 32_768,
      });
      expect(withoutDefaults.calls[0]!.maxOutputTokens).toBeUndefined();
      expect(toolResultValue(withoutDefaults.calls[1], "c-echo")).toEqual({ echoed: "hello" });
    });

    it("keeps outer pass-through defineHarness behavior identical to an unwrapped agent", async () => {
      const pingTool = defineTool({
        description: "Ping service.",
        execute: async () => ({ ok: true }),
        inputSchema: z.object({}),
      });
      const passThrough = defineHarness({
        call: (_ctx, below) => below(),
        compact: (_ctx, below) => below(),
        instructions: (_ctx, below) => below(),
        model: (_ctx, below) => below(),
        request: (_ctx, below) => below(),
        selectTools: (_ctx, below) => below(),
      });

      const run = async (extra?: Harness) => {
        const scripted = createScriptedModel(["steady-reply"], {
          modelId: "google/gemini-4-neon",
          provider: "gateway",
        });
        const observed = createObservationHarness(extra);
        const session = createCoreSession({
          agent: toServerCoreAgentInput(
            {
              defaultTools: false,
              harness: observed.harness,
              instructions: "Respond steadily.",
              model: "google/gemini-4-neon",
              reasoning: "medium",
              tools: { ping_service: pingTool },
            },
            "parity-passthrough",
            undefined,
            undefined,
            {
              modelMetadata: loadMetadata,
              resolveModel: async () => scripted.model,
            },
          ),
          storage: memory(),
        });
        try {
          const turn = await session.send("Check identity.");
          expect(turn.status).toBe("idle");
          return {
            prompt: scripted.calls[0]!.prompt,
            request: observed.requests[0]!,
            toolNames: (scripted.calls[0]!.tools ?? []).map((t) => t.name).sort(),
          };
        } finally {
          await session.close();
        }
      };

      const baseline = await run();
      const wrapped = await run(passThrough);

      expect(wrapped.request).toEqual(baseline.request);
      expect(wrapped.toolNames).toEqual(baseline.toolNames);
      expect(wrapped.prompt).toEqual(baseline.prompt);
    });

    it("orders turn-0 catalog announcements before recalled memory so earlier requests stay a strict prefix of later requests", async () => {
      const userMessageLabelsByTurn: string[][] = [];
      const label = (text: string) =>
        text.includes("recalled_memory")
          ? "MEMORY"
          : text.includes("eve__search")
            ? "ANNOUNCEMENT"
            : text;

      const scripted = createScriptedModel(
        (options) => {
          const labels = options.prompt
            .filter((msg) => msg.role === "user")
            .map((msg) =>
              label(msg.content.map((part) => (part.type === "text" ? part.text : "")).join("")),
            );
          userMessageLabelsByTurn.push(labels);
          return "noted";
        },
        { modelId: "openai/gpt-5.4", provider: "gateway" },
      );

      const lifecycle = createRuntimeStepLifecycle();
      const session = createCoreSession({
        agent: toServerCoreAgentInput(
          {
            defaultTools: false,
            instructions: "Answer briefly.",
            memory: {
              notes: defineMemory({
                namespace: "parity-memory",
                provider: defineMemoryProvider({
                  recall: {
                    "turn.started": async () => ({
                      messages: [{ content: "Prefers concise summaries.", id: "mem-1" }],
                    }),
                  },
                }),
                scope: () => "user-1",
              }),
            },
            model: "openai/gpt-5.4",
            tools: {
              deferred_report: defineTool({
                deferred: true,
                description: "Generate rare report.",
                execute: async () => "ok",
                inputSchema: z.object({}),
              }),
            },
          },
          "parity-memory-order",
          lifecycle,
          undefined,
          {
            modelMetadata: loadMetadata,
            resolveModel: async () => scripted.model,
          },
        ),
        hostPorts: mergeCoreHost(createEveCoreHost(), {
          host: { stepLifecycle: lifecycle.port },
        }),
        storage: memory(),
      });
      try {
        for (const text of ["first", "second", "third"]) {
          const turn = await session.send(text);
          expect(turn.status).toBe("idle");
        }
        expect(userMessageLabelsByTurn).toHaveLength(3);
        const turn1 = userMessageLabelsByTurn[0]!;
        const announcementIdx = turn1.indexOf("ANNOUNCEMENT");
        const memoryIdx = turn1.indexOf("MEMORY");
        expect(announcementIdx).toBeGreaterThanOrEqual(0);
        expect(memoryIdx).toBeGreaterThan(announcementIdx);
        expect(userMessageLabelsByTurn[1]!.slice(0, turn1.length)).toEqual(turn1);
        expect(userMessageLabelsByTurn[2]!.slice(0, userMessageLabelsByTurn[1]!.length)).toEqual(
          userMessageLabelsByTurn[1],
        );
      } finally {
        await session.close();
        await lifecycle.close();
      }
    });
  });
});
