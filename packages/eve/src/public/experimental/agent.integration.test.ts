import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createMemorySessionStorage } from "#execution/actors/session-storage.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { textStreamResult, toolCallStreamResult } from "#internal/testing/approval-resume.js";
import { useTemporaryAppRoots } from "#internal/testing/use-temporary-app-roots.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import {
  createAgent,
  createSession,
  loadAgent,
  localWorld,
  memory,
  store,
} from "#public/experimental/agent.js";
import { defineTool } from "#tools/definition.js";

const MODEL_GLOBAL = "__eveExperimentalAgentModel";

const FIXTURE: Readonly<Record<string, string>> = {
  "agent/agent.ts": `import { defineAgent, defineDynamic } from "eve";

export default defineAgent({
  model: defineDynamic(() => ({
    model: (globalThis as Record<string, unknown>).${MODEL_GLOBAL},
    modelContextWindowTokens: 200_000,
  })),
});
`,
  "agent/instructions.md": "You are Ada, a concise local assistant.\n",
};

async function settledTurns(session: Awaited<ReturnType<typeof createSession>>) {
  const events: SessionStreamEvent[] = [];
  for await (const event of session.stream({ follow: false })) events.push(event);
  return events.filter((event) => event.type === "turn.settled");
}

function installScriptedModel(): void {
  let calls = 0;
  (globalThis as Record<string, unknown>)[MODEL_GLOBAL] = markMockModel(
    new MockLanguageModelV4({
      doStream: async () => {
        calls += 1;
        return textStreamResult(`Reply ${calls}.`);
      },
      modelId: "experimental-agent-scripted",
      provider: "eve-test",
    }),
  );
}

describe("eve/experimental/agent", () => {
  const createAppRoot = useTemporaryAppRoots();

  it("loads an agent from disk and resumes a session across restarts on localWorld()", async () => {
    installScriptedModel();
    const app = await createAppRoot("eve-experimental-agent-", { files: FIXTURE });
    const agentRoot = join(app.appRoot, "agent");
    const dataDir = await mkdtemp(join(tmpdir(), "eve-local-agent-"));
    try {
      const firstAgent = await loadAgent(agentRoot, {
        platform: { sessions: localWorld({ dataDir }) },
      });
      const first = await createSession(firstAgent, { key: "daily" });
      const firstTurn = await (await first.send("Alice starts the daily check-in.")).result();
      expect(firstTurn.status).toBe("completed");

      const secondAgent = await loadAgent(agentRoot, {
        cacheBust: "restart",
        platform: { sessions: localWorld({ dataDir }) },
      });
      const second = await createSession(secondAgent, { key: "daily" });
      expect(second.id).toBe(first.id);
      const secondTurn = await (await second.send("Bob follows up after restart.")).result();
      expect(secondTurn.status).toBe("completed");
      expect(await settledTurns(second)).toHaveLength(2);
    } finally {
      await rm(dataDir, { force: true, maxRetries: 5, recursive: true });
    }
  });

  it("resumes a session across reloads on store(kv) and runs ephemeral memory() sessions", async () => {
    installScriptedModel();
    const app = await createAppRoot("eve-experimental-agent-kv-", { files: FIXTURE });
    const agentRoot = join(app.appRoot, "agent");
    const storage = createMemorySessionStorage({ cas: true, subscribe: true });

    const firstAgent = await loadAgent(agentRoot, {
      platform: { sessions: store(storage) },
    });
    const first = await createSession(firstAgent, { key: "kv-daily" });
    const firstTurn = await (await first.send("Alice saves a note.")).result();
    expect(firstTurn.status).toBe("completed");

    const secondAgent = await loadAgent(agentRoot, {
      cacheBust: "restart-kv",
      platform: { sessions: store(storage) },
    });
    const second = await createSession(secondAgent, { key: "kv-daily" });
    expect(second.id).toBe(first.id);
    const secondTurn = await (await second.send("Bob reads the note.")).result();
    expect(secondTurn.status).toBe("completed");
    expect(await settledTurns(second)).toHaveLength(2);

    const ephemeralAgent = await loadAgent(agentRoot, {
      cacheBust: "ephemeral",
      platform: { sessions: memory() },
    });
    const ephemeral = await createSession(ephemeralAgent);
    const turn = await (await ephemeral.send("Quick ephemeral turn.")).result();
    expect(turn.status).toBe("completed");
  });

  it("creates an inline agent with tools and resumes sessions across restarts on localWorld()", async () => {
    let calls = 0;
    let seenSystemPrompt = "";
    const toolCalls: string[] = [];
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async (options) => {
          calls += 1;
          const systemMessage = options.prompt.find((message) => message.role === "system");
          if (systemMessage !== undefined && typeof systemMessage.content === "string") {
            seenSystemPrompt = systemMessage.content;
          }
          if (calls === 1) {
            return toolCallStreamResult({
              input: JSON.stringify({ note: "deploy ready" }),
              toolCallId: "call_1",
              toolName: "record_note",
            });
          }
          return textStreamResult(`Inline reply ${calls}.`);
        },
        modelId: "experimental-inline-agent",
        provider: "eve-test",
      }),
    );

    const recordNote = defineTool({
      description: "Record a short note.",
      inputSchema: z.object({ note: z.string() }),
      execute: async ({ note }) => {
        toolCalls.push(note);
        return { saved: note };
      },
    });

    const dataDir = await mkdtemp(join(tmpdir(), "eve-inline-agent-"));
    try {
      const firstAgent = await createAgent({
        name: "inline-helper",
        model,
        modelContextWindowTokens: 200_000,
        instructions: "You are a concise inline assistant.",
        tools: { record_note: recordNote },
        platform: { sessions: localWorld({ dataDir }) },
      });
      const first = await createSession(firstAgent, { key: "inline-daily" });
      const firstTurn = await (await first.send("Save a note that deploy is ready.")).result();
      expect(firstTurn.status).toBe("completed");
      expect(toolCalls).toEqual(["deploy ready"]);
      expect(seenSystemPrompt).toContain("You are a concise inline assistant.");

      const secondAgent = await createAgent({
        name: "inline-helper",
        model,
        modelContextWindowTokens: 200_000,
        instructions: "You are a concise inline assistant.",
        tools: { record_note: recordNote },
        platform: { sessions: localWorld({ dataDir }) },
      });
      const second = await createSession(secondAgent, { key: "inline-daily" });
      expect(second.id).toBe(first.id);
      const secondTurn = await (await second.send("Confirm the note.")).result();
      expect(secondTurn.status).toBe("completed");
      expect(await settledTurns(second)).toHaveLength(2);
    } finally {
      await rm(dataDir, { force: true, maxRetries: 5, recursive: true });
    }
  });

  it("runs the built-in agent tool from a createAgent() session on memory()", async () => {
    let calls = 0;
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async () => {
          calls += 1;
          if (calls === 1) {
            return toolCallStreamResult({
              input: JSON.stringify({ message: "Say hi from child." }),
              toolCallId: "call_agent_1",
              toolName: "agent",
            });
          }
          return textStreamResult(`Reply ${calls}.`);
        },
        modelId: "experimental-inline-subagent",
        provider: "eve-test",
      }),
    );

    const agent = await createAgent({
      name: "inline-parent",
      model,
      modelContextWindowTokens: 200_000,
      platform: { sessions: memory() },
    });
    const session = await createSession(agent);
    const turn = await (await session.send("Delegate a quick hello.")).result();
    expect(turn.status).toBe("completed");
    expect(calls).toBeGreaterThanOrEqual(3);
  });
});
