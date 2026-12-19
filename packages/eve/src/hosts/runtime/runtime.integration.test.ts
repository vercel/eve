import { DEFAULT_ASK_QUESTION } from "#tools/core-default-tools.js";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MockLanguageModelV3 } from "ai/test";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";

import { contextStorage } from "#context/container.js";
import { installedInProcessRuntime } from "#execution/hosts.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { defineInlineAgent as defineAgent } from "#hosts/runtime/blueprint.js";
import { memory } from "#hosts/runtime/fenced-strategy.js";
import { loadAgent, postgres, sqlite } from "#hosts/runtime/node-strategies.js";
import { createRuntime } from "#hosts/runtime/server-runtime.js";
import { vercel } from "#hosts/runtime/world-strategy.js";
import { registerStreamContractChecker } from "#protocol/session-events/checker.js";
import { SessionAgentKey } from "#runtime/sessions/session-agent-key.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";

const dirs: string[] = [];
const mktemp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

const pglite = await PGlite.create();

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true });
});

afterAll(async () => {
  await pglite.close();
});

describe("eve/experimental/runtime Node & serverless strategies", () => {
  it("persists across runtime restarts on sqlite(path) with approval and built-in ask_question", async () => {
    const dbPath = join(mktemp("eve-rt-sqlite-"), "sessions.db");
    let step = 0;
    const makeAgent = () =>
      defineAgent({
        instructions: "Confirm before deploying.",
        model: createScriptedModel(() => {
          step += 1;
          if (step === 1) {
            return {
              toolCall: { id: "dep-1", input: { target: "prod" }, name: "deploy" },
            };
          }
          return "Deployed prod cleanly.";
        }).model,
        modelContextWindowTokens: 128_000,
        tools: {
          deploy: defineTool({
            approval: () => "user-approval",
            description: "Deploy target.",
            execute: async ({ target }) => ({ deployed: target }),
            inputSchema: z.object({ target: z.string() }),
          }),
        },
      });

    const rt1 = createRuntime({ agent: makeAgent(), sessions: sqlite(dbPath) });
    const r1 = await (await rt1.session("s-sql").send("Deploy prod")).result();
    expect(r1.status).toBe("awaiting-input");
    const approvalId = r1.interactions[0]!.interactionId;
    await rt1.close();

    const rt2 = createRuntime({ agent: makeAgent(), sessions: sqlite(dbPath) });
    const snap = await rt2.session("s-sql").snapshot();
    expect(snap.pending).toHaveLength(1);
    const r2 = await (
      await rt2.session("s-sql").respond([{ interactionId: approvalId, optionId: "approve" }])
    ).result();
    expect(r2.status).toBe("completed");
    expect(r2.reply).toBe("Deployed prod cleanly.");
    await rt2.close();
  });

  it("persists encrypted sessions on postgres(pglite)", async () => {
    const key = new Uint8Array(32).fill(5);
    const secretPrompt = "SUPER-SECRET-ORDER-999";
    const rt = createRuntime({
      agent: defineAgent({
        instructions: "Echo.",
        model: createScriptedModel(["Handled secretly."]).model,
        modelContextWindowTokens: 128_000,
      }),
      sessions: postgres(pglite, {
        encryption: { key },
        table: "eve_rt_pg_test",
      }),
    });

    const res = await (await rt.session("s-pg").send(secretPrompt)).result();
    expect(res.reply).toBe("Handled secretly.");
    const raw = await pglite.query<{ value: string }>('SELECT value FROM "eve_rt_pg_test"');
    expect(raw.rows.length).toBeGreaterThan(0);
    for (const row of raw.rows) {
      expect(row.value).not.toContain(secretPrompt);
      expect(row.value.startsWith("enc1:")).toBe(true);
    }
    await rt.close();
  });

  it("runs with zero-config vercel({ dataDir }) using the cached default local World", async () => {
    const dataDir = mktemp("eve-rt-world-");
    let step = 0;
    const makeAgent = () =>
      defineAgent({
        instructions: "Ask then finish.",
        model: createScriptedModel(() => {
          step += 1;
          if (step === 1) {
            return {
              toolCall: {
                id: "q-1",
                input: { question: "Approve rollout?" },
                name: "ask_question",
              },
            };
          }
          return "Rollout confirmed.";
        }).model,
        modelContextWindowTokens: 128_000,
        tools: { ask_question: DEFAULT_ASK_QUESTION },
      });

    const rt1 = createRuntime({ agent: makeAgent(), sessions: vercel({ dataDir }) });
    const r1 = await (await rt1.session("s-world").send("Start rollout")).result();
    expect(r1.status).toBe("awaiting-input");
    expect(r1.interactions[0]!.request.kind).toBe("question");

    const rt2 = createRuntime({ agent: makeAgent(), sessions: vercel({ dataDir }) });
    const snap = await rt2.session("s-world").snapshot();
    expect(snap.pending).toHaveLength(1);
    const r2 = await (
      await rt2
        .session("s-world")
        .respond([{ interactionId: r1.interactions[0]!.interactionId, text: "Yes, ship it" }])
    ).result();
    expect(r2.status).toBe("completed");
    expect(r2.reply).toBe("Rollout confirmed.");
    await rt1.close();
    await rt2.close();
  });

  it("loads a filesystem agent/ directory via loadAgent() and runs it in createRuntime()", async () => {
    const appDir = mktemp("eve-rt-load-");
    const agentDir = join(appDir, "agent");
    mkdirSync(join(agentDir, "tools"), { recursive: true });
    writeFileSync(
      join(appDir, "package.json"),
      JSON.stringify({ name: "test-disk-agent", type: "module" }),
    );
    (globalThis as Record<string, unknown>).__eveRtLoadModel = markMockModel(
      createScriptedModel(["Hello from disk agent."]).model,
    );
    try {
      writeFileSync(
        join(agentDir, "agent.ts"),
        `import { defineAgent, defineDynamic } from "eve";
export default defineAgent({
  model: defineDynamic(() => ({
    model: (globalThis as Record<string, unknown>).__eveRtLoadModel,
    modelContextWindowTokens: 128_000,
  })),
});
`,
      );
      writeFileSync(join(agentDir, "instructions.md"), "You are a helpful disk agent.\n");
      const loaded = await loadAgent(agentDir, { appRoot: appDir });
      const rt = createRuntime({ agent: loaded });
      const res = await (await rt.session("s-disk").send("Hi")).result();
      expect(res.status).toBe("completed");
      expect(res.reply).toBe("Hello from disk agent.");

      await rt.close();
    } finally {
      delete (globalThis as Record<string, unknown>).__eveRtLoadModel;
    }
  });

  it("runs compiled loadAgent() local subagents and tools through the unified core path without SessionAgentKey", async () => {
    const appDir = mktemp("eve-rt-load-sub-");
    const agentDir = join(appDir, "agent");
    const researcherDir = join(agentDir, "subagents", "researcher");
    mkdirSync(join(researcherDir, "tools"), { recursive: true });
    writeFileSync(
      join(appDir, "package.json"),
      JSON.stringify({ name: "test-disk-subagent", type: "module" }),
    );
    const seenSessionAgents: unknown[] = [];
    const lookupTopics: string[] = [];
    (globalThis as Record<string, unknown>).__eveRtCompiledSubagentProbe = (topic: string) => {
      lookupTopics.push(topic);
      seenSessionAgents.push(contextStorage.getStore()?.get(SessionAgentKey));
      return { fact: `answer:${topic}` };
    };
    const parentModel = createScriptedModel([
      {
        toolCall: {
          input: { prompt: "Look up X" },
          name: "researcher",
        },
      },
      "Found: Fact is answer:X.",
    ]);
    const childModel = createScriptedModel([
      { toolCall: { input: { topic: "X" }, name: "lookup" } },
      "Fact is answer:X.",
    ]);
    try {
      writeFileSync(
        join(agentDir, "agent.ts"),
        `import { defineAgent } from "eve";
export default defineAgent({ model: "openai/gpt-5.4" });
`,
      );
      writeFileSync(join(agentDir, "instructions.md"), "You coordinate subagents.\n");
      writeFileSync(
        join(researcherDir, "agent.ts"),
        `import { defineAgent } from "eve";
export default defineAgent({
  description: "Researches facts.",
  model: "anthropic/claude-sonnet-5",
});
`,
      );
      writeFileSync(
        join(researcherDir, "tools", "lookup.ts"),
        `import { defineTool } from "eve/tools";
export default defineTool({
  description: "Look up a topic.",
  inputSchema: {
    type: "object",
    properties: { topic: { type: "string" } },
    required: ["topic"],
  },
  execute: async ({ topic }) => {
    const probe = (globalThis as Record<string, (t: string) => unknown>).__eveRtCompiledSubagentProbe;
    return probe(topic);
  },
});
`,
      );
      const loaded = await loadAgent(agentDir, { appRoot: appDir });
      const rt = createRuntime({
        agent: loaded,
        resolveModel: (id) => (id === "openai/gpt-5.4" ? parentModel.model : childModel.model),
        sessions: memory(),
      });
      const res = await (await rt.session("s-disk-sub").send("Find X")).result();
      expect(res.status).toBe("completed");
      expect(res.reply).toBe("Found: Fact is answer:X.");
      expect(lookupTopics).toEqual(["X"]);
      expect(seenSessionAgents).toEqual([undefined]);
      expect(childModel.calls).toHaveLength(2);
      expect(parentModel.calls).toHaveLength(2);
      expect(JSON.stringify(parentModel.calls[1]?.prompt)).toContain("Fact is answer:X.");

      await rt.close();
    } finally {
      delete (globalThis as Record<string, unknown>).__eveRtCompiledSubagentProbe;
    }
  });

  it.each(["memory", "sqlite"] as const)(
    "yields live content.delta on a 1-step turn before the model finishes on %s()",
    async (kind) => {
      registerStreamContractChecker();
      let releaseGate!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      let gateReleased = false;
      const model = new MockLanguageModelV3({
        doStream: async () => ({
          stream: new ReadableStream({
            async start(controller) {
              controller.enqueue({ id: "t-1", type: "text-start" });
              controller.enqueue({ delta: "Hello ", id: "t-1", type: "text-delta" });
              await gate;
              controller.enqueue({ delta: "world!", id: "t-1", type: "text-delta" });
              controller.enqueue({ id: "t-1", type: "text-end" });
              controller.enqueue({
                finishReason: { raw: "stop", unified: "stop" },
                type: "finish",
                usage: {
                  inputTokens: { cacheRead: 0, cacheWrite: 0, noCache: 10, total: 10 },
                  outputTokens: { reasoning: 0, text: 5, total: 5 },
                },
              });
              controller.close();
            },
          }),
        }),
        modelId: "gated-stream-v3",
        provider: "test",
      });
      const sessions =
        kind === "memory" ? memory() : sqlite(join(mktemp("eve-rt-live-"), "live.db"));
      const rt = createRuntime({
        agent: defineAgent({
          instructions: "Stream a greeting.",
          model,
          modelContextWindowTokens: 128_000,
        }),
        sessions,
      });

      const safety = setTimeout(() => {
        if (!gateReleased) {
          gateReleased = true;
          releaseGate();
        }
      }, 5_000);
      try {
        const delivery = await rt.session(`s-live-${kind}`).send("Say hello");
        const seenTypes: string[] = [];
        const deltas: string[] = [];
        let deltaArrivedBeforeGate = false;

        for await (const event of delivery.stream()) {
          seenTypes.push(event.type);
          if (event.type === "content.delta") {
            deltas.push(event.data.delta);
            if (!gateReleased) {
              deltaArrivedBeforeGate = true;
              gateReleased = true;
              releaseGate();
            }
          }
        }

        expect(deltaArrivedBeforeGate).toBe(true);
        expect(deltas.join("")).toBe("Hello world!");
        expect(seenTypes.indexOf("delivery.admitted")).toBeGreaterThanOrEqual(0);
        expect(seenTypes.indexOf("content.delta")).toBeGreaterThan(
          seenTypes.indexOf("model.started"),
        );
        expect(seenTypes.indexOf("content.delta")).toBeLessThan(
          seenTypes.indexOf("content.completed"),
        );
        expect(seenTypes.indexOf("content.completed")).toBeLessThan(
          seenTypes.indexOf("turn.settled"),
        );
      } finally {
        clearTimeout(safety);
        if (!gateReleased) releaseGate();
        await rt.close();
      }
    },
  );

  it("supports multiple isolated createRuntime() instances without registering a global in-process runtime", async () => {
    expect(installedInProcessRuntime()).toBeUndefined();
    const agentA = createRuntime({
      agent: defineAgent({
        instructions: "Agent A.",
        model: createScriptedModel(["Reply from A"]).model,
        modelContextWindowTokens: 128_000,
      }),
      sessions: memory(),
    });
    const agentB = createRuntime({
      agent: defineAgent({
        instructions: "Agent B.",
        model: createScriptedModel(["Reply from B", "Reply 2 from B"]).model,
        modelContextWindowTokens: 128_000,
      }),
      sessions: memory(),
    });
    expect(installedInProcessRuntime()).toBeUndefined();
    try {
      const [resA, resB] = await Promise.all([
        agentA.run("Hello A", { id: "shared-session-id" }),
        agentB.run("Hello B", { id: "shared-session-id" }),
      ]);
      expect(resA.status).toBe("completed");
      expect(resB.status).toBe("completed");
      expect(resA.text).toBe("Reply from A");
      expect(resB.text).toBe("Reply from B");
      expect(installedInProcessRuntime()).toBeUndefined();
    } finally {
      await agentA.close();
      expect(installedInProcessRuntime()).toBeUndefined();
      const resB2 = await agentB.run("Still alive?", { id: "shared-session-id" });
      expect(resB2.text).toBe("Reply 2 from B");
      await agentB.close();
      expect(installedInProcessRuntime()).toBeUndefined();
    }
  });
});
