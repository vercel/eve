import { describe, expect, it } from "vitest";

import { ContextContainer } from "#context/container.js";
import { DynamicSubagentAgentConfigKey } from "#context/keys.js";
import { agentLimits, agentSettings } from "#execution/core/effective-agent-config.js";
import { fromCompiledBundle } from "#compiler/stack/compiled-agent.js";

const bundle = {
  resolvedAgent: {
    config: {
      compaction: { thresholdPercent: 0.9 },
      limits: { interactionTimeoutMs: 15_000, sessionTimeoutMs: 60_000 },
    },
  },
  turnAgent: {
    compactionModel: { id: "openai/gpt-5.4-mini" },
    id: "researcher",
    model: { id: "openai/gpt-5.5" },
    reasoning: "low",
    tools: [],
    workspaceSpec: {},
  },
} as never;

describe("the agent's settings", () => {
  it("are agent.ts's", () => {
    const ctx = new ContextContainer();
    const compiled = fromCompiledBundle(bundle);
    const defaultSettings = {
      compactionModel: compiled.settings.compaction?.model,
      interactionTimeoutMs: compiled.settings.limits?.interactionTimeoutMs,
      reasoning: compiled.settings.reasoning,
      thresholdPercent: compiled.settings.compaction?.thresholdPercent,
    };

    expect(agentSettings({ config: { defaultSettings }, ctx })).toEqual({
      compactionModel: { id: "openai/gpt-5.4-mini" },
      interactionTimeoutMs: 15_000,
      reasoning: "low",
      thresholdPercent: 0.9,
    });
    expect(agentLimits(compiled, ctx)?.interactionTimeoutMs).toBe(15_000);
    expect(agentLimits(compiled, ctx)?.sessionTimeoutMs).toBe(60_000);
  });

  it("are a dynamic subagent config's, in its session", () => {
    const ctx = new ContextContainer();
    const compiled = fromCompiledBundle(bundle);
    const defaultSettings = {
      compactionModel: compiled.settings.compaction?.model,
      interactionTimeoutMs: compiled.settings.limits?.interactionTimeoutMs,
      reasoning: compiled.settings.reasoning,
      thresholdPercent: compiled.settings.compaction?.thresholdPercent,
    };
    ctx.set(DynamicSubagentAgentConfigKey, {
      compaction: { model: { id: "anthropic/claude-sonnet-4.5" }, thresholdPercent: 0.75 },
      description: "Perform deep research.",
      limits: { interactionTimeoutMs: false, sessionTimeoutMs: 120_000 },
      model: { id: "anthropic/claude-opus-4.6" },
      reasoning: "high",
    });

    expect(agentSettings({ config: { defaultSettings }, ctx })).toEqual({
      compactionModel: { id: "anthropic/claude-sonnet-4.5" },
      interactionTimeoutMs: false,
      reasoning: "high",
      thresholdPercent: 0.75,
    });
    expect(agentLimits(compiled, ctx)).toEqual({
      interactionTimeoutMs: false,
      sessionTimeoutMs: 120_000,
    });
  });
});
