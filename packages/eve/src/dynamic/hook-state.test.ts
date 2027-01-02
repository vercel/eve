import type { LanguageModelV4Prompt } from "@ai-sdk/provider";
import { context, propagation, trace } from "@opentelemetry/api";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";

import { defineHook } from "#definitions/authoring/hook.js";
import { defineDynamic as defineDynamicModel } from "#definitions/authoring/model.js";
import { defineState } from "#definitions/authoring/state.js";
import { createAgent } from "#hosts/runtime/server-runtime.js";
import {
  finalizeInstrumentationProviders,
  registerInstrumentationProvider,
  shutdownInstrumentationProviders,
} from "#instrumentation/providers.js";
import { otelIntegration } from "#instrumentation/tracing/eve/otel-declaration.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { textStreamResult, toolCallStreamResult } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";

import { eveGlobalRegistry } from "#shared/eve-global.js";

type Choice = "first" | "second";

const REGISTRY_GLOBAL_KEY = "eve.harness-instrumentation-providers";
const RUNTIME_GLOBAL_KEY = Symbol.for("eve.instrumentation-runtime");

const choice = defineState<Choice>("test.turn-choice", () => "first");

function caller(plan: string) {
  return {
    attributes: { plan },
    authenticator: "test",
    issuer: "test",
    principalId: "alice",
    principalType: "user" as const,
  };
}

function scriptedModel(name: Choice, served: Choice[]) {
  return markMockModel(
    new MockLanguageModelV4({
      doStream: async ({ prompt }: { prompt: LanguageModelV4Prompt }) => {
        served.push(name);
        return prompt.at(-1)?.role === "tool"
          ? textStreamResult("Done.")
          : toolCallStreamResult({
              input: "{}",
              toolCallId: `call-${served.length}`,
              toolName: "lookup",
            });
      },
      modelId: name,
      provider: "eve-test",
    }),
  );
}

async function runTwoTurns(): Promise<readonly Choice[]> {
  const served: Choice[] = [];
  const models = { first: scriptedModel("first", served), second: scriptedModel("second", served) };
  const agent = createAgent({
    defaultTools: false,
    hooks: {
      choose: defineHook({
        events: {
          "turn.started": async (_event, ctx) => {
            await new Promise((resolve) => setTimeout(resolve, 25));
            const asksForSecond = JSON.stringify(ctx.turn?.input).includes("second");
            choice.update(() => (asksForSecond ? "second" : "first"));
          },
        },
      }),
    },
    model: defineDynamicModel(() => ({
      model: models[choice.get()],
      modelContextWindowTokens: 200_000,
    })),
    name: "hook-state",
    sandbox: JustBashSandbox.environment({ idleTimeoutMs: 0 }),
    tools: {
      lookup: defineTool({
        description: "Look something up.",
        execute: async () => ({ found: true }),
        inputSchema: {},
      }),
    },
  });
  try {
    const session = agent.session("hook-state");
    await (await session.send("Use the first model.", { auth: caller("pro") })).result();
    await (await session.send("Use the second model.", { auth: caller("team") })).result();
  } finally {
    await agent.close();
  }
  return served;
}

describe("state a turn.started hook writes", () => {
  afterEach(async () => {
    await shutdownInstrumentationProviders();
    trace.disable();
    context.disable();
    propagation.disable();
    eveGlobalRegistry().delete(REGISTRY_GLOBAL_KEY);
    delete (globalThis as Record<symbol, unknown>)[RUNTIME_GLOBAL_KEY];
  });

  it("chooses the model for every call of that turn, starting with the first", async () => {
    expect(await runTwoTurns()).toEqual(["first", "first", "second", "second"]);
  });

  it("reaches each call's telemetry runtime context, beside the turn's caller", async () => {
    const reported: { readonly choice: Choice; readonly plan: unknown }[] = [];
    await registerInstrumentationProvider({
      agentName: "hook-state",
      slot: "otel",
      value: otelIntegration({
        runtimeContext(input) {
          const plan = input.session.auth.current?.attributes.plan;
          reported.push({ choice: choice.get(), plan });
          return { choice: choice.get() };
        },
      }),
    });
    await finalizeInstrumentationProviders({ serviceName: "hook-state" });

    const served = await runTwoTurns();

    expect(reported.map((entry) => entry.choice)).toEqual(served);
    expect(reported).toEqual([
      { choice: "first", plan: "pro" },
      { choice: "first", plan: "pro" },
      { choice: "second", plan: "team" },
      { choice: "second", plan: "team" },
    ]);
  });
});
