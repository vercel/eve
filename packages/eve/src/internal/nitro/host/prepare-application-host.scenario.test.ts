import { stubVercelEnv } from "#testing/vercel-env.js";
import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createApplicationBuildWorkspace,
  removeApplicationBuildWorkspace,
} from "#internal/nitro/host/build-workspace.js";
import { useTemporaryAppRoots } from "#testing/use-temporary-app-roots.js";
import {
  prepareProductionApplicationHost,
  refreshProductionCompiledArtifacts,
} from "#internal/nitro/host/prepare-application-host.js";
import { writeSandboxPreparedArtifactsManifest } from "#runtime/sandbox/prepared-artifacts.js";

const createAppRoot = useTemporaryAppRoots();

describe("application host preparation", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("keeps production compiler and host writes inside one invocation workspace", async () => {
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
      expect(preparedHost.compiledArtifacts.bootstrapPath).toBe(
        join(workspace.host.artifactsDir, "compiled-artifacts-bootstrap.mjs"),
      );
      expect(preparedHost.workflowBuildDir).toBe(workspace.workflow.buildDir);
      expect(existsSync(join(appRoot, ".eve", "compile"))).toBe(false);
      expect(existsSync(join(appRoot, ".eve", "host"))).toBe(false);
    } finally {
      await removeApplicationBuildWorkspace(workspace);
    }

    expect(existsSync(workspace.rootDir)).toBe(false);
  });

  it("carries a sandbox artifact recorded after preparation into the bundled data and leaves the generated modules unchanged", async () => {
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
    const readHostArtifacts = async () => {
      const names = await readdir(workspace.host.artifactsDir);
      const entries = await Promise.all(
        names.map(async (name) => [
          name,
          await readFile(join(workspace.host.artifactsDir, name), "utf8"),
        ]),
      );
      return Object.fromEntries(entries) as Record<string, string>;
    };

    try {
      const preparedHost = await prepareProductionApplicationHost(workspace);
      const { "compiled-artifacts-data.json": _, ...preparedModules } = await readHostArtifacts();
      const entry = {
        artifact: { imageReference: "eve-sandbox-template:alice" },
        nodeId: "__root__",
        providerName: "docker",
      };
      await writeSandboxPreparedArtifactsManifest({
        compileDirectoryPath: preparedHost.compileResult.paths.compileDirectoryPath,
        entries: [entry],
      });

      await refreshProductionCompiledArtifacts(preparedHost, workspace.host.artifactsDir);

      const { "compiled-artifacts-data.json": data, ...refreshedModules } =
        await readHostArtifacts();
      expect(JSON.parse(data!).sandboxPreparedArtifacts.entries).toEqual([entry]);
      expect(refreshedModules).toEqual(preparedModules);
    } finally {
      await removeApplicationBuildWorkspace(workspace);
    }
  });

  it("selects the Vercel Workflow world for a prebuilt production host", async () => {
    stubVercelEnv();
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
      const workflowWorldPlugin = await readFile(
        preparedHost.compiledArtifacts.workflowWorldPluginPath,
        "utf8",
      );

      expect(workflowWorldPlugin).toContain("/compiled/@workflow/world-vercel/index.js");
      expect(workflowWorldPlugin).not.toContain("/compiled/@workflow/world-local/index.js");
    } finally {
      await removeApplicationBuildWorkspace(workspace);
    }
  });
});
