import { APICallError, type LanguageModel } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { conversationOf } from "#client/conversation.js";
import type { EveToolPart } from "#client/message-types.js";
import type { HostPorts } from "#context/core-host.js";
import { ParentSessionKey } from "#context/keys.js";
import { registerSemanticErrorRules } from "#execution/model-port/semantic-errors/index.js";
import { GATEWAY_RULES } from "#execution/model-port/semantic-errors/rules/gateway.js";
import { eventsOf } from "#harness/publication.js";
import type { SessionEvent, SessionStreamEvent } from "#protocol/session-event.js";
import { viewOfEvents } from "#protocol/session-projection/fold-events.js";
import { failure } from "#protocol/session-projection/ui-selectors.js";
import {
  ALICE,
  BOB,
  coreTestSession,
  expectReadersAgree,
  finishChunk as finish,
  gate,
  heldReply,
  heldStream,
  ofType,
  scriptedEdgeModel as scriptedModel,
  settlements,
  streamChunks,
  turnOutcomes,
  type CoreTestSession,
} from "#testing/core-session.js";
import { defineHarness, type Harness } from "#shared/harness-definition.js";
import { always } from "#tools/approval/policies.js";
import { defineTool } from "#tools/definition.js";

beforeAll(() => {
  registerSemanticErrorRules(GATEWAY_RULES);
});

async function readAllEvents(session: CoreTestSession): Promise<SessionStreamEvent[]> {
  const events = await session.readEvents();
  expectReadersAgree(events);
  return events;
}

type ToolSpec = {
  readonly name: string;
  readonly approval?: boolean;
  readonly inputSchema?: z.ZodType;
  readonly execute?: (input: unknown) => unknown;
};

function openEdgeSession(
  sessionId: string,
  options: {
    readonly eagerToolExecution?: boolean;
    readonly harness?: Harness;
    readonly hostPorts?: HostPorts;
    readonly model: LanguageModel;
    readonly onEvent?: (event: SessionEvent) => void;
    readonly tools?: readonly ToolSpec[];
  },
) {
  const ran: string[] = [];
  const tools = Object.fromEntries(
    (options.tools ?? []).map((t) => [
      t.name,
      defineTool({
        approval: t.approval === true ? always() : undefined,
        description: `Run ${t.name}.`,
        execute: async (input) => {
          ran.push(t.name);
          return t.execute === undefined ? { ran: t.name } : await t.execute(input);
        },
        inputSchema: t.inputSchema ?? z.object({}).passthrough(),
      }),
    ]),
  );
  const session = coreTestSession({
    agent: {
      defaultTools: false,
      ...(options.eagerToolExecution === true && { eagerToolExecution: true }),
      ...(options.harness !== undefined && { harness: options.harness }),
      model: options.model,
      modelContextWindowTokens: 200_000,
      tools,
    },
    ...(options.hostPorts !== undefined && { hostPorts: options.hostPorts }),
    ...(options.onEvent !== undefined && {
      onEvent: (pub) => {
        for (const e of eventsOf(pub)) options.onEvent?.(e);
      },
    }),
    sessionId,
  });
  return { ran, session };
}

