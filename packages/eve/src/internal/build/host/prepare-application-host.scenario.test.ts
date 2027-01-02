import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createApplicationBuildWorkspace,
  removeApplicationBuildWorkspace,
} from "#internal/build/host/build-workspace.js";
import {
  COMPILED_ARTIFACTS_BOOTSTRAP_ID,
  COMPILED_ARTIFACTS_DATA_ID,
} from "#internal/build/host/compiled-artifacts.js";
import { useTemporaryAppRoots } from "#testing/use-temporary-app-roots.js";
import {
  prepareProductionApplicationHost,
  refreshProductionCompiledArtifacts,
} from "#internal/build/host/prepare-application-host.js";
import { writeSandboxPreparedArtifactsManifest } from "#sandbox/prepared-artifacts.js";

const createAppRoot = useTemporaryAppRoots();

describe("application host preparation", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("keeps production compiler writes inside one invocation workspace and keeps host artifacts in memory", async () => {
    const { agentRoot, appRoot } = await createAppRoot("eve-production-host-workspace-", {
      files: {
        "agent/instructions.md": "Use the configured model.",
      },
      packageName: "production-host-workspace",
    });
    await writeFile(
      join(agentRoot, "agent.mjs"),
      'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });\n',
    );
    const workspace = await createApplicationBuildWorkspace(appRoot);

    try {
      const preparedHost = await prepareProductionApplicationHost(workspace);

      expect(preparedHost.compileResult.paths.compileDirectoryPath).toBe(
        join(workspace.compiler.artifactsDir, "compile"),
      );
      expect(preparedHost.compiledArtifacts.bootstrapId).toBe(COMPILED_ARTIFACTS_BOOTSTRAP_ID);
      expect(preparedHost.workflowBuildDir).toBe(workspace.workflow.buildDir);
      expect(existsSync(join(appRoot, ".eve", "compile"))).toBe(false);
      expect(existsSync(join(appRoot, ".eve", "host"))).toBe(false);
      expect(existsSync(join(workspace.rootDir, "host"))).toBe(false);
    } finally {
      await removeApplicationBuildWorkspace(workspace);
    }

    expect(existsSync(workspace.rootDir)).toBe(false);
  });

  it("carries a sandbox artifact recorded after preparation into the bundled data and leaves the other virtual modules unchanged", async () => {
    const { agentRoot, appRoot } = await createAppRoot("eve-production-host-refresh-", {
      files: {
        "agent/instructions.md": "Use the configured model.",
      },
      packageName: "production-host-refresh",
    });
    await writeFile(
      join(agentRoot, "agent.mjs"),
      'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });\n',
    );
    const workspace = await createApplicationBuildWorkspace(appRoot);
    const snapshotModules = (modules: ReadonlyMap<string, string>) =>
      Object.fromEntries(modules.entries());

    try {
      const preparedHost = await prepareProductionApplicationHost(workspace);
      const { [COMPILED_ARTIFACTS_DATA_ID]: _, ...preparedModules } = snapshotModules(
        preparedHost.compiledArtifacts.virtualModules,
      );
      const entry = {
        artifact: { imageReference: "eve-sandbox-template:alice" },
        nodeId: "__root__",
        providerName: "docker",
      };
      await writeSandboxPreparedArtifactsManifest({
        compileDirectoryPath: preparedHost.compileResult.paths.compileDirectoryPath,
        entries: [entry],
      });

      await refreshProductionCompiledArtifacts(preparedHost);

      const { [COMPILED_ARTIFACTS_DATA_ID]: dataModule, ...refreshedModules } = snapshotModules(
        preparedHost.compiledArtifacts.virtualModules,
      );
      const data = JSON.parse(dataModule!.replace(/^export default /, "").replace(/;\s*$/, ""));
      expect(data.sandboxPreparedArtifacts.entries).toEqual([entry]);
      expect(refreshedModules).toEqual(preparedModules);
    } finally {
      await removeApplicationBuildWorkspace(workspace);
    }
  });

  it("selects the Vercel Workflow world for a prebuilt production host", async () => {
    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "");
    const { agentRoot, appRoot } = await createAppRoot("eve-vercel-production-world-", {
      files: {
        "agent/instructions.md": "Use the configured model.",
      },
      packageName: "vercel-production-world",
    });
    await writeFile(
      join(agentRoot, "agent.mjs"),
      'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });\n',
    );
    const workspace = await createApplicationBuildWorkspace(appRoot);

    try {
      const preparedHost = await prepareProductionApplicationHost(workspace);
      const workflowWorldPlugin = preparedHost.compiledArtifacts.virtualModules.get(
        preparedHost.compiledArtifacts.workflowWorldId,
      );

      expect(workflowWorldPlugin).toContain("@workflow/world-vercel");
      expect(workflowWorldPlugin).not.toContain("@workflow/world-local");
      expect(workflowWorldPlugin).not.toContain("workflow-world-local");
    } finally {
      await removeApplicationBuildWorkspace(workspace);
    }
  });
});
