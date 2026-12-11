import { describe, expect, it } from "vitest";

import { createChannelOperations } from "#channel/channel-operations.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { createTestInProcessRuntime } from "#testing/workflow-emulator/runtime.js";
import { defineChannel, POST } from "#definitions/authoring/channel.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";

describe("answerText", () => {
  it("reaches the deliver hook on the message that starts a session and on later ones", async () => {
    const seen: (string | undefined)[] = [];
    const channel = defineChannel({
      routes: [POST("/messages", async () => new Response(null, { status: 204 }))],
      state: {},
      deliver(payload) {
        seen.push(payload.answerText);
      },
    });
    const app = await createTestRuntime({
      agent: { name: "answer-text", limits: { sessionTimeoutMs: false } },
      channels: {
        chat: channel,
      },
    });
    await app.run(async () => {
      const runtime = createTestInProcessRuntime({
        compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      });
      try {
        const { from } = createChannelOperations({
          adapter: { kind: "channel:chat" },
          channelName: "chat",
          runtime,
        });
        const address = from(crypto.randomUUID());
        await (await address.send("Alice: hello", { answerText: "hello", auth: null })).result();
        await (await address.send("Alice: thanks", { answerText: "thanks", auth: null })).result();
        expect(seen).toEqual(["hello", "thanks"]);
      } finally {
        await runtime.dispose();
      }
    });
  }, 60_000);
});
