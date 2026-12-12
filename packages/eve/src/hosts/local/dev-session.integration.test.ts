// @linux-only: in-process session handle behavior is OS-independent
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";

import { createChannelAddress } from "#channel/channel-address.js";
import { createSession as attachChannelSession } from "#channel/session.js";
import { createAgent } from "#embed/create-agent.js";
import { createSqliteStorage } from "#hosts/fenced/sqlite-storage.js";
import { createMemoryStorage } from "#hosts/fenced/storage.js";
import { createSession } from "#hosts/local/dev-session.js";
import { createLocalRuntime } from "#hosts/local/runtime.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { textStreamResult, toolCallStreamResult } from "#testing/approval-resume.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import type { SessionHandle } from "#shared/session.js";
import { always } from "#tools/approval/policies.js";
import { defineTool } from "#tools/definition.js";

describe("in-process SessionHandle", () => {
  it("supports send, respond, stream, clear, and end through one SessionHandle", async () => {
    let calls = 0;
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async () => {
          calls += 1;
          if (calls === 1) {
            return toolCallStreamResult({
              input: "{}",
              toolCallId: "call-deploy",
              toolName: "deploy",
            });
          }
          return textStreamResult(calls === 2 ? "Deployed." : "Fresh turn.");
        },
        modelId: "session-handle-scripted",
        provider: "eve-test",
      }),
    );

    const agent = await createAgent({
      model,
      modelContextWindowTokens: 200_000,
      name: "session-handle-agent",
      sandbox: JustBashSandbox.environment(),
      tools: {
        deploy: defineTool({
          approval: always(),
          description: "Deploy.",
          execute: async () => ({ ok: true }),
          inputSchema: {},
        }),
      },
    });
    const embedded = await createSession(agent);
    const handle: SessionHandle = embedded;
    try {
      expect(handle.id).toBeTruthy();

      const asked = await (await handle.send("Deploy now.")).result();
      expect(asked.interactions).toHaveLength(1);
      const pending = await embedded.pending();
      expect(pending).toHaveLength(1);

      const answered = await (
        await handle.respond([{ interactionId: pending[0]!.interactionId, optionId: "approve" }])
      ).result();
      expect(answered.reply).toBe("Deployed.");

      await (await handle.clear()).result();
      const fresh = await (await handle.send("Again.")).result();
      expect(fresh.reply).toBe("Fresh turn.");

      const events: string[] = [];
      for await (const event of handle.stream({ follow: false })) {
        events.push(event.type);
      }
      expect(events).toContain("session.started");
      expect(events).toContain("turn.settled");
      await (await handle.end()).result();
    } finally {
      await embedded.end().catch(() => {});
    }
  });

  it("purges zero-retention session data before its owning runtime finishes disposal", async () => {
    const agent = await createAgent({
      experimental: { workflow: { retention: 0 } },
      model: markMockModel(
        new MockLanguageModelV4({
          doStream: async () => textStreamResult("Alice, the summary is ready."),
          modelId: "zero-retention-scripted",
          provider: "eve-test",
        }),
      ),
      modelContextWindowTokens: 200_000,
      name: "zero-retention-agent",
      sandbox: JustBashSandbox.environment(),
    });
    const storage = createMemoryStorage();
    const embedded = await createSession(agent, { storage });
    try {
      const done = await (await embedded.send("Alice asks for the weekly summary.")).result();
      expect(done.reply).toBe("Alice, the summary is ready.");
      expect(await storage.list("")).not.toEqual([]);

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      await (await embedded.end()).result();

      await expect(storage.list("")).resolves.toEqual([]);
    } finally {
      vi.useRealTimers();
      await embedded.end().catch(() => {});
    }
  });

  it("keeps a session's events in its storage for a later runtime to read", async () => {
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async () => textStreamResult("Alice, the summary is ready."),
        modelId: "session-storage-scripted",
        provider: "eve-test",
      }),
    );
    const agent = await createAgent({
      experimental: { workflow: { retention: "default" } },
      model,
      modelContextWindowTokens: 200_000,
      name: "session-storage-agent",
      sandbox: JustBashSandbox.environment(),
    });
    const storage = createMemoryStorage();
    const embedded = await createSession(agent, { storage });
    const done = await (await embedded.send("Alice asks for the weekly summary.")).result();
    expect(done.reply).toBe("Alice, the summary is ready.");
    const written: string[] = [];
    for await (const event of embedded.stream({ follow: false })) written.push(event.type);
    await (await embedded.end()).result();

    const later = createLocalRuntime({ agent }, { storage });
    try {
      const read: string[] = [];
      for await (const event of await later.getEventStream(embedded.id, { follow: false }))
        read.push(event.type);
      expect(read.slice(0, written.length)).toEqual(written);
      expect(read).toContain("session.ended");
    } finally {
      await later.dispose();
    }
  });

  it("resumes and continues an active SQLite-backed session across runtime restarts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "eve-local-sqlite-resume-"));
    const dbPath = join(dir, "dev.db");
    const makeAgent = () =>
      createAgent({
        model: markMockModel(
          new MockLanguageModelV4({
            doStream: async (options: LanguageModelV4CallOptions) => {
              const prompt = JSON.stringify(options.prompt);
              if (prompt.includes("What was the code word?")) {
                return textStreamResult(
                  prompt.includes("nebula") ? "The code word is nebula." : "I forgot.",
                );
              }
              return textStreamResult("Noted: nebula.");
            },
            modelId: "sqlite-resume-scripted",
            provider: "eve-test",
          }),
        ),
        modelContextWindowTokens: 200_000,
        name: "sqlite-resume-agent",
        sandbox: JustBashSandbox.environment(),
      });

    let sessionId = "";
    try {
      const storage1 = createSqliteStorage(dbPath);
      const agent1 = await makeAgent();
      const runtime1 = createLocalRuntime({ agent: agent1 }, { storage: storage1 });
      try {
        const address1 = createChannelAddress({
          adapter: { kind: "http" },
          channelName: "http",
          continuationToken: "sqlite-resume-cont",
          runtime: runtime1,
        });
        const first = await address1.send("Remember code word: nebula", { auth: null });
        sessionId = first.sessionId;
        expect((await first.result()).reply).toBe("Noted: nebula.");
      } finally {
        await runtime1.dispose();
        await storage1.close?.();
      }

      const storage2 = createSqliteStorage(dbPath);
      const agent2 = await makeAgent();
      const runtime2 = createLocalRuntime({ agent: agent2 }, { storage: storage2 });
      try {
        const replayed: string[] = [];
        for await (const event of await runtime2.getEventStream(sessionId, { follow: false })) {
          replayed.push(event.type);
        }
        expect(replayed).toContain("session.started");
        expect(replayed).toContain("turn.settled");

        const address2 = createChannelAddress({
          adapter: { kind: "http" },
          channelName: "http",
          continuationToken: "sqlite-resume-cont",
          runtime: runtime2,
        });
        const followUpDelivery = await address2.send("What was the code word?", { auth: null });
        expect(followUpDelivery.sessionId).toBe(sessionId);
        const followUp = await followUpDelivery.result();
        expect(followUp.reply).toBe("The code word is nebula.");
        const resumed = attachChannelSession(sessionId, runtime2);
        await (await resumed.end({ auth: null })).result();
      } finally {
        await runtime2.dispose();
        await storage2.close?.();
      }
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  });
});
