// @linux-only: in-process session handle behavior is OS-independent
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";

import { createAgent } from "#embed/create-agent.js";
import { createEmbeddedSession as createSession } from "#hosts/runtime/fenced-channel-runtime.js";
import { createMemoryStorage } from "#hosts/fenced/storage.js";
import { createFencedChannelRuntime as createLocalRuntime } from "#hosts/runtime/fenced-channel-runtime.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { textStreamResult, toolCallStreamResult } from "#testing/scripted-model.js";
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
});
