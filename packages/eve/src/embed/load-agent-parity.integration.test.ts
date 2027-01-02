import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";

import { buildStaticManifest } from "#compiler/build-manifest.js";
import { defineMcpClientConnection } from "#definitions/authoring/connections/mcp.js";
import { defineInstructions } from "#definitions/authoring/instructions.js";
import { defineParentSandbox } from "#definitions/authoring/sandbox.js";
import { defineSkill } from "#definitions/authoring/skill.js";
import { defineDynamic } from "#dynamic/definition.js";
import {
  createDiskRuntimeCompiledArtifactsSource,
  loadStaticAgentEntry,
} from "#execution/session/runtime-artifacts-source.js";
import { loadAgent } from "#hosts/runtime/load-agent.js";
import { createAgent } from "#hosts/runtime/server-runtime.js";
import type { EveRuntime } from "#hosts/runtime/types.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { defineTool } from "#public/tools/index.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { textStreamResult, toolCallStreamResult } from "#testing/scripted-model.js";
import { useTemporaryAppRoots } from "#testing/use-temporary-app-roots.js";

const MODEL_GLOBAL = "__eveLoadAgentParityModel";

async function endEmbeddedSession(agent: EveRuntime, sessionId: string): Promise<void> {
  try {
    const delivery = await agent.session(sessionId).end();
    await delivery.result();
  } catch {}
  await agent.close();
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
        "agent/subagents/worker/sandbox/sandbox.ts": `import { defineParentSandbox } from "eve/sandbox";

export default defineParentSandbox();
`,
      },
    });

    interface ParityOutcome {
      readonly approvals: readonly string[];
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
            parentStep += 1;
            const systemText = options.prompt
              .filter((part) => part.role === "system")
              .map((part) => part.content)
              .join("\n");
            const allText = JSON.stringify(options.prompt);
            if (systemText.includes("Dynamic runtime policy: verify checksums.")) {
              dynamicInstructionsIncluded = true;
            }
            if (allText.includes("Dynamic playbook.")) {
              dynamicSkillIncluded = true;
            }
            if (allText.includes("WORKER_OK")) {
              observedWorkerOutput = "WORKER_OK";
            }
            const toolMessages = options.prompt.filter((part) => part.role === "tool");
            if (parentStep === 1) {
              return toolCallStreamResult({
                input: JSON.stringify({ note: "parity" }),
                toolCallId: "call_echo",
                toolName: "echo_note",
              });
            }
            if (parentStep === 2) {
              observedToolOutput = JSON.stringify(toolMessages[0]);
              return toolCallStreamResult({
                input: JSON.stringify({ prompt: "Verify shared workspace." }),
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

      let reply = "";

      try {
        if (mode === "disk") {
          const agent = createAgent(await loadAgent(app.agentRoot));
          const sessionId = "parity-disk";
          try {
            reply =
              (await (await agent.session(sessionId).send("Run parity checks.")).result()).reply ??
              "";
            await expect.poll(() => observedWorkerOutput, { timeout: 10_000 }).toBe("WORKER_OK");
          } finally {
            await endEmbeddedSession(agent, sessionId);
          }
        } else if (mode === "createAgent") {
          const specInput = {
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
          const agent = createAgent(specInput);
          const sessionId = "parity-create-agent";
          try {
            reply =
              (await (await agent.session(sessionId).send("Run parity checks.")).result()).reply ??
              "";
            await expect.poll(() => observedWorkerOutput, { timeout: 10_000 }).toBe("WORKER_OK");
          } finally {
            await endEmbeddedSession(agent, sessionId);
          }
        } else {
          await buildStaticManifest({ startPath: app.appRoot });
          const entry = await loadStaticAgentEntry({
            compiledArtifactsSource: createDiskRuntimeCompiledArtifactsSource(app.appRoot),
          });
          const agent = createAgent(entry.agentConfig!);
          const sessionId = "parity-bundled";
          try {
            reply =
              (await (await agent.session(sessionId).send("Run parity checks.")).result()).reply ??
              "";
            await expect.poll(() => observedWorkerOutput, { timeout: 10_000 }).toBe("WORKER_OK");
          } finally {
            await endEmbeddedSession(agent, sessionId);
          }
        }
      } finally {
        delete global[approvalKey];
        delete global[MODEL_GLOBAL];
        delete global[childModelKey];
      }

      return {
        approvals,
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
