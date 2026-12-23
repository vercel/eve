import type { LanguageModelV4Prompt } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import type { SessionAuthContext } from "#channel/types.js";
import * as mockAdapter from "#runtime/agent/mock-model/mock-model-adapter.js";

import { defineDynamic } from "#dynamic/definition.js";
import { sessionInboxHookToken } from "#shared/session-inbox-address.js";
import { resumeRoutedHook } from "#execution/hosts.js";
import { createLocalRuntime } from "#hosts/local/runtime.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { buildSerializedContext } from "#testing/entry-test-helpers.js";
import { textStreamResult } from "#testing/scripted-model.js";
import { defineAgent } from "#definitions/authoring/agent.js";
import { defineDynamic as defineDynamicModel } from "#definitions/authoring/model.js";
import { defineHook } from "#definitions/authoring/hook.js";
import { defineInstructions } from "#definitions/authoring/instructions.js";
import { textCompaction } from "#public/experimental/harness/index.js";

function isSummaryRequest(prompt: LanguageModelV4Prompt): boolean {
  return JSON.stringify(prompt).includes("CONTEXT CHECKPOINT COMPACTION");
}

const ALICE: SessionAuthContext = {
  attributes: { summaryEntitlement: "allowed" },
  authenticator: "test",
  issuer: "test",
  principalId: "alice",
  principalType: "user",
};

function scriptedModel(log: string[], modelId: string, provider = "eve-test") {
  return markMockModel(
    new MockLanguageModelV4({
      doStream: async ({ prompt, providerOptions }) => {
        const kind = isSummaryRequest(prompt) ? "summary" : "turn";
        log.push(`${modelId}:${kind}`);
        if (kind === "summary" && providerOptions?.gateway?.zeroDataRetention === true) {
          log.push(`${modelId}:zero-data-retention`);
        }
        return textStreamResult(kind === "summary" ? "Alice said hello." : "Hello.");
      },
      modelId,
      provider,
    }),
  );
}

