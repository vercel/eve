import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createGateway } from "ai";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ContextContainer, contextStorage } from "#context/container.js";
import { estimateRequestEnvelope } from "#harness/request-envelope.js";
import type { HarnessSession } from "#harness/types.js";
import { defaultCompaction } from "#public/experimental/compaction/default.js";
import { textCompaction } from "#public/experimental/compaction/text.js";
import type { CompactionStrategy } from "#shared/compaction-strategy.js";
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
} from "#internal/testing/openai-responses.js";

vi.mock("#harness/request-envelope.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("#harness/request-envelope.js")>();
  return { ...original, estimateRequestEnvelope: vi.fn(original.estimateRequestEnvelope) };
});

const run = <T>(fn: () => Promise<T>) => contextStorage.run(new ContextContainer(), fn);
const ASK = "Which sources back the claim?";
const eager = { thresholdPercent: 0.02 };
const item = (body: ResponsesBody) => body.input.find((entry) => entry.type === "compaction");
const kinds = (body: ResponsesBody) => body.input.map((entry) => entry.type ?? entry.role);
const reload = (session: HarnessSession) => JSON.parse(JSON.stringify(session)) as HarnessSession;

function anthropicWithFetch(bodies: Record<string, unknown>[]) {
  return createAnthropic({
    apiKey: "test",
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(
        JSON.stringify({
          content: [{ text: "Noted.", type: "text" }],
          id: "msg_1",
          model: "claude",
          role: "assistant",
          stop_reason: "end_turn",
          type: "message",
          usage: { input_tokens: 10, output_tokens: 2 },
        }),
        { headers: { "content-type": "application/json" }, status: 200 },
      );
    },
  }).messages("claude-sonnet-4-5");
}

function anthropicStreaming(bodies: Record<string, unknown>[], text: string) {
  const event = (type: string, data: Record<string, unknown>) =>
    `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  return createAnthropic({
    apiKey: "test",
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      const body = [
        event("message_start", {
          message: {
            content: [],
            id: "msg_1",
            model: "claude",
            role: "assistant",
            type: "message",
            usage: { input_tokens: 10, output_tokens: 1 },
          },
        }),
        event("content_block_start", { content_block: { text: "", type: "text" }, index: 0 }),
        event("content_block_delta", { delta: { text, type: "text_delta" }, index: 0 }),
        event("content_block_stop", { index: 0 }),
        event("message_delta", {
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: { output_tokens: 2 },
        }),
        event("message_stop", {}),
      ].join("");
      return new Response(body, { headers: { "content-type": "text/event-stream" }, status: 200 });
    },
  }).messages("claude-sonnet-4-5");
}

function googleWithFetch(bodies: { contents: { parts: unknown[]; role: string }[] }[]) {
  return createGoogleGenerativeAI({
    apiKey: "test",
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      const chunk = {
        candidates: [
          { content: { parts: [{ text: "Noted." }], role: "model" }, finishReason: "STOP" },
        ],
        usageMetadata: { candidatesTokenCount: 2, promptTokenCount: 10, totalTokenCount: 12 },
      };
      return new Response(`data: ${JSON.stringify(chunk)}\n\n`, {
        headers: { "content-type": "text/event-stream" },
        status: 200,
      });
    },
  })("gemini-2.5-flash");
}

const gatewayUsage = {
  inputTokens: { cacheRead: undefined, cacheWrite: undefined, noCache: 40, total: 40 },
  outputTokens: { reasoning: undefined, text: 5, total: 5 },
};
const gatewayFinish = {
  finishReason: { raw: undefined, unified: "stop" },
  type: "finish",
  usage: gatewayUsage,
};
const gatewaySse = (parts: readonly Record<string, unknown>[]) =>
  new Response(parts.map((part) => `data: ${JSON.stringify(part)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
    status: 200,
  });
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

