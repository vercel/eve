import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { buildStaticManifestInWorkspace } from "#compiler/build-manifest.js";
import { prewarmAppSandboxes } from "#sandbox/prewarm.js";
import { useTemporaryAppRoots } from "#testing/use-temporary-app-roots.js";
import { createDiskRuntimeCompiledArtifactsSource } from "#execution/session/runtime-artifacts-source.js";

import { DEPLOYED_SELF_MODIFICATION_CONFIG_PATH } from "./setup.js";

const createAppRoot = useTemporaryAppRoots();

describe("deployed self-modification prewarm", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("prepares the remote child's sandbox off Vercel without Vercel credentials", async () => {
    vi.stubEnv("EVE_DEV", undefined);
    for (const name of Object.keys(process.env)) {
      if (name.startsWith("VERCEL")) vi.stubEnv(name, undefined);
    }
    const { appRoot } = await createAppRoot("eve-deployed-self-modification-prewarm-", {
      files: {
        "agent/agent.ts":
          'import { defineAgent } from "eve";\nexport default defineAgent({ model: "openai/gpt-5.4" });\n',
        "agent/instructions.md": "You are a test agent.\n",
        [DEPLOYED_SELF_MODIFICATION_CONFIG_PATH]: [
          'import selfModification from "eve/extensions/self-modification/remote";',
          "export default selfModification({",
          '  source: { git: { repository: "github.com/acme/agent", directory: "." } },',
          '  target: { branch: "main" },',
          "  credentials: { pat: true },",
          "  authorize: () => false,",
          "});",
          "",
        ].join("\n"),
      },
    });
    const compiled = await buildStaticManifestInWorkspace({
      artifactLocations: {
        publishedRoot: join(appRoot, ".eve"),
        writeRoot: join(appRoot, ".eve"),
      },
      startPath: appRoot,
    });
    const vercelArtifacts: unknown[] = [];

    await prewarmAppSandboxes({
      agentConfig: compiled.result.agentConfig,
      appRoot,
      compiledArtifactsSource: createDiskRuntimeCompiledArtifactsSource(appRoot),
      hostMetadata: compiled.result.hostMetadata,
      dispatch: async ({ context, provider }) => {
        if (provider.providerName !== "vercel") return {};
        const artifact = await provider.implementation.prepare(context);
        vercelArtifacts.push(artifact);
        return artifact;
      },
    });

    expect(vercelArtifacts).toEqual([{}]);
  });
});
