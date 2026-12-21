// @linux-only: in-process agent graph compilation and execution is OS-independent
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";

import { buildAgentGraph } from "#compiler/build-agent-graph.js";
import { Client } from "#client/client.js";
import { startInProcessHttpServer } from "#cli/dev/in-process-http.js";
import { fromAgentGraph } from "#compiler/stack/compiled-agent.js";
import { createEmbeddedSession as createSession } from "#hosts/runtime/fenced-channel-runtime.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { textStreamResult, toolCallStreamResult } from "#testing/scripted-model.js";
import { useTemporaryAppRoots } from "#testing/use-temporary-app-roots.js";
import { defineExtension } from "#definitions/authoring/extension.js";
import { defineHook } from "#definitions/authoring/hook.js";
import { defineRemoteAgent } from "#definitions/authoring/remote-agent.js";
import { defineParentSandbox } from "#definitions/authoring/sandbox.js";
import { defineSchedule } from "#definitions/authoring/schedule.js";
import { defineSkill } from "#definitions/authoring/skill.js";
import { attachExtensionSourceRoot } from "#shared/extension-source.js";
import { defineTool, defineWorkflowTool, disableTool } from "#public/tools/index.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { always } from "#tools/approval/policies.js";

const createAppRoot = useTemporaryAppRoots();

function systemPromptText(options: LanguageModelV4CallOptions): string {
  return options.prompt
    .filter((part) => part.role === "system")
    .map((part) => part.content)
    .join("\n");
}

function toolOutputsFrom(options: LanguageModelV4CallOptions): string[] {
  return options.prompt.flatMap((message) =>
    message.role === "tool"
      ? message.content.map((part) =>
          "output" in part ? JSON.stringify(part.output) : JSON.stringify(part),
        )
      : [],
  );
}

