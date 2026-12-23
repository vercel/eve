import { MockLanguageModelV4 } from "ai/test";
import type { LanguageModelV4Prompt } from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";

import { createChannelAddress } from "#channel/channel-address.js";
import { startsReplyTurn } from "#channel/reply-turn.js";
import { createSession } from "#channel/session.js";
import { SessionNotActiveError } from "#shared/session-not-active-error.js";
import type { Runtime } from "#channel/types.js";
import { defineDynamic } from "#dynamic/definition.js";
import { createEmbeddedRuntime } from "#hosts/runtime/channel-route.js";
import { createAgent } from "#hosts/runtime/server-runtime.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { textStreamResult } from "#testing/scripted-model.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { delivery } from "#protocol/session-projection/public-view.js";
import { createStreamChecker, type Violation } from "#protocol/session-events/checker.js";
import { isStoredLine } from "#protocol/session-events/envelope.js";
import { schemaViolation } from "#protocol/session-events/schemas.js";
import { defineHook } from "#definitions/authoring/hook.js";

const REPLY = "Bob from support here: your refund went out today.";

async function recorded(runtime: Runtime, sessionId: string): Promise<SessionStreamEvent[]> {
  const reader = (await runtime.getEventStream(sessionId, { follow: false })).getReader();
  const events: SessionStreamEvent[] = [];
  for (let next = await reader.read(); !next.done; next = await reader.read())
    events.push(next.value);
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

async function takeover(runtime: Runtime, token: string, prompts: LanguageModelV4Prompt[]) {
  const alice = createChannelAddress({
    adapter: { kind: "http" },
    channelName: "http",
    continuationToken: token,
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
  return {
    asked,
    callsAfterReply,
    events: await recorded(runtime, asked.sessionId),
    followUp,
    replied,
    violations: await violations(runtime, asked.sessionId),
  };
}

describe("Session.reply()", () => {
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
        modelId: "direct-reply-scripted",
        provider: "eve-test",
      }),
    );
    const agent = createAgent({
      defaultTools: false,
      hooks: {
        record: defineHook({
          events: {
            "content.completed"(event) {
              if (event.data.phase === "reply" && typeof event.data.value === "string")
                posted.push(event.data.value);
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
      model: defineDynamic(() => ({ model, modelContextWindowTokens: 200_000 })),
      name: "direct-reply",
    });
    const inProcess = createEmbeddedRuntime(agent);
    try {
      const run = await takeover(inProcess, "alice-reply-in-process", prompts);

      expect(run.replied).toMatchObject({ reply: REPLY, status: "completed" });
      expect(run.callsAfterReply).toBe(1);
      expect(posted).toEqual(["The model answers.", REPLY, "The model answers."]);
      expect(assistantTexts(prompts[1]!)).toContain(REPLY);
      expect(replyTurns).toEqual([false, true, false]);
      expect(replyDeliveries).toEqual([false, true, false]);
      expect(
        run.events.filter((event) => event.type === "delivery.admitted" && event.data.reply),
      ).toHaveLength(1);
      const reply = run.events.find(
        (event) => event.type === "content.completed" && event.data.value === REPLY,
      );
      expect(reply).toMatchObject({ data: { kind: "text", phase: "reply" } });
      expect(reply?.data).not.toHaveProperty("runId");
      expect(run.violations).toEqual([]);
    } finally {
      await agent.close();
    }
  });

  it("lets a hook stop a reply before it posts", async () => {
    const posted: string[] = [];
    let withdraw = false;
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async () => textStreamResult("The model answers."),
      }),
    );
    const agent = createAgent({
      defaultTools: false,
      hooks: {
        gate: defineHook({
          events: {
            "turn.started"(_event, ctx) {
              if (withdraw) ctx.cancel("Bob withdrew the reply.");
            },
            "content.completed"(event) {
              if (event.data.phase === "reply" && typeof event.data.value === "string")
                posted.push(event.data.value);
            },
          },
        }),
      },
      model,
      modelContextWindowTokens: 200_000,
      name: "direct-reply-withdrawn",
    });
    const inProcess = createEmbeddedRuntime(agent);
    try {
      const alice = createChannelAddress({
        adapter: { kind: "http" },
        channelName: "http",
        continuationToken: "alice-reply-withdrawn",
        runtime: inProcess,
      });
      const asked = await (await alice.send("Alice asks for an update.", { auth: null })).result();
      withdraw = true;
      const replied = await (
        await createSession(asked.sessionId, inProcess).reply(REPLY, { auth: null })
      ).result();

      expect(replied.status).toBe("cancelled");
      expect(posted).not.toContain(REPLY);
      expect(await violations(inProcess, asked.sessionId)).toEqual([]);
    } finally {
      await agent.close();
    }
  });

  it.each(["turn.started", "delivery.consumed"] as const)(
    "fails a reply before posting when a %s hook throws",
    async (hookEvent) => {
      const posted: string[] = [];
      let rejectReply = false;
      const model = markMockModel(
        new MockLanguageModelV4({
          doStream: async () => textStreamResult("The model answers."),
        }),
      );
      const agent = createAgent({
        defaultTools: false,
        hooks: {
          gate: defineHook({
            events: {
              [hookEvent]() {
                if (rejectReply) throw new Error("audit gate rejected the reply");
              },
              "content.completed"(event) {
                if (event.data.phase === "reply" && typeof event.data.value === "string")
                  posted.push(event.data.value);
              },
            },
          }),
        },
        model,
        modelContextWindowTokens: 200_000,
        name: `direct-reply-hook-throws-${hookEvent}`,
      });
      const inProcess = createEmbeddedRuntime(agent);
      try {
        const alice = createChannelAddress({
          adapter: { kind: "http" },
          channelName: "http",
          continuationToken: `alice-reply-hook-throws-${hookEvent}`,
          runtime: inProcess,
        });
        const asked = await (
          await alice.send("Alice asks for an update.", { auth: null })
        ).result();
        rejectReply = true;
        const replied = await (
          await createSession(asked.sessionId, inProcess).reply(REPLY, { auth: null })
        ).result();

        expect(replied.status).toBe("failed");
        expect(posted).not.toContain(REPLY);
        const events = await recorded(inProcess, asked.sessionId);
        expect(
          events.some((event) => event.type === "content.completed" && event.data.value === REPLY),
        ).toBe(false);
        expect(await violations(inProcess, asked.sessionId)).toEqual([]);
      } finally {
        await agent.close();
      }
    },
  );

  it("rejects empty text and sessions that aren't active", async () => {
    const agent = createAgent({
      defaultTools: false,
      model: markMockModel(new MockLanguageModelV4()),
      modelContextWindowTokens: 200_000,
      name: "direct-reply-inactive",
    });
    const inProcess = createEmbeddedRuntime(agent);
    try {
      const session = createSession("session_unknown", inProcess);
      await expect(session.reply("  ", { auth: null })).rejects.toThrow(
        "reply() requires nonempty text.",
      );
      await expect(session.reply(REPLY, { auth: null })).rejects.toBeInstanceOf(
        SessionNotActiveError,
      );
    } finally {
      await agent.close();
    }
  });
});