async function until(log: readonly string[], ...entries: string[]): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!entries.some((entry) => log.includes(entry))) {
    if (Date.now() > deadline)
      throw new Error(`Timed out waiting for ${entries.join(" or ")}: ${log}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function compactOnce(
  pinned: boolean,
  options: {
    readonly strategyModel?: boolean;
    readonly auth?: SessionAuthContext;
    readonly gatewayId?: string;
  } = {},
): Promise<string[]> {
  const log: string[] = [];
  const turnModel = scriptedModel(log, "turn");
  const pinnedModel = scriptedModel(log, "pinned");
  const strategyModel = scriptedModel(log, "strategy");
  const modelConfig =
    options.gatewayId === undefined
      ? {
          model: defineDynamicModel(() => ({
            model: turnModel,
            modelContextWindowTokens: 200_000,
          })),
        }
      : {
          model: turnModel,
          modelContextWindowTokens: 200_000,
          modelOptions: { providerOptions: { gateway: { zeroDataRetention: true } } },
        };
  const runtime = await createTestRuntime({
    agent: {
      definition: defineAgent({
        ...(options.strategyModel === true && {
          experimental: { harness: textCompaction({ model: strategyModel }) },
        }),
        compaction: {
          model: defineDynamic((ctx) => {
            log.push(`choose:${ctx.model.id}:${ctx.session.auth.current?.principalId}`);
            if (ctx.session.auth.current?.attributes.summaryEntitlement !== "allowed" || !pinned)
              return null;
            return options.gatewayId ?? { model: pinnedModel, modelContextWindowTokens: 200_000 };
          }),
        },
        ...modelConfig,
      }),
      name: "compaction-model",
    },
    instructions: defineDynamic(() => {
      log.push("evaluate:instructions");
      return defineInstructions({ content: "Greet people warmly." });
    }),
    hooks: {
      observe: defineHook({
        events: {
          "context.settled": (fact) => {
            log.push(`context:${fact.data.outcome}`);
          },
          "delivery.settled": ({ data }) => {
            log.push(`delivery:${data.deliveryId}:${data.outcome}`);
          },
          "turn.settled": () => {
            log.push("turn:settled");
          },
        },
      }),
    },
  });
  const continuationToken = "http:compaction-model";
  await runtime.run(async () => {
    const local = createLocalRuntime({
      compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
    });
    try {
      await local.startEntry({
        input: { message: "Hello." },
        kind: "initial",
        serializedContext: buildSerializedContext({
          auth: { ...ALICE },
          channelKind: "http",
          continuationToken,
        }),
      });
      await until(log, "turn:settled");
      log.push("compact:requested");
      await resumeRoutedHook(sessionInboxHookToken(continuationToken), {
        auth: options.auth ?? ALICE,
        deliveryId: "compact",
        kind: "compact",
      });
      await until(log, "delivery:compact:applied", "delivery:compact:failed");
      expect(log).toContain("context:completed");
    } finally {
      await local.dispose().catch(() => {});
    }
  });
  return log;
}

describe("a dynamic compaction model", () => {
  it("runs only when eve compacts and summarizes with the model it returns", async () => {
    const log = await compactOnce(true);

    expect(log).toContain("choose:eve-test/turn:alice");
    expect(log).toContain("pinned:summary");
    expect(log).not.toContain("turn:summary");
    expect(log.filter((entry) => entry.startsWith("choose:"))).toHaveLength(1);
    expect(log.indexOf("choose:eve-test/turn:alice")).toBeGreaterThan(
      log.indexOf("compact:requested"),
    );
    expect(log.slice(log.indexOf("compact:requested"))).not.toContain("evaluate:instructions");
  }, 90_000);

  it("summarizes with the turn model when it returns null", async () => {
    const log = await compactOnce(false);

    expect(log).toContain("turn:turn");
    expect(log).toContain("turn:summary");
    expect(log).not.toContain("pinned:summary");
  }, 90_000);

  it("does not select a restricted model after the compact caller loses the claim", async () => {
    const log = await compactOnce(true, { auth: { ...ALICE, attributes: {} } });

    expect(log).toContain("choose:eve-test/turn:alice");
    expect(log).toContain("turn:summary");
    expect(log).not.toContain("pinned:summary");
  });

  it("keeps the agent's Gateway zero-data-retention setting when the selector returns only an ID", async () => {
    const gatewayId = "openai/gpt-5.4";
    const calls: string[] = [];
    const resolver = vi
      .spyOn(mockAdapter, "resolveMockAuthoredRuntimeModel")
      .mockReturnValue(scriptedModel(calls, gatewayId, "gateway"));
    try {
      await compactOnce(true, { gatewayId });
      expect(calls).toContain(`${gatewayId}:summary`);
      expect(calls).toContain(`${gatewayId}:zero-data-retention`);
    } finally {
      resolver.mockRestore();
    }
  });

  it("yields to a model the compaction strategy passes itself, and doesn't run", async () => {
    const log = await compactOnce(true, { strategyModel: true });

    expect(log).toContain("strategy:summary");
    expect(log).not.toContain("pinned:summary");
    expect(log.some((entry) => entry.startsWith("choose:"))).toBe(false);
  }, 90_000);

  it("summarizes as text on a native-capable turn model when dynamic compaction.model returns null", async () => {
    const log: string[] = [];
    const turnModel = scriptedModel(log, "gpt-5.4", "openai.responses");
    const runtime = await createTestRuntime({
      agent: {
        definition: defineAgent({
          compaction: {
            model: defineDynamic(() => {
              log.push("choose:null");
              return null;
            }),
          },
          model: turnModel,
          modelContextWindowTokens: 200_000,
        }),
        name: "compaction-model-null-native",
      },
      hooks: {
        observe: defineHook({
          events: {
            "context.settled": (fact) => {
              log.push(`context:${fact.data.outcome}`);
            },
            "delivery.settled": ({ data }) => {
              log.push(`delivery:${data.deliveryId}:${data.outcome}`);
            },
            "turn.settled": () => {
              log.push("turn:settled");
            },
          },
        }),
      },
    });
    const continuationToken = "http:compaction-model-null-native";
    await runtime.run(async () => {
      const local = createLocalRuntime({
        compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      });
      try {
        await local.startEntry({
          input: { message: "Hello." },
          kind: "initial",
          serializedContext: buildSerializedContext({
            auth: { ...ALICE },
            channelKind: "http",
            continuationToken,
          }),
        });
        await until(log, "turn:settled");
        await resumeRoutedHook(sessionInboxHookToken(continuationToken), {
          auth: ALICE,
          deliveryId: "compact",
          kind: "compact",
        });
        await until(log, "delivery:compact:applied", "delivery:compact:failed");
        expect(log).toContain("context:completed");
      } finally {
        await local.dispose().catch(() => {});
      }
    });

    expect(log).toContain("choose:null");
    expect(log).toContain("gpt-5.4:summary");
  }, 90_000);

  it("preserves static compaction.model Gateway options when textCompaction repeats the same model ID", async () => {
    const gatewayId = "openai/gpt-5.4";
    const calls: string[] = [];
    const resolver = vi
      .spyOn(mockAdapter, "resolveMockAuthoredRuntimeModel")
      .mockReturnValue(scriptedModel(calls, gatewayId, "gateway"));
    try {
      const log: string[] = [];
      const runtime = await createTestRuntime({
        agent: {
          definition: defineAgent({
            compaction: { model: gatewayId },
            experimental: { harness: textCompaction({ model: gatewayId }) },
            model: gatewayId,
            modelContextWindowTokens: 200_000,
            modelOptions: { providerOptions: { gateway: { zeroDataRetention: true } } },
          }),
          name: "compaction-model-static-zdr",
        },
        hooks: {
          observe: defineHook({
            events: {
              "delivery.settled": ({ data }) => {
                log.push(`delivery:${data.deliveryId}:${data.outcome}`);
              },
              "turn.settled": () => {
                log.push("turn:settled");
              },
            },
          }),
        },
      });
      const continuationToken = "http:compaction-model-static-zdr";
      await runtime.run(async () => {
        const local = createLocalRuntime({
          compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
        });
        try {
          await local.startEntry({
            input: { message: "Hello." },
            kind: "initial",
            serializedContext: buildSerializedContext({
              auth: { ...ALICE },
              channelKind: "http",
              continuationToken,
            }),
          });
          await until(log, "turn:settled");
          await resumeRoutedHook(sessionInboxHookToken(continuationToken), {
            auth: ALICE,
            deliveryId: "compact",
            kind: "compact",
          });
          await until(log, "delivery:compact:applied", "delivery:compact:failed");
        } finally {
          await local.dispose().catch(() => {});
        }
      });

      expect(calls).toContain(`${gatewayId}:summary`);
      expect(calls).toContain(`${gatewayId}:zero-data-retention`);
    } finally {
      resolver.mockRestore();
    }
  }, 90_000);
});