describe("core edge cases: tools that go wrong", () => {
  it("fails a call whose tool throws, and the model carries on to a reply", async () => {
    const { session } = openEdgeSession("edge-tool-throws", {
      model: scriptedModel(({ results }) =>
        results.length === 0
          ? [{ toolCallId: "call_weather", toolName: "weather" }]
          : "Sorry, no weather.",
      ),
      tools: [
        {
          execute: () => {
            throw new Error("Weather service is down");
          },
          name: "weather",
        },
      ],
    });
    await session.send("Look up the weather.");
    const events = await readAllEvents(session);
    expect(ofType(events, "call.settled")[0]?.data).toMatchObject({
      callId: "call_weather",
      outcome: "failed",
    });
    expect(turnOutcomes(events)).toEqual(["turn_0:completed"]);
  });

  it.each([
    {
      call: { input: { town: 3 }, toolName: "weather" },
      error: /city/,
      errorName: "AI_InvalidToolInputError",
      name: "input the tool's schema rejects",
    },
    {
      call: { input: "{not json", toolName: "weather" },
      error: /JSON|city|Invalid/i,
      errorName: "AI_InvalidToolInputError",
      name: "malformed JSON input",
    },
    {
      call: { input: "", toolName: "weather" },
      error: /city|Invalid/i,
      errorName: "AI_InvalidToolInputError",
      name: "empty string input for required schema",
    },
    {
      call: { toolName: "teleport" },
      error: /teleport/,
      errorName: "AI_NoSuchToolError",
      name: "a tool the agent doesn't have",
    },
  ])(
    "tells the model about a call with $name, and runs nothing",
    async ({ call, error, errorName }) => {
      const told: unknown[] = [];
      const { ran, session } = openEdgeSession(`edge-unrunnable-${call.toolName}`, {
        model: scriptedModel(({ results }) => {
          if (results.length === 0) return [{ ...call, toolCallId: "call_bad" }];
          told.push(...results.map((r) => r.output));
          return "I couldn't look that up.";
        }),
        tools: [{ inputSchema: z.object({ city: z.string() }).strict(), name: "weather" }],
      });
      await session.send("Look up the weather.");
      const events = await readAllEvents(session);
      expect(ran).toEqual([]);
      expect(JSON.stringify(told)).toMatch(error);
      expect(ofType(events, "call.requested").map((e) => e.data)).toEqual([
        expect.objectContaining({
          callId: "call_bad",
          capability: { kind: "tool", name: call.toolName },
          inputError: { code: "INVALID_TOOL_INPUT", message: expect.stringMatching(error) },
        }),
      ]);
      expect(ofType(events, "call.started")).toEqual([]);
      expect(ofType(events, "call.settled").map((e) => e.data)).toEqual([
        expect.objectContaining({
          callId: "call_bad",
          error: expect.objectContaining({
            message: expect.stringMatching(error),
            name: errorName,
          }),
          outcome: "failed",
        }),
      ]);
      expect(turnOutcomes(events)).toEqual(["turn_0:completed"]);
    },
  );

  it("handles raw malformed JSON wire tool-call strings without JSON-stringifying", async () => {
    let callCount = 0;
    const rawWireModel = new MockLanguageModelV4({
      doStream: async () => {
        callCount += 1;
        if (callCount === 1) {
          return streamChunks([
            {
              input: "{not valid json",
              toolCallId: "call_raw_malformed",
              toolName: "weather",
              type: "tool-call",
            },
            finish("tool-calls"),
          ]);
        }
        return streamChunks([
          { id: "t1", type: "text-start" },
          { delta: "Recovered from malformed wire JSON.", id: "t1", type: "text-delta" },
          { id: "t1", type: "text-end" },
          finish("stop"),
        ]);
      },
    });
    const { ran, session } = openEdgeSession("edge-raw-malformed-json", {
      model: rawWireModel,
      tools: [{ inputSchema: z.object({ city: z.string() }).strict(), name: "weather" }],
    });
    await session.send("Check weather.");
    const events = await readAllEvents(session);
    expect(ran).toEqual([]);
    expect(ofType(events, "call.settled").map((e) => e.data)).toEqual([
      expect.objectContaining({
        callId: "call_raw_malformed",
        error: expect.objectContaining({ name: "AI_InvalidToolInputError" }),
        outcome: "failed",
      }),
    ]);
    expect(turnOutcomes(events)).toEqual(["turn_0:completed"]);
  });

  it("runs two calls one response gives the same id as two calls", async () => {
    const { ran, session } = openEdgeSession("edge-duplicate-ids", {
      model: scriptedModel(({ results }) =>
        results.length === 0
          ? [
              { input: { city: "Oslo" }, toolCallId: "call_0", toolName: "weather" },
              { input: { city: "Rome" }, toolCallId: "call_0", toolName: "weather" },
            ]
          : `Got ${results.length} results.`,
      ),
      tools: [{ execute: (input) => input, name: "weather" }],
    });
    await session.send("Check both cities.");
    const events = await readAllEvents(session);
    expect(ran).toEqual(["weather", "weather"]);
    expect(settlements(events).sort()).toEqual(["call_0:completed", "call_0_2:completed"]);
    expect(ofType(events, "content.completed").at(-1)?.data).toMatchObject({
      value: "Got 2 results.",
    });
  });
});

