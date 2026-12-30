import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { buildStaticManifest } from "#compiler/build-manifest.js";
import {
  createDiskRuntimeCompiledArtifactsSource,
  resolveSessionAgentFromSource,
} from "#execution/session/runtime-artifacts-source.js";
import { createRuntimeSession, withRuntimeSession } from "#execution/session/runtime-session.js";
import { normalizeInlineSandbox } from "#hosts/runtime/inline-sandbox.js";
import { prewarmAppSandboxes } from "#sandbox/prewarm.js";
import { defineSandboxProvider, type SandboxPrepareContext } from "#sandbox/provider.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#shared/agent-node-id.js";
import { useTemporaryAppRoots } from "#testing/use-temporary-app-roots.js";

vi.setConfig({ testTimeout: 60_000 });

const createAppRoot = useTemporaryAppRoots();

const SANDBOX_V1 = [
  'import { defineSandbox } from "eve/sandbox";',
  'import { JustBashSandbox } from "eve/sandbox/just-bash";',
  "export const environment = JustBashSandbox.environment({",
  "  prepare: async (session) => {",
  '    await session.exec("echo v1");',
  "  },",
  "});",
  "export default defineSandbox(() => environment.open());",
].join("\n");

const SANDBOX_V2 = [
  'import { defineSandbox } from "eve/sandbox";',
  'import { JustBashSandbox } from "eve/sandbox/just-bash";',
  "export const environment = JustBashSandbox.environment({",
  "  prepare: async (session) => {",
  '    await session.exec("echo v2");',
  "  },",
  "});",
  "export default defineSandbox(() => environment.open());",
].join("\n");

