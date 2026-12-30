import "#hosts/register-eve-host.js";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createGateway } from "ai";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ContextContainer, contextStorage } from "#context/container.js";
import { placeAnchored } from "#definitions/messages.js";
import { createCompactionHarness } from "#execution/compaction/strategies/default.js";
import { textCompaction } from "#execution/compaction/strategies/text.js";
import { fromAiSdkMessages, toAiSdkMessages } from "#execution/model-port/message-codec.js";
import { estimateRequestEnvelope } from "#execution/model-port/request-envelope.js";
import { createFrameworkUserMessage, type HarnessModelMessage } from "#harness/messages.js";
import type { HarnessSession, HarnessStepInput, StepFn } from "#harness/types.js";
import { attachClientContext } from "#shared/client-context.js";
import {
  defineHarness,
  type Harness,
  type HarnessCompactionStrategy,
} from "#shared/harness-definition.js";
import {
  INJECTED,
  type ResponsesBody,
  compactionReply,
  fresh,
  functionCallReply,
  isCompactionTrigger,
  kernelFor,
  openaiWithFetch,
  textReply,
  turn,
} from "#testing/openai-responses.js";

vi.mock("#execution/model-port/request-envelope.js", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("#execution/model-port/request-envelope.js")>();
  return { ...original, estimateRequestEnvelope: vi.fn(original.estimateRequestEnvelope) };
});

const run = <T>(fn: () => Promise<T>) => contextStorage.run(new ContextContainer(), fn);
const ASK = "Which sources back the claim?";
const FOLLOW_UP = "And the second claim?";
const eager = { thresholdPercent: 0.02 };
const item = (body: ResponsesBody) => body.input.find((entry) => entry.type === "compaction");
const kinds = (body: ResponsesBody) => body.input.map((entry) => entry.type ?? entry.role);
const reload = (session: HarnessSession) => JSON.parse(JSON.stringify(session)) as HarnessSession;
const hasSummary = (session: HarnessSession) =>
  session.history.some((message) => "kind" in message && message.kind === "context.compaction");
const sse = (body: string) =>
  new Response(body, { headers: { "content-type": "text/event-stream" }, status: 200 });

const ANTHROPIC_START = {
  message: {
    content: [],
    id: "msg_1",
    model: "claude",
    role: "assistant",
    type: "message",
    usage: { input_tokens: 10, output_tokens: 0 },
  },
  type: "message_start",
};