describe("core edge cases: calls in flight", () => {
  it("settles a batch whose calls fail, run and wait on a person, each on its own", async () => {
    const { ran, session } = openEdgeSession("edge-mixed-batch", {
      model: scriptedModel(({ results }) =>
        results.length === 0
          ? [
              { toolCallId: "call_check", toolName: "check" },
              { toolCallId: "call_broken", toolName: "broken" },
              { toolCallId: "call_deploy", toolName: "deploy" },
            ]
          : `Done with ${results.length} calls.`,
      ),
      tools: [
        { name: "check" },
        {
          execute: () => {
            throw new Error("Broken on purpose");
          },
          name: "broken",
        },
        { approval: true, name: "deploy" },
      ],
    });
    expect((await session.send("Check, break and deploy.")).status).toBe("parked");
    expect(settlements(await readAllEvents(session)).sort()).toEqual([
      "call_broken:failed",
      "call_check:completed",
    ]);
    const [req] = await session.pending();
    await session.answer(req!.interactionId, { optionId: "approve" });
    const events = await readAllEvents(session);
    expect(ran.sort()).toEqual(["broken", "check", "deploy"]);
    expect(settlements(events).sort()).toEqual([
      "call_broken:failed",
      "call_check:completed",
      "call_deploy:completed",
    ]);
    expect(ofType(events, "content.completed").at(-1)?.data).toMatchObject({
      value: "Done with 3 calls.",
    });
  });

  it("interrupts a running tool when the turn is cancelled, and drops its late result", async () => {
    const [started, finish] = [gate(), gate()];
    const { session } = openEdgeSession("edge-cancel-running-tool", {
      model: scriptedModel(({ results, said }) =>
        said("Status?")
          ? "Nothing is running."
          : results.length === 0
            ? [{ toolCallId: "call_long", toolName: "long_job" }]
            : "The job finished.",
      ),
      tools: [
        {
          execute: async () => {
            started.open();
            await finish.wait;
            return { finished: true };
          },
          name: "long_job",
        },
      ],
    });
    const running = session.send("Run the long job.");
    await started.wait;
    await session.cancel();
    finish.open();
    expect((await running).cancelled).toBe(true);
    await session.send("Status?");
    const events = await readAllEvents(session);
    expect(settlements(events)).toEqual(["call_long:interrupted"]);
    expect(turnOutcomes(events)).toEqual(["turn_0:cancelled", "turn_1:completed"]);
    expect(JSON.stringify(events)).not.toContain("The job finished.");
  });

  it("steers a model that hasn't started its reply toward the message that arrived", async () => {
    const [release, modelStarted] = [gate(), gate()];
    const replies: string[] = [];
    const { session } = openEdgeSession("edge-steer-before-output", {
      model: scriptedModel(({ said }, _raw, abortSignal) => {
        if (said("Make it short")) {
          replies.push("short");
          return "The end.";
        }
        replies.push("long");
        modelStarted.open();
        return heldReply("Once upon a time", release.wait, undefined, abortSignal);
      }),
    });
    try {
      const first = session.send("Write a long story.");
      await modelStarted.wait;
      await Promise.all([first, session.send("Make it short.")]);
    } finally {
      release.open();
    }
    const events = await readAllEvents(session);
    expect(replies).toEqual(["long", "short"]);
    expect(turnOutcomes(events)).toEqual(["turn_0:completed"]);
    expect(ofType(events, "delivery.consumed")).toHaveLength(2);
    expect(ofType(events, "content.completed").map((e) => e.data.value)).toEqual(["The end."]);
  });

  it("finishes a reply already streaming, and answers a message sent meanwhile in its own turn", async () => {
    const [release, streaming] = [gate(), gate()];
    const { session } = openEdgeSession("edge-steer-after-output", {
      model: scriptedModel(({ said }) =>
        said("Make it short")
          ? "The end."
          : heldReply(" there was a dragon.", release.wait, "Once"),
      ),
      onEvent: (e) => {
        if (e.type === "content.delta") streaming.open();
      },
    });
    const first = session.send("Write a long story.");
    await streaming.wait;
    const second = session.send("Make it short.");
    await session.waitPending();
    release.open();
    await Promise.all([first, second]);
    const events = await readAllEvents(session);
    expect(turnOutcomes(events)).toEqual(["turn_0:completed", "turn_1:completed"]);
    expect(ofType(events, "content.completed").map((e) => e.data.value)).toEqual([
      "Once there was a dragon.",
      "The end.",
    ]);
  });

  it("finishes a tool call whose input is streaming, and reads a message sent meanwhile after it runs", async () => {
    const [release, inputStarted] = [gate(), gate()];
    let writes = 0;
    let finalPrompt = "";
    const { ran, session } = openEdgeSession("edge-steer-during-tool-input", {
      model: scriptedModel((_, raw) => {
        if (raw.some((m) => m.role === "tool")) {
          finalPrompt = JSON.stringify(raw);
          return "Saved the script.";
        }
        writes += 1;
        return heldStream(
          [
            { type: "stream-start", warnings: [] },
            { id: "call_held", toolName: "write_file", type: "tool-input-start" },
            { delta: '{"contents":"#!/bin/sh', id: "call_held", type: "tool-input-delta" },
          ],
          release.wait,
          [
            { delta: '\\necho done"}', id: "call_held", type: "tool-input-delta" },
            { id: "call_held", type: "tool-input-end" },
            {
              input: '{"contents":"#!/bin/sh\\necho done"}',
              toolCallId: "call_held",
              toolName: "write_file",
              type: "tool-call",
            },
            finish("tool-calls"),
          ],
        );
      }),
      onEvent: (e) => {
        if (e.type === "call.input") inputStarted.open();
      },
      tools: [{ name: "write_file" }],
    });
    const first = session.send("Write a long script.");
    await inputStarted.wait;
    const followUp = session.send("Also add a comment at the top.");
    await session.waitPending();
    release.open();
    await Promise.all([first, followUp]);
    const events = await readAllEvents(session);
    expect(writes).toBe(1);
    expect(ran).toEqual(["write_file"]);
    expect(finalPrompt).toContain("Also add a comment at the top.");
    expect(turnOutcomes(events)).toEqual(["turn_0:completed"]);
  });

  it("stops a retried call that is only reasoning after a failed attempt streamed tool input", async () => {
    const [release, reasoningStarted] = [gate(), gate()];
    let attempts = 0;
    const { ran, session } = openEdgeSession("edge-steer-retry-after-tool-input", {
      model: scriptedModel(({ said }, raw, abortSignal) => {
        if (said("Skip the write")) return "Skipped the write.";
        if (raw.some((m) => m.role === "tool")) return "Saved the script.";
        attempts += 1;
        return attempts === 1
          ? streamChunks([
              { type: "stream-start", warnings: [] },
              { id: "call_failed_input", toolName: "write_file", type: "tool-input-start" },
              {
                delta: '{"contents":"#!/bin/sh',
                id: "call_failed_input",
                type: "tool-input-delta",
              },
              {
                error: {
                  code: "gateway_stream_terminated",
                  message: "Upstream stream ended before terminal chunk",
                  origin: "gateway",
                  upstream_finish_received: false,
                },
                type: "error",
              },
            ])
          : heldStream(
              [
                { type: "stream-start", warnings: [] },
                { id: "r_held", type: "reasoning-start" },
                { delta: "Planning the script", id: "r_held", type: "reasoning-delta" },
              ],
              release.wait,
              [
                { id: "r_held", type: "reasoning-end" },
                {
                  input: '{"contents":"#!/bin/sh\\necho done"}',
                  toolCallId: "call_after_reasoning",
                  toolName: "write_file",
                  type: "tool-call",
                },
                finish("tool-calls"),
              ],
              abortSignal,
            );
      }),
      onEvent: (e) => {
        if (e.type === "content.delta" && e.data.kind === "reasoning") reasoningStarted.open();
      },
      tools: [{ name: "write_file" }],
    });
    try {
      const first = session.send("Write a long script.");
      await reasoningStarted.wait;
      await Promise.all([first, session.send("Skip the write.")]);
    } finally {
      release.open();
    }
    const events = await readAllEvents(session);
    expect(attempts).toBe(2);
    expect(ran).toEqual([]);
    expect(turnOutcomes(events)).toEqual(["turn_0:completed"]);
    expect(
      ofType(events, "content.completed")
        .filter((e) => e.data.kind === "text")
        .map((e) => e.data.value),
    ).toEqual(["Skipped the write."]);
  });
});

