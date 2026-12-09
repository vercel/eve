// @linux-only: model request assembly; compiled from memory
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";

import { createChannelAddress } from "#channel/channel-address.js";
import type { Runtime } from "#channel/types.js";
import { defineDynamic } from "#dynamic/definition.js";
import { createWorkflowRuntime } from "#hosts/workflow/runtime/workflow-runtime.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { defineAgent } from "#public/definitions/agent.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import { textStreamResult, toolCallStreamResult } from "#testing/approval-resume.js";
import { createTestRuntime } from "#testing/app-harness.js";

type Respond = (prompt: string) => ReturnType<typeof textStreamResult>;

interface RecordedCall {
  readonly prompt: string;
  readonly providerOptions: LanguageModelV4CallOptions["providerOptions"];
}

function recordingModel(respond: Respond) {
  const calls: RecordedCall[] = [];
  const model = markMockModel(
    new MockLanguageModelV4({
      doStream: async (options) => {
        const prompt = JSON.stringify(options.prompt);
        calls.push({ prompt, providerOptions: options.providerOptions });
        return respond(prompt);
      },
      modelId: "options",
      provider: "eve-test",
    }),
  );
  return { calls, model };
}

const agentModelOptions = {
  providerOptions: { gateway: { order: ["bedrock"], zeroDataRetention: true } },
};

const selectionModelOptions = {
  providerOptions: { gateway: { order: ["anthropic"], user: "alice" } },
};

const merged = { gateway: { order: ["anthropic"], user: "alice", zeroDataRetention: true } };

async function onWorkflow(
  name: string,
  fn: (alice: ReturnType<typeof address>, runtime: Runtime) => Promise<void>,
): Promise<void> {
  const runtime = createWorkflowRuntime({
    compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
  });
  await fn(address(runtime, name), runtime);
}

function address(runtime: Runtime, continuationToken: string) {
  return createChannelAddress({
    adapter: { kind: "http" },
    channelName: "http",
    continuationToken,
    runtime,
  });
}

describe("agent-level modelOptions beside a dynamic model", () => {
  it("merge beneath each selection's modelOptions on turn calls and on the copies the agent tool starts", async () => {
    const { calls, model } = recordingModel((prompt) => {
      if (!prompt.includes("Did QA pass?")) return textStreamResult("QA passed.");
      if (prompt.includes("<task_result id=")) return textStreamResult("QA passed, so we ship.");
      if (prompt.includes('"role":"tool"')) return textStreamResult("QA is being checked.");
      return toolCallStreamResult({
        input: JSON.stringify({ message: "Check the QA status." }),
        toolCallId: "call-agent",
        toolName: "agent",
      });
    });
    const test = await createTestRuntime({
      agent: {
        definition: defineAgent({
          model: defineDynamic(() => ({
            model,
            modelContextWindowTokens: 200_000,
            modelOptions: selectionModelOptions,
          })),
          modelOptions: agentModelOptions,
        }),
        name: "options-copies",
      },
    });

    await test.run(() =>
      onWorkflow("options-copies", async (alice) => {
        await (await alice.send("Did QA pass?", { auth: null })).result();
      }),
    );

    const copyCalls = calls.filter((call) => !call.prompt.includes("Did QA pass?"));
    expect(copyCalls.length).toBeGreaterThan(0);
    expect(calls.some((call) => call.prompt.includes("<task_result id="))).toBe(true);
    expect(calls.map((call) => call.providerOptions)).toEqual(calls.map(() => merged));
  });

  it("merge beneath a declared subagent's selections on its calls", async () => {
    const root = recordingModel((prompt) =>
      prompt.includes('"role":"tool"')
        ? textStreamResult("The analyst finished.")
        : toolCallStreamResult({
            input: JSON.stringify({ message: "Review the release notes." }),
            toolCallId: "call-analyst",
            toolName: "analyst",
          }),
    );
    const analyst = recordingModel(() => textStreamResult("The notes are accurate."));
    const test = await createTestRuntime({
      agent: {
        definition: defineAgent({
          defaultTools: false,
          model: defineDynamic(() => ({ model: root.model, modelContextWindowTokens: 200_000 })),
        }),
        name: "options-declared",
      },
      subagents: {
        analyst: {
          kind: "local",
          spec: {
            defaultTools: false,
            description: "Reviews release notes.",
            model: defineDynamic(() => ({
              model: analyst.model,
              modelContextWindowTokens: 200_000,
              modelOptions: selectionModelOptions,
            })),
            modelOptions: agentModelOptions,
          },
        },
      },
    });

    await test.run(() =>
      onWorkflow("options-declared", async (alice) => {
        await (await alice.send("Check the release notes.", { auth: null })).result();
      }),
    );

    expect(analyst.calls.length).toBeGreaterThan(0);
    expect(analyst.calls.map((call) => call.providerOptions)).toEqual(
      analyst.calls.map(() => merged),
    );
  });

  it("reach the compaction summary call on the turn model", async () => {
    const { calls, model } = recordingModel((prompt) =>
      textStreamResult(prompt.includes("CHECKPOINT") ? "Alice asked about QA." : "QA passed."),
    );
    const test = await createTestRuntime({
      agent: {
        definition: defineAgent({
          defaultTools: false,
          model: defineDynamic(() => ({
            model,
            modelContextWindowTokens: 200_000,
            modelOptions: selectionModelOptions,
          })),
          modelOptions: agentModelOptions,
        }),
        name: "options-compaction-turn-model",
      },
    });

    await test.run(() =>
      onWorkflow("options-compaction-turn-model", async (alice, runtime) => {
        const first = await (await alice.send("Did QA pass?", { auth: null })).result();
        await runtime.dispatchSession({
          command: { deliveryId: "options-compact", kind: "compact" },
          sessionId: first.sessionId,
        });
        await (await alice.send("Is it out?", { auth: null })).result();
      }),
    );

    const summaries = calls.filter((call) => call.prompt.includes("CHECKPOINT"));
    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.providerOptions).toEqual(merged);
  });

  it("reach the compaction summary call on compaction.model", async () => {
    const turns = recordingModel(() => textStreamResult("QA passed."));
    const summaries = recordingModel(() => textStreamResult("Alice asked about QA."));
    const test = await createTestRuntime({
      agent: {
        definition: defineAgent({
          compaction: { model: summaries.model, modelContextWindowTokens: 200_000 },
          defaultTools: false,
          model: defineDynamic(() => ({
            model: turns.model,
            modelContextWindowTokens: 200_000,
            modelOptions: selectionModelOptions,
          })),
          modelOptions: agentModelOptions,
        }),
        name: "options-compaction-model",
      },
    });

    await test.run(() =>
      onWorkflow("options-compaction-model", async (alice, runtime) => {
        const first = await (await alice.send("Did QA pass?", { auth: null })).result();
        await runtime.dispatchSession({
          command: { deliveryId: "options-compact-model", kind: "compact" },
          sessionId: first.sessionId,
        });
        await (await alice.send("Is it out?", { auth: null })).result();
      }),
    );

    expect(turns.calls.map((call) => call.providerOptions)).toEqual([merged, merged]);
    expect(summaries.calls.map((call) => call.providerOptions)).toEqual([
      agentModelOptions.providerOptions,
    ]);
  });
});
