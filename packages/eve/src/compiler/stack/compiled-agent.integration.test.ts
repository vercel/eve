// @linux-only: definition ordering; compiled from memory
import { describe, expect, it } from "vitest";

import { defineDynamic } from "#dynamic/definition.js";
import { createAgent } from "#embed/create-agent.js";
import { defineMcpClientConnection } from "#definitions/authoring/connections/mcp.js";
import { defineHook } from "#definitions/authoring/hook.js";
import { defineInstructions } from "#definitions/authoring/instructions.js";
import { ContextContainer } from "#context/container.js";
import { AuthKey, SandboxKey, SandboxTerminalCleanupKey, SessionIdKey } from "#context/keys.js";
import { startSessionPrewarmers } from "#execution/session/step-scope/prewarm.js";
import { withContextScope } from "#execution/session/step-scope/run-step.js";
import { SessionAgentKey } from "#runtime/sessions/runtime-context-keys.js";
import { defineMemory } from "#public/memory/index.js";
import { defineSandboxProvider } from "#sandbox/provider.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { mockSandbox } from "#testing/mocks/mock-sandbox.js";
import { defineTool } from "#tools/definition.js";

it("prepares a compiled sandbox once on first access, not when creating a session context", async () => {
  const events: string[] = [];
  const provider = defineSandboxProvider({
    name: "recording",
    environment: () => ({
      async onSessionEnd() {},
      async onSessionIdle() {},
      async prepare() {
        events.push("prepare");
        return "ready";
      },
      async start(_context, _options, artifact) {
        events.push(`start:${artifact}`);
        return { connection: mockSandbox().connection, state: null };
      },
      async resume() {
        return mockSandbox().connection;
      },
    }),
  });
  const agent = await createAgent({
    defaultTools: false,
    model: "openai/gpt-5.4",
    sandbox: provider.environment({ idleTimeoutMs: 0 }),
  });
  const run = async (sessionId: string, open: boolean) => {
    const ctx = new ContextContainer();
    ctx.set(AuthKey, null);
    ctx.set(SessionAgentKey, agent);
    ctx.set(SessionIdKey, sessionId);
    const checkpoint = { compaction: {}, continuationToken: "", sessionId };
    await withContextScope(ctx, checkpoint, async (session) => {
      startSessionPrewarmers(ctx, "session");
      if (open) await ctx.require(SandboxKey).get();
      return { result: undefined, session };
    });
    await ctx.require(SandboxTerminalCleanupKey)("completed");
  };

  await run("unused", false);
  expect(events).toEqual([]);
  await Promise.all([run("first", true), run("second", true)]);
  await run("later", true);
  expect(events).toEqual(["prepare", "start:ready", "start:ready", "start:ready"]);
});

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
        "harness:eve.directory.prune:17",
        "harness:eve.directory:16",
        "harness:eve:15",
        "harness:eve:14",
        "harness:eve:13",
        "harness:eve:12",
        "harness:eve:11",
        "harness:eve:10",
        "harness:eve:9",
        "harness:eve:8",
        "harness:eve:7",
        "harness:eve:6",
        "harness:eve:5",
        "harness:eve:4",
        "harness:eve:3",
        "harness:eve:2",
        "harness:eve:1",
        "harness:eve:0",
        "eve.tools.runtime",
        "eve.approvals",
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