function gatewayWithFetch(bodies: GatewayBody[], respond: (body: GatewayBody) => Response) {
  return createGateway({
    apiKey: "test",
    baseURL: "https://gateway.test/v4/ai",
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as GatewayBody;
      bodies.push(body);
      return respond(body);
    },
  })("openai/gpt-5");
}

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
    const model = openaiWithFetch(bodies, (body) => {
      if (isCompactionTrigger(body)) return compactionReply();
      return ++calls === 1 ? functionCallReply("call_1") : textReply("Done.");
    });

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
    const model = openaiWithFetch(bodies, (body) => {
      if (isCompactionTrigger(body)) return compactionReply();
      return ++calls <= 2 ? functionCallReply(`call_${calls}`) : textReply("Done.");
    });

    await run(() => turn(kernelFor(undefined, model, [], eager), fresh(), ASK));

    const compactions = bodies.filter(isCompactionTrigger);
    expect(compactions.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(compactions[0]!.input)).not.toContain(ASK);
    expect(JSON.stringify(compactions[1]!.input)).toContain(ASK);
  });

  it("sends OpenAI's item inline, byte for byte, on every request after a reload when store is false", async () => {
    const bodies: ResponsesBody[] = [];
    const model = openaiWithFetch(bodies);

    const first = await run(() => turn(kernelFor(undefined, model, [], eager), fresh(), ASK));
    await run(() =>
      turn(kernelFor(undefined, model, [], eager), reload(first), "And the second claim?"),
    );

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
    await run(() =>
      turn(kernelFor(undefined, model, [], options), reload(first), "And the second claim?"),
    );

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
        ? new Response(JSON.stringify({ error: { message: "compaction is unavailable" } }), {
            headers: { "content-type": "application/json" },
            status: 400,
          })
        : textReply("Summary of the conversation so far."),
    );

    const session = await run(() => turn(kernelFor(undefined, model, [], eager), fresh(), ASK));

    expect(
      session.history.some((message) => "kind" in message && message.kind === "context.compaction"),
    ).toBe(true);
    expect(JSON.stringify(session.history)).not.toContain("openai.compaction");
  });

  it("summarizes as text, without a compaction request, on a provider with no native compaction", async () => {
    const bodies: Record<string, unknown>[] = [];

    const session = await run(() =>
      turn(kernelFor(undefined, anthropicWithFetch(bodies), [], eager), fresh(), ASK),
    );

    expect(JSON.stringify(bodies)).not.toContain("compaction_trigger");
    expect(
      session.history.some((message) => "kind" in message && message.kind === "context.compaction"),
    ).toBe(true);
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
      turn(
        kernelFor(undefined, anthropicWithFetch(bodies)),
        reload(first),
        "And the second claim?",
      ),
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
      turn(
        kernelFor(undefined, googleWithFetch(googleBodies)),
        reload(first),
        "And the second claim?",
      ),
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
    await run(() =>
      turn(kernelFor(undefined, model, [], eager), reload(first), "And the second claim?"),
    );

    expect(bodies.filter(asksToCompact).length).toBeGreaterThanOrEqual(1);
    const later = bodies.filter((body) => !asksToCompact(body));
    expect(later.length).toBeGreaterThanOrEqual(2);
    for (const body of later) expect(JSON.stringify(body.prompt)).toContain("ENCRYPTED-STATE");
    for (const body of bodies) {
      expect(body.providerOptions?.gateway?.only).toEqual(["openai"]);
    }
  });

  it("narrows a gateway.only the agent set to OpenAI on the compaction request and on later requests", async () => {
    const bodies: GatewayBody[] = [];
    const model = gatewayWithFetch(bodies, respond);
    const options = { ...eager, gatewayOptions: { only: ["openai", "azure"] } };

    const first = await run(() => turn(kernelFor(undefined, model, [], options), fresh(), ASK));
    await run(() =>
      turn(kernelFor(undefined, model, [], options), reload(first), "And the second claim?"),
    );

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
    const strategy: CompactionStrategy = async (ctx) => {
      if (!ctx.requested) return undefined;
      await ctx.call({
        messages: [...ctx.history, { content: "STRATEGY-CALL", kind: "user", role: "user" }],
      });
      return undefined;
    };

    await run(() =>
      turn(
        kernelFor(strategy, model, [], { compactOnly: true }),
        reload(first),
        "And the second claim?",
      ),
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
        "And the second claim?",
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

    expect(
      session.history.some((message) => "kind" in message && message.kind === "context.compaction"),
    ).toBe(true);
    expect(JSON.stringify(session.history)).not.toContain("openai.compaction");
  });
});

