import { afterEach, describe, expect, it, vi } from "vitest";

import { defineSandbox } from "#definitions/authoring/sandbox.js";
import { createDiskRuntimeCompiledArtifactsSource } from "#execution/session/runtime-artifacts-source.js";
import type { RuntimeAgentDefinition } from "#hosts/runtime/blueprint.js";
import { resolveSandboxCacheDirectory } from "#internal/application/paths.js";
import { prewarmAppSandboxes, type SandboxPreparedArtifactStore } from "#sandbox/prewarm.js";
import { defineSandboxProvider, type SandboxPrepareContext } from "#sandbox/provider.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#shared/agent-node-id.js";
import { createMinimalHostMetadata } from "#testing/compile-from-memory.js";

const mocks = vi.hoisted(() => ({
  materializeWorkspaceDirectory: vi.fn(async (_path: string) => ({ skills: [], workspace: [] })),
}));

vi.mock("#execution/workspace/seed-files.js", () => ({
  materializeWorkspaceDirectory: mocks.materializeWorkspaceDirectory,
}));

function createConfig(
  input: {
    readonly providerName?: string;
    readonly withChild?: boolean;
    readonly workspaceResourceRoot?: {
      readonly contentHash?: string;
      readonly logicalPath: string;
      readonly rootEntries: readonly string[];
    };
  } = {},
) {
  const provider = defineSandboxProvider({
    name: input.providerName ?? "test",
    environment: () => ({
      async onSessionEnd() {},
      async prepare() {
        return null;
      },
      async resume() {
        throw new Error("Unexpected resume call.");
      },
      async start() {
        throw new Error("Unexpected start call.");
      },
    }),
  });
  const environment = provider.environment();
  const sandbox = { environment, select: defineSandbox(() => environment.open()) };
  const agentConfig: RuntimeAgentDefinition = {
    model: "openai/gpt-5.4",
    name: "test-agent",
    sandbox,
    ...(input.withChild === true && {
      subagents: {
        child: {
          description: "Child",
          model: "openai/gpt-5.4",
          name: "child",
          sandbox,
        },
      },
    }),
  };
  const hostMetadata = createMinimalHostMetadata({
    agentConfig,
    agentName: "test-agent",
    appRoot: process.cwd(),
  });
  if (input.workspaceResourceRoot !== undefined) {
    (
      hostMetadata.nodes[ROOT_COMPILED_AGENT_NODE_ID] as {
        workspaceResourceRoot: typeof input.workspaceResourceRoot;
      }
    ).workspaceResourceRoot = input.workspaceResourceRoot;
  }
  return { agentConfig, hostMetadata };
}

