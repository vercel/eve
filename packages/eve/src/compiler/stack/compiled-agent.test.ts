import { describe, expect, it } from "vitest";

import { agentPlanOf, fromCompiledBundle } from "#compiler/stack/compiled-agent.js";
import { buildAgentStack } from "#compiler/stack/compiled-stack.js";
import {
  createCompactionHarness,
  createPromptCacheHarness,
  createStructuredOutputHarness,
  defaultCoreHarness,
  defineHarness,
  defineState,
  isHarness,
  isModelCallError,
  textCompaction,
  type HarnessMount,
} from "#public/experimental/harness/index.js";
import { createModelCallError } from "#shared/model-error.js";
import { ContextContainer } from "#context/container.js";
import { DynamicSubagentAgentConfigKey } from "#context/keys.js";
import { ROOT_RUNTIME_AGENT_NODE_ID } from "#runtime/graph.js";
import type { CompiledBundle } from "#runtime/sessions/runtime-context-keys.js";
import { runtimeNodeId } from "#runtime/sessions/session-agent.js";

const source = { kind: "bundled" } as const;
const sandboxRegistry = {
  sandbox: { definition: { environment: { provider: "default" }, kind: "independent" } },
};
const rootUsage = () => true;

function bundle(input: {
  readonly connections?: readonly unknown[];
  readonly definitions?: readonly { readonly kind: string }[];
  readonly harness?: HarnessMount;
  readonly nodeId?: string;
}): CompiledBundle {
  const agent = {
    config: {
      compaction: { thresholdPercent: 0.8 },
      experimental: {
        eagerToolExecution: true,
        ...(input.harness !== undefined && { harness: input.harness }),
        workflow: { modelCallsPerStep: 3, retention: 0 },
      },
      limits: { sessionTimeoutMs: 60_000 },
      name: "Researcher",
    },
    connections: input.connections ?? [],
    definitions: input.definitions ?? [],
  };
  return {
    adapterRegistry: { channels: [] },
    compiledArtifactsSource: source,
    graph: {
      nodesByNodeId: new Map([
        [
          ROOT_RUNTIME_AGENT_NODE_ID,
          { agent: { config: { limits: { sessionUsage: rootUsage } } } },
        ],
      ]),
      root: { agent, sandboxRegistry },
    },
    nodeId: input.nodeId,
    resolvedAgent: agent,
    turnAgent: {
      compactionModel: { id: "openai/gpt-5.4-mini" },
      id: "researcher",
      reasoning: "low",
    },
  } as never;
}

describe("fromCompiledBundle", () => {
  it("names the node the bundle is for, and carries it by its artifacts", () => {
    const node = fromCompiledBundle(bundle({ nodeId: "subagents/researcher" }));
    expect(node).toMatchObject({ id: "researcher", name: "Researcher" });
    expect(node.reference).toEqual({ kind: "bundle", nodeId: "subagents/researcher", source });
    expect(runtimeNodeId(node)).toBe("subagents/researcher");

    const root = fromCompiledBundle(bundle({}));
    expect(root.nodeId).toBeUndefined();
    expect(runtimeNodeId(root)).toBe(ROOT_RUNTIME_AGENT_NODE_ID);
  });

  it("reads agent.ts's settings, with the root's session usage limit as the fallback", () => {
    expect(fromCompiledBundle(bundle({})).settings).toEqual({
      compaction: { model: { id: "openai/gpt-5.4-mini" }, thresholdPercent: 0.8 },
      eagerToolExecution: true,
      limits: { sessionTimeoutMs: 60_000, sessionUsage: rootUsage },
      modelCallsPerStep: 3,
      reasoning: "low",
      retention: 0,
    });
  });

  it("opens the node's sandbox from the build's artifacts", async () => {
    await expect(fromCompiledBundle(bundle({})).sandbox()).resolves.toEqual({
      registry: sandboxRegistry,
      template: { compiledArtifactsSource: source },
    });
  });

  it("starts sessions with a connection registry only when the node has or adds connections", () => {
    expect(fromCompiledBundle(bundle({})).connections()).toBeUndefined();
    const declared = [{ connectionName: "linear" }];
    expect(fromCompiledBundle(bundle({ connections: declared })).connections()).toBe(declared);
    expect(
      fromCompiledBundle(bundle({ definitions: [{ kind: "connection" }] })).connections(),
    ).toEqual([]);
  });

  it("inherits root workflowVm for subagents", () => {
    const compiled = bundle({ nodeId: "subagents/researcher" });
    const rootEntry = compiled.graph.nodesByNodeId.get(ROOT_RUNTIME_AGENT_NODE_ID) as {
      agent: { config: Record<string, unknown> };
    };
    rootEntry.agent.config = {
      ...rootEntry.agent.config,
      experimental: { workflow: { vm: "quickjs" } },
    };
    expect(fromCompiledBundle(compiled).settings.workflowVm).toBe("quickjs");
  });

  it("is one agent per bundle", () => {
    const compiled = bundle({});
    expect(fromCompiledBundle(compiled)).toBe(fromCompiledBundle(compiled));
    expect(fromCompiledBundle(compiled).compiled).toBe(compiled);
  });
});

