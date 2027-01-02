import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";

import { buildStaticManifest } from "#compiler/build-manifest.js";
import { loadAgent } from "#embed/load-agent.js";
import {
  createDiskRuntimeCompiledArtifactsSource,
  loadStaticAgentEntry,
} from "#execution/session/runtime-artifacts-source.js";
import { createAgent } from "#hosts/runtime/server-runtime.js";
import type { EveRuntime } from "#hosts/runtime/types.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { textStreamResult, toolCallStreamResult } from "#testing/scripted-model.js";
import { traceTestPhases } from "#testing/test-phase-trace.js";
import { useTemporaryAppRoots } from "#testing/use-temporary-app-roots.js";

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

async function endEmbeddedSession(agent: EveRuntime, sessionId: string): Promise<void> {
  try {
    const delivery = await agent.session(sessionId).end();
    await delivery.result();
  } catch {}
  await agent.close();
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
    const run = async (lane: string, body: () => Promise<void>) => {
      global[TOOL_PHASE_GLOBAL] = () => trace.mark(`${lane}:tool lookup`);
      try {
        return await requestsOf(body, (call) => trace.mark(`${lane}:model call ${call}`));
      } finally {
        delete global[TOOL_PHASE_GLOBAL];
      }
    };
    const compiled = await run("compiled", async () => {
      await trace.run("compiled:compile", () => buildStaticManifest({ startPath: app.appRoot }));
      const entry = await loadStaticAgentEntry({
        compiledArtifactsSource: createDiskRuntimeCompiledArtifactsSource(app.appRoot),
      });
      const agent = createAgent(entry.agentConfig!);
      try {
        await trace.run("compiled:turn result", async () =>
          (await agent.session("alice").send("What's in the release?", { auth: null })).result(),
        );
      } finally {
        await trace.run("compiled:runtime cleanup", () => agent.close());
      }
    });
    const loaded = await run("loaded", async () => {
      const loadedAgent = await trace.run("loaded:compile", () => loadAgent(app.agentRoot));
      const agent = createAgent(loadedAgent.config!);
      const session = agent.session("loaded-session");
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
          await agent.close();
        };
        if (turnSucceeded) await cleanup();
        else await cleanup().catch(() => {});
      }
    });

    expect(compiled).toHaveLength(2);
    expect(compiled[0]!.tools).toEqual([
      "reviewer",
      "eve__task_wait",
      "eve__task_cancel",
      "bash",
      "read_file",
      "write_file",
      "edit_file",
      "web_fetch",
      "agent",
      "lookup",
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
      await buildStaticManifest({ startPath: app.appRoot });
      const url = "https://reviewer.example";
      vi.stubEnv("EVE_LOAD_AGENT_REVIEWER_URL", url);
      const agent = await loadAgent(app.agentRoot);
      const reviewerEntry = agent.config?.subagents?.reviewer;
      expect(reviewerEntry).toBeDefined();
      const rawUrl = (reviewerEntry as { readonly url?: string | (() => Promise<string> | string) })
        .url;
      const resolvedUrl = typeof rawUrl === "function" ? await rawUrl() : rawUrl;
      expect(resolvedUrl).toBe(url);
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
    const agent = createAgent((await loadAgent(app.agentRoot)).config!);
    const sessionId = "load-agent-channel";
    try {
      const loaded = await requestsOf(async () => {
        await (await agent.session(sessionId).send("Hello.")).result();
      });
      expect(loaded.length).toBeGreaterThan(0);
    } finally {
      await endEmbeddedSession(agent, sessionId);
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
      const agent = createAgent((await loadAgent(app.agentRoot)).config!);
      const sessionId = "load-agent-skill";
      try {
        await (await agent.session(sessionId).send("Roll it back.")).result();
      } finally {
        await endEmbeddedSession(agent, sessionId);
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
    let agent: EveRuntime | undefined;
    const sessionId = "load-agent-hooks";
    try {
      agent = createAgent((await loadAgent(app.agentRoot)).config!);
      await requestsOf(async () => {
        await (await agent!.session(sessionId).send("Hello.")).result();
      });
      expect(seenEvents).toContain("turn.started");
    } finally {
      if (agent !== undefined) await endEmbeddedSession(agent, sessionId);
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
      const runtime = createAgent(loaded.config!);
      const sessionId = "load-agent-md";
      try {
        await (await runtime.session(sessionId).send("Hi")).result();
        return seen
          .at(-1)!
          .prompt.filter((m) => m.role === "system")
          .map((m) => m.content)
          .join("\n");
      } finally {
        await endEmbeddedSession(runtime, sessionId);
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
    const agent = createAgent((await loadAgent(app.agentRoot)).config!);
    const sessionId = "load-agent-workflow";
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
      const result = await (await agent.session(sessionId).send("Ship it.")).result();
      expect(result.status).toBe("completed");
      expect(JSON.stringify(observedToolOutput)).toContain('"shipped":true');
    } finally {
      await endEmbeddedSession(agent, sessionId);
      if (previousModel === undefined) delete global[MODEL_GLOBAL];
      else global[MODEL_GLOBAL] = previousModel;
    }
  });
});
