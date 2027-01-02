import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

import { defaultLinqAuth, linqChannel } from "#channels/linq/linqChannel.js";
import { defineHook } from "#definitions/authoring/hook.js";
import { createMemoryStorage } from "#hosts/fenced/storage.js";
import { createChannelHandler } from "#hosts/runtime/channel-route.js";
import { storage as storageStrategy } from "#hosts/runtime/fenced-strategy.js";
import { createAgent } from "#hosts/runtime/server-runtime.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { createScriptedModel } from "#testing/scripted-model.js";

const SIGNING_KEY = Buffer.from("linq-retry-signing-key");
const BASE_URL = "https://linq-retry.invalid/api/partner";
const CHAT_ID = "linq-retry-chat";
const ALICE = { handle: "+15550100", id: "handle-alice", is_me: false };

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("Linq webhook retries", () => {
  it.each([
    {
      label: "message",
      payload: {
        data: {
          chat: { id: CHAT_ID, is_group: false },
          direction: "inbound",
          id: "linq-message-1",
          parts: [{ type: "text", value: "Alice asks for the weekly report." }],
          sender_handle: ALICE,
        },
        event_id: "linq-event-message-1",
        event_type: "message.received",
      },
    },
    {
      label: "tapback",
      payload: {
        data: {
          chat_id: CHAT_ID,
          from_handle: ALICE,
          is_from_me: false,
          message_id: "linq-message-1",
          reaction_type: "love",
        },
        event_id: "linq-event-reaction-1",
        event_type: "reaction.added",
      },
    },
  ])(
    "runs one turn when a retried $label webhook reaches a fresh instance",
    async ({ payload }) => {
      const realFetch = globalThis.fetch;
      vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.hostname !== new URL(BASE_URL).hostname) return realFetch(input, init);
        return Response.json({ chat_id: CHAT_ID, id: "linq-out", message: { id: "linq-out" } });
      });
      const createChannel = () =>
        linqChannel({
          baseURL: BASE_URL,
          credentials: {
            apiKey: "linq-retry-api-key",
            signingSecret: `whsec_${SIGNING_KEY.toString("base64")}`,
          },
          onTapback: (_ctx, tapback) => ({ auth: defaultLinqAuth(tapback) }),
        });
      let turns = 0;
      const sharedStore = createMemoryStorage();
      const makeAgent = () =>
        createAgent(
          {
            defaultTools: false,
            hooks: {
              record: defineHook({
                events: {
                  "turn.started"() {
                    turns += 1;
                  },
                },
              }),
            },
            limits: { sessionTimeoutMs: false },
            model: markMockModel(createScriptedModel(() => "Weekly report sent.").model),
            modelContextWindowTokens: 200_000,
            name: "linq-retry",
            sandbox: JustBashSandbox.environment({ idleTimeoutMs: 0 }),
          },
          {
            channels: { linq: createChannel() },
            storage: storageStrategy(sharedStore),
          },
        );
      const firstAgent = makeAgent();
      const secondAgent = makeAgent();
      try {
        const deliver = async (agent: ReturnType<typeof makeAgent>) => {
          const handle = createChannelHandler(agent, "linq");
          const pending: Promise<unknown>[] = [];
          const response = await handle(signedWebhook(payload), {
            waitUntil: (task) => void pending.push(task),
          });
          expect(response.status).toBe(200);
          await Promise.all(pending);
        };

        await deliver(firstAgent);
        await deliver(secondAgent);

        expect(turns).toBe(1);
      } finally {
        await secondAgent.close();
        await firstAgent.close();
      }
    },
    60_000,
  );
});

function signedWebhook(payload: unknown): Request {
  const body = JSON.stringify(payload);
  const timestamp = Math.floor(Date.now() / 1000);
  const id = "linq-webhook-retry";
  const signature = createHmac("sha256", SIGNING_KEY)
    .update(`${id}.${timestamp}.${body}`)
    .digest("base64");
  return new Request("https://agent.example.com/eve/v1/linq", {
    body,
    headers: {
      "content-type": "application/json",
      "webhook-id": id,
      "webhook-signature": `v1,${signature}`,
      "webhook-timestamp": String(timestamp),
    },
    method: "POST",
  });
}
