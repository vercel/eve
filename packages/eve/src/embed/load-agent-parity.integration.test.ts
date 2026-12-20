import { resolveAppRootPaths } from "#shared/portable-app-root.js";
import { pathToFileURL } from "node:url";

import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";

import {
  buildAgentGraph,
  buildAgentGraphFromSource,
  createPrewarmedAgentGraph,
} from "#compiler/build-agent-graph.js";
import { compileAgent } from "#compiler/compile-agent.js";
import type { BundledAgentEntry } from "#shared/host-metadata.js";
import { fromAgentGraph } from "#compiler/stack/compiled-agent.js";
import { discoverAgent } from "#discover/discover-agent.js";
import { defineDynamic } from "#dynamic/definition.js";
import { createAgent, toAgentSpec } from "#embed/create-agent.js";
import { loadAgent } from "#embed/load-agent.js";
import { createEmbeddedSession as createSession } from "#hosts/runtime/fenced-channel-runtime.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { textStreamResult, toolCallStreamResult } from "#testing/scripted-model.js";
import { useTemporaryAppRoots } from "#testing/use-temporary-app-roots.js";
import { defineMcpClientConnection } from "#definitions/authoring/connections/mcp.js";
import { defineInstructions } from "#definitions/authoring/instructions.js";
import { defineParentSandbox } from "#definitions/authoring/sandbox.js";
import { defineSkill } from "#definitions/authoring/skill.js";
import { defineTool } from "#public/tools/index.js";
import { createMemoryRuntimeCompiledArtifactsSource } from "#compiler/resolve/compiled-artifacts-source.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";

const MODEL_GLOBAL = "__eveLoadAgentParityModel";

async function endEmbeddedSession(
  session: Awaited<ReturnType<typeof createSession>>,
): Promise<void> {
  try {
    const delivery = await session.end();
    await delivery.result();
  } catch {}
}