describe("eve/experimental/harness and experimental.harness", () => {
  it("exports core harness primitives, compaction harnesses, and prompt-cache builders", () => {
    const counter = defineState("test/counter", () => 0);
    expect(typeof counter.get).toBe("function");
    expect(typeof counter.update).toBe("function");
    expect(isHarness(defaultCoreHarness)).toBe(true);
    expect(isHarness(createCompactionHarness())).toBe(true);
    expect(isHarness(createStructuredOutputHarness({ type: "object" }))).toBe(true);
    expect(isHarness(textCompaction())).toBe(true);
    expect(isHarness(createPromptCacheHarness())).toBe(true);
    expect(
      isModelCallError(
        createModelCallError({
          message: "rate limited",
          reason: { kind: "rate_limit" },
          retryable: true,
        }),
      ),
    ).toBe(true);
    expect(isModelCallError(new Error("plain"))).toBe(false);
  });

  it("mounts experimental.harness outermost ahead of eve.directory and supports replace/false mounts", async () => {
    const userHarness = defineHarness({ instructions: "outer" });
    const wrappedPlan = await agentPlanOf(bundle({ harness: userHarness }));
    const wrappedStack = buildAgentStack(wrappedPlan);
    const labels = wrappedStack.layers.map((layer) => layer.label);
    const userIndex = labels.indexOf("researcher");
    const directoryIndex = labels.indexOf("eve.directory");

    expect(userIndex).toBeGreaterThanOrEqual(0);
    expect(directoryIndex).toBeGreaterThan(userIndex);

    const replacedStack = buildAgentStack(
      await agentPlanOf(bundle({ harness: { replace: userHarness } })),
    );
    expect(replacedStack.naked).toBe(true);

    const disabledStack = buildAgentStack(await agentPlanOf(bundle({ harness: false })));
    expect(disabledStack.naked).toBe(true);
  });

  it("mounts dynamic subagent experimental.harness from context and caches across fresh deserialized configs", async () => {
    const compiled = bundle({ nodeId: "subagents/coder" });
    const agent = fromCompiledBundle(compiled);
    const defaultStack = await agent.harness();
    expect(defaultStack.naked).toBe(false);

    const maxStepsCtx1 = new ContextContainer();
    maxStepsCtx1.set(DynamicSubagentAgentConfigKey, {
      description: "Write code.",
      experimental: { harness: { kind: "max-steps", limit: 400, onExceed: "wrapUp" } },
      model: { contextWindowTokens: 128_000, id: "openai/gpt-5.5" },
    });
    const maxStepsCtx2 = new ContextContainer();
    maxStepsCtx2.set(DynamicSubagentAgentConfigKey, {
      description: "Write code.",
      experimental: { harness: { kind: "max-steps", limit: 400, onExceed: "wrapUp" } },
      model: { contextWindowTokens: 128_000, id: "openai/gpt-5.5" },
    });
    const maxStepsStack = await agent.harness(maxStepsCtx1);
    expect(maxStepsStack).not.toBe(defaultStack);
    expect(maxStepsStack.naked).toBe(false);
    expect(maxStepsStack.layers.some((layer) => layer.label === "researcher")).toBe(true);
    expect(await agent.harness(maxStepsCtx2)).toBe(maxStepsStack);

    const replacedCtx = new ContextContainer();
    replacedCtx.set(DynamicSubagentAgentConfigKey, {
      description: "Write code.",
      experimental: { harness: { kind: "max-steps", limit: 300, replace: true } },
      model: { contextWindowTokens: 128_000, id: "openai/gpt-5.5" },
    });
    expect((await agent.harness(replacedCtx)).naked).toBe(true);

    const disabledCtx = new ContextContainer();
    disabledCtx.set(DynamicSubagentAgentConfigKey, {
      description: "Write code.",
      experimental: { harness: false },
      model: { contextWindowTokens: 128_000, id: "openai/gpt-5.5" },
    });
    expect((await agent.harness(disabledCtx)).naked).toBe(true);
    expect(await agent.harness()).toBe(defaultStack);
  });
});
