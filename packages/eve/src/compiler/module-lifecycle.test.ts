import { describe, expect, it, vi } from "vitest";

import {
  markConfigRuntimeEntries,
  NodeModuleEvaluationContext,
} from "#compiler/module-lifecycle.js";
import { defineHarness } from "#public/experimental/harness/index.js";
import type { AgentModuleBinding } from "#compiler/source-graph.js";

const owner = { kind: "application" as const };

function programmaticBinding(moduleId: string): AgentModuleBinding {
  return {
    backing: {
      kind: "programmatic",
      moduleId,
      registryId: "lifecycle-test",
      revision: "v1",
    },
    logicalPath: moduleId,
    owner,
  };
}

describe("node module lifecycle", () => {
  it("loads each namespace once across config and resource compilation", async () => {
    const loadConfig = vi.fn(async () => ({ default: { model: "openai/gpt-5.4" } }));
    const loadTool = vi.fn(async () => ({ default: { execute: () => null } }));
    const context = new NodeModuleEvaluationContext(
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      new Map<string, () => Promise<Record<string, unknown>>>([
        ["config", loadConfig],
        ["tool", loadTool],
      ]),
    );
    const config = programmaticBinding("agent.ts");
    const tool = programmaticBinding("tools/runtime.ts");

    context.setBindings({ config });
    const firstConfig = await context.loadNamespace("config");
    context.setBindings({ config, tool });
    const secondConfig = await context.loadNamespace("config");
    await context.loadNamespace("tool");
    context.requireRuntimeEntry("tool");

    expect(firstConfig).toBe(secondConfig);
    expect(loadConfig).toHaveBeenCalledTimes(1);
    expect(loadTool).toHaveBeenCalledTimes(1);
    expect(context.finalizeBindings()).toMatchObject({
      config: { usage: { compile: true, runtimeEntry: false } },
      tool: { usage: { compile: true, runtimeEntry: true } },
    });
  });

  it("rejects a runtime entry without a binding, and unused selected bindings", () => {
    const missing = new NodeModuleEvaluationContext();
    missing.setBindings({});
    missing.requireRuntimeEntry("missing");
    expect(() => missing.finalizeBindings()).toThrow(
      'Runtime module entry "missing" has no selected binding.',
    );

    const unused = new NodeModuleEvaluationContext();
    unused.setBindings({ unused: programmaticBinding("unused.ts") });
    expect(() => unused.finalizeBindings()).toThrow(
      'Selected module binding "unused" has no compile or runtime usage.',
    );
  });

  it("marks agent config source as a runtime entry when experimental.harness is set", () => {
    const context = new NodeModuleEvaluationContext();
    context.setBindings({ config: programmaticBinding("agent.ts") });
    markConfigRuntimeEntries(
      {
        experimental: { harness: defineHarness({ instructions: "custom" }) },
        model: { id: "openai/gpt-5.4" },
        name: "Agent",
        source: { logicalPath: "agent.ts", sourceId: "config" },
      } as never,
      context,
    );

    expect(context.finalizeBindings()).toMatchObject({
      config: { usage: { compile: false, runtimeEntry: true } },
    });
  });
});