describe("core edge cases: approvals off the happy path", () => {
  it("keeps the owner's standing answer through repeated refusals of another person's batch answer", async () => {
    const { ran, session } = openEdgeSession("edge-refused-batch", {
      model: scriptedModel(({ results }) =>
        results.length === 0
          ? [
              { toolCallId: "call_a", toolName: "deploy" },
              { toolCallId: "call_b", toolName: "deploy" },
            ]
          : "Deployed.",
      ),
      tools: [{ approval: true, name: "deploy" }],
    });
    await session.send("Deploy twice.", { auth: ALICE });
    const [first, second] = (await session.pending()).map((r) => r.interactionId);
    expect((await session.answer(first!, { optionId: "approve" }, { auth: ALICE })).status).toBe(
      "parked",
    );
    expect((await session.answer(second!, { optionId: "approve" }, { auth: BOB })).status).toBe(
      "parked",
    );
    expect((await session.answer(second!, { optionId: "approve" }, { auth: BOB })).status).toBe(
      "parked",
    );
    expect((await session.answer(second!, { optionId: "approve" }, { auth: ALICE })).status).toBe(
      "idle",
    );
    const events = await readAllEvents(session);
    expect(ran).toEqual(["deploy", "deploy"]);
    expect(turnOutcomes(events)).toEqual(["turn_0:completed"]);
    const refused = ofType(events, "delivery.settled").filter((e) => e.data.outcome === "refused");
    expect(refused).toHaveLength(2);
    expect(new Set(refused.map((e) => e.data.deliveryId)).size).toBe(2);
  });

  it("waits on the next approvals after a message steered past the last ones", async () => {
    let asked = 0;
    const { ran, session } = openEdgeSession("edge-steer-then-ask", {
      model: scriptedModel(({ results }) => {
        if (results.length === 0 || asked === 1) {
          asked += 1;
          return [
            { toolCallId: `call_${asked}a`, toolName: "deploy" },
            { toolCallId: `call_${asked}b`, toolName: "deploy" },
          ];
        }
        return "Deployed.";
      }),
      tools: [{ approval: true, name: "deploy" }],
    });
    await session.send("Deploy twice.", { auth: ALICE });
    const [first] = await session.pending();
    await session.answer(first!.interactionId, { optionId: "approve" }, { auth: ALICE });
    expect(
      (await session.send("Actually, go ahead with what you have.", { auth: ALICE })).status,
    ).toBe("parked");
    const events = await readAllEvents(session);
    expect(ran).toEqual(["deploy"]);
    expect(ofType(events, "interaction.opened")).toHaveLength(4);
    expect(ofType(events, "turn.paused").at(-1)?.data.awaiting).toHaveLength(2);
  });

  it("cancels a turn waiting on approval: the request closes, a late answer runs nothing", async () => {
    const { ran, session } = openEdgeSession("edge-approval-then-cancel", {
      model: scriptedModel(({ results, said }) =>
        said("Never mind")
          ? "Okay, stopping."
          : said("requestId")
            ? "That was already done."
            : results.length > 0
              ? "Deployed."
              : [{ toolCallId: "call_deploy", toolName: "deploy" }],
      ),
      tools: [{ approval: true, name: "deploy" }],
    });
    await session.send("Deploy it.", { auth: ALICE });
    const [approval] = await session.pending();
    await session.cancel();
    await session.answer(approval!.interactionId, { optionId: "approve" }, { auth: ALICE });
    await session.send("Never mind, how are you?", { auth: ALICE });
    const events = await readAllEvents(session);
    expect(ran).toEqual([]);
    expect(turnOutcomes(events)).toEqual([
      "turn_0:cancelled",
      "turn_1:completed",
      "turn_2:completed",
    ]);
    expect(settlements(events)).toEqual(["call_deploy:interrupted"]);
    expect(ofType(events, "interaction.settled").map((e) => e.data.outcome)).toEqual([
      "interrupted",
    ]);
    expect(ofType(events, "response.submitted")).toEqual([]);
  });

  it("ends a session reset while an approval waits, closing everything it held open", async () => {
    const { ran, session } = openEdgeSession("edge-approval-then-reset", {
      model: scriptedModel(() => [{ toolCallId: "call_deploy", toolName: "deploy" }]),
      tools: [{ approval: true, name: "deploy" }],
    });
    await session.send("Deploy it.");
    expect((await session.end("start over")).exit?.kind).toBe("ended");
    const events = await readAllEvents(session);
    expect(ran).toEqual([]);
    expect(turnOutcomes(events)).toEqual(["turn_0:cancelled"]);
    expect(ofType(events, "session.ended")).toHaveLength(1);
    expect(events.at(-1)?.type).toBe("session.ended");
  });
});

