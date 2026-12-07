// @linux-only: definition ordering; compiled from memory
import { describe, expect, it } from "vitest";

import { defineDynamic } from "#dynamic/definition.js";
import { createAgent } from "#embed/create-agent.js";
import { defineMcpClientConnection } from "#public/definitions/connections/mcp.js";
import { defineHook } from "#public/definitions/hook.js";
import { defineInstructions } from "#public/definitions/instructions.js";
import { defineMemory } from "#public/memory/index.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { defineTool } from "#tools/definition.js";

describe("a compiled agent's definitions", () => {
  it("come in the order their contract sets, whatever kind of file each is", async () => {
    const agent = await createAgent({
      connections: {
        docs: defineMcpClientConnection({
          description: "Team docs.",
          url: "https://example.com/mcp",
        }),
      },
      hooks: { audit: defineHook({ events: {} }) },
      instructions: defineDynamic(() => defineInstructions({ content: "Ship carefully." })),
      memory: {
        notes: defineMemory({
          provider: { recall: { "turn.started": () => ({ messages: [] }) } },
          scope: "test",
        }),
      },
      model: "openai/gpt-5.4",
      name: "definition-order",
      sandbox: JustBashSandbox.environment(),
      tools: {
        lookup: defineDynamic(() => ({
          lookup: defineTool({
            description: "Look something up.",
            execute: async () => ({ found: true }),
            inputSchema: {},
          }),
        })),
      },
    });

    const ids = (await agent.definitions()).map(({ id }) => id);
    expect(ids).toMatchInlineSnapshot(`
      [
        "hook:audit",
        "eve.model",
        "eve.instructions",
        "instructions:instructions",
        "eve.workspace",
        "eve.connections",
        "eve.tools",
        "memory:notes:recall",
        "tool::notes",
        "tool::lookup",
        "eve.skills",
        "eve.approvals",
        "eve.builtins",
        "eve.catalog",
        "eve.model.parent",
      ]
    `);
  });
});
