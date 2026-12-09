// @linux-only: pending history
import { describe, expect, it } from "vitest";
import { defineChannel, POST } from "#definitions/authoring/channel.js";
import { sessionInboxHookToken } from "#execution/session-inbox/address.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { buildSerializedContext } from "#testing/entry-test-helpers.js";
import { captureTurnEvents } from "#testing/events.js";
import { startInProcessTestSession } from "#testing/in-process-session-host.js";
import { createChannelDeliveryMetadata } from "#channel/delivery-metadata.js";
import { resumeRoutedHook } from "#execution/hosts.js";

const channel = defineChannel({
  routes: [POST("/drop", async () => new Response("ok"))],
  state: {},
  deliver(payload) {
    return payload.message === "drop me" ? {} : undefined;
  },
});

describe("pending session history", () => {
  it("keeps history from create() until a message the channel accepts", async () => {
    const continuationToken = "drop-history-session";
    const runtime = await createTestRuntime({
      agent: { name: "pending-history" },
      channels: {
        drop: channel,
      },
    });

    await runtime.run(async () => {
      const run = await startInProcessTestSession({
        kind: "initial",
        ownerDeploymentId: "dpl_inline",
        input: {
          history: [
            { role: "user", text: "Earlier question" },
            { role: "assistant", text: "Earlier answer" },
          ],
        },
        serializedContext: buildSerializedContext({
          channelKind: "channel:drop",
          continuationToken,
        }),
      });
      const stream = captureTurnEvents(run);
      try {
        const inbox = sessionInboxHookToken(continuationToken);
        const send = (message: string) =>
          resumeRoutedHook(inbox, {
            kind: "send",
            payload: { message },
            delivery: createChannelDeliveryMetadata({
              channelKind: "channel:drop",
              channelName: "drop",
            }),
          });
        await send("drop me");
        await send("hello");

        const turn = await stream.nextTurn();
        expect(
          turn.filter(({ type }) => type === "delivery.consumed").map(({ data }) => data),
        ).toEqual([
          expect.objectContaining({
            history: [
              { role: "user", text: "Earlier question" },
              { role: "assistant", text: "Earlier answer" },
            ],
            parts: [{ kind: "text", text: "hello" }],
          }),
        ]);
      } finally {
        stream.dispose();
        await run.cancel().catch(() => {});
      }
    });
  });
});
