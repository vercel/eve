import { MockLanguageModelV4 } from "ai/test";
import type { LanguageModelV4Prompt } from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";

import { createChannelAddress } from "#channel/channel-address.js";
import { startsReplyTurn } from "#channel/reply-turn.js";
import { createSession } from "#channel/session.js";
import type { Runtime } from "#channel/types.js";
import { defineAgent } from "#definitions/authoring/agent.js";
import { defineHook } from "#definitions/authoring/hook.js";
import { defineDynamic } from "#dynamic/definition.js";
import { createDualHostedRuntime } from "#hosts/world/hosted-runtime.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { createStreamChecker, type Violation } from "#protocol/session-events/checker.js";
import { isStoredLine } from "#protocol/session-events/envelope.js";
import { schemaViolation } from "#protocol/session-events/schemas.js";
import { delivery } from "#protocol/session-projection/public-view.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#execution/session/runtime-artifacts-source.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { textStreamResult } from "#testing/scripted-model.js";

const REPLY = "Bob from support here: your refund went out today.";

async function recorded(runtime: Runtime, sessionId: string): Promise<SessionStreamEvent[]> {
  const reader = (await runtime.getEventStream(sessionId, { follow: false })).getReader();
  const events: SessionStreamEvent[] = [];
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    events.push(next.value);
  }
  return events;
}

async function violations(runtime: Runtime, sessionId: string): Promise<Violation[]> {
  const checker = createStreamChecker({ validate: schemaViolation });
  const found: Violation[] = [];
  let position = 0;
  for await (const record of await runtime.getLineStream(sessionId, { follow: false })) {
    if (!isStoredLine(record)) throw new Error(`Line ${position} isn't a stored line.`);
    found.push(...checker.check(record, position++));
  }
  return found;
}

function assistantTexts(prompt: LanguageModelV4Prompt): string[] {
  return prompt.flatMap((message) =>
    message.role === "assistant"
      ? message.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
      : [],
  );
}

describe("Session.reply() on Workflow runtime", () => {
  it("delivers literal text as its own turn without a model call, and later turns see it", async () => {
    const prompts: LanguageModelV4Prompt[] = [];
    const posted: string[] = [];
    const replyTurns: boolean[] = [];
    const replyDeliveries: boolean[] = [];
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async ({ prompt }) => {
          prompts.push(prompt);
          return textStreamResult("The model answers.");
        },
        modelId: "direct-reply-workflow-scripted",
        provider: "eve-test",
      }),
    );
    const test = await createTestRuntime({
      agent: {
        definition: defineAgent({
          model: defineDynamic(() => ({ model, modelContextWindowTokens: 200_000 })),
        }),
        name: "direct-reply-workflow",
      },
      hooks: {
        record: defineHook({
          events: {
            "content.completed"(event) {
              if (event.data.phase === "reply" && typeof event.data.value === "string") {
                posted.push(event.data.value);
              }
            },
            "delivery.consumed"(event, ctx) {
              replyDeliveries.push(delivery(ctx.view, event.data.deliveryId)?.reply === true);
            },
            "turn.started"(event, ctx) {
              replyTurns.push(startsReplyTurn(event, ctx.view));
            },
          },
        }),
      },
    });
    await test.run(async () => {
      const runtime = createDualHostedRuntime({
        compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      });
      try {
        const alice = createChannelAddress({
          adapter: { kind: "http" },
          channelName: "http",
          continuationToken: "alice-reply-workflow",
          runtime,
        });
        const asked = await (
          await alice.send("Alice asks where her refund is.", { auth: null })
        ).result();
        const replied = await (
          await createSession(asked.sessionId, runtime).reply(REPLY, { auth: null })
        ).result();
        const callsAfterReply = prompts.length;
        const followUp = await (await alice.send("Alice thanks Bob.", { auth: null })).result();

        expect(replied).toMatchObject({ reply: REPLY, status: "completed" });
        expect(callsAfterReply).toBe(1);
        expect(followUp.status).toBe("completed");
        expect(posted).toEqual(["The model answers.", REPLY, "The model answers."]);
        expect(assistantTexts(prompts[1]!)).toContain(REPLY);
        expect(replyTurns).toEqual([false, true, false]);
        expect(replyDeliveries).toEqual([false, true, false]);
        const events = await recorded(runtime, asked.sessionId);
        expect(
          events.filter((event) => event.type === "delivery.admitted" && event.data.reply),
        ).toHaveLength(1);
        expect(await violations(runtime, asked.sessionId)).toEqual([]);
      } finally {
        await runtime.close();
      }
    });
  });
});