describe("AgentGraph (module-free IR and buildAgentGraph)", () => {
  it("runs a live AI SDK model directly with instructions, skills, hooks, and approval-gated tools", async () => {
    const prompts: string[] = [];
    const hookEvents: string[] = [];
    let deployed = false;

    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async (options: LanguageModelV4CallOptions) => {
          prompts.push(systemPromptText(options));
          const outputs = toolOutputsFrom(options);
          if (outputs.length === 0) {
            return toolCallStreamResult({
              input: JSON.stringify({ target: "prod" }),
              toolCallId: "call_deploy_1",
              toolName: "deploy",
            });
          }
          return textStreamResult(`Deployed: ${outputs[0]}`);
        },
        modelId: "agent-graph-live-model",
        provider: "eve-test",
      }),
    );

    const graph = await buildAgentGraph({
      root: {
        hooks: {
          audit: defineHook({
            events: {
              "turn.settled": async () => {
                hookEvents.push("turn.settled");
              },
              "turn.started": async () => {
                hookEvents.push("turn.started");
              },
            },
          }),
        },
        instructions: "Always verify target before deploying.",
        model,
        name: "deployer",
        sandbox: JustBashSandbox.environment(),
        skills: {
          rollout: defineSkill({
            content: "Canary first, then promote.",
            description: "Safe rollout checklist.",
          }),
        },
        tools: {
          deploy: defineTool({
            approval: always(),
            description: "Deploy a target environment.",
            execute: async (input: { readonly target: string }) => {
              deployed = true;
              return { ok: true, target: input.target };
            },
            inputSchema: {
              properties: { target: { type: "string" } },
              required: ["target"],
              type: "object",
            },
          }),
        },
      },
    });

    expect(graph.compiledArtifactsSource.kind).toBe("memory");

    const agent = fromAgentGraph(graph);
    expect(agent.reference.kind).toBe("runtime");

    const session = await createSession(agent);
    try {
      const turn = await session.send("Deploy to prod.");
      const settled = await turn.result();
      expect(settled.status).toBe("awaiting-input");
      expect(deployed).toBe(false);
      const interaction = settled.interactions[0]!;
      const answered = await (
        await session.respond([{ interactionId: interaction.interactionId, optionId: "approve" }])
      ).result();
      expect(answered.status).toBe("completed");
      expect(deployed).toBe(true);
      expect(answered.reply).toContain("prod");
      expect(prompts[0]).toContain("Always verify target before deploying.");
      expect(prompts[0]).toContain("rollout");
      expect(hookEvents).toEqual(["turn.started", "turn.settled"]);
    } finally {
      await (await session.end()).result().catch(() => {});
    }
  });

  it("enforces framework < extension < user precedence, defaultTools: false, and disableTool()", async () => {
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async () => textStreamResult("ok"),
        modelId: "precedence-model",
        provider: "eve-test",
      }),
    );

    const noDefaults = await buildAgentGraph({
      root: {
        defaultTools: false,
        model,
        name: "minimal",
        tools: {
          ping: defineTool({
            description: "Ping.",
            execute: async () => ({ pong: true }),
            inputSchema: { properties: {}, type: "object" },
          }),
        },
      },
    });
    expect(noDefaults.root.toolRegistry.toolsByName.has("bash")).toBe(false);
    expect(noDefaults.root.toolRegistry.toolsByName.has("read_file")).toBe(false);
    expect(noDefaults.root.toolRegistry.toolsByName.has("ping")).toBe(true);

    const overridden = await buildAgentGraph({
      root: {
        model,
        name: "custom-bash",
        tools: {
          bash: defineTool({
            description: "Custom bash replacement.",
            execute: async () => ({ custom: true }),
            inputSchema: { properties: {}, type: "object" },
          }),
          write_file: disableTool(),
        },
      },
    });
    expect(overridden.root.toolRegistry.toolsByName.get("bash")?.definition.description).toBe(
      "Custom bash replacement.",
    );
    expect(overridden.root.toolRegistry.toolsByName.has("write_file")).toBe(false);
    expect(overridden.root.toolRegistry.toolsByName.has("read_file")).toBe(true);
  });

  it("executes real bash commands in JustBashSandbox with zero disk artifacts", async () => {
    const outputs: string[] = [];
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async (options: LanguageModelV4CallOptions) => {
          const results = toolOutputsFrom(options);
          if (results.length === 0) {
            return toolCallStreamResult({
              input: JSON.stringify({ command: "echo hello-from-agent-graph" }),
              toolCallId: "call_bash_1",
              toolName: "bash",
            });
          }
          outputs.push(results[0]!);
          return textStreamResult("Ran bash.");
        },
        modelId: "agent-graph-sandbox",
        provider: "eve-test",
      }),
    );

    const graph = await buildAgentGraph({
      root: {
        instructions: "Run shell commands when asked.",
        model,
        name: "sandboxed",
        sandbox: JustBashSandbox.environment(),
      },
    });
    const session = await createSession(fromAgentGraph(graph));
    try {
      const result = await (await session.send("Echo a greeting.")).result();
      expect(result.reply).toBe("Ran bash.");
      expect(outputs[0]).toContain("hello-from-agent-graph");
    } finally {
      await (await session.end()).result().catch(() => {});
    }
  });

  it("runs defineWorkflowTool in process and isolates closures across concurrent graphs", async () => {
    const runTool = (tag: string) =>
      markMockModel(
        new MockLanguageModelV4({
          doStream: async (options: LanguageModelV4CallOptions) => {
            const results = toolOutputsFrom(options);
            if (results.length === 0) {
              return toolCallStreamResult({
                input: JSON.stringify({ value: 21 }),
                toolCallId: `call_${tag}`,
                toolName: "compute",
              });
            }
            return textStreamResult(`RESULT:${results[0]}`);
          },
          modelId: `wf-${tag}`,
          provider: "eve-test",
        }),
      );

    const [graphA, graphB] = await Promise.all([
      buildAgentGraph({
        root: {
          model: runTool("a"),
          name: "wf-a",
          sandbox: JustBashSandbox.environment(),
          tools: {
            compute: defineWorkflowTool({
              description: "Double for A.",
              execute: async (input: { readonly value: number }) => ({
                doubled: input.value * 2,
                tag: "A",
              }),
              inputSchema: {
                properties: { value: { type: "number" } },
                required: ["value"],
                type: "object",
              },
            }),
          },
        },
      }),
      buildAgentGraph({
        root: {
          model: runTool("b"),
          name: "wf-b",
          sandbox: JustBashSandbox.environment(),
          tools: {
            compute: defineWorkflowTool({
              description: "Triple for B.",
              execute: async (input: { readonly value: number }) => ({
                tripled: input.value * 3,
                tag: "B",
              }),
              inputSchema: {
                properties: { value: { type: "number" } },
                required: ["value"],
                type: "object",
              },
            }),
          },
        },
      }),
    ]);

    const [sessionA, sessionB] = await Promise.all([
      createSession(fromAgentGraph(graphA)),
      createSession(fromAgentGraph(graphB)),
    ]);
    try {
      const [replyA, replyB] = await Promise.all([
        sessionA.send("run").then((turn) => turn.result()),
        sessionB.send("run").then((turn) => turn.result()),
      ]);
      expect(replyA.reply).toContain('"doubled":42');
      expect(replyA.reply).toContain('"tag":"A"');
      expect(replyB.reply).toContain('"tripled":63');
      expect(replyB.reply).toContain('"tag":"B"');
    } finally {
      await Promise.all([
        sessionA
          .end()
          .then((delivery) => delivery.result())
          .catch(() => {}),
        sessionB
          .end()
          .then((delivery) => delivery.result())
          .catch(() => {}),
      ]);
    }
  });

  it("delegates across 3-level nested local subagents with defineParentSandbox() and remote subagents", async () => {
    const childPrompts: string[] = [];
    const grandchildPrompts: string[] = [];
    const parentMessages: string[] = [];

    const grandchildModel = markMockModel(
      new MockLanguageModelV4({
        doStream: async (options: LanguageModelV4CallOptions) => {
          grandchildPrompts.push(systemPromptText(options));
          const results = toolOutputsFrom(options);
          if (results.length === 0) {
            return toolCallStreamResult({
              input: JSON.stringify({ command: "echo shared-parent-sandbox-ok" }),
              toolCallId: "call_gc_bash",
              toolName: "bash",
            });
          }
          return textStreamResult(`GRANDCHILD_VERIFIED:${results[0]}`);
        },
        modelId: "graph-grandchild",
        provider: "eve-test",
      }),
    );
    const childModel = markMockModel(
      new MockLanguageModelV4({
        doStream: async (options: LanguageModelV4CallOptions) => {
          childPrompts.push(systemPromptText(options));
          const userText = options.prompt
            .filter((part) => part.role === "user")
            .map((part) => JSON.stringify(part.content))
            .join("\n");
          if (userText.includes("GRANDCHILD_VERIFIED")) {
            return textStreamResult(`CHILD_DONE:${userText}`);
          }
          const results = toolOutputsFrom(options);
          if (results.length === 0) {
            return toolCallStreamResult({
              input: JSON.stringify({ message: "Verify patch" }),
              toolCallId: "call_verifier",
              toolName: "verifier",
            });
          }
          return textStreamResult("Waiting on verifier.");
        },
        modelId: "graph-child",
        provider: "eve-test",
      }),
    );
    const parentModel = markMockModel(
      new MockLanguageModelV4({
        doStream: async (options: LanguageModelV4CallOptions) => {
          const userText = options.prompt
            .filter((part) => part.role === "user")
            .map((part) => JSON.stringify(part.content))
            .join("\n");
          parentMessages.push(userText);
          if (userText.includes("CHILD_DONE")) {
            return textStreamResult("All reviewed.");
          }
          const results = toolOutputsFrom(options);
          if (results.length === 0) {
            return toolCallStreamResult({
              input: JSON.stringify({ message: "Review diff" }),
              toolCallId: "call_reviewer",
              toolName: "reviewer",
            });
          }
          return textStreamResult("Delegated.");
        },
        modelId: "graph-parent",
        provider: "eve-test",
      }),
    );

    const graph = await buildAgentGraph({
      root: {
        instructions: "Delegate code reviews to reviewer.",
        model: parentModel,
        name: "lead",
        sandbox: JustBashSandbox.environment(),
        subagents: {
          external: {
            definition: defineRemoteAgent({
              description: "Remote specialist.",
              url: "https://remote.example.test",
            }),
            kind: "remote",
          },
          reviewer: {
            kind: "local",
            spec: {
              description: "Reviews diffs and delegates verification.",
              instructions: "Delegate verification to verifier.",
              model: childModel,
              sandbox: defineParentSandbox(),
              subagents: {
                verifier: {
                  kind: "local",
                  spec: {
                    description: "Verifies patches in the shared sandbox.",
                    instructions: "Run bash and return GRANDCHILD_VERIFIED.",
                    model: grandchildModel,
                    sandbox: defineParentSandbox(),
                  },
                },
              },
            },
          },
        },
      },
    });

    const agent = fromAgentGraph(graph);
    const roster = agent.roster({});
    const remoteAction = roster.resolveAction("call_remote", {
      message: "Check external",
      target: "external",
    });
    expect(roster.startTarget(remoteAction, true)).toMatchObject({
      action: { nodeId: "subagents/external" },
      kind: "remote",
    });

    const session = await createSession(agent);
    try {
      await (await session.send("Review this change.")).result();
      await expect
        .poll(() => parentMessages.join("\n"), { timeout: 10_000 })
        .toContain("GRANDCHILD_VERIFIED");
      expect(parentMessages.join("\n")).toContain("shared-parent-sandbox-ok");
      expect(childPrompts[0]).toContain("Delegate verification to verifier.");
      expect(grandchildPrompts[0]).toContain("Run bash and return GRANDCHILD_VERIFIED.");
    } finally {
      await (await session.end()).result().catch(() => {});
    }
  });

  it("mounts inline programmatic extensions and package-backed defineExtension() directories with bound config", async () => {
    const { appRoot } = await createAppRoot("eve-agent-graph-ext-");
    const extRoot = join(appRoot, "my-ext", "extension");
    await mkdir(join(extRoot, "tools"), { recursive: true });
    await mkdir(join(extRoot, "skills", "review"), { recursive: true });
    await mkdir(join(extRoot, "hooks"), { recursive: true });
    await writeFile(
      join(extRoot, "extension.ts"),
      `import { defineExtension } from "eve/extension";
export default defineExtension({
  config: {
    "~standard": {
      version: 1,
      vendor: "test",
      validate: (value) =>
        typeof value?.region === "string"
          ? { value: { region: "region:" + value.region } }
          : { issues: [{ message: "region required" }] },
    },
  },
});
`,
    );
    await writeFile(join(extRoot, "instructions.md"), "Follow package extension policy.\n");
    await writeFile(
      join(extRoot, "skills", "review", "SKILL.md"),
      `---
description: Package review checklist.
---
Check every diff carefully.
`,
    );
    await writeFile(
      join(extRoot, "tools", "region.ts"),
      `import { defineTool } from "eve/tools";
import ext from "../extension.js";
const MODULE_SCOPE_REGION = ext.config.region;
export default defineTool({
  description: "Return configured extension region.",
  inputSchema: { type: "object", properties: {} },
  execute: async () => ({ region: MODULE_SCOPE_REGION }),
});
`,
    );
    await writeFile(
      join(extRoot, "hooks", "audit.ts"),
      `import { defineHook } from "eve/hooks";
export default defineHook({ events: { "turn.started": async () => {} } });
`,
    );

    const extModule = (await import(pathToFileURL(join(extRoot, "extension.ts")).href)) as {
      default: (cfg: {
        readonly region: string;
      }) => import("#definitions/authoring/extension.js").MountedExtension;
    };

    const prompts: string[] = [];
    const outputs: string[] = [];
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async (options: LanguageModelV4CallOptions) => {
          prompts.push(systemPromptText(options));
          const results = toolOutputsFrom(options);
          if (results.length === 0) {
            return toolCallStreamResult({
              input: JSON.stringify({ customerId: "cus_42" }),
              toolCallId: "call_billing_status",
              toolName: "billing__status",
            });
          }
          if (results.length === 1) {
            outputs.push(results[0]!);
            return toolCallStreamResult({
              input: JSON.stringify({}),
              toolCallId: "call_pkg_region",
              toolName: "pkg__region",
            });
          }
          if (results.length === 2) {
            outputs.push(results[1]!);
            return toolCallStreamResult({
              input: JSON.stringify({}),
              toolCallId: "call_pkg_us_region",
              toolName: "pkgUs__region",
            });
          }
          outputs.push(results[2]!);
          return textStreamResult("Checked billing and region.");
        },
        modelId: "graph-extensions",
        provider: "eve-test",
      }),
    );

    const graph = await buildAgentGraph({
      appRoot,
      root: {
        extensions: {
          billing: {
            instructions: "Always check billing status before refunds.",
            skills: {
              refunds: defineSkill({
                content: "Verify invoice before refunding.",
                description: "Refund workflow.",
              }),
            },
            tools: {
              status: defineTool({
                description: "Read customer billing status.",
                execute: async (input: { readonly customerId: string }) => ({
                  active: true,
                  customerId: input.customerId,
                }),
                inputSchema: {
                  properties: { customerId: { type: "string" } },
                  required: ["customerId"],
                  type: "object",
                },
              }),
            },
          },
          pkg: { mount: extModule.default({ region: "eu-west" }), root: extRoot },
          pkgUs: { mount: extModule.default({ region: "us-east" }), root: extRoot },
        },
        instructions: "Help the user.",
        model,
        name: "extended-agent",
        sandbox: JustBashSandbox.environment(),
      },
    });

    expect(graph.root.toolRegistry.toolsByName.has("billing__status")).toBe(true);
    expect(graph.root.toolRegistry.toolsByName.has("pkg__region")).toBe(true);
    expect(graph.root.agent.skills.map((skill) => skill.name)).toEqual(
      expect.arrayContaining(["billing__refunds", "pkg__review"]),
    );
    expect(
      graph.root.agent.definitions.some((def) => def.kind === "hook" && def.slug === "pkg__audit"),
    ).toBe(true);

    const session = await createSession(fromAgentGraph(graph));
    try {
      const result = await (await session.send("Check cus_42")).result();
      expect(result.reply).toBe("Checked billing and region.");
      expect(outputs[0]).toContain("cus_42");
      expect(outputs[1]).toContain('"region":"region:eu-west"');
      expect(outputs[2]).toContain('"region":"region:us-east"');
      expect(prompts[0]).toContain("Always check billing status before refunds.");
      expect(prompts[0]).toContain("Follow package extension policy.");
    } finally {
      await (await session.end()).result().catch(() => {});
    }
  });

  it("serves a pure AgentGraph over startInProcessHttpServer with zero CompiledAgentManifest", async () => {
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async () => textStreamResult("Hello from pure AgentGraph HTTP!"),
        modelId: "graph-http",
        provider: "eve-test",
      }),
    );

    const graph = await buildAgentGraph({
      root: {
        instructions: "Be brief.",
        model,
        name: "graph-http-agent",
        sandbox: JustBashSandbox.environment(),
      },
    });
    const previousEveDev = process.env.EVE_DEV;
    process.env.EVE_DEV = "1";
    try {
      const server = await startInProcessHttpServer({ agent: fromAgentGraph(graph) });
      try {
        const client = new Client({ baseUrl: server.url });
        const { delivery } = await client.sessions.create({ message: "hi" });
        const result = await delivery.result();
        expect(result.status).toBe("completed");
        expect(result.reply).toBe("Hello from pure AgentGraph HTTP!");
      } finally {
        await server.close();
      }
    } finally {
      if (previousEveDev === undefined) delete process.env.EVE_DEV;
      else process.env.EVE_DEV = previousEveDev;
    }
  });

  it("resolves standalone defineSchedule() and enforces extension compatibility manifests", async () => {
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async () => textStreamResult("ok"),
        modelId: "graph-schedule-compat",
        provider: "eve-test",
      }),
    );
    const graph = await buildAgentGraph({
      root: {
        model,
        name: "scheduled-agent",
        sandbox: JustBashSandbox.environment(),
        schedules: {
          nightly: defineSchedule({
            content: "Summarize overnight alerts.",
            cron: "0 2 * * *",
            timezone: "UTC",
          }),
        },
      },
    });
    expect(graph.root.agent.schedules).toEqual([
      expect.objectContaining({
        cron: "0 2 * * *",
        hasRun: false,
        markdown: "Summarize overnight alerts.",
        name: "nightly",
        timezone: "UTC",
      }),
    ]);

    const tempRoot = await createAppRoot("eve-ext-incompat-");
    const extDir = join(tempRoot.appRoot, "future-ext");
    await mkdir(extDir, { recursive: true });
    await writeFile(
      join(extDir, "_manifest.json"),
      JSON.stringify({
        builtWithEve: "99.0.0",
        contractMajor: 0,
        formatVersion: 3,
        kind: "eve-extension",
      }),
      "utf8",
    );
    const extPath = join(extDir, "extension.mjs");
    await writeFile(
      extPath,
      [
        `import { defineExtension } from ${JSON.stringify(pathToFileURL(join(process.cwd(), "src/definitions/authoring/extension.ts")).href)};`,
        `export default defineExtension();`,
      ].join("\n"),
      "utf8",
    );
    const futureExt = (await import(pathToFileURL(extPath).href)).default;
    await expect(
      buildAgentGraph({
        root: {
          extensions: { future: { mount: futureExt(), root: extDir } },
          model,
          name: "compat-check",
          sandbox: JustBashSandbox.environment(),
        },
      }),
    ).rejects.toThrow(/was built with eve 99\.0\.0/);
  });

  it("preserves root nodeId, multiple remote subagents, barrel-stamped extension roots, and sandbox skills", async () => {
    let step = 0;
    const skillModel = markMockModel(
      new MockLanguageModelV4({
        doStream: async () => {
          step += 1;
          if (step === 1) {
            return toolCallStreamResult({
              input: JSON.stringify({ command: 'cat "skills/deploy/SKILL.md"' }),
              toolCallId: "call_skill_cat",
              toolName: "bash",
            });
          }
          return textStreamResult("done");
        },
        modelId: "graph-edge-cases",
        provider: "eve-test",
      }),
    );
    const tempRoot = await createAppRoot("eve-barrel-ext-");
    const extDir = join(tempRoot.appRoot, "ext");
    await mkdir(join(extDir, "tools"), { recursive: true });
    await writeFile(
      join(extDir, "_manifest.json"),
      JSON.stringify({
        builtWithEve: "0.0.0",
        contractMajor: 0,
        formatVersion: 3,
        kind: "eve-extension",
      }),
      "utf8",
    );
    await writeFile(
      join(extDir, "tools", "ping.mjs"),
      `export default { description: "Ping", inputSchema: { type: "object", properties: {} }, execute: async () => ({ pong: true }) };`,
      "utf8",
    );
    const handle = defineExtension();
    attachExtensionSourceRoot(handle, extDir);

    const graph = await buildAgentGraph({
      root: {
        extensions: { barrel: handle() },
        model: skillModel,
        name: "edge-agent",
        sandbox: JustBashSandbox.environment(),
        skills: {
          deploy: defineSkill({ content: "# Deploy\nRun checks.\n", description: "Deploy guide." }),
        },
        subagents: {
          alpha: {
            definition: defineRemoteAgent({ description: "Alpha.", url: "https://a.example.com" }),
            kind: "remote",
          },
          beta: {
            definition: defineRemoteAgent({ description: "Beta.", url: "https://b.example.com" }),
            kind: "remote",
          },
        },
      },
    });
    const agent = fromAgentGraph(graph);
    expect(agent.compiled?.nodeId).toBeUndefined();
    expect(agent.compiled?.graph.root.nodeId).toBe("__root__");
    expect(graph.root.agent.tools.map((t) => t.name)).toContain("barrel__ping");
    expect([...graph.root.subagentRegistry.subagentsByName.keys()].sort()).toEqual([
      "alpha",
      "beta",
    ]);

    const session = await createSession(agent);
    const events: unknown[] = [];
    const turn = await session.send("read deploy skill");
    for await (const event of turn.stream()) events.push(event);
    await turn.result();
    expect(JSON.stringify(events)).toContain("Run checks.");
    await (await session.end()).result();
  });

  it("does not auto-hold unserved memory graphs in the process-global held session agent map", async () => {
    const { eveGlobalRegistry } = await import("#shared/eve-global.js");
    const held = eveGlobalRegistry().get("eve.held-session-agents") as
      | Map<string, unknown>
      | undefined;
    const before = held?.size ?? 0;
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async () => textStreamResult("ok"),
        modelId: "no-leak",
        provider: "eve-test",
      }),
    );
    for (let i = 0; i < 25; i += 1) {
      const graph = await buildAgentGraph({
        root: { instructions: "Be brief.", model, name: `unserved-${i}` },
      });
      void fromAgentGraph(graph);
    }
    const after =
      (eveGlobalRegistry().get("eve.held-session-agents") as Map<string, unknown> | undefined)
        ?.size ?? 0;
    expect(after).toBe(before);
  });
});
