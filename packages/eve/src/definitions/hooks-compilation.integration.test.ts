import { describe, expect, it } from "vitest";

import { buildAgentGraph } from "#agent-graph/build.js";
import { compiledOf } from "#compiler/manifest.js";
import { discoverAgent } from "#discover/discover-agent.js";
import { buildMemoryAgentProject } from "#internal/testing/memory-agent-source.js";
import { declared } from "#runtime/types.js";

const AUDIT_HOOK = {
  events: {
    async "turn.settled"() {},
    async "session.started"() {},
  },
};

const METRICS_HOOK = {
  events: {
    async "*"() {},
  },
};

describe("authored hooks end-to-end", () => {
  it("compiles, resolves, and dispatches stream event hooks", async () => {
    const graph = await buildAgentGraph({
      root: {
        hooks: { audit: AUDIT_HOOK, metrics: METRICS_HOOK },
        instructions: "You are a precise agent.\n",
        model: "openai/gpt-5.4",
      },
    });
    const manifest =
      graph.compiledArtifactsSource.kind === "memory"
        ? graph.compiledArtifactsSource.manifest
        : undefined;

    expect(
      compiledOf(manifest!, "hook")
        .map((entry) => entry.slug)
        .sort(),
    ).toEqual(["audit", "metrics"]);

    const hooks = Object.fromEntries(
      declared(graph.root.agent, "hook").map((hook) => [
        hook.slug,
        Object.keys(hook.events).sort(),
      ]),
    );

    expect(hooks).toEqual({ audit: ["session.started", "turn.settled"], metrics: ["*"] });
  });

  it("rejects authored hook filenames that violate the hook charset at compile time", async () => {
    const project = buildMemoryAgentProject({
      agentFiles: {
        "hooks/1bad.mjs": 'export default { events: { async "turn.settled"() {} } };\n',
        "instructions.md": "You are a precise agent.\n",
      },
      packageName: "hooks-invalid-name",
    });
    const discovered = await discoverAgent({
      agentRoot: project.agentRoot,
      appRoot: project.appRoot,
      source: project.source,
    });

    expect(discovered.diagnostics).toContainEqual(
      expect.objectContaining({
        message: expect.stringMatching(/hook/i),
        severity: "error",
      }),
    );
  });

  it("isolates subagent hook registries from the parent", async () => {
    const graph = await buildAgentGraph({
      root: {
        hooks: { audit: AUDIT_HOOK },
        instructions: "You are a precise agent.\n",
        model: "openai/gpt-5.4",
        subagents: {
          researcher: {
            kind: "local",
            spec: {
              description: "Investigate one task in depth.",
              hooks: { "subagent-only": METRICS_HOOK },
              instructions: "Investigate research tasks thoroughly.\n",
              model: "openai/gpt-5.4",
            },
          },
        },
      },
    });
    const manifest =
      graph.compiledArtifactsSource.kind === "memory"
        ? graph.compiledArtifactsSource.manifest
        : undefined;

    expect(compiledOf(manifest!, "hook").map((entry) => entry.slug)).toEqual(["audit"]);
    expect(compiledOf(manifest!.subagents[0]!.agent, "hook").map((entry) => entry.slug)).toEqual([
      "subagent-only",
    ]);

    const subagentNode = graph.nodesByNodeId.get("subagents/researcher");
    if (subagentNode === undefined) throw new Error("expected the researcher node");

    expect(declared(graph.root.agent, "hook").map((hook) => hook.slug)).toEqual(["audit"]);
    expect(
      declared(subagentNode.agent, "hook").map((hook) => [hook.slug, Object.keys(hook.events)]),
    ).toEqual([["subagent-only", ["*"]]]);
  });
});