describe("build and prewarm determinism / cache stability contract", () => {
  it("produces identical manifest hashes and sandbox template keys across repeated runs, and invalidates on sandbox, skill, or workspace edits", async () => {
    const app = await createAppRoot("eve-prewarm-determinism-", {
      files: {
        "agent/agent.ts": [
          'import { defineAgent } from "eve";',
          'export default defineAgent({ model: "openai/gpt-5.4" });',
        ].join("\n"),
        "agent/instructions.md": "Help with ops.\n",
        "agent/sandbox/sandbox.ts": SANDBOX_V1,
        "agent/sandbox/setup.txt": "setup-v1\n",
        "agent/sandbox/workspace/readme.txt": "workspace-v1\n",
        "agent/skills/ops/SKILL.md": [
          "---",
          "description: Ops runbook.",
          "---",
          "Run step 1.",
          "",
        ].join("\n"),
      },
      packageName: "prewarm-determinism-agent",
    });

    const build1 = await buildStaticManifest({ startPath: app.appRoot });
    const build2 = await buildStaticManifest({ startPath: app.appRoot });

    expect(build2.metadata.discovery.sourceGraphHash).toBe(
      build1.metadata.discovery.sourceGraphHash,
    );
    expect(JSON.stringify(build2.hostMetadata)).toBe(JSON.stringify(build1.hostMetadata));
    const revision1 = build1.hostMetadata.nodes[ROOT_COMPILED_AGENT_NODE_ID]?.sandboxRevisionHash;
    expect(revision1).toMatch(/^[a-f0-9]{64}$/u);
    expect(build2.hostMetadata.nodes[ROOT_COMPILED_AGENT_NODE_ID]?.sandboxRevisionHash).toBe(
      revision1,
    );

    const templateCache = new Map<string, number>();
    let coldPrepares = 0;

    async function runPrewarm(sessionName: string): Promise<{
      readonly runtimeRevisionHash: string;
      readonly templateKey: string;
    }> {
      let capturedContext: SandboxPrepareContext | undefined;
      let runtimeRevisionHash = "";
      await withRuntimeSession(createRuntimeSession(sessionName), async () => {
        const source = createDiskRuntimeCompiledArtifactsSource(app.appRoot);
        const agent = await resolveSessionAgentFromSource({ compiledArtifactsSource: source });
        const sandbox = await agent.sandbox();
        runtimeRevisionHash = sandbox?.registry.sandbox.definition.revisionHash ?? "";
        await prewarmAppSandboxes({
          appRoot: app.appRoot,
          compiledArtifactsSource: source,
          dispatch: async ({ context }) => {
            capturedContext = context;
            const key = context.templateKey({ provider: "just-bash" });
            if (!templateCache.has(key)) {
              coldPrepares += 1;
              templateCache.set(key, coldPrepares);
            }
            return { templateKey: key };
          },
          preparedArtifactStore: { async write() {} },
        });
      });
      if (capturedContext === undefined) throw new Error("Expected sandbox prewarm dispatch.");
      return {
        runtimeRevisionHash,
        templateKey: capturedContext.templateKey({ provider: "just-bash" }),
      };
    }

    const run1 = await runPrewarm("prewarm-run-1");
    const run2 = await runPrewarm("prewarm-run-2");
    expect(run1.runtimeRevisionHash).toBe(revision1);
    expect(run2.runtimeRevisionHash).toBe(run1.runtimeRevisionHash);
    expect(run2.templateKey).toBe(run1.templateKey);
    expect(coldPrepares).toBe(1);

    await writeFile(join(app.appRoot, "agent/sandbox/sandbox.ts"), SANDBOX_V2, "utf8");
    const buildAfterSandboxEdit = await buildStaticManifest({ startPath: app.appRoot });
    const revisionAfterSandboxEdit =
      buildAfterSandboxEdit.hostMetadata.nodes[ROOT_COMPILED_AGENT_NODE_ID]?.sandboxRevisionHash;
    expect(revisionAfterSandboxEdit).not.toBe(revision1);
    const runAfterSandboxEdit = await runPrewarm("prewarm-run-sandbox-edit");
    expect(runAfterSandboxEdit.runtimeRevisionHash).toBe(revisionAfterSandboxEdit);
    expect(runAfterSandboxEdit.templateKey).not.toBe(run1.templateKey);
    expect(coldPrepares).toBe(2);

    await writeFile(join(app.appRoot, "agent/sandbox/setup.txt"), "setup-v2\n", "utf8");
    const buildAfterSiblingEdit = await buildStaticManifest({ startPath: app.appRoot });
    const revisionAfterSiblingEdit =
      buildAfterSiblingEdit.hostMetadata.nodes[ROOT_COMPILED_AGENT_NODE_ID]?.sandboxRevisionHash;
    expect(revisionAfterSiblingEdit).not.toBe(revisionAfterSandboxEdit);
    const runAfterSiblingEdit = await runPrewarm("prewarm-run-sibling-edit");
    expect(runAfterSiblingEdit.templateKey).not.toBe(runAfterSandboxEdit.templateKey);
    expect(coldPrepares).toBe(3);

    await writeFile(
      join(app.appRoot, "agent/skills/ops/SKILL.md"),
      "---\ndescription: Ops runbook.\n---\nRun step 2.\n",
      "utf8",
    );
    await buildStaticManifest({ startPath: app.appRoot });
    const runAfterSkillEdit = await runPrewarm("prewarm-run-skill-edit");
    expect(runAfterSkillEdit.templateKey).not.toBe(runAfterSiblingEdit.templateKey);
    expect(coldPrepares).toBe(4);

    await writeFile(
      join(app.appRoot, "agent/sandbox/workspace/readme.txt"),
      "workspace-v2\n",
      "utf8",
    );
    await buildStaticManifest({ startPath: app.appRoot });
    const runAfterWorkspaceEdit = await runPrewarm("prewarm-run-workspace-edit");
    expect(runAfterWorkspaceEdit.templateKey).not.toBe(runAfterSkillEdit.templateKey);
    expect(coldPrepares).toBe(5);

    const workspaceDir = join(app.appRoot, "agent/sandbox/workspace");
    const observedInlineKeys: string[] = [];
    const trackingEnv = defineSandboxProvider({
      name: "inline-tracking",
      environment: () => ({
        async onSessionEnd() {},
        async prepare(ctx) {
          const key = ctx.templateKey({ provider: "inline-tracking" });
          observedInlineKeys.push(key);
          return { templateKey: key };
        },
        async resume() {
          throw new Error("Unexpected resume call.");
        },
        async start() {
          throw new Error("Unexpected start call.");
        },
      }),
    }).environment();
    await normalizeInlineSandbox(
      trackingEnv,
      "prewarm-determinism-agent",
      ROOT_COMPILED_AGENT_NODE_ID,
      app.appRoot,
      undefined,
      undefined,
      [workspaceDir],
      revisionAfterSiblingEdit,
    ).prepare();
    await writeFile(join(workspaceDir, "readme.txt"), "workspace-v3\n", "utf8");
    await normalizeInlineSandbox(
      trackingEnv,
      "prewarm-determinism-agent",
      ROOT_COMPILED_AGENT_NODE_ID,
      app.appRoot,
      undefined,
      undefined,
      [workspaceDir],
      revisionAfterSiblingEdit,
    ).prepare();
    expect(observedInlineKeys).toHaveLength(2);
    expect(observedInlineKeys[1]).not.toBe(observedInlineKeys[0]);
  });
});
