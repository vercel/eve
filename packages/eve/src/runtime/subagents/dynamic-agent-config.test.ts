import { describe, expect, it } from "vitest";

import { ContextContainer } from "#context/container.js";
import { defineAgent } from "#definitions/authoring/agent.js";
import { createMaxStepsHarness } from "#execution/core/max-steps-harness.js";
import { normalizeDynamicSubagentAgentConfig } from "#runtime/subagents/dynamic-agent-config.js";
import { resolveDynamicSubagentHarness } from "#runtime/subagents/dynamic-harness.js";
import { defineHarness, isHarness } from "#shared/harness-definition.js";

const metadata = async () => ({
  fetchedAt: null,
  models: [
    {
      providers: [
        {
          contextWindowTokens: 128_000,
          provider: "openai",
          providerModelId: "gpt-5.5",
        },
      ],
      slug: "openai/gpt-5.5",
    },
  ],
  providerAliases: {},
});

describe("normalizeDynamicSubagentAgentConfig", () => {
  it("rejects a plain object that did not come from defineAgent()", async () => {
    await expect(
      normalizeDynamicSubagentAgentConfig({
        modelMetadata: undefined as never,
        name: "researcher",
        state: {} as never,
        value: { description: "Perform deep research.", model: "openai/gpt-5.5" },
      }),
    ).rejects.toThrow(
      'Dynamic subagent "researcher" must return defineAgent(...), defineRemoteAgent(...), or null. Wrap a returned agent object in defineAgent({...}) from "eve".',
    );
  });

  it("rejects a selected limits.sessionUsage", async () => {
    await expect(
      normalizeDynamicSubagentAgentConfig({
        modelMetadata: undefined as never,
        name: "researcher",
        state: {} as never,
        value: defineAgent({
          description: "Perform deep research.",
          limits: { sessionUsage: () => true },
          model: "openai/gpt-5.5",
        }),
      }),
    ).rejects.toThrow(
      'The "limits.sessionUsage" field cannot be selected at runtime; the root agent\'s `sessionUsage` applies.',
    );
  });

  it("rejects experimental.workflow on a dynamic subagent", async () => {
    await expect(
      normalizeDynamicSubagentAgentConfig({
        modelMetadata: metadata as never,
        name: "researcher",
        state: new ContextContainer(),
        value: defineAgent({
          description: "Perform deep research.",
          experimental: { workflow: { retention: "default" } },
          model: "openai/gpt-5.5",
        }),
      }),
    ).rejects.toThrow('The "experimental.workflow" field cannot be selected at runtime.');
  });

  it("serializes experimental.harness createMaxStepsHarness, replace, false, custom harness, and eagerToolExecution", async () => {
    const wrapped = await normalizeDynamicSubagentAgentConfig({
      modelMetadata: metadata as never,
      name: "coder",
      state: new ContextContainer(),
      value: defineAgent({
        description: "Write code.",
        experimental: {
          eagerToolExecution: true,
          harness: createMaxStepsHarness(500, { onExceed: "wrapUp" }),
        },
        model: "openai/gpt-5.5",
      }),
    });
    expect(wrapped.experimental).toEqual({
      eagerToolExecution: true,
      harness: { kind: "max-steps", limit: 500, onExceed: "wrapUp" },
    });

    const replaced = await normalizeDynamicSubagentAgentConfig({
      modelMetadata: metadata as never,
      name: "coder",
      state: new ContextContainer(),
      value: defineAgent({
        description: "Write code.",
        experimental: { harness: { replace: createMaxStepsHarness(300) } },
        model: "openai/gpt-5.5",
      }),
    });
    expect(replaced.experimental).toEqual({
      harness: { replace: { kind: "max-steps", limit: 300 } },
    });

    const disabled = await normalizeDynamicSubagentAgentConfig({
      modelMetadata: metadata as never,
      name: "coder",
      state: new ContextContainer(),
      value: defineAgent({
        description: "Write code.",
        experimental: { harness: false },
        model: "openai/gpt-5.5",
      }),
    });
    expect(disabled.experimental).toEqual({ harness: false });

    const custom = await normalizeDynamicSubagentAgentConfig({
      modelMetadata: metadata as never,
      name: "coder",
      state: new ContextContainer(),
      value: defineAgent({
        description: "Write code.",
        experimental: { harness: defineHarness({ instructions: "Custom." }) },
        model: "openai/gpt-5.5",
      }),
    });
    expect(custom.experimental).toEqual({ harness: { kind: "resolver" } });

    const rebuiltWrapped = await resolveDynamicSubagentHarness({
      bundle: {} as never,
      harness: wrapped.experimental!.harness!,
    });
    expect(isHarness(rebuiltWrapped)).toBe(true);

    const rebuiltReplaced = await resolveDynamicSubagentHarness({
      bundle: {} as never,
      harness: replaced.experimental!.harness!,
    });
    expect(
      typeof rebuiltReplaced === "object" &&
        rebuiltReplaced !== null &&
        "replace" in rebuiltReplaced &&
        isHarness(rebuiltReplaced.replace),
    ).toBe(true);

    const rebuiltDisabled = await resolveDynamicSubagentHarness({
      bundle: {} as never,
      harness: disabled.experimental!.harness!,
    });
    expect(rebuiltDisabled).toBe(false);
  });
});
