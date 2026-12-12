import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";

import { startInProcessHttpServer } from "#cli/dev/in-process-http.js";
import { EveTUIRunner, type AgentTUIRenderer } from "#cli/dev/tui/runner.js";
import { Client } from "#client/index.js";
import { createAgent } from "#embed/create-agent.js";
import { createSqliteStorage } from "#hosts/fenced/sqlite-storage.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { textStreamResult } from "#testing/approval-resume.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";

async function runResumeScenario(input: {
  readonly client: Client;
  readonly initialSessionId: string;
  readonly prompt: string;
  readonly serverUrl: string;
  readonly waitForText: string;
}): Promise<{
  readonly errors: Array<{ title: string; message: string }>;
  readonly observedSessionIds: string[];
  readonly snapshots: string[];
}> {
  const errors: Array<{ title: string; message: string }> = [];
  const observedSessionIds: string[] = [];
  const snapshots: string[] = [];
  const done = Promise.withResolvers<void>();
  let readCount = 0;
  let exit = false;

  const renderer: AgentTUIRenderer = {
    exitRequested: () => exit,
    readInput: async () => {
      readCount += 1;
      if (readCount === 1) return { text: input.prompt, type: "submit" };
      await done.promise;
      exit = true;
      return undefined;
    },
    renderConversation: (view) => {
      const serialized = JSON.stringify(view);
      snapshots.push(serialized);
      if (serialized.includes(input.waitForText)) done.resolve();
    },
    renderError: (title, message) => errors.push({ message, title }),
    setSessionId: (sessionId) => observedSessionIds.push(sessionId),
  };

  const runner = new EveTUIRunner({
    client: input.client,
    initialSessionId: input.initialSessionId,
    name: "resume-agent",
    renderer,
    serverUrl: input.serverUrl,
  });
  await runner.run();
  return { errors, observedSessionIds, snapshots };
}

describe("EveTUIRunner --session reattachment", () => {
  it("replays an existing HTTP session, returns 404 on unknown streams, and recovers on a fresh session", async () => {
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async (options: LanguageModelV4CallOptions) => {
          const text = JSON.stringify(options.prompt);
          if (text.includes("What was the code word?")) {
            return textStreamResult(
              text.includes("nebula") ? "The code word is nebula." : "I do not remember.",
            );
          }
          if (text.includes("Start fresh.")) {
            return textStreamResult("Fresh session reply.");
          }
          return textStreamResult("Noted: nebula.");
        },
        modelId: "session-resume-scripted",
        provider: "eve-test",
      }),
    );
    const agent = await createAgent({
      model,
      modelContextWindowTokens: 200_000,
      name: "resume-agent",
      sandbox: JustBashSandbox.environment(),
    });

    let server: Awaited<ReturnType<typeof startInProcessHttpServer>> | undefined;
    try {
      vi.stubEnv("EVE_DEV", "1");
      server = await startInProcessHttpServer({ agent });
      const client = new Client({ baseUrl: server.url });

      const missingResponse = await fetch(
        `${server.url}/eve/v1/session/session_does_not_exist/stream?follow=false&startIndex=-1`,
      );
      expect(missingResponse.status).toBe(404);
      expect(await missingResponse.json()).toEqual({ error: "Session not found.", ok: false });

      const missing = await runResumeScenario({
        client,
        initialSessionId: "session_does_not_exist",
        prompt: "Start fresh.",
        serverUrl: server.url,
        waitForText: "Fresh session reply.",
      });
      expect(missing.errors).toContainEqual(
        expect.objectContaining({ title: "Session unavailable" }),
      );
      expect(missing.observedSessionIds).not.toContain("session_does_not_exist");
      expect(missing.snapshots.join("\n")).toContain("Fresh session reply.");

      const created = await client.sessions.create({ message: "Remember code word: nebula" });
      expect((await created.delivery.result()).reply).toBe("Noted: nebula.");

      const resumed = await runResumeScenario({
        client,
        initialSessionId: created.session.id,
        prompt: "What was the code word?",
        serverUrl: server.url,
        waitForText: "The code word is nebula.",
      });
      const combined = resumed.snapshots.join("\n");
      expect(resumed.errors).toEqual([]);
      expect(combined).toContain("Remember code word: nebula");
      expect(combined).toContain("Noted: nebula.");
      expect(combined).toContain("The code word is nebula.");
      expect(new Set(resumed.observedSessionIds)).toEqual(new Set([created.session.id]));
    } finally {
      await server?.close();
      vi.unstubAllEnvs();
    }
  });

  it("resumes a SQLite-persisted session across full HTTP dev server restarts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "eve-http-sqlite-resume-"));
    const dbPath = join(dir, "dev.db");
    const makeAgent = () =>
      createAgent({
        model: markMockModel(
          new MockLanguageModelV4({
            doStream: async (options: LanguageModelV4CallOptions) => {
              const text = JSON.stringify(options.prompt);
              if (text.includes("What was the code word?")) {
                return textStreamResult(
                  text.includes("nebula") ? "The code word is nebula." : "I do not remember.",
                );
              }
              return textStreamResult("Noted: nebula.");
            },
            modelId: "session-resume-sqlite-scripted",
            provider: "eve-test",
          }),
        ),
        modelContextWindowTokens: 200_000,
        name: "resume-agent",
        sandbox: JustBashSandbox.environment(),
      });

    try {
      vi.stubEnv("EVE_DEV", "1");
      let sessionId = "";
      const storage1 = createSqliteStorage(dbPath);
      const server1 = await startInProcessHttpServer({
        agent: await makeAgent(),
        storage: storage1,
      });
      try {
        const client1 = new Client({ baseUrl: server1.url });
        const created = await client1.sessions.create({ message: "Remember code word: nebula" });
        sessionId = created.session.id;
        expect((await created.delivery.result()).reply).toBe("Noted: nebula.");
      } finally {
        await server1.close();
        await storage1.close?.();
      }

      const storage2 = createSqliteStorage(dbPath);
      const server2 = await startInProcessHttpServer({
        agent: await makeAgent(),
        storage: storage2,
      });
      try {
        const client2 = new Client({ baseUrl: server2.url });
        const resumed = await runResumeScenario({
          client: client2,
          initialSessionId: sessionId,
          prompt: "What was the code word?",
          serverUrl: server2.url,
          waitForText: "The code word is nebula.",
        });
        const combined = resumed.snapshots.join("\n");
        expect(resumed.errors).toEqual([]);
        expect(combined).toContain("Remember code word: nebula");
        expect(combined).toContain("Noted: nebula.");
        expect(combined).toContain("The code word is nebula.");
        expect(new Set(resumed.observedSessionIds)).toEqual(new Set([sessionId]));
      } finally {
        await server2.close();
        await storage2.close?.();
      }
    } finally {
      vi.unstubAllEnvs();
      await rm(dir, { force: true, recursive: true });
    }
  });
});