describe("choosing the compaction on an OpenAI Responses model", () => {
  const summarized = (session: HarnessSession) =>
    session.history.some((message) => "kind" in message && message.kind === "context.compaction");
  const triggered = (bodies: ResponsesBody[]) => bodies.some(isCompactionTrigger);

  it.each([
    ["no strategy", undefined],
    ["defaultCompaction()", defaultCompaction({ threshold: 0.02 })],
    ["below()", async (_ctx: never, below: () => Promise<unknown>) => await below()],
  ] as const)("compacts natively with %s", async (_name, strategy) => {
    const bodies: ResponsesBody[] = [];

    await run(() =>
      turn(
        kernelFor(strategy as CompactionStrategy | undefined, openaiWithFetch(bodies), [], eager),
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
    expect(summarized(session)).toBe(true);
  });

  it("summarizes as text with defaultCompaction({ threshold: 0.02 }) when OpenAI refuses the compaction request", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const bodies: ResponsesBody[] = [];
    const model = openaiWithFetch(bodies, (body) =>
      isCompactionTrigger(body)
        ? new Response(
            JSON.stringify({ error: { message: "refused", type: "invalid_request_error" } }),
            {
              headers: { "content-type": "application/json" },
              status: 400,
            },
          )
        : textReply("Summary of the conversation so far."),
    );

    const session = await run(() =>
      turn(kernelFor(defaultCompaction({ threshold: 0.02 }), model, [], eager), fresh(), ASK),
    );

    expect(triggered(bodies)).toBe(true);
    expect(summarized(session)).toBe(true);
  });
});

describe("where a text summary goes", () => {
  const SUMMARY = "Summary of the conversation so far.";
  const summaryAt = (session: HarnessSession) =>
    session.history.findIndex(
      (message) => message.role === "assistant" && message.content === SUMMARY,
    );
  const isMarker = (message: HarnessSession["history"][number]) =>
    "kind" in message && message.kind === "context.compaction";
  const padded = (): HarnessSession => {
    const session = fresh();
    const rest = session.history.slice(1).filter((message) => !isMarker(message));
    return {
      ...session,
      history: [
        { content: `Contract text. ${"clause ".repeat(2_000)}`, kind: "user", role: "user" },
        ...rest,
      ],
    };
  };
  const answering = (refuse = false) => {
    let summarized = false;
    return (body: ResponsesBody) => {
      if (isCompactionTrigger(body)) {
        return refuse
          ? new Response(
              JSON.stringify({ error: { message: "refused", type: "invalid_request_error" } }),
              { headers: { "content-type": "application/json" }, status: 400 },
            )
          : compactionReply();
      }
      const text = summarized ? "Noted." : SUMMARY;
      summarized = true;
      return textReply(text);
    };
  };

  it("puts it after the kept messages on an OpenAI Responses model", async () => {
    const bodies: ResponsesBody[] = [];
    const session = await run(() =>
      turn(
        kernelFor(textCompaction(), openaiWithFetch(bodies, answering()), [], eager),
        padded(),
        ASK,
      ),
    );

    const at = summaryAt(session);
    expect(at).toBeGreaterThan(1);
    expect(isMarker(session.history[at - 1]!)).toBe(true);
    expect(session.history.slice(0, at - 1).some(isMarker)).toBe(false);
  });

  it("puts it after the kept messages when defaultCompaction() falls back after OpenAI refuses", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const bodies: ResponsesBody[] = [];
    const session = await run(() =>
      turn(
        kernelFor(defaultCompaction(), openaiWithFetch(bodies, answering(true)), [], eager),
        padded(),
        ASK,
      ),
    );

    const at = summaryAt(session);
    expect(bodies.some(isCompactionTrigger)).toBe(true);
    expect(at).toBeGreaterThan(1);
    expect(isMarker(session.history[at - 1]!)).toBe(true);
  });

  it("puts it after the kept messages when the text fallback follows an earlier OpenAI record", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const bodies: ResponsesBody[] = [];
    const first = await run(() =>
      turn(kernelFor(undefined, openaiWithFetch(bodies), [], eager), padded(), ASK),
    );
    expect(JSON.stringify(first.history)).toContain("openai.compaction");

    const grown = reload(first);
    const second = await run(() =>
      turn(
        kernelFor(undefined, openaiWithFetch(bodies, answering(true)), [], eager),
        {
          ...grown,
          history: [
            ...grown.history,
            { content: `More. ${"clause ".repeat(2_400)}`, kind: "user", role: "user" },
          ],
        },
        "And the second claim?",
      ),
    );

    const at = summaryAt(second);
    expect(at).toBeGreaterThan(1);
    expect(isMarker(second.history[at - 1]!)).toBe(true);
    expect(JSON.stringify(second.history)).toContain("openai.compaction");
    expect(
      second.history.findIndex((message) => JSON.stringify(message).includes("openai.compaction")),
    ).toBeLessThan(at - 1);
  });

  it("puts it after the kept messages when compaction.model writes the summary on an OpenAI Responses agent", async () => {
    const bodies: ResponsesBody[] = [];
    const session = await run(() =>
      turn(
        kernelFor(undefined, openaiWithFetch(bodies, answering()), [], {
          ...eager,
          compactionModelId: "gpt-5-mini",
        }),
        padded(),
        ASK,
      ),
    );

    const at = summaryAt(session);
    expect(bodies.some(isCompactionTrigger)).toBe(false);
    expect(at).toBeGreaterThan(1);
    expect(isMarker(session.history[at - 1]!)).toBe(true);
    expect(session.history.slice(0, at - 1).some(isMarker)).toBe(false);
  });

  it("keeps it first on a model that is not OpenAI Responses", async () => {
    const bodies: Record<string, unknown>[] = [];
    const session = await run(() =>
      turn(
        kernelFor(textCompaction(), anthropicStreaming(bodies, SUMMARY), [], eager),
        padded(),
        ASK,
      ),
    );

    const marker = session.history.findLastIndex(isMarker);
    expect(marker).toBe(0);
  });
});
