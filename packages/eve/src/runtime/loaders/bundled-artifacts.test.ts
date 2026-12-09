import { describe, expect, it } from "vitest";

import { createCompileMetadata, resolveCompilerArtifactPaths } from "#compiler/artifacts.js";
import { fromCompiledBundle } from "#definitions/compiled-agent.js";
import { compileFromMemory } from "#internal/testing/compile-from-memory.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import { ROOT_RUNTIME_AGENT_NODE_ID } from "#runtime/graph.js";
import {
  readBundledCompiledArtifacts,
  withBundledCompiledArtifacts,
} from "#runtime/loaders/bundled-artifacts.js";
import { getCompiledRuntimeAgentBundle } from "#runtime/sessions/compiled-agent-cache.js";
import {
  createRuntimeSession,
  getActiveRuntimeSession,
  setRuntimeSessionCompiledArtifacts,
  withRuntimeSession,
} from "#runtime/sessions/runtime-session.js";

describe("withBundledCompiledArtifacts", () => {
  it("installs artifacts only for the scoped runtime session", async () => {
    const { graph, hostMetadata } = await compileFromMemory({
      agentRoot: "/tmp/app/agent",
      appRoot: "/tmp/app",
      model: "openai/gpt-5.4",
      name: "test-agent",
    });

    await withRuntimeSession(createRuntimeSession("outer"), async () => {
      expect(readBundledCompiledArtifacts()).toBeNull();

      const inner = await withBundledCompiledArtifacts(
        {
          graph,
          hostMetadata,
          sessionId: "inner",
        },
        () => ({
          artifacts: readBundledCompiledArtifacts(),
          sessionId: getActiveRuntimeSession().id,
        }),
      );

      expect(inner.sessionId).toBe("inner");
      expect(inner.artifacts?.graph).toBe(graph);
      expect(readBundledCompiledArtifacts()).toBeNull();
    });
  });

  it("invalidates resolved bundles when the installed snapshot changes", async () => {
    const initial = await compileFromMemory({
      agentRoot: "/tmp/app/agent",
      appRoot: "/tmp/app",
      model: "openai/gpt-5.4",
      name: "test-agent",
    });
    const updated = await compileFromMemory({
      agentRoot: "/tmp/app/agent",
      appRoot: "/tmp/app",
      model: "openai/gpt-5.4",
      name: "test-agent",
      skills: [
        {
          description: "Use for deployment notes",
          markdown: "# Deployment note\n",
          name: "deploy-note",
        },
      ],
    });
    const source = createBundledRuntimeCompiledArtifactsSource();
    const initialSnapshot = {
      graph: initial.graph,
      hostMetadata: initial.hostMetadata,
      metadata: createTestCompileMetadata("initial"),
    };
    const updatedSnapshot = {
      graph: updated.graph,
      hostMetadata: updated.hostMetadata,
      metadata: createTestCompileMetadata("updated"),
    };

    const session = createRuntimeSession("redeploy");
    await withRuntimeSession(session, async () => {
      setRuntimeSessionCompiledArtifacts(session, initialSnapshot);
      await expect(
        getCompiledRuntimeAgentBundle({ compiledArtifactsSource: source }),
      ).resolves.toMatchObject({ resolvedAgent: { skills: [] } });

      setRuntimeSessionCompiledArtifacts(session, updatedSnapshot);
      await expect(
        getCompiledRuntimeAgentBundle({ compiledArtifactsSource: source }),
      ).resolves.toMatchObject({ resolvedAgent: { skills: [{ name: "deploy-note" }] } });
    });
  });

  it("keeps resolved bundles for equivalent compiled artifact snapshots", async () => {
    const compiled = await compileFromMemory({
      agentRoot: "/tmp/app/agent",
      appRoot: "/tmp/app",
      model: "openai/gpt-5.4",
      name: "test-agent",
    });
    const source = createBundledRuntimeCompiledArtifactsSource();
    const session = createRuntimeSession("workflow-steps");

    await withRuntimeSession(session, async () => {
      setRuntimeSessionCompiledArtifacts(session, {
        graph: compiled.graph,
        hostMetadata: compiled.hostMetadata,
        metadata: createTestCompileMetadata("stable"),
      });
      const firstBundle = await getCompiledRuntimeAgentBundle({
        compiledArtifactsSource: source,
      });

      setRuntimeSessionCompiledArtifacts(session, {
        graph: { ...compiled.graph },
        hostMetadata: { ...compiled.hostMetadata },
        metadata: createTestCompileMetadata("stable"),
      });

      await expect(
        getCompiledRuntimeAgentBundle({ compiledArtifactsSource: source }),
      ).resolves.toBe(firstBundle);
    });
  });

  it("invalidates metadata-less compiled artifact replacements", async () => {
    const compiled = await compileFromMemory({
      agentRoot: "/tmp/app/agent",
      appRoot: "/tmp/app",
      model: "openai/gpt-5.4",
      name: "test-agent",
    });
    const source = createBundledRuntimeCompiledArtifactsSource();
    const session = createRuntimeSession("metadata-less");

    await withRuntimeSession(session, async () => {
      setRuntimeSessionCompiledArtifacts(session, {
        graph: compiled.graph,
        hostMetadata: compiled.hostMetadata,
      });
      const firstBundle = await getCompiledRuntimeAgentBundle({
        compiledArtifactsSource: source,
      });

      setRuntimeSessionCompiledArtifacts(session, {
        graph: { ...compiled.graph },
        hostMetadata: { ...compiled.hostMetadata },
      });

      await expect(
        getCompiledRuntimeAgentBundle({ compiledArtifactsSource: source }),
      ).resolves.not.toBe(firstBundle);
    });
  });

  it("reuses a node's session agent until the installed snapshot changes", async () => {
    const compiled = await compileFromMemory({
      agentRoot: "/tmp/app/agent",
      appRoot: "/tmp/app",
      model: "openai/gpt-5.4",
      name: "test-agent",
    });
    const lookup = { compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource() };
    const node = { ...lookup, nodeId: ROOT_RUNTIME_AGENT_NODE_ID };
    const session = createRuntimeSession("node-bundles");

    await withRuntimeSession(session, async () => {
      setRuntimeSessionCompiledArtifacts(session, {
        graph: compiled.graph,
        hostMetadata: compiled.hostMetadata,
      });
      const agent = fromCompiledBundle(await getCompiledRuntimeAgentBundle(node));

      expect(fromCompiledBundle(await getCompiledRuntimeAgentBundle(node))).toBe(agent);
      expect(fromCompiledBundle(await getCompiledRuntimeAgentBundle(lookup))).not.toBe(agent);

      setRuntimeSessionCompiledArtifacts(session, {
        graph: { ...compiled.graph },
        hostMetadata: { ...compiled.hostMetadata },
      });
      expect(fromCompiledBundle(await getCompiledRuntimeAgentBundle(node))).not.toBe(agent);
    });
  });
});

function createTestCompileMetadata(agentEntrySource: string) {
  return createCompileMetadata({
    agentEntrySource,
    appRoot: "/tmp/app",
    diagnosticsArtifactJson: "{}",
    diagnosticsSummary: { errors: 0, warnings: 0 },
    discoveryManifestJson: "{}",
    paths: resolveCompilerArtifactPaths("/tmp/app"),
  });
}