describe("core edge cases: models that fail and controls", () => {
  it.each([
    { attempts: 1, delegated: false, outcome: "completed" },
    { attempts: 4, delegated: true, outcome: "failed" },
  ] as const)(
    "handles an empty stop response with delegated=$delegated",
    async ({ attempts, delegated, outcome }) => {
      let calls = 0;
      const { session } = openEdgeSession(`empty-stop-${delegated ? "child" : "root"}`, {
        ...(delegated && {
          hostPorts: {
            host: {
              stepLifecycle: {
                seedContext: (ctx) =>
                  ctx.set(ParentSessionKey, {
                    callId: "summary",
                    rootSessionId: "parent",
                    sessionId: "parent",
                    turn: { id: "parent-turn", sequence: 1 },
                  }),
              },
            },
          },
        }),
        model: scriptedModel(() => ((calls += 1), "")),
      });
      await session.send("Alice asks for the weekly summary.");
      const events = await readAllEvents(session);
      expect(ofType(events, "turn.settled")[0]?.data).toMatchObject({ outcome });
      expect(calls).toBe(attempts);
    },
  );

  it("reissues an empty stop in a root session when allowEmptyStop is false without committing empty history", async () => {
    let calls = 0;
    const prompts: string[] = [];
    const { session } = openEdgeSession("empty-stop-root-opt-in-recover", {
      harness: defineHarness({
        request: async (_ctx, below) => ({ ...(await below()), allowEmptyStop: false }),
      }),
      model: scriptedModel((_turn, raw) => {
        calls += 1;
        prompts.push(JSON.stringify(raw));
        if (calls === 1) {
          return streamChunks([
            { type: "stream-start", warnings: [] },
            { id: "r_1", type: "reasoning-start" },
            { delta: "Check the Q3 metrics first.", id: "r_1", type: "reasoning-delta" },
            { id: "r_1", type: "reasoning-end" },
            finish("stop"),
          ]);
        }
        return "Here is the Q3 summary.";
      }),
    });

    const result = await session.send("Summarize Q3.");
    expect(result.settledTurn?.output).toBe("Here is the Q3 summary.");
    expect(calls).toBe(2);
    expect(prompts[1]).toContain("Check the Q3 metrics first.");
    const events = await readAllEvents(session);
    expect(turnOutcomes(events)).toEqual(["turn_0:completed"]);
    expect(ofType(events, "model.settled").map((e) => e.data.outcome)).toEqual([
      "abandoned",
      "completed",
    ]);
    const assistantReplies = conversationOf(events).messages.filter((m) => m.role === "assistant");
    expect(assistantReplies).toHaveLength(1);
    expect(assistantReplies[0]?.parts).toMatchObject([
      { state: "done", text: "Here is the Q3 summary.", type: "text" },
    ]);
  });

  it("fails the turn after exhausting retries when a root session sets allowEmptyStop to false via request or call", async () => {
    let calls = 0;
    const { session } = openEdgeSession("empty-stop-root-opt-in-exhausted", {
      harness: defineHarness({
        call: (_ctx, below) => below({ allowEmptyStop: false }),
      }),
      model: scriptedModel(() => ((calls += 1), "")),
    });

    const result = await session.send("Summarize Q3.");
    expect(result.settledTurn?.isError).toBe(true);
    expect(calls).toBe(4);
    const events = await readAllEvents(session);
    expect(turnOutcomes(events)).toEqual(["turn_0:failed"]);
    expect(ofType(events, "session.ended")).toEqual([]);
  });

  it("abandons the calls a dropped response streamed, and the retry's calls run once", async () => {
    let attempts = 0;
    const { ran, session } = openEdgeSession("edge-dropped-response", {
      model: scriptedModel(({ results }) => {
        if (results.length > 0) return "It's sunny.";
        attempts += 1;
        return attempts === 1
          ? streamChunks([
              { type: "stream-start", warnings: [] },
              { input: "{}", toolCallId: "call_first", toolName: "weather", type: "tool-call" },
              {
                error: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
                type: "error",
              },
            ])
          : [{ toolCallId: "call_second", toolName: "weather" }];
      }),
      tools: [{ name: "weather" }],
    });
    await session.send("Look up the weather.");
    const events = await readAllEvents(session);
    expect(ran).toEqual(["weather"]);
    expect(settlements(events)).toEqual(["call_first:abandoned", "call_second:completed"]);
    expect(turnOutcomes(events)).toEqual(["turn_0:completed"]);
    const calls = conversationOf(events)
      .messages.flatMap((m) => m.parts)
      .filter((p): p is EveToolPart => p.type === "tool");
    expect(calls.map((p) => p.callId)).toEqual(["call_second"]);
  });

  it("notes completed eager calls from a dropped response on retry when eagerToolExecution is enabled", async () => {
    let attempts = 0;
    const toolStarted = gate();
    const { ran, session } = openEdgeSession("edge-dropped-response-eager", {
      eagerToolExecution: true,
      model: scriptedModel(({ results, said }) => {
        if (said("interrupted your previous attempt") && said("weather")) return "It's sunny.";
        if (results.length > 0) return "Fallback.";
        attempts += 1;
        return attempts > 1
          ? [{ toolCallId: "call_second", toolName: "weather" }]
          : heldStream(
              [
                { type: "stream-start", warnings: [] },
                { input: "{}", toolCallId: "call_first", toolName: "weather", type: "tool-call" },
              ],
              toolStarted.wait,
              [
                {
                  error: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
                  type: "error",
                },
              ],
            );
      }),
      tools: [{ execute: () => (toolStarted.open(), { ran: "weather" }), name: "weather" }],
    });
    await session.send("Look up the weather.");
    const events = await readAllEvents(session);
    expect(attempts).toBe(1);
    expect(ran).toEqual(["weather"]);
    expect(settlements(events)).toEqual(["call_first:completed"]);
    expect(turnOutcomes(events)).toEqual(["turn_0:completed"]);
    expect(
      conversationOf(events)
        .messages.flatMap((m) => m.parts)
        .filter((p) => p.type === "text")
        .map((p) => p.text),
    ).toContain("It's sunny.");
  });

  it("drops a refused turn's input from history, and keeps the input of a turn that failed otherwise", async () => {
    let nextPrompt = "";
    const { session } = openEdgeSession("edge-model-refused", {
      model: scriptedModel(({ said }, raw) => {
        if (said("pricing")) return ((nextPrompt = JSON.stringify(raw)), "Usage-based.");
        if (said("incident report")) {
          return streamChunks([
            { type: "stream-start", warnings: [] },
            { id: "p", type: "text-start" },
            { delta: "The report says", id: "p", type: "text-delta" },
            { id: "p", type: "text-end" },
            finish("content-filter"),
          ]);
        }
        throw Object.assign(new Error("Payment required"), { statusCode: 402 });
      }),
    });
    await session.send("Alice asks about the release.");
    await session.send("Alice pastes the incident report.");
    await session.send("Alice pastes the incident report again.");
    await session.send("Alice asks about pricing.");
    const events = await readAllEvents(session);
    expect(turnOutcomes(events)).toEqual([
      "turn_0:failed",
      "turn_1:failed",
      "turn_2:failed",
      "turn_3:completed",
    ]);
    expect(nextPrompt).toContain("Alice asks about the release.");
    expect(nextPrompt).toContain("Alice asks about pricing.");
    expect(nextPrompt).not.toContain("incident report");
    expect(nextPrompt).not.toContain("The report says");
    expect(nextPrompt.split("The model provider refused a response in this turn")).toHaveLength(2);
  });

  it("keeps the record of a call a refused turn already ran", async () => {
    let sends = 0;
    let nextPrompt = "";
    const { session } = openEdgeSession("edge-refused-after-tool", {
      model: scriptedModel(({ results, said }, raw) => {
        if (said("did it go out")) return ((nextPrompt = JSON.stringify(raw)), "Checking.");
        if (results.length === 0) return [{ toolCallId: "call_send", toolName: "send_invoice" }];
        return streamChunks([{ type: "stream-start", warnings: [] }, finish("content-filter")]);
      }),
      tools: [{ execute: () => ({ sent: ++sends }), name: "send_invoice" }],
    });
    await session.send("Alice asks to send the March invoice to Bob.");
    await session.send("Alice asks: did it go out?");
    const events = await readAllEvents(session);
    expect(turnOutcomes(events)).toEqual(["turn_0:failed", "turn_1:completed"]);
    expect(sends).toBe(1);
    expect(nextPrompt).toContain("call_send");
    expect(nextPrompt).toContain('"sent":1');
    expect(nextPrompt).not.toContain("March invoice");
    expect(nextPrompt.indexOf("The model provider refused")).toBeLessThan(
      nextPrompt.indexOf("call_send"),
    );
  });

  it("fails the turn when the account can't pay, and the session takes the next message", async () => {
    let declined = false;
    const { session } = openEdgeSession("edge-model-unpaid", {
      model: scriptedModel(({ said }) => {
        if (said("again") && declined) return "I'm back.";
        declined = true;
        throw Object.assign(new Error("Payment required"), { statusCode: 402 });
      }),
    });
    await session.send("Hello?");
    await session.send("Try again.");
    const events = await readAllEvents(session);
    expect(turnOutcomes(events)).toEqual(["turn_0:failed", "turn_1:completed"]);
    expect(ofType(events, "session.ended")).toEqual([]);
  });

  it.each([
    {
      id: "cyber-policy",
      refuse: () => {
        const message = "This content was flagged for possible cybersecurity risk.";
        return streamChunks([
          { type: "stream-start", warnings: [] },
          {
            error: {
              code: "cyber_policy",
              data: {
                error: { code: "cyber_policy", message, type: "invalid_request" },
                type: "error",
              },
              isRetryable: false,
              message,
              statusCode: 400,
              type: "invalid_request",
            },
            type: "error",
          },
        ]);
      },
      refusedNeedle: "scan my own server",
      refusedPrompt: "How do I scan my own server for open ports?",
      title: "a streamed cyber_policy error",
    },
    {
      id: "invalid-prompt",
      refuse: () => {
        const message =
          "Invalid prompt: your prompt was flagged as potentially violating our usage policy.";
        const body = { error: { code: "invalid_prompt", message, type: "invalid_request_error" } };
        throw new APICallError({
          data: body,
          isRetryable: false,
          message,
          requestBodyValues: {},
          responseBody: JSON.stringify(body),
          statusCode: 400,
          url: "https://api.openai.com/v1/responses",
        });
      },
      refusedNeedle: "triggers the provider policy filter",
      refusedPrompt: "A prompt that triggers the provider policy filter.",
      title: "an HTTP 400 invalid_prompt APICallError",
    },
  ])(
    "fails the turn when the provider refuses a prompt with $title, and the session takes the next message",
    async ({ id, refuse, refusedNeedle, refusedPrompt }) => {
      let nextPrompt = "";
      const { session } = openEdgeSession(`edge-model-${id}`, {
        model: scriptedModel(({ said }, raw) => {
          if (said("sandbox")) return "An isolated VM.";
          if (said("pricing")) return ((nextPrompt = JSON.stringify(raw)), "Usage-based.");
          return refuse();
        }),
      });
      await session.send("What is a sandbox?");
      await session.send(refusedPrompt);
      await session.send("How does pricing work?");
      const events = await readAllEvents(session);
      expect(turnOutcomes(events)).toEqual([
        "turn_0:completed",
        "turn_1:failed",
        "turn_2:completed",
      ]);
      expect(ofType(events, "session.ended")).toEqual([]);
      expect(nextPrompt).toContain("What is a sandbox?");
      expect(nextPrompt).toContain("An isolated VM.");
      expect(nextPrompt).toContain("How does pricing work?");
      expect(nextPrompt).not.toContain(refusedNeedle);
    },
  );

  it("keeps the session open on a first 401 and recovers once credentials work", async () => {
    let calls = 0;
    const { session } = openEdgeSession("edge-model-unauthorized-recovers", {
      model: scriptedModel(() => {
        calls += 1;
        if (calls === 1) throw Object.assign(new Error("Invalid API key"), { statusCode: 401 });
        return "Credentials restored.";
      }),
    });

    const first = await session.send("Hello?");
    expect(first.exit?.kind).toBe("settled");
    expect(first.settledTurn?.isError).toBe(true);

    const second = await session.send("Try again.");
    expect(second.settledTurn?.output).toBe("Credentials restored.");

    const events = await readAllEvents(session);
    expect(turnOutcomes(events)).toEqual(["turn_0:failed", "turn_1:completed"]);
    expect(ofType(events, "session.ended")).toEqual([]);
    expect(failure(viewOfEvents(events).view, "turn_0")?.message).toContain("Invalid API key");
  });

  it("escalates to session.ended on the fourth consecutive failed turn and resets the streak on completion", async () => {
    let shouldFail = true;
    const { session } = openEdgeSession("edge-model-unauthorized-escalates", {
      model: scriptedModel(() => {
        if (shouldFail) throw Object.assign(new Error("Invalid API key"), { statusCode: 401 });
        return "Recovered.";
      }),
    });

    for (let i = 0; i < 3; i += 1) {
      const turn = await session.send(`Attempt ${i + 1}`);
      expect(turn.exit?.kind).toBe("settled");
      expect(turn.settledTurn?.isError).toBe(true);
    }

    shouldFail = false;
    expect((await session.send("Back online")).settledTurn?.output).toBe("Recovered.");

    shouldFail = true;
    for (let i = 0; i < 3; i += 1) {
      const turn = await session.send(`Post-recovery failure ${i + 1}`);
      expect(turn.exit?.kind).toBe("settled");
      expect(turn.settledTurn?.isError).toBe(true);
    }

    const fourth = await session.send("Fourth consecutive failure");
    expect(fourth.exit?.kind).toBe("ended");
    const events = await readAllEvents(session);
    expect(turnOutcomes(events)).toEqual([
      "turn_0:failed",
      "turn_1:failed",
      "turn_2:failed",
      "turn_3:completed",
      "turn_4:failed",
      "turn_5:failed",
      "turn_6:failed",
      "turn_7:failed",
    ]);
    expect(ofType(events, "session.ended")[0]?.data).toMatchObject({
      cause: { turnId: "turn_7" },
      error: { message: expect.stringContaining("Invalid API key") },
      outcome: "failed",
    });
    expect(events.at(-1)?.type).toBe("session.ended");
    expect(failure(viewOfEvents(events).view, "turn_7")?.message).toContain("Invalid API key");
  });

  it("cancels a turn still generating when the conversation is cleared", async () => {
    const [never, streaming] = [gate(), gate()];
    const prompts: number[] = [];
    const { session } = openEdgeSession("edge-clear-running-turn", {
      model: scriptedModel(({ said, users }, _raw, abortSignal) => {
        prompts.push(users);
        return said("What now?")
          ? "Fresh start."
          : heldReply("Once upon", never.wait, "a", abortSignal);
      }),
      onEvent: (e) => {
        if (e.type === "content.delta") streaming.open();
      },
    });
    try {
      const first = session.send("Write a long story.");
      await streaming.wait;
      await Promise.all([first, session.clear()]);
      await session.send("What now?");
    } finally {
      never.open();
    }
    const events = await readAllEvents(session);
    expect(prompts).toEqual([1, 1]);
    expect(turnOutcomes(events)).toEqual(["turn_0:cancelled", "turn_1:completed"]);
  });
});
