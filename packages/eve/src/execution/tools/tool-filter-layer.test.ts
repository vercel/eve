import { describe, expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";

import { ContextContainer } from "#context/container.js";
import { DynamicSubagentAgentConfigKey } from "#context/keys.js";
import { fromAgentGraph } from "#compiler/stack/compiled-agent.js";
import { defineAgent } from "#definitions/authoring/agent.js";
import { createCoreAgent, defineTool as defineCoreTool } from "#embed/core-agent.js";
import { createCoreActorRuntime } from "#embed/core-subagents.js";
import { toolFilterLayer } from "#execution/tools/tool-filter-layer.js";
import { compiledAgentActorBindings } from "#hosts/runtime/session-agent-actor.js";
import { createMemoryStorage } from "#hosts/fenced/storage.js";
import { compileFromMemory } from "#testing/compile-from-memory.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";

function fakeEntries(names: readonly string[]) {
  return {
    entries: new Map(
      names.map((name) => [
        name,
        { definition: { description: name } as never, source: "test" },
      ]),
    ),
  };
}

describe("toolFilterLayer", () => {
  it("filters to allowedTools only when specified", async () => {
    const layer = toolFilterLayer({ allowedTools: ["read_file", "grep"] });
    const ctx = new ContextContainer();
    const resolved = await layer.resolveTools!(
      { container: ctx } as never,
      async () => fakeEntries(["read_file", "write_file", "edit_file", "grep"]),
    );

    expect([...resolved.entries.keys()]).toEqual(["read_file", "grep"]);
  });

  it("removes disallowedTools when specified", async () => {
    const layer = toolFilterLayer({ disallowedTools: ["write_file", "edit_file"] });
    const ctx = new ContextContainer();
    const resolved = await layer.resolveTools!(
      { container: ctx } as never,
      async () => fakeEntries(["read_file", "write_file", "edit_file", "grep"]),
    );

    expect([...resolved.entries.keys()]).toEqual(["read_file", "grep"]);
  });

  it("gives disallowedTools precedence over allowedTools", async () => {
    const layer = toolFilterLayer({
      allowedTools: ["read_file", "write_file"],
      disallowedTools: ["write_file"],
    });
    const ctx = new ContextContainer();
    const resolved = await layer.resolveTools!(
      { container: ctx } as never,
      async () => fakeEntries(["read_file", "write_file", "grep"]),
    );

    expect([...resolved.entries.keys()]).toEqual(["read_file"]);
  });

  it("respects dynamic subagent tools/disallowedTools overrides", async () => {
    const layer = toolFilterLayer({ allowedTools: ["read_file", "write_file"] });
    const ctx = new ContextContainer();
    ctx.set(DynamicSubagentAgentConfigKey, {
      description: "dynamic reader",
      disallowedTools: ["write_file"],
      model: { id: "openai/gpt-5.5" },
      tools: ["read_file", "write_file", "grep"],
    });
    const resolved = await layer.resolveTools!(
      { container: ctx } as never,
      async () => fakeEntries(["read_file", "write_file", "edit_file", "grep"]),
    );

    expect([...resolved.entries.keys()]).toEqual(["read_file", "grep"]);
  });
});

describe("runtime enforcement of limits.maxSteps and tool allowlists/denylists", () => {
  it("fails a fenced-actor turn when limits.maxSteps is reached", async () => {
    let calls = 0;
    const { model } = createScriptedModel((_opts, n) =>
      n <= 5 ? { toolCall: { id: `ping-${n}`, input: { n }, name: "ping" } } : "done",
    );
    const runtime = createCoreActorRuntime(
      {
        defaultTools: false,
        limits: { maxSteps: 2 },
        model,
        modelContextWindowTokens: 128_000,
        name: "capped-agent",
        tools: {
          ping: defineCoreTool({
            description: "Ping tool",
            execute: async ({ n }: { n: number }) => {
              calls += 1;
              return { pong: n };
            },
            inputSchema: z.object({ n: z.number() }),
          }),
        },
      },
      { storage: createMemoryStorage() },
    );

    const result = await runtime.deliver("session-max-steps", { message: "loop forever" });
    expect(result.settledTurn).toEqual({
      isError: true,
      output: "The turn ran 2 steps without settling.",
    });
    expect(calls).toBe(2);
  });

  it("hides disallowed tools from the model in createCoreAgent", async () => {
    const seenTools: string[][] = [];
    const { model } = createScriptedModel((options) => {
      seenTools.push((options.tools ?? []).map((t) => t.name).sort());
      return "done";
    });
    const runtime = createCoreActorRuntime(
      {
        allowedTools: ["read_only"],
        defaultTools: false,
        disallowedTools: ["write_file"],
        model,
        modelContextWindowTokens: 128_000,
        name: "readonly-agent",
        tools: {
          read_only: defineCoreTool({
            description: "Read only",
            execute: async () => ({ ok: true }),
            inputSchema: z.object({}),
          }),
          write_file: defineCoreTool({
            description: "Write file",
            execute: async () => ({ ok: true }),
            inputSchema: z.object({}),
          }),
        },
      },
      { storage: createMemoryStorage() },
    );

    const result = await runtime.deliver("session-tools", { message: "hello" });
    expect(result.settledTurn).toEqual({ output: "done" });
    expect(seenTools).toEqual([["read_only"]]);
  });

  it("wires limits.maxSteps and tools/disallowedTools through compileFromMemory and compiledAgentActorBindings", async () => {
    const compiled = await compileFromMemory({
      agent: defineAgent({
        defaultTools: false,
        disallowedTools: ["write_file"],
        limits: { maxSteps: 3 },
        model: "openai/gpt-5.4",
        modelContextWindowTokens: 128_000,
        tools: ["read_file", "write_file"],
      }),
      tools: {
        edit_file: defineTool({
          description: "Edit file",
          execute: async () => ({ ok: true }),
          inputSchema: z.object({}),
        }),
        read_file: defineTool({
          description: "Read file",
          execute: async () => ({ ok: true }),
          inputSchema: z.object({}),
        }),
        write_file: defineTool({
          description: "Write file",
          execute: async () => ({ ok: true }),
          inputSchema: z.object({}),
        }),
      },
    });

    const sessionAgent = fromAgentGraph(compiled.graph, {
      modelMetadata: compiled.modelMetadata,
    });
    expect(sessionAgent.settings.limits?.maxSteps).toBe(3);
    const bindings = await compiledAgentActorBindings(sessionAgent, undefined);
    expect(bindings.maxStepsPerTurn).toBe(3);
    expect(createCoreAgent({ limits: { maxSteps: 4 }, model: "openai/gpt-5.4" }).maxStepsPerTurn).toBe(4);
  });
});
