// @linux-only: definition ordering; compiled from memory
import { describe, expect, it } from "vitest";

import { defineDynamic } from "#dynamic/definition.js";
import { createAgent } from "#embed/create-agent.js";
import { defineMcpClientConnection } from "#definitions/authoring/connections/mcp.js";
import { defineHook } from "#definitions/authoring/hook.js";
import { defineInstructions } from "#definitions/authoring/instructions.js";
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

    const ids = (await agent.harness()).layers.map(({ id }) => id);
    expect(ids).toMatchInlineSnapshot(`
      [
        "eve.model.parent",
        "eve.catalog",
        "eve/compact-on-overflow",
        "eve/degrade-images",
        "eve/max-output-tokens",
        "eve/unsupported-provider-tools",
        "eve/empty-response",
        "eve/retry",
        "eve/length-continuation",
        "eve/missing-final-output",
        "eve/compaction",
        "eve/text-answers",
        "eve/stale-answers",
        "eve.builtins",
        "eve.approvals",
        "eve.workspace",
        "eve.skills",
        "eve.connections",
        "tool::lookup",
        "tool::notes",
        "memory:notes:recall",
        "eve.tools",
        "instructions:instructions",
        "eve.instructions",
        "eve.model",
        "hook:audit",
      ]
    `);
  });
});