describe("prewarmAppSandboxes", () => {
  afterEach(() => {
    mocks.materializeWorkspaceDirectory.mockReset();
    mocks.materializeWorkspaceDirectory.mockResolvedValue({ skills: [], workspace: [] });
    vi.unstubAllEnvs();
  });

  it("uses the stable sandbox app root for dev snapshot artifact sources", async () => {
    const appRoot = process.cwd();
    const firstSnapshotRoot = `${appRoot}/.eve/dev-runtime/snapshots/one/app`;
    const secondSnapshotRoot = `${appRoot}/.eve/dev-runtime/snapshots/two/app`;
    const firstInputs: SandboxPrepareContext[] = [];
    const secondInputs: SandboxPrepareContext[] = [];
    const workspaceResourceRoot = {
      contentHash: "workspace-content-hash",
      logicalPath: "empty-resource-root",
      rootEntries: [],
    };
    const cfg = createConfig({ workspaceResourceRoot });

    await prewarmAppSandboxes({
      ...cfg,
      appRoot,
      compiledArtifactsSource: createDiskRuntimeCompiledArtifactsSource(firstSnapshotRoot, {
        sandboxAppRoot: appRoot,
      }),
      dispatch: recordPrewarmInputs(firstInputs),
      preparedArtifactStore: createMemoryArtifactStore(),
    });
    await prewarmAppSandboxes({
      ...cfg,
      appRoot,
      compiledArtifactsSource: createDiskRuntimeCompiledArtifactsSource(secondSnapshotRoot, {
        sandboxAppRoot: appRoot,
      }),
      dispatch: recordPrewarmInputs(secondInputs),
      preparedArtifactStore: createMemoryArtifactStore(),
    });

    expect(firstInputs).toHaveLength(1);
    expect(secondInputs).toHaveLength(1);
    expect(firstInputs[0]?.storagePath).toBe(resolveSandboxCacheDirectory(appRoot));
    expect(secondInputs[0]?.storagePath).toBe(resolveSandboxCacheDirectory(appRoot));
    expect(firstInputs[0]?.resolveProjectPath(".")).toBe(appRoot);
    expect(secondInputs[0]?.templateKey({})).toBe(firstInputs[0]?.templateKey({}));
  });

  it("waits for other providers to finish before reporting a preparation failure", async () => {
    const cfg = createConfig({ withChild: true });
    let finish!: () => void;
    const slow = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let calls = 0;
    let settled = false;
    const preparation = prewarmAppSandboxes({
      ...cfg,
      appRoot: process.cwd(),
      dispatch: async () => {
        if (++calls === 1) throw new Error("first provider failed");
        await slow;
        return null;
      },
      preparedArtifactStore: createMemoryArtifactStore(),
    }).catch((error: unknown) => {
      settled = true;
      return error;
    });
    await vi.waitFor(() => expect(calls).toBe(2));
    expect(settled).toBe(false);
    finish();
    expect(await preparation).toMatchObject({ message: "first provider failed" });
  });

  it("explains that docker is unavailable during Vercel prewarm", async () => {
    vi.stubEnv("VERCEL", "1");

    const appRoot = process.cwd();
    const cause = new Error("provider host check failed");
    const log = vi.fn();

    await expect(
      prewarmAppSandboxes({
        ...createConfig({ providerName: "docker" }),
        appRoot,
        compiledArtifactsSource: createDiskRuntimeCompiledArtifactsSource(appRoot),
        dispatch: async () => {
          throw cause;
        },
        log,
      }),
    ).rejects.toMatchObject({
      cause,
      message: expect.stringContaining(
        "The docker sandbox provider is not available when deploying on Vercel.",
      ),
    });

    const messages = log.mock.calls.map(([message]) => String(message));
    expect(messages).toEqual([
      "eve: initializing 1 sandbox template...",
      expect.stringContaining(
        "The docker sandbox provider is not available when deploying on Vercel.",
      ),
    ]);
    expect(messages[1]).toContain("Use DefaultSandbox.environment()");
    expect(messages[1]).toContain("VercelSandbox.environment() explicitly");
    expect(messages[1]).toContain("Original");
    expect(messages[1]).toContain(cause.message);
  });

  it("matches compiled nested subagent node IDs (::) in hostMetadata.nodes", async () => {
    const appRoot = process.cwd();
    const innerEnv = defineSandboxProvider({
      name: "inner-provider",
      environment: () => ({
        async onSessionEnd() {},
        async prepare() {
          return null;
        },
        async resume() {
          throw new Error("Unexpected resume call.");
        },
        async start() {
          throw new Error("Unexpected start call.");
        },
      }),
    }).environment();
    const { agentConfig, hostMetadata } = createConfig({});
    const nestedNodeId = "subagents/outer::subagents/inner";
    const nestedConfig: RuntimeAgentDefinition = {
      ...agentConfig,
      subagents: {
        outer: {
          description: "Outer subagent.",
          model: "openai/gpt-5.4",
          subagents: {
            inner: {
              description: "Inner subagent.",
              model: "openai/gpt-5.4",
              sandbox: { environment: innerEnv, select: defineSandbox(() => innerEnv.open()) },
            },
          },
        },
      },
    };
    const rootNode = hostMetadata.nodes[ROOT_COMPILED_AGENT_NODE_ID]!;
    const nestedMetadata = {
      ...hostMetadata,
      nodes: {
        ...hostMetadata.nodes,
        [nestedNodeId]: {
          ...rootNode,
          agentRoot: `${appRoot}/agent/subagents/outer/subagents/inner`,
          workspaceResourceRoot: {
            contentHash: "nested-hash",
            logicalPath: "nested-resource-root",
            rootEntries: ["data"],
          },
        },
      },
    };

    const writtenNodeIds: string[] = [];
    await prewarmAppSandboxes({
      agentConfig: nestedConfig,
      appRoot,
      compiledArtifactsSource: createDiskRuntimeCompiledArtifactsSource(appRoot),
      dispatch: async () => ({ ready: true }),
      hostMetadata: nestedMetadata,
      preparedArtifactStore: {
        async write({ entries }) {
          writtenNodeIds.push(...entries.map((e) => e.nodeId));
        },
      },
    });

    expect(writtenNodeIds).toEqual([
      ROOT_COMPILED_AGENT_NODE_ID,
      "subagents/outer/subagents/inner",
    ]);
    expect(mocks.materializeWorkspaceDirectory).toHaveBeenCalledWith(
      expect.stringContaining("nested-resource-root"),
    );
  });
});

function createMemoryArtifactStore(): SandboxPreparedArtifactStore {
  return { async write() {} };
}

function recordPrewarmInputs(inputs: SandboxPrepareContext[]) {
  return async ({ context }: { context: SandboxPrepareContext }) => {
    inputs.push(context);
    return null;
  };
}
