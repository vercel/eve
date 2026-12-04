import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";

import { startInProcessHttpServer } from "#cli/dev/in-process-http.js";
import { EveTUIRunner, type AgentTUIRenderer } from "#cli/dev/tui/runner.js";
import { Client } from "#client/index.js";
import { createAgent } from "#embed/create-agent.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { textStreamResult } from "#internal/testing/approval-resume.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";

function promptText(options: LanguageModelV4CallOptions): string {
  return JSON.stringify(options.prompt);
}

describe("EveTUIRunner --session reattachment", () => {
  it("replays an existing HTTP session transcript on startup and continues on the same session ID", async () => {
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async (options) => {
          const text = promptText(options);
          if (text.includes("What was the code word?")) {
            return textStreamResult(
              text.includes("nebula") ? "The code word is nebula." : "I do not remember.",
            );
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

    vi.stubEnv("EVE_DEV", "1");
    const server = await startInProcessHttpServer({ agent });
    try {
      const client = new Client({ baseUrl: server.url });
      const created = await client.sessions.create({ message: "Remember code word: nebula" });
      const firstReply = await created.delivery.result();
      expect(firstReply.reply).toBe("Noted: nebula.");

      const observedSessionIds: string[] = [];
      const snapshots: string[] = [];
      const followUpReceived = Promise.withResolvers<void>();
      let readCount = 0;
      let exit = false;

      const renderer: AgentTUIRenderer = {
        exitRequested: () => exit,
        readInput: async () => {
          readCount += 1;
          if (readCount === 1) {
            return { text: "What was the code word?", type: "submit" };
          }
          await followUpReceived.promise;
          exit = true;
          return undefined;
        },
        renderConversation: (view) => {
          const serialized = JSON.stringify(view);
          snapshots.push(serialized);
          if (serialized.includes("The code word is nebula.")) {
            followUpReceived.resolve();
          }
        },
        renderError: () => {},
        setSessionId: (sessionId) => observedSessionIds.push(sessionId),
      };

      const runner = new EveTUIRunner({
        client,
        initialSessionId: created.session.id,
        name: "resume-agent",
        renderer,
        serverUrl: server.url,
      });
      await runner.run();

      const combined = snapshots.join("\n");
      expect(combined).toContain("Remember code word: nebula");
      expect(combined).toContain("Noted: nebula.");
      expect(combined).toContain("The code word is nebula.");
      expect(observedSessionIds).toContain(created.session.id);
      expect(new Set(observedSessionIds)).toEqual(new Set([created.session.id]));
    } finally {
      await server.close();
      vi.unstubAllEnvs();
    }
  });

  it("reports Session unavailable for a missing session ID and recovers on a fresh session", async () => {
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async () => textStreamResult("Fresh session reply."),
        modelId: "session-resume-missing-scripted",
        provider: "eve-test",
      }),
    );
    const agent = await createAgent({
      model,
      modelContextWindowTokens: 200_000,
      name: "resume-missing-agent",
      sandbox: JustBashSandbox.environment(),
    });

    vi.stubEnv("EVE_DEV", "1");
    const server = await startInProcessHttpServer({ agent });
    try {
      const client = new Client({ baseUrl: server.url });
      const errors: Array<{ title: string; message: string }> = [];
      const snapshots: string[] = [];
      const freshReply = Promise.withResolvers<void>();
      let readCount = 0;
      let exit = false;

      const renderer: AgentTUIRenderer = {
        exitRequested: () => exit,
        readInput: async () => {
          readCount += 1;
          if (readCount === 1) {
            return { text: "Start fresh.", type: "submit" };
          }
          await freshReply.promise;
          exit = true;
          return undefined;
        },
        renderConversation: (view) => {
          const serialized = JSON.stringify(view);
          snapshots.push(serialized);
          if (serialized.includes("Fresh session reply.")) {
            freshReply.resolve();
          }
        },
        renderError: (title, message) => errors.push({ message, title }),
      };

      const runner = new EveTUIRunner({
        client,
        initialSessionId: "session_does_not_exist",
        name: "resume-missing-agent",
        renderer,
        serverUrl: server.url,
      });
      await runner.run();

      expect(errors).toContainEqual(expect.objectContaining({ title: "Session unavailable" }));
      expect(snapshots.join("\n")).toContain("Fresh session reply.");
    } finally {
      await server.close();
      vi.unstubAllEnvs();
    }
  });
});