const anthropicSse = (events: readonly Record<string, unknown>[]) =>
  sse(
    events
      .map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`)
      .join(""),
  );

const anthropicText = (text = "Noted.") =>
  anthropicSse([
    ANTHROPIC_START,
    { content_block: { text: "", type: "text" }, index: 0, type: "content_block_start" },
    { delta: { text, type: "text_delta" }, index: 0, type: "content_block_delta" },
    { index: 0, type: "content_block_stop" },
    { delta: { stop_reason: "end_turn" }, type: "message_delta", usage: { output_tokens: 2 } },
    { type: "message_stop" },
  ]);

const anthropicCompaction = (block = { content: "EARLIER-SUMMARY", signature: "SIGNED-STATE" }) =>
  anthropicSse([
    ANTHROPIC_START,
    { content_block: { ...block, type: "compaction" }, index: 0, type: "content_block_start" },
    { index: 0, type: "content_block_stop" },
    { delta: { stop_reason: "compaction" }, type: "message_delta", usage: { output_tokens: 2 } },
    { type: "message_stop" },
  ]);

const anthropicWithFetch = (
  bodies: Record<string, unknown>[],
  respond: (body: Record<string, unknown>) => Response = () => anthropicText(),
  modelId = "claude-sonnet-4-5",
) =>
  createAnthropic({
    apiKey: "test",
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push(body);
      return respond(body);
    },
  }).messages(modelId);

const asksAnthropicToCompact = (body: Record<string, unknown>) => body.compaction !== undefined;
const anthropicMessages = (body: Record<string, unknown>) =>
  body.messages as readonly {
    readonly content: readonly Record<string, unknown>[];
    readonly role: string;
  }[];
async function sendTurn(kernel: StepFn, session: HarnessSession, input: HarnessStepInput) {
  let stepped = await kernel(session, input);
  while (stepped.outcome.kind === "continue") stepped = await kernel(stepped.session);
  return stepped.session;
}

const googleWithFetch = (bodies: { contents: { parts: unknown[]; role: string }[] }[]) =>
  createGoogleGenerativeAI({
    apiKey: "test",
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return sse(
        `data: ${JSON.stringify({
          candidates: [
            { content: { parts: [{ text: "Noted." }], role: "model" }, finishReason: "STOP" },
          ],
          usageMetadata: { candidatesTokenCount: 2, promptTokenCount: 10, totalTokenCount: 12 },
        })}\n\n`,
      );
    },
  })("gemini-2.5-flash");

const gatewayFinish = {
  finishReason: { raw: undefined, unified: "stop" },
  type: "finish",
  usage: {
    inputTokens: { cacheRead: undefined, cacheWrite: undefined, noCache: 40, total: 40 },
    outputTokens: { reasoning: undefined, text: 5, total: 5 },
  },
};
const gatewaySse = (parts: readonly Record<string, unknown>[]) =>
  sse(parts.map((part) => `data: ${JSON.stringify(part)}\n\n`).join(""));
const gatewayText = (text: string) =>
  gatewaySse([
    { type: "stream-start", warnings: [] },
    { id: "t", type: "text-start" },
    { delta: text, id: "t", type: "text-delta" },
    { id: "t", type: "text-end" },
    gatewayFinish,
  ]);
const gatewayItem = () =>
  gatewaySse([
    { type: "stream-start", warnings: [] },
    {
      kind: "openai.compaction",
      providerMetadata: {
        openai: { encryptedContent: "ENCRYPTED-STATE", itemId: "cmp_1", type: "compaction" },
      },
      type: "custom",
    },
    gatewayFinish,
  ]);

interface GatewayBody {
  readonly prompt: readonly { readonly content: unknown }[];
  readonly providerOptions?: {
    readonly gateway?: { readonly only?: readonly string[] };
    readonly openai?: { readonly compactionTrigger?: boolean };
  };
}

const gatewayWithFetch = (bodies: GatewayBody[], respond: (body: GatewayBody) => Response) =>
  createGateway({
    apiKey: "test",
    baseURL: "https://gateway.test/v4/ai",
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as GatewayBody;
      bodies.push(body);
      return respond(body);
    },
  })("openai/gpt-5");

const asksToCompact = (body: GatewayBody) =>
  body.providerOptions?.openai?.compactionTrigger === true;

afterEach(() => vi.restoreAllMocks());

describe("default compaction on an OpenAI Responses model", () => {
  it("compacts the turn's own request natively, memory and injected messages included", async () => {
    const bodies: ResponsesBody[] = [];

    await run(() => turn(kernelFor(undefined, openaiWithFetch(bodies), [], eager), fresh(), ASK));

    const [compacting] = bodies;
    expect(compacting!.input.at(-1)).toEqual({ type: "compaction_trigger" });
    expect(compacting!.store).toBe(false);
    expect(compacting!.tools?.map((tool) => tool.name)).toContain("lookup");
    const sent = JSON.stringify(compacting!.input);
    for (const injected of INJECTED) expect(sent).toContain(String(injected.content));
  });

  it("sends the compaction trigger without max_output_tokens, which OpenAI rejects below 20000", async () => {
    const bodies: ResponsesBody[] = [];

    await run(() => turn(kernelFor(undefined, openaiWithFetch(bodies), [], eager), fresh(), ASK));

    const compacting = bodies.filter(isCompactionTrigger);
    expect(compacting).toHaveLength(1);
    expect(compacting[0]!).not.toHaveProperty("max_output_tokens");
  });

  it("keeps the turn's user message after the record, so a store: false request never sends the record alone", async () => {
    const bodies: ResponsesBody[] = [];

    const session = await run(() =>
      turn(kernelFor(undefined, openaiWithFetch(bodies), [], eager), fresh(), ASK),
    );

    const [compacting, next] = bodies;
    expect(kinds(next!).slice(1)).toEqual(["compaction", "user"]);
    expect(JSON.stringify(next!.input.at(-1))).toContain(ASK);
    expect(session.history.map((message) => message.role)).toEqual([
      "assistant",
      "user",
      "assistant",
    ]);
    expect(JSON.stringify(compacting!.input)).not.toContain(ASK);
  });

  it("keeps the turn's user message after the record on every request of a tool loop that compacts first", async () => {
    const bodies: ResponsesBody[] = [];
    let calls = 0;
    const model = openaiWithFetch(bodies, (body) =>
      isCompactionTrigger(body)
        ? compactionReply()
        : ++calls === 1
          ? functionCallReply("call_1")
          : textReply("Done."),
    );

    const session = await run(() =>
      turn(kernelFor(undefined, model, [], { thresholdPercent: 0.04 }), fresh(), ASK),
    );

    const afterRecord = bodies.filter((body) => !isCompactionTrigger(body));
    expect(afterRecord.length).toBeGreaterThanOrEqual(2);
    for (const body of afterRecord) {
      const tail = body.input.slice(body.input.findIndex((entry) => entry.type === "compaction"));
      expect(tail.slice(0, 2).map((entry) => entry.type ?? entry.role)).toEqual([
        "compaction",
        "user",
      ]);
      expect(JSON.stringify(tail[1])).toContain(ASK);
    }
    expect(session.history.filter((message) => JSON.stringify(message).includes(ASK))).toHaveLength(
      1,
    );
  });

  it("compacts the turn's user message into a second compaction in the same tool loop", async () => {
    const bodies: ResponsesBody[] = [];
    let calls = 0;
    const model = openaiWithFetch(bodies, (body) =>
      isCompactionTrigger(body)
        ? compactionReply()
        : ++calls <= 2
          ? functionCallReply(`call_${calls}`)
          : textReply("Done."),
    );

    await run(() => turn(kernelFor(undefined, model, [], eager), fresh(), ASK));

    const compactions = bodies.filter(isCompactionTrigger);
    expect(compactions.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(compactions[0]!.input)).not.toContain(ASK);
    expect(JSON.stringify(compactions[1]!.input)).toContain(ASK);
  });

  it("leaves the reasoning setting alone on OpenAI's compaction call so it matches the turn's request", async () => {
    const bodies: ResponsesBody[] = [];

    await run(() => turn(kernelFor(undefined, openaiWithFetch(bodies), [], eager), fresh(), ASK));

    const triggers = bodies.filter(isCompactionTrigger);
    expect(triggers.length).toBeGreaterThanOrEqual(1);
    for (const body of triggers) expect(body.reasoning).toBeUndefined();
  });

  it("sends OpenAI's item inline, byte for byte, on every request after a reload when store is false", async () => {
    const bodies: ResponsesBody[] = [];
    const model = openaiWithFetch(bodies);

    const first = await run(() => turn(kernelFor(undefined, model, [], eager), fresh(), ASK));
    await run(() => turn(kernelFor(undefined, model, [], eager), reload(first), FOLLOW_UP));

    const afterCompaction = bodies.filter((body) => !isCompactionTrigger(body) && item(body));
    expect(afterCompaction.length).toBeGreaterThanOrEqual(2);
    for (const body of afterCompaction) {
      expect(item(body)).toEqual({
        encrypted_content: "ENCRYPTED-STATE",
        id: "cmp_1",
        type: "compaction",
      });
      expect(body.store).toBe(false);
      expect(JSON.stringify(body.input)).not.toContain("item_reference");
    }
  });

  it("refers to the item OpenAI kept on every request after a reload with the default openai() settings", async () => {
    const bodies: ResponsesBody[] = [];
    const model = openaiWithFetch(bodies);
    const options = { ...eager, openaiOptions: {} };

    const first = await run(() => turn(kernelFor(undefined, model, [], options), fresh(), ASK));
    await run(() => turn(kernelFor(undefined, model, [], options), reload(first), FOLLOW_UP));

    expect(bodies[0]!.store).toBeUndefined();
    const afterCompaction = bodies.filter((body) => !isCompactionTrigger(body));
    expect(afterCompaction.length).toBeGreaterThanOrEqual(2);
    for (const body of afterCompaction) {
      expect(body.input).toContainEqual({ id: "cmp_1", type: "item_reference" });
      expect(item(body)).toBeUndefined();
    }
  });

  it("summarizes as text when OpenAI's compaction call fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const bodies: ResponsesBody[] = [];
    const model = openaiWithFetch(bodies, (body) =>
      isCompactionTrigger(body)
        ? Response.json({ error: { message: "compaction is unavailable" } }, { status: 400 })
        : textReply("Summary of the conversation so far."),
    );

    const session = await run(() => turn(kernelFor(undefined, model, [], eager), fresh(), ASK));

    expect(hasSummary(session)).toBe(true);
    expect(JSON.stringify(session.history)).not.toContain("openai.compaction");
  });

  it("summarizes as text, without a compaction request, on a provider with no native compaction", async () => {
    const bodies: Record<string, unknown>[] = [];

    const session = await run(() =>
      turn(kernelFor(undefined, anthropicWithFetch(bodies), [], eager), fresh(), ASK),
    );

    expect(JSON.stringify(bodies)).not.toContain("compaction_trigger");
    expect(hasSummary(session)).toBe(true);
  });
});

describe("a session that holds an OpenAI compaction record and switches model", () => {
  it("leaves the record out of the estimate and of the request on Anthropic", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const first = await run(() =>
      turn(kernelFor(undefined, openaiWithFetch([]), [], eager), fresh(), ASK),
    );
    expect(JSON.stringify(first.history)).toContain("openai.compaction");
    const envelope = vi.mocked(estimateRequestEnvelope);
    envelope.mockClear();
    const bodies: Record<string, unknown>[] = [];

    await run(() =>
      turn(kernelFor(undefined, anthropicWithFetch(bodies)), reload(first), FOLLOW_UP),
    );

    expect(bodies.length).toBeGreaterThan(0);
    expect(JSON.stringify(bodies)).not.toContain("ENCRYPTED-STATE");
    expect(envelope).toHaveBeenCalled();
    for (const [call] of envelope.mock.calls) {
      expect(JSON.stringify(call)).not.toContain("openai.compaction");
    }
  });

  it("leaves the record and any message it empties out of the request on Google", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const first = await run(() =>
      turn(kernelFor(undefined, openaiWithFetch([]), [], eager), fresh(), ASK),
    );
    const googleBodies: { contents: { parts: unknown[]; role: string }[] }[] = [];

    await run(() =>
      turn(kernelFor(undefined, googleWithFetch(googleBodies)), reload(first), FOLLOW_UP),
    );

    expect(googleBodies.length).toBeGreaterThan(0);
    expect(JSON.stringify(googleBodies)).not.toContain("ENCRYPTED-STATE");
    for (const body of googleBodies) {
      for (const content of body.contents) expect(content.parts.length).toBeGreaterThan(0);
    }
  });
});

describe("default compaction on an AI Gateway openai/ model", () => {
  const respond = (body: GatewayBody) =>
    asksToCompact(body) ? gatewayItem() : gatewayText("The second claim cites two cases.");

  it("compacts natively, and sends the item on later requests after a reload, pinned to OpenAI", async () => {
    const bodies: GatewayBody[] = [];
    const providers: string[] = [];
    const model = gatewayWithFetch(bodies, respond);

    const first = await run(() =>
      turn(kernelFor(undefined, model, providers, eager), fresh(), ASK),
    );
    await run(() => turn(kernelFor(undefined, model, [], eager), reload(first), FOLLOW_UP));

    expect(bodies.filter(asksToCompact).length).toBeGreaterThanOrEqual(1);
    const later = bodies.filter((body) => !asksToCompact(body));
    expect(later.length).toBeGreaterThanOrEqual(2);
    for (const body of later) expect(JSON.stringify(body.prompt)).toContain("ENCRYPTED-STATE");
    for (const body of bodies) expect(body.providerOptions?.gateway?.only).toEqual(["openai"]);
  });

  it("narrows a gateway.only the agent set to OpenAI on the compaction request and on later requests", async () => {
    const bodies: GatewayBody[] = [];
    const model = gatewayWithFetch(bodies, respond);
    const options = { ...eager, gatewayOptions: { only: ["openai", "azure"] } };

    const first = await run(() => turn(kernelFor(undefined, model, [], options), fresh(), ASK));
    await run(() => turn(kernelFor(undefined, model, [], options), reload(first), FOLLOW_UP));

    expect(bodies.filter(asksToCompact).length).toBeGreaterThanOrEqual(1);
    for (const body of bodies.filter(
      (candidate) =>
        asksToCompact(candidate) || JSON.stringify(candidate.prompt).includes("ENCRYPTED-STATE"),
    )) {
      expect(body.providerOptions?.gateway?.only).toEqual(["openai"]);
    }
  });

  it("pins a custom strategy's ctx.call to OpenAI when the history it passes holds a stored record", async () => {
    const bodies: GatewayBody[] = [];
    const model = gatewayWithFetch(bodies, respond);
    const first = await run(() => turn(kernelFor(undefined, model, [], eager), fresh(), ASK));
    bodies.length = 0;
    const strategy: HarnessCompactionStrategy = async (ctx) => {
      if (!ctx.requested) return undefined;
      await ctx.call({
        messages: [
          ...(await ctx.getHistory()),
          { content: "STRATEGY-CALL", kind: "user", role: "user" },
        ],
      });
      return undefined;
    };

    await run(() =>
      turn(kernelFor(strategy, model, [], { compactOnly: true }), reload(first), FOLLOW_UP),
    );

    const called = bodies.filter((body) => JSON.stringify(body.prompt).includes("STRATEGY-CALL"));
    expect(called.length).toBeGreaterThanOrEqual(1);
    for (const body of called) {
      expect(JSON.stringify(body.prompt)).toContain("ENCRYPTED-STATE");
      expect(body.providerOptions?.gateway?.only).toEqual(["openai"]);
    }
  });

  it("does not send a stored OpenAI record to a session whose gateway.only excludes OpenAI", async () => {
    const bodies: GatewayBody[] = [];
    const model = gatewayWithFetch(bodies, respond);
    const first = await run(() => turn(kernelFor(undefined, model, [], eager), fresh(), ASK));
    bodies.length = 0;
    vi.spyOn(console, "error").mockImplementation(() => {});

    const second = await run(() =>
      turn(
        kernelFor(undefined, model, [], { gatewayOptions: { only: ["azure"] } }),
        reload(first),
        FOLLOW_UP,
      ),
    );

    expect(JSON.stringify(second)).toContain("gateway.only (azure) excludes openai");
    expect(JSON.stringify(bodies)).not.toContain("ENCRYPTED-STATE");
  });

  it("summarizes as text when the gateway answers the compaction request without a record", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const bodies: GatewayBody[] = [];
    const model = gatewayWithFetch(bodies, () =>
      gatewayText("Summary of the conversation so far."),
    );

    const session = await run(() => turn(kernelFor(undefined, model, [], eager), fresh(), ASK));

    expect(hasSummary(session)).toBe(true);
    expect(JSON.stringify(session.history)).not.toContain("openai.compaction");
  });
});

describe("choosing the compaction on an OpenAI Responses model", () => {
  const triggered = (bodies: ResponsesBody[]) => bodies.some(isCompactionTrigger);

  it.each([
    ["no strategy", undefined],
    ["createCompactionHarness()", createCompactionHarness({ threshold: 0.02 })],
    ["below()", async (_ctx: never, below: () => Promise<unknown>) => await below()],
  ] as const)("compacts natively with %s", async (_name, strategy) => {
    const bodies: ResponsesBody[] = [];

    await run(() =>
      turn(
        kernelFor(
          strategy as Harness | HarnessCompactionStrategy | undefined,
          openaiWithFetch(bodies),
          [],
          eager,
        ),
        fresh(),
        ASK,
      ),
    );

    expect(triggered(bodies)).toBe(true);
  });

  it("summarizes as text with textCompaction()", async () => {
    const bodies: ResponsesBody[] = [];

    const session = await run(() =>
      turn(
        kernelFor(textCompaction({ threshold: 0.02 }), openaiWithFetch(bodies), [], eager),
        fresh(),
        ASK,
      ),
    );

    expect(triggered(bodies)).toBe(false);
    expect(hasSummary(session)).toBe(true);
  });

  it("summarizes as text with createCompactionHarness({ threshold: 0.02 }) when OpenAI refuses the compaction request", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const bodies: ResponsesBody[] = [];
    const model = openaiWithFetch(bodies, (body) =>
      isCompactionTrigger(body)
        ? Response.json(
            { error: { message: "refused", type: "invalid_request_error" } },
            { status: 400 },
          )
        : textReply("Summary of the conversation so far."),
    );

    const session = await run(() =>
      turn(kernelFor(createCompactionHarness({ threshold: 0.02 }), model, [], eager), fresh(), ASK),
    );

    expect(triggered(bodies)).toBe(true);
    expect(hasSummary(session)).toBe(true);
  });
});

describe("default compaction on an Anthropic model", () => {
  const respond = (body: Record<string, unknown>) =>
    asksAnthropicToCompact(body) ? anthropicCompaction() : anthropicText("Two cases.");
  const expectedBlock = expect.objectContaining({
    content: "EARLIER-SUMMARY",
    signature: "SIGNED-STATE",
    type: "compaction",
  });

  it("compacts with a compaction request, then replays the signed block", async () => {
    const bodies: Record<string, unknown>[] = [];
    const model = anthropicWithFetch(bodies, respond, "claude-sonnet-4-6");

    const session = await run(() => turn(kernelFor(undefined, model, [], eager), fresh(), ASK));

    const compacting = bodies.filter(asksAnthropicToCompact);
    expect(compacting).toHaveLength(1);
    expect(compacting[0]!.compaction).toEqual({ type: "summarize" });
    expect(JSON.stringify(compacting[0]!.messages)).not.toContain(ASK);
    expect(JSON.stringify(session.history)).toContain("SIGNED-STATE");
    const answered = bodies.filter((body) => !asksAnthropicToCompact(body));
    expect(answered.length).toBeGreaterThanOrEqual(1);
    for (const body of answered) {
      expect(anthropicMessages(body)[0]).toEqual({ content: [expectedBlock], role: "assistant" });
    }
  });

  it("replays the signed block on a later turn after a reload", async () => {
    const bodies: Record<string, unknown>[] = [];
    const model = anthropicWithFetch(bodies, respond, "claude-sonnet-4-6");

    const first = await run(() => turn(kernelFor(undefined, model, [], eager), fresh(), ASK));
    bodies.length = 0;
    await run(() => turn(kernelFor(undefined, model, [], eager), reload(first), FOLLOW_UP));

    expect(bodies.length).toBeGreaterThan(0);
    for (const body of bodies) {
      expect(anthropicMessages(body)[0]).toEqual({ content: [expectedBlock], role: "assistant" });
    }
  });

  it("keeps the compaction block at messages[0] when a request-stage ctx.announce runs after proactive compaction of a multi-part or user-only turn", async () => {
    const announceHarness = defineHarness({
      request: async (ctx, below) => {
        const req = await below();
        ctx.announce({
          initial: "",
          key: "test.notice",
          render: () => "ANNOUNCED-AFTER-COMPACTION",
          value: "v1",
        });
        return req;
      },
    });

    const multiPartBodies: Record<string, unknown>[] = [];
    const multiPartModel = anthropicWithFetch(multiPartBodies, respond, "claude-sonnet-4-6");
    await run(() =>
      sendTurn(kernelFor(announceHarness, multiPartModel, [], eager), fresh(), {
        message: [
          { text: "Review the attached contract.", type: "text" },
          { text: "Focus on clause 3.", type: "text" },
        ],
      }),
    );

    expect(multiPartBodies.filter(asksAnthropicToCompact)).toHaveLength(1);
    const multiPartAnswered = multiPartBodies.filter((body) => !asksAnthropicToCompact(body));
    expect(multiPartAnswered.length).toBeGreaterThanOrEqual(1);
    for (const body of multiPartAnswered) {
      const wire = anthropicMessages(body);
      expect(wire[0]).toEqual({ content: [expectedBlock], role: "assistant" });
      const after = JSON.stringify(wire.slice(1));
      expect(after).toContain("ANNOUNCED-AFTER-COMPACTION");
      expect(after).toContain("Review the attached contract.");
      expect(after).toContain("Focus on clause 3.");
      expect(after.indexOf("ANNOUNCED-AFTER-COMPACTION")).toBeLessThan(
        after.indexOf("Review the attached contract."),
      );
    }

    const userOnlyBodies: Record<string, unknown>[] = [];
    const userOnlyModel = anthropicWithFetch(userOnlyBodies, respond, "claude-sonnet-4-6");
    const userOnlySession: HarnessSession = {
      ...fresh(),
      history: [{ content: "Long user-only history. ".repeat(40), kind: "user", role: "user" }],
    };
    await run(() =>
      sendTurn(kernelFor(announceHarness, userOnlyModel, [], eager), userOnlySession, {
        context: ["Client context:\nPage /contracts"],
        message: [
          { text: "Part one.", type: "text" },
          { text: "Part two.", type: "text" },
        ],
      }),
    );

    expect(userOnlyBodies.filter(asksAnthropicToCompact)).toHaveLength(1);
    const userOnlyAnswered = userOnlyBodies.filter((body) => !asksAnthropicToCompact(body));
    expect(userOnlyAnswered.length).toBeGreaterThanOrEqual(1);
    for (const body of userOnlyAnswered) {
      const wire = anthropicMessages(body);
      expect(wire[0]).toEqual({ content: [expectedBlock], role: "assistant" });
      const after = JSON.stringify(wire.slice(1));
      expect(after).toContain("ANNOUNCED-AFTER-COMPACTION");
      expect(after.match(/Continue\./g)).toHaveLength(1);
    }
  });

  it("places recalled memory and client context after messages[0] on Anthropic native compaction", async () => {
    const recalledHarness = defineHarness({
      request: async (_ctx, below) => {
        const req = await below();
        const placed = placeAnchored(
          toAiSdkMessages(req.messages) as readonly HarnessModelMessage[],
          [
            {
              message: createFrameworkUserMessage(
                "memory.load",
                '<recalled_memory slot="team">\nAlice prefers short answers.\n</recalled_memory>',
              ),
              turnId: "turn_earlier",
            },
          ],
        );
        return { ...req, messages: fromAiSdkMessages(placed) };
      },
    });

    const bodies: Record<string, unknown>[] = [];
    const model = anthropicWithFetch(bodies, respond, "claude-sonnet-4-6");
    const first = await run(() =>
      sendTurn(
        kernelFor(recalledHarness, model, [], eager),
        fresh(),
        attachClientContext({ message: ASK }, ["Client context:\nPage /billing"]),
      ),
    );

    const firstAnswered = bodies.filter((body) => !asksAnthropicToCompact(body));
    expect(firstAnswered.length).toBeGreaterThanOrEqual(1);
    for (const body of firstAnswered) {
      const wire = anthropicMessages(body);
      expect(wire[0]).toEqual({ content: [expectedBlock], role: "assistant" });
      const after = JSON.stringify(wire.slice(1));
      expect(after).toContain("Alice prefers short answers.");
      expect(after).toContain("Page /billing");
      expect(after).toContain(ASK);
    }

    bodies.length = 0;
    await run(() =>
      sendTurn(
        kernelFor(recalledHarness, model, [], eager),
        reload(first),
        attachClientContext({ message: FOLLOW_UP }, ["Client context:\nPage /invoices"]),
      ),
    );

    expect(bodies.length).toBeGreaterThan(0);
    for (const body of bodies) {
      expect(anthropicMessages(body)[0]).toEqual({ content: [expectedBlock], role: "assistant" });
    }
    const secondAnswered = bodies.filter((body) => !asksAnthropicToCompact(body));
    expect(secondAnswered.length).toBeGreaterThanOrEqual(1);
    for (const body of secondAnswered) {
      const wire = anthropicMessages(body);
      const after = JSON.stringify(wire.slice(1));
      expect(after).toContain("Alice prefers short answers.");
      expect(after).toContain("Page /invoices");
      expect(after).toContain(FOLLOW_UP);
    }
  });

  it("summarizes as text when Anthropic answers the compaction request without a block", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const bodies: Record<string, unknown>[] = [];
    const model = anthropicWithFetch(bodies, () => anthropicText(), "claude-sonnet-4-6");

    const session = await run(() => turn(kernelFor(undefined, model, [], eager), fresh(), ASK));

    expect(bodies.filter(asksAnthropicToCompact).length).toBeGreaterThanOrEqual(1);
    expect(hasSummary(session)).toBe(true);
    expect(JSON.stringify(session.history)).not.toContain("SIGNED-STATE");
  });

  it("summarizes as text on a Claude 4.5 model, which takes no compaction request", async () => {
    const bodies: Record<string, unknown>[] = [];
    const model = anthropicWithFetch(bodies, () => anthropicText("Summary of the work."));

    const session = await run(() => turn(kernelFor(undefined, model, [], eager), fresh(), ASK));

    expect(bodies.filter(asksAnthropicToCompact)).toHaveLength(0);
    expect(hasSummary(session)).toBe(true);
  });
});

describe("a session that holds an Anthropic compaction block and switches model", () => {
  it("leaves the block out of the request on Google, and says the model cannot read it", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const first = await run(() =>
      turn(
        kernelFor(
          undefined,
          anthropicWithFetch(
            [],
            (body) => (asksAnthropicToCompact(body) ? anthropicCompaction() : anthropicText()),
            "claude-sonnet-4-6",
          ),
          [],
          eager,
        ),
        fresh(),
        ASK,
      ),
    );
    expect(JSON.stringify(first.history)).toContain("SIGNED-STATE");
    const googleBodies: { contents: { parts: unknown[]; role: string }[] }[] = [];

    await run(() =>
      turn(kernelFor(undefined, googleWithFetch(googleBodies)), reload(first), FOLLOW_UP),
    );

    expect(googleBodies.length).toBeGreaterThan(0);
    expect(JSON.stringify(googleBodies)).not.toContain("ENCRYPTED-STATE");
    expect(JSON.stringify(googleBodies)).not.toContain("SIGNED-STATE");
    expect(warn.mock.calls.map((call) => String(call[0])).join("\n")).toContain(
      "Anthropic compaction block",
    );
  });
});
