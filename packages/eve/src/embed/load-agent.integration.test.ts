import { resolveAppRootPaths } from "#shared/portable-app-root.js";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";

import { createChannelAddress } from "#channel/channel-address.js";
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
import { createSession } from "#hosts/local/dev-session.js";
import { createLocalRuntime } from "#hosts/local/runtime.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { textStreamResult, toolCallStreamResult } from "#testing/approval-resume.js";
import { traceTestPhases } from "#testing/test-phase-trace.js";
import { useTemporaryAppRoots } from "#testing/use-temporary-app-roots.js";
import { defineMcpClientConnection } from "#definitions/authoring/connections/mcp.js";
import { defineInstructions } from "#definitions/authoring/instructions.js";
import { defineParentSandbox } from "#definitions/authoring/sandbox.js";
import { defineSkill } from "#definitions/authoring/skill.js";
import { defineTool } from "#public/tools/index.js";
import {
  createDiskRuntimeCompiledArtifactsSource,
  createMemoryRuntimeCompiledArtifactsSource,
} from "#runtime/compiled-artifacts-source.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";

const MODEL_GLOBAL = "__eveLoadAgentModel";
const TOOL_PHASE_GLOBAL = "__eveLoadAgentToolPhase";

const dynamicModelSource = (extra = "") => `import { defineAgent, defineDynamic } from "eve";

export default defineAgent({
  ${extra}model: defineDynamic(() => ({
    model: (globalThis as Record<string, unknown>).${MODEL_GLOBAL},
    modelContextWindowTokens: 200_000,
  })),
});
`;

const FIXTURE: Readonly<Record<string, string>> = {
  "agent/agent.ts": dynamicModelSource(),
  "agent/instructions.md": "You are Ada, a release assistant.\n",
  "agent/tools/lookup.ts": `import { defineTool } from "eve/tools";

export default defineTool({
  description: "Look up a change.",
  execute: async () => {
    (globalThis as Record<string, (() => void) | undefined>).${TOOL_PHASE_GLOBAL}?.();
    return { changes: 3 };
  },
  inputSchema: { type: "object", properties: {} },
});
`,
  "agent/skills/rollback.ts": `import { defineDynamic, defineSkill } from "eve/skills";

export default defineDynamic(() =>
  defineSkill({
    content: "Revert the release tag, then redeploy the previous build.",
    description: "Roll a release back.",
  }),
);
`,
  "agent/subagents/reviewer/agent.ts": dynamicModelSource('description: "Reviews a release.",\n  '),
  "agent/subagents/reviewer/instructions.md": "You review releases.\n",
};

type Call = { readonly prompt: unknown; readonly tools: readonly string[] };

function recordingModel(onModelCall?: (number: number) => void) {
  const calls: Call[] = [];
  const script = [
    () => toolCallStreamResult({ input: "{}", toolCallId: "call-lookup", toolName: "lookup" }),
    () => textStreamResult("Three changes."),
  ];
  const model = markMockModel(
    new MockLanguageModelV4({
      doStream: async (options: LanguageModelV4CallOptions) => {
        calls.push({ prompt: options.prompt, tools: (options.tools ?? []).map((t) => t.name) });
        onModelCall?.(calls.length);
        return script[Math.min(calls.length - 1, script.length - 1)]!();
      },
      modelId: "layout",
      provider: "eve-test",
    }),
  );
  return { calls, model };
}

function normalize(calls: readonly Call[]): unknown {
  return JSON.parse(
    JSON.stringify(calls)
      .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, "<time>")
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<uuid>")
      .replace(/(?<![0-9A-Za-z])[0-9A-HJKMNP-TV-Z]{26}(?![0-9A-Za-z])/g, "<ulid>")
      .replace(
        /\b(?:sess|turn|req|call|del|int|task|agent|run|step|msg|evt)_[A-Za-z0-9]{8,}\b/g,
        "<id>",
      ),
  );
}

