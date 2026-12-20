import { describe, expect, it } from "vitest";

import { ContextContainer } from "#context/container.js";
import { DynamicSubagentAgentConfigKey } from "#context/keys.js";
import { agentLimits, agentSettings } from "#execution/core/effective-agent-config.js";
import { sessionAgentFromConfig } from "#hosts/runtime/session-agent-from-config.js";

describe("the agent's settings", () => {
  const agent = sessionAgentFromConfig({
    compaction: { model: "openai/gpt-5.4-mini", threshold: 0.9 },
    id: "researcher",
    limits: { sessionTimeoutMs: 60_000 },
    model: "openai/gpt-5.5",
    name: "researcher",
    reasoning: "low",
  });

  it("are agent.ts's", () => {
    const ctx = new ContextContainer();
    const defaultSettings = {
      compactionModel: { id: "openai/gpt-5.4-mini" },
      reasoning: agent.settings.reasoning,
      thresholdPercent: agent.settings.compaction?.thresholdPercent,
    };

    expect(agentSettings({ config: { defaultSettings }, ctx })).toEqual({
      compactionModel: { id: "openai/gpt-5.4-mini" },
      reasoning: "low",
      thresholdPercent: 0.9,
    });
    expect(agentLimits(agent, ctx)?.sessionTimeoutMs).toBe(60_000);
  });

  it("are a dynamic subagent config's, in its session", () => {
    const ctx = new ContextContainer();
    const defaultSettings = {
      compactionModel: { id: "openai/gpt-5.4-mini" },
      reasoning: agent.settings.reasoning,
      thresholdPercent: agent.settings.compaction?.thresholdPercent,
    };
    ctx.set(DynamicSubagentAgentConfigKey, {
      compaction: { model: { id: "anthropic/claude-sonnet-4.5" }, thresholdPercent: 0.75 },
      description: "Perform deep research.",
      limits: { sessionTimeoutMs: 120_000 },
      model: { id: "anthropic/claude-opus-4.6" },
      reasoning: "high",
    });

    expect(agentSettings({ config: { defaultSettings }, ctx })).toEqual({
      compactionModel: { id: "anthropic/claude-sonnet-4.5" },
      reasoning: "high",
      thresholdPercent: 0.75,
    });
    expect(agentLimits(agent, ctx)).toEqual({ sessionTimeoutMs: 120_000 });
  });
});