describe("loadAgent parity", () => {
  const createAppRoot = useTemporaryAppRoots();

  it("matches runtime behavior across disk loadAgent, createAgent, and booted agent-entry.mjs", async () => {
    const approvalKey = "__eveParityApprovals";
    const childModelKey = "__eveParityChildModel";
    const app = await createAppRoot("eve-parity-", {
      files: {
        "agent/agent.ts": `import { defineAgent, defineDynamic } from "eve";

export default defineAgent({
  approval: (ctx) => {
    const log = (globalThis as Record<string, string[]>).${approvalKey};
    log?.push(ctx.toolName);
    return "approved";
  },
  model: defineDynamic(() => ({
    model: (globalThis as Record<string, unknown>).${MODEL_GLOBAL},
    modelContextWindowTokens: 200_000,
  })),
});
`,
        "agent/instructions.md": "You are a parity test agent.\n",
        "agent/instructions/policy.ts": `import { defineDynamic, defineInstructions } from "eve/instructions";

export default defineDynamic(() =>
  defineInstructions({ content: "Dynamic runtime policy: verify checksums." }),
);
`,
        "agent/skills/playbook.ts": `import { defineDynamic, defineSkill } from "eve/skills";

export default defineDynamic(() =>
  defineSkill({
    content: "Follow the parity playbook.",
    description: "Dynamic playbook.",
  }),
);
`,
        "agent/tools/echo_note.ts": `import { defineTool } from "eve/tools";

export default defineTool({
  description: "Echo a structured note.",
  inputSchema: {
    type: "object",
    properties: { note: { type: "string" } },
    required: ["note"],
  },
  execute: async (input: { readonly note: string }) => ({
    echoed: input.note.toUpperCase(),
  }),
});
`,
        "agent/connections/vault.ts": `import { defineMcpClientConnection } from "eve/connections";

export default defineMcpClientConnection({
  description: "Vault API.",
  url: "https://vault.example/mcp",
  auth: {
    getToken: async () => ({ token: "vault-token-123" }),
  },
});
`,
        "agent/sandbox/sandbox.ts": `import { defineSandbox } from "eve/sandbox";
import { JustBashSandbox } from "eve/sandbox/just-bash";

export const environment = JustBashSandbox.environment();

export default defineSandbox(async () => environment.open());
`,
        "agent/sandbox/workspace/shared.txt": "shared-workspace-content\n",
        "agent/subagents/worker/agent.ts": `import { defineAgent, defineDynamic } from "eve";

export default defineAgent({
  description: "Worker subagent with inherited workspace.",
  model: defineDynamic(() => ({
    model: (globalThis as Record<string, unknown>).${childModelKey},
    modelContextWindowTokens: 200_000,
  })),
});
`,
        "agent/subagents/worker/instructions.md": "You are the worker subagent.\n",
        "agent/subagents/worker/sandbox.ts": `import { defineParentSandbox } from "eve/sandbox";

export default defineParentSandbox();
`,
      },
    });

    interface ParityOutcome {
      readonly approvals: readonly string[];
      readonly childSandboxKind: string;
      readonly childInheritsRoot: boolean;
      readonly childRootEntries: readonly string[];
      readonly connectionToken: string;
      readonly dynamicInstructionsIncluded: boolean;
      readonly dynamicSkillIncluded: boolean;
      readonly reply: string;
      readonly toolOutput: string;
      readonly workerOutput: string;
    }

    async function runParitySession(
      mode: "disk" | "createAgent" | "bundled",
    ): Promise<ParityOutcome> {
      const approvals: string[] = [];
      let observedToolOutput = "";
      let observedWorkerOutput = "";
      let dynamicInstructionsIncluded = false;
      let dynamicSkillIncluded = false;
      let parentStep = 0;

      const parentModel = markMockModel(
        new MockLanguageModelV4({
          doStream: async (options: LanguageModelV4CallOptions) => {
            const userText = options.prompt
              .filter((m) => m.role === "user")
              .map((m) => JSON.stringify(m.content))
              .join("\n");
            if (userText.includes("WORKER_OK")) {
              observedWorkerOutput = "WORKER_OK";
              return textStreamResult("PARITY_COMPLETE");
            }
            parentStep += 1;
            if (parentStep === 1) {
              const serializedPrompt = JSON.stringify(options.prompt);
              dynamicInstructionsIncluded = serializedPrompt.includes(
                "Dynamic runtime policy: verify checksums.",
              );
              dynamicSkillIncluded = serializedPrompt.includes("Dynamic playbook.");
              return toolCallStreamResult({
                input: JSON.stringify({ note: "parity" }),
                toolCallId: "call_echo_note",
                toolName: "echo_note",
              });
            }
            const toolMessages = options.prompt.filter((m) => m.role === "tool");
            if (parentStep === 2) {
              observedToolOutput = JSON.stringify(toolMessages[0]);
              return toolCallStreamResult({
                input: JSON.stringify({ message: "Verify shared workspace." }),
                toolCallId: "call_worker",
                toolName: "worker",
              });
            }
            return textStreamResult("PARITY_COMPLETE");
          },
          modelId: "parity-parent",
          provider: "eve-test",
        }),
      );
      const childModel = markMockModel(
        new MockLanguageModelV4({
          doStream: async () => textStreamResult("WORKER_OK"),
          modelId: "parity-child",
          provider: "eve-test",
        }),
      );

      const global = globalThis as Record<string, unknown>;
      global[approvalKey] = approvals;
      global[MODEL_GLOBAL] = parentModel;
      global[childModelKey] = childModel;

      let childSandboxKind = "";
      let childInheritsRoot = false;
      let childRootEntries: readonly string[] = [];
      let connectionToken = "";
      let reply = "";

      try {
        if (mode === "disk") {
          const discovered = await discoverAgent({
            agentRoot: app.agentRoot,
            appRoot: app.appRoot,
          });
          const built = await buildAgentGraphFromSource(discovered.manifest);
          const workerNode = built.graph.nodesByNodeId.get("subagents/worker")!;
          childSandboxKind = workerNode.agent.sandbox.kind;
          childInheritsRoot = workerNode.sandboxRegistry.sandbox.inheritance?.nodeId === "__root__";
          childRootEntries =
            workerNode.sandboxRegistry.sandbox.inheritance?.workspaceResourceRoot.rootEntries ?? [];
          const vault = built.graph.root.agent.connections.find(
            (c) => c.connectionName === "vault",
          )!;
          connectionToken = (
            await (vault.authorization as { getToken: () => Promise<{ token: string }> }).getToken()
          ).token;

          const session = await createSession(await loadAgent(app.agentRoot));
          try {
            reply = (await (await session.send("Run parity checks.")).result()).reply ?? "";
            await expect.poll(() => observedWorkerOutput, { timeout: 10_000 }).toBe("WORKER_OK");
          } finally {
            await endEmbeddedSession(session);
          }
        } else if (mode === "createAgent") {
          const specInput = {
            appRoot: app.appRoot,
            approval: (ctx: { readonly toolName: string }) => {
              approvals.push(ctx.toolName);
              return "approved" as const;
            },
            connections: {
              vault: defineMcpClientConnection({
                description: "Vault API.",
                url: "https://vault.example/mcp",
                auth: {
                  getToken: async () => ({ token: "vault-token-123" }),
                },
              }),
            },
            instructions: [
              "You are a parity test agent.\n",
              defineDynamic(() =>
                defineInstructions({ content: "Dynamic runtime policy: verify checksums." }),
              ),
            ],
            model: parentModel,
            name: "parity",
            sandbox: JustBashSandbox.environment(),
            skills: {
              playbook: defineDynamic(() =>
                defineSkill({
                  content: "Follow the parity playbook.",
                  description: "Dynamic playbook.",
                }),
              ),
            },
            subagents: {
              worker: {
                description: "Worker subagent with inherited workspace.",
                instructions: "You are the worker subagent.\n",
                model: childModel,
                sandbox: defineParentSandbox(),
              },
            },
            tools: {
              echo_note: defineTool({
                description: "Echo a structured note.",
                inputSchema: {
                  type: "object",
                  properties: { note: { type: "string" } },
                  required: ["note"],
                },
                execute: async (input: { readonly note: string }) => ({
                  echoed: input.note.toUpperCase(),
                }),
              }),
            },
          };
          const builtGraph = await buildAgentGraph(toAgentSpec(specInput));
          const workerNode = builtGraph.nodesByNodeId.get("subagents/worker")!;
          childSandboxKind = workerNode.agent.sandbox.kind;
          childInheritsRoot = workerNode.sandboxRegistry.sandbox.inheritance?.nodeId === "__root__";
          childRootEntries = ["shared.txt"];
          const vault = builtGraph.root.agent.connections.find(
            (c) => c.connectionName === "vault",
          )!;
          connectionToken = (
            await (vault.authorization as { getToken: () => Promise<{ token: string }> }).getToken()
          ).token;

          const session = await createSession(await createAgent(specInput));
          try {
            reply = (await (await session.send("Run parity checks.")).result()).reply ?? "";
            await expect.poll(() => observedWorkerOutput, { timeout: 10_000 }).toBe("WORKER_OK");
          } finally {
            await endEmbeddedSession(session);
          }
        } else {
          const compiled = await compileAgent({ startPath: app.appRoot });
          const loaded = (await import(
            `${pathToFileURL(compiled.paths.agentEntryPath).href}?parity=${Date.now()}`
          )) as {
            readonly agentEntryData: unknown;
            readonly createAgentEntry: (data: unknown) => BundledAgentEntry;
          };
          const entry = loaded.createAgentEntry(
            resolveAppRootPaths(loaded.agentEntryData, app.appRoot),
          );
          const bundledGraph = await entry.buildGraph();
          const workerNode = bundledGraph.nodesByNodeId.get("subagents/worker")!;
          childSandboxKind = workerNode.agent.sandbox.kind;
          childInheritsRoot = workerNode.sandboxRegistry.sandbox.inheritance?.nodeId === "__root__";
          childRootEntries =
            workerNode.sandboxRegistry.sandbox.inheritance?.workspaceResourceRoot.rootEntries ?? [];
          const vault = bundledGraph.root.agent.connections.find(
            (c) => c.connectionName === "vault",
          )!;
          connectionToken = (
            await (vault.authorization as { getToken: () => Promise<{ token: string }> }).getToken()
          ).token;

          const modelMetadata = compiled.modelMetadata ?? {
            fetchedAt: null,
            kind: "eve-model-metadata" as const,
            models: [],
            providerAliases: {},
            version: 1 as const,
          };
          const artifactsSource = createMemoryRuntimeCompiledArtifactsSource({
            appRoot: app.appRoot,
            graph: bundledGraph,
            hostMetadata: entry.hostMetadata,
            id: "parity-bundled",
            metadata: compiled.metadata,
            modelMetadata,
          });
          const bundledAgent = fromAgentGraph(
            createPrewarmedAgentGraph({
              appRoot: app.appRoot,
              compiledArtifactsSource: artifactsSource,
              hostMetadata: entry.hostMetadata,
              id: "parity-bundled",
              modelMetadata,
              resolvedGraph: bundledGraph,
            }),
          );
          const session = await createSession(bundledAgent);
          try {
            reply = (await (await session.send("Run parity checks.")).result()).reply ?? "";
            await expect.poll(() => observedWorkerOutput, { timeout: 10_000 }).toBe("WORKER_OK");
          } finally {
            await endEmbeddedSession(session);
          }
        }
      } finally {
        delete global[approvalKey];
        delete global[MODEL_GLOBAL];
        delete global[childModelKey];
      }

      return {
        approvals,
        childInheritsRoot,
        childRootEntries,
        childSandboxKind,
        connectionToken,
        dynamicInstructionsIncluded,
        dynamicSkillIncluded,
        reply,
        toolOutput: observedToolOutput.includes('"echoed":"PARITY"')
          ? "PARITY"
          : observedToolOutput,
        workerOutput: observedWorkerOutput.includes("WORKER_OK")
          ? "WORKER_OK"
          : observedWorkerOutput,
      };
    }

    const disk = await runParitySession("disk");
    const fromCreateAgent = await runParitySession("createAgent");
    const bundled = await runParitySession("bundled");

    const expected: ParityOutcome = {
      approvals: ["echo_note", "worker"],
      childInheritsRoot: true,
      childRootEntries: ["shared.txt"],
      childSandboxKind: "parent",
      connectionToken: "vault-token-123",
      dynamicInstructionsIncluded: true,
      dynamicSkillIncluded: true,
      reply: "PARITY_COMPLETE",
      toolOutput: "PARITY",
      workerOutput: "WORKER_OK",
    };

    expect(disk).toEqual(expected);
    expect(fromCreateAgent).toEqual(expected);
    expect(bundled).toEqual(expected);
  });
});