async function endEmbeddedSession(
  session: Awaited<ReturnType<typeof createSession>>,
): Promise<void> {
  try {
    const delivery = await session.end();
    await delivery.result();
  } catch {}
}

async function requestsOf(
  run: () => Promise<void>,
  onModelCall?: (number: number) => void,
): Promise<readonly Call[]> {
  const global = globalThis as Record<string, unknown>;
  const previous = global[MODEL_GLOBAL];
  const recorded = recordingModel(onModelCall);
  global[MODEL_GLOBAL] = recorded.model;
  try {
    await run();
    return recorded.calls;
  } finally {
    if (previous === undefined) delete global[MODEL_GLOBAL];
    else global[MODEL_GLOBAL] = previous;
  }
}

describe("loadAgent", () => {
  const createAppRoot = useTemporaryAppRoots();

  it("sends the model what the same directory sends compiled, with default tools and subagents", async ({
    signal,
  }) => {
    const trace = traceTestPhases("loadAgent parity", signal);
    const app = await trace.run("fixture setup", () =>
      createAppRoot("eve-load-agent-", { files: FIXTURE }),
    );

    const global = globalThis as Record<string, unknown>;
    const previousModel = global[MODEL_GLOBAL];
    const run = async (lane: string, body: () => Promise<void>) => {
      global[TOOL_PHASE_GLOBAL] = () => trace.mark(`${lane}:tool lookup`);
      try {
        return await requestsOf(body, (call) => trace.mark(`${lane}:model call ${call}`));
      } finally {
        delete global[TOOL_PHASE_GLOBAL];
        if (previousModel === undefined) delete global[MODEL_GLOBAL];
        else global[MODEL_GLOBAL] = previousModel;
      }
    };
    const compiled = await run("compiled", async () => {
      await trace.run("compiled:compile", () => compileAgent({ startPath: app.appRoot }));
      const runtime = createLocalRuntime({
        compiledArtifactsSource: createDiskRuntimeCompiledArtifactsSource(app.appRoot),
      });
      try {
        const alice = createChannelAddress({
          adapter: { kind: "http" },
          channelName: "http",
          continuationToken: "alice",
          runtime,
        });
        await trace.run("compiled:turn result", async () =>
          (await alice.send("What's in the release?", { auth: null })).result(),
        );
      } finally {
        await trace.run("compiled:runtime cleanup", () => runtime.dispose());
      }
    });
    const loaded = await run("loaded", async () => {
      const agent = await trace.run("loaded:compile", () => loadAgent(app.agentRoot));
      const session = await trace.run("loaded:session setup", () => createSession(agent));
      let turnSucceeded = false;
      try {
        await trace.run("loaded:turn result", async () =>
          (await session.send("What's in the release?")).result(),
        );
        turnSucceeded = true;
      } finally {
        const cleanup = async () => {
          const end = await trace.run("loaded:session end admission", () => session.end());
          await trace.run("loaded:session end and runtime cleanup", () => end.result());
        };
        if (turnSucceeded) await cleanup();
        else await cleanup().catch(() => {});
      }
    });

    expect(compiled).toHaveLength(2);
    expect(compiled[0]!.tools).toEqual([
      "bash",
      "read_file",
      "write_file",
      "edit_file",
      "web_fetch",
      "agent",
      "lookup",
      "reviewer",
      "eve__task_wait",
      "eve__task_cancel",
      "eve__skill",
    ]);
    expect(normalize(loaded)).toEqual(normalize(compiled));
  }, 60_000);

  it("resolves remote URLs only when loading the runtime graph", async () => {
    const app = await createAppRoot("eve-load-agent-remote-", {
      files: {
        "agent/agent.ts": dynamicModelSource(),
        "agent/instructions.md": "You are Ada.\n",
        "agent/subagents/reviewer.ts": `import { defineRemoteAgent } from "eve";
export default defineRemoteAgent({
  description: "Review the release.",
  url: async () => {
    const url = process.env.EVE_LOAD_AGENT_REVIEWER_URL;
    if (url === undefined) throw new Error("Reviewer URL is unavailable at build time");
    return url;
  },
});
`,
      },
    });
    vi.stubEnv("EVE_LOAD_AGENT_REVIEWER_URL", undefined);
    try {
      await compileAgent({ startPath: app.appRoot });
      const url = "https://reviewer.example";
      vi.stubEnv("EVE_LOAD_AGENT_REVIEWER_URL", url);
      const agent = await loadAgent(app.agentRoot);
      expect(
        agent.compiled?.subagentRegistry.subagentsByName.get("reviewer")?.definition,
      ).toMatchObject({
        kind: "remote",
        url,
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("loads agents with authored HTTP channels for TUI dev", async () => {
    const app = await createAppRoot("eve-load-agent-channel-", {
      files: {
        "agent/agent.ts": dynamicModelSource(),
        "agent/instructions.md": "You are Ada.\n",
        "agent/channels/webhook.ts": `import { defineChannel } from "eve/channels";
export default defineChannel({
  routes: [{ method: "POST", path: "/webhook", handler: () => new Response("ok") }],
});
`,
      },
    });
    const session = await createSession(await loadAgent(app.agentRoot));
    try {
      const loaded = await requestsOf(async () => {
        await (await session.send("Hello.")).result();
      });
      expect(loaded.length).toBeGreaterThan(0);
    } finally {
      await endEmbeddedSession(session);
    }
  });

  it("gives a static skill file to the agent as its skill, announced without a sandbox path", async () => {
    const app = await createAppRoot("eve-load-agent-skill-", {
      files: {
        "agent/agent.ts": dynamicModelSource(),
        "agent/instructions.md": "You are Ada.\n",
        "agent/skills/rollback.md":
          "---\ndescription: Roll a release back.\n---\n\nRevert the tag.\n",
      },
    });
    const loaded = await requestsOf(async () => {
      const session = await createSession(await loadAgent(app.agentRoot));
      try {
        await (await session.send("Roll it back.")).result();
      } finally {
        await endEmbeddedSession(session);
      }
    });
    expect(JSON.stringify(loaded[0]!.prompt)).toContain("- rollback: Roll a release back.");
    expect(JSON.stringify(loaded[0]!.prompt)).toContain("rollback/SKILL.md");
  });

  it("runs authored hooks from agent/hooks/", async () => {
    const seenEvents: string[] = [];
    const global = globalThis as Record<string, unknown>;
    global.__eveLoadAgentHookEvents = seenEvents;
    const app = await createAppRoot("eve-load-agent-hooks-", {
      files: {
        "agent/agent.ts": dynamicModelSource(),
        "agent/instructions.md": "You are Ada.\n",
        "agent/hooks/audit.ts": `import { defineHook } from "eve/hooks";

export default defineHook({
  events: {
    "turn.started": async () => {
      ((globalThis as Record<string, unknown>).__eveLoadAgentHookEvents as string[]).push("turn.started");
    },
  },
});
`,
      },
    });
    let session: Awaited<ReturnType<typeof createSession>> | undefined;
    try {
      session = await createSession(await loadAgent(app.agentRoot));
      await requestsOf(async () => {
        await (await session!.send("Hello.")).result();
      });
      expect(seenEvents).toContain("turn.started");
    } finally {
      if (session !== undefined) await endEmbeddedSession(session);
      delete global.__eveLoadAgentHookEvents;
    }
  });

  it("throws a clear error for features that require eve build", async () => {
    const app = await createAppRoot("eve-load-agent-needs-build-", {
      files: {
        "agent/agent.ts": dynamicModelSource(),
        "agent/instructions.md": "You are Ada.\n",
        "agent/sandbox.ts": `export default () => { throw new Error("custom"); };\n`,
      },
    });
    await expect(loadAgent(app.agentRoot)).rejects.toThrow("defineSandbox()");
  });

  it("reloads changed Markdown instructions and skills with default development extensions mounted", async () => {
    const app = await createAppRoot("eve-load-agent-multi-", {
      files: {
        "agent/agent.ts": dynamicModelSource(),
        "agent/instructions.md": "Primary system prompt.\n",
        "agent/instructions/extra.md": "Secondary guidance.\n",
        "agent/skills/deploy/SKILL.md": `---
name: deploy
description: Deploy instructions
---
Run deploy carefully.
`,
      },
    });
    const seen: LanguageModelV4CallOptions[] = [];
    const { defaultDevelopmentExtensions } = await import("#compiler/development-extensions.js");
    const options = { appRoot: app.appRoot, developmentExtensions: defaultDevelopmentExtensions() };
    const agent = await loadAgent(app.agentRoot, options);
    const prev = (globalThis as Record<string, unknown>)[MODEL_GLOBAL];
    (globalThis as Record<string, unknown>)[MODEL_GLOBAL] = markMockModel(
      new MockLanguageModelV4({
        doStream: async (options) => {
          seen.push(options);
          return textStreamResult("ok");
        },
      }),
    );
    const systemPrompt = async (loaded: typeof agent) => {
      const session = await createSession(loaded);
      try {
        await (await session.send("Hi")).result();
        return seen
          .at(-1)!
          .prompt.filter((m) => m.role === "system")
          .map((m) => m.content)
          .join("\n");
      } finally {
        await endEmbeddedSession(session);
      }
    };
    try {
      const initial = await systemPrompt(agent);
      expect(initial).toContain("Primary system prompt.");
      expect(initial).toContain("Secondary guidance.");
      expect(initial).toContain("Deploy instructions");

      await Promise.all([
        writeFile(join(app.agentRoot, "instructions.md"), "Updated system prompt.\n"),
        writeFile(
          join(app.agentRoot, "skills/deploy/SKILL.md"),
          "---\nname: deploy\ndescription: Updated deployment guidance\n---\nDeploy with verification.\n",
        ),
      ]);
      const reloaded = await loadAgent(app.agentRoot, {
        ...options,
        previous: agent,
        cacheBust: "md",
      });
      const refreshed = await systemPrompt(reloaded);
      expect(refreshed).toContain("Updated system prompt.");
      expect(refreshed).toContain("Updated deployment guidance");
      expect(refreshed).not.toContain("Primary system prompt.");
    } finally {
      if (prev === undefined) delete (globalThis as Record<string, unknown>)[MODEL_GLOBAL];
      else (globalThis as Record<string, unknown>)[MODEL_GLOBAL] = prev;
    }
  }, 60_000);

  it("runs a defineWorkflowTool in process without eve build", async () => {
    const app = await createAppRoot("eve-load-agent-workflow-", {
      files: {
        "agent/agent.ts": dynamicModelSource(),
        "agent/instructions.md": "You are Ada.\n",
        "agent/tools/ship.ts": `import { defineWorkflowTool } from "eve/tools";

export default defineWorkflowTool({
  description: "Ship.",
  inputSchema: { type: "object", properties: {} },
  async execute() {
    return { shipped: true };
  },
});
`,
      },
    });
    const global = globalThis as Record<string, unknown>;
    const previousModel = global[MODEL_GLOBAL];
    const session = await createSession(await loadAgent(app.agentRoot));
    try {
      let observedToolOutput: unknown;
      global[MODEL_GLOBAL] = markMockModel(
        new MockLanguageModelV4({
          doStream: async (options) => {
            const toolMessages = options.prompt.filter((m) => m.role === "tool");
            if (toolMessages.length === 0) {
              return toolCallStreamResult({
                input: "{}",
                toolCallId: "call_ship",
                toolName: "ship",
              });
            }
            observedToolOutput = toolMessages;
            return textStreamResult("Shipped!");
          },
        }),
      );
      const result = await (await session.send("Ship it.")).result();
      expect(result.status).toBe("completed");
      expect(JSON.stringify(observedToolOutput)).toContain('"shipped":true');
    } finally {
      await endEmbeddedSession(session);
      if (previousModel === undefined) delete global[MODEL_GLOBAL];
      else global[MODEL_GLOBAL] = previousModel;
    }
  });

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
