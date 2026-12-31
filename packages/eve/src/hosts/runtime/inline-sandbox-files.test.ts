import { join, resolve } from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
  createMinimalHostMetadata,
  sessionAgentFromConfig,
} from "#hosts/runtime/lower-agent-config.js";
import { defineSandboxProvider } from "#sandbox/provider.js";

const fileRoots = vi.hoisted(() => [] as string[]);
vi.mock("#sandbox/runtime/provider-files.js", () => ({
  createSandboxProviderFiles: (root: string) => {
    fileRoots.push(root);
    return {
      list: async () => [],
      read: async () => new Uint8Array(),
      readText: async () => "",
    };
  },
}));

function probeEnvironment() {
  const provider = defineSandboxProvider({
    environment: () => ({
      async onSessionEnd() {},
      async prepare() {
        return null;
      },
      async resume() {
        throw new Error("unused");
      },
      async start() {
        throw new Error("unused");
      },
    }),
    name: "files-probe",
  });
  return provider.environment();
}

describe("inline sandbox provider files", () => {
  it("reads authored sandbox files from the agent's sandbox directory, not <cwd>/sandbox", async () => {
    fileRoots.length = 0;
    const appRoot = resolve("/virtual/app");
    const agentRoot = join(appRoot, "agent");
    const config = { model: "openai/gpt-5.4", name: "files-agent", sandbox: probeEnvironment() };
    const agent = sessionAgentFromConfig(config, {
      hostMetadata: createMinimalHostMetadata({
        agentConfig: config,
        agentName: "files-agent",
        agentRoot,
        appRoot,
      }),
      sandboxAppRoot: join(appRoot, ".eve", "isolated"),
    });

    const sandbox = await agent.sandbox();
    await sandbox?.template.prepareSandboxes?.();

    expect(fileRoots).toEqual([join(agentRoot, "sandbox")]);
  });
});
