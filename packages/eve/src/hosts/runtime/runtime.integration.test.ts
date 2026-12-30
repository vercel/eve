import { createHash } from "node:crypto";
import { DEFAULT_ASK_QUESTION } from "#tools/core-default-tools.js";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MockLanguageModelV3 } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { contextStorage } from "#context/container.js";
import { installedInProcessRuntime } from "#execution/hosts.js";
import { createSqliteStorage } from "#hosts/fenced/sqlite-storage.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { memory, storage as kvStorage } from "#hosts/runtime/fenced-strategy.js";
import { loadAgent } from "#hosts/runtime/load-agent.js";
import { createAgent } from "#hosts/runtime/server-runtime.js";
import { vercel } from "#hosts/runtime/world-strategy.js";
import { registerStreamContractChecker } from "#protocol/session-events/checker.js";
import { SessionAgentKey } from "#execution/session/session-agent-key.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";

const dirs: string[] = [];
const mktemp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true });
});

describe("eve/experimental/agent Node & serverless strategies", () => {
  it("persists across runtime restarts on kv(sqlite) with approval and built-in ask_question", async () => {
    const dbPath = join(mktemp("eve-rt-sqlite-"), "sessions.db");
    let step = 0;
    const makeAgent = () => ({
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

    const rt1 = createAgent(makeAgent(), { storage: kvStorage(createSqliteStorage(dbPath)) });
    const r1 = await (await rt1.session("s-sql").send("Deploy prod")).result();
    expect(r1.status).toBe("awaiting-input");
    const approvalId = r1.interactions[0]!.interactionId;
    await rt1.close();

    const rt2 = createAgent(makeAgent(), { storage: kvStorage(createSqliteStorage(dbPath)) });
    const snap = await rt2.session("s-sql").snapshot();
    expect(snap.pending).toHaveLength(1);
    const r2 = await (
      await rt2.session("s-sql").respond([{ interactionId: approvalId, optionId: "approve" }])
    ).result();
    expect(r2.status).toBe("completed");
    expect(r2.reply).toBe("Deployed prod cleanly.");
    await rt2.close();
  });

  it("persists encrypted sessions on kv(sqlite)", async () => {
    const key = new Uint8Array(32).fill(5);
    const secretPrompt = "SUPER-SECRET-ORDER-999";
    const adapter = createSqliteStorage(":memory:");
    const rt = createAgent(
      {
        instructions: "Echo.",
        model: createScriptedModel(["Handled secretly."]).model,
        modelContextWindowTokens: 128_000,
      },
      {
        storage: kvStorage(adapter, {
          encryption: { key },
        }),
      },
    );

    const res = await (await rt.session("s-kv").send(secretPrompt)).result();
    expect(res.reply).toBe("Handled secretly.");
    const keys = await adapter.list("");
    expect(keys.length).toBeGreaterThan(0);
    for (const storedKey of keys) {
      const entry = await adapter.get(storedKey);
      expect(entry?.value).not.toContain(secretPrompt);
      expect(entry?.value.startsWith("enc1:")).toBe(true);
    }
    await rt.close();
  });

  it("runs with zero-config vercel({ dataDir }) using the cached default local World", async () => {
    const dataDir = mktemp("eve-rt-world-");
    let step = 0;
    const makeAgent = () => ({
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

    const rt1 = createAgent(makeAgent(), { storage: vercel({ dataDir }) });
    const r1 = await (await rt1.session("s-world").send("Start rollout")).result();
    expect(r1.status).toBe("awaiting-input");
    expect(r1.interactions[0]!.request.kind).toBe("question");

    const rt2 = createAgent(makeAgent(), { storage: vercel({ dataDir }) });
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

  it("loads a filesystem agent/ directory via loadAgent() and runs it in createAgent()", async () => {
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
      const rt = createAgent(loaded);
      const res = await (await rt.session("s-disk").send("Hi")).result();
      expect(res.status).toBe("completed");
      expect(res.reply).toBe("Hello from disk agent.");

      const replayed: string[] = [];
      for await (const event of rt.session("s-disk").stream({ follow: false })) {
        replayed.push(event.type);
      }
      expect(replayed).toContain("turn.settled");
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
      const rt = createAgent(loaded, {
        resolveModel: (id) => (id === "openai/gpt-5.4" ? parentModel.model : childModel.model),
        storage: memory(),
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
      const storage =
        kind === "memory"
          ? memory()
          : kvStorage(createSqliteStorage(join(mktemp("eve-rt-live-"), "live.db")));
      const rt = createAgent(
        {
          instructions: "Stream a greeting.",
          model,
          modelContextWindowTokens: 128_000,
        },
        { storage },
      );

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

  it("supports multiple isolated createAgent() instances without registering a global in-process runtime", async () => {
    expect(installedInProcessRuntime()).toBeUndefined();

    const agentA = createAgent(
      {
        instructions: "Agent A.",
        model: createScriptedModel(["Reply from A"]).model,
        modelContextWindowTokens: 128_000,
      },
      { storage: memory() },
    );
    const agentB = createAgent(
      {
        instructions: "Agent B.",
        model: createScriptedModel(["Reply from B", "Second reply from B"]).model,
        modelContextWindowTokens: 128_000,
      },
      { storage: memory() },
    );

    try {
      expect(installedInProcessRuntime()).toBeUndefined();

      const [resA, resB1] = await Promise.all([
        agentA.run("Hello A", { sessionId: "shared-session-id" }),
        agentB.run("Hello B", { sessionId: "shared-session-id" }),
      ]);
      expect(resA.status).toBe("completed");
      expect(resA.reply).toBe("Reply from A");
      expect(resB1.status).toBe("completed");
      expect(resB1.reply).toBe("Reply from B");

      await agentA.close();
      expect(installedInProcessRuntime()).toBeUndefined();

      const resB2 = await agentB.run("Still alive?", { sessionId: "shared-session-id" });
      expect(resB2.status).toBe("completed");
      expect(resB2.reply).toBe("Second reply from B");
      expect(installedInProcessRuntime()).toBeUndefined();
    } finally {
      await agentA.close();
      await agentB.close();
    }
  });

  it("isolates default memory namespaces by appRoot across same-named loaded agents and subagents", async () => {
    const appA = mktemp("eve-mem-app-a-");
    const appB = mktemp("eve-mem-app-b-");
    const seen: Record<string, string[]> = { a: [], b: [] };
    const globalKey = "__eveTestMemIsolation__";
    (globalThis as Record<string, unknown>)[globalKey] = {
      modelA: markMockModel(
        createScriptedModel([
          { toolCall: { id: "sub-a", input: { prompt: "Check A" }, name: "helper" } },
          "Done A",
        ]).model,
      ),
      modelB: markMockModel(
        createScriptedModel([
          { toolCall: { id: "sub-b", input: { prompt: "Check B" }, name: "helper" } },
          "Done B",
        ]).model,
      ),
      helperA: markMockModel(createScriptedModel(["Helper A done"]).model),
      helperB: markMockModel(createScriptedModel(["Helper B done"]).model),
      record: (tag: "a" | "b", ns: string) => seen[tag]!.push(ns),
    };

    let rtA: ReturnType<typeof createAgent> | undefined;
    let rtB: ReturnType<typeof createAgent> | undefined;
    try {
      const writeLoadedApp = (appRoot: string, tag: "a" | "b") => {
        const suffix = tag.toUpperCase();
        const agentDir = join(appRoot, "agent");
        mkdirSync(join(agentDir, "memory"), { recursive: true });
        mkdirSync(join(agentDir, "subagents", "helper", "memory"), { recursive: true });
        writeFileSync(
          join(appRoot, "package.json"),
          JSON.stringify({ name: `test-mem-${tag}`, type: "module" }),
        );
        writeFileSync(
          join(agentDir, "agent.ts"),
          `import { defineAgent, defineDynamic } from "eve";
export default defineAgent({
  name: "shared-name",
  model: defineDynamic(() => ({
    model: (globalThis as Record<string, any>).${globalKey}.model${suffix},
    modelContextWindowTokens: 128_000,
  })),
});
`,
        );
        writeFileSync(join(agentDir, "instructions.md"), "You are a helpful agent.\n");
        const memorySource = `import { defineMemory, defineMemoryProvider } from "eve/memory";
export default defineMemory({
  scope: () => "shared-scope",
  provider: defineMemoryProvider({
    recall: {
      "turn.started": async ({ memory }) => {
        (globalThis as Record<string, any>).${globalKey}.record("${tag}", memory.scope.namespace);
        return { messages: [] };
      },
    },
  }),
});
`;
        writeFileSync(join(agentDir, "memory", "notes.ts"), memorySource);
        writeFileSync(
          join(agentDir, "subagents", "helper", "agent.ts"),
          `import { defineAgent, defineDynamic } from "eve";
export default defineAgent({
  description: "Helper subagent.",
  model: defineDynamic(() => ({
    model: (globalThis as Record<string, any>).${globalKey}.helper${suffix},
    modelContextWindowTokens: 128_000,
  })),
});
`,
        );
        writeFileSync(
          join(agentDir, "subagents", "helper", "instructions.md"),
          "You are a helper.\n",
        );
        writeFileSync(join(agentDir, "subagents", "helper", "memory", "notes.ts"), memorySource);
        return agentDir;
      };

      const loadedA = await loadAgent(writeLoadedApp(appA, "a"), { appRoot: appA });
      const loadedB = await loadAgent(writeLoadedApp(appB, "b"), { appRoot: appB });
      rtA = createAgent(loadedA, { storage: memory() });
      rtB = createAgent(loadedB, { storage: memory() });

      const [resA, resB] = await Promise.all([rtA.run("Hi A"), rtB.run("Hi B")]);
      expect(resA.reply).toBe("Done A");
      expect(resB.reply).toBe("Done B");

      const hashOf = (root: string) => createHash("sha256").update(root).digest("base64url");
      const uniqueA = [...new Set(seen.a)];
      const uniqueB = [...new Set(seen.b)];
      expect(uniqueA).toHaveLength(2);
      expect(uniqueB).toHaveLength(2);
      for (const ns of uniqueA) {
        expect(ns).toContain(hashOf(appA));
        expect(ns).not.toContain(hashOf(appB));
        expect(ns).not.toContain(hashOf(process.cwd()));
      }
      for (const ns of uniqueB) {
        expect(ns).toContain(hashOf(appB));
        expect(ns).not.toContain(hashOf(appA));
        expect(ns).not.toContain(hashOf(process.cwd()));
      }
    } finally {
      delete (globalThis as Record<string, unknown>)[globalKey];
      await rtA?.close();
      await rtB?.close();
    }
  });
});
