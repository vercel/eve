import { describe, expect, it } from "vitest";

import { ROOT_COMPILED_AGENT_NODE_ID } from "#shared/agent-node-id.js";
import { compileFromMemory } from "#testing/compile-from-memory.js";

describe("compileFromMemory", () => {
  it("constructs a SessionAgent and AgentConfig for defaults and authored config", async () => {
    const { agent, agentConfig, hostMetadata } = await compileFromMemory({
      model: "openai/gpt-5.4",
    });
    expect(agentConfig).toMatchObject({
      id: "memory-agent",
      model: "openai/gpt-5.4",
      name: "memory-agent",
    });
    expect(agent.name).toBe("memory-agent");
    expect(hostMetadata.nodes[ROOT_COMPILED_AGENT_NODE_ID]).toBeDefined();
  });

  it("projects authored tools and skills onto AgentConfig", async () => {
    const execute = () => ({ ok: true });
    const { agentConfig } = await compileFromMemory({
      model: "openai/gpt-5.4",
      tools: [
        {
          name: "weather",
          description: "Gets the weather.",
          execute,
          inputSchema: { type: "object" },
          outputSchema: { type: "object" },
        },
      ],
      skills: [{ name: "greetings", description: "Say hi", markdown: "# greet\n" }],
    });
    expect(agentConfig.tools?.weather).toBeDefined();
    expect(agentConfig.skills).toHaveProperty("greetings");
  });
});
