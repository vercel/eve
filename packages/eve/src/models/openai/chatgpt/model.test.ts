import { jsonSchema } from "ai";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createDurableSessionValues } from "#execution/durable-session-store.js";
import type { HarnessSession } from "#harness/types.js";
import { createBareStepRunner } from "#testing/bare-core-session.js";
import { createCodexSubscriptionModel } from "./model.js";
import type { CodexTokenBroker } from "./token-broker.js";

afterEach(() => vi.restoreAllMocks());

const CODEX_ENDPOINT = "https://chatgpt.test/backend-api/codex/responses";

describe("Codex model", () => {
  it("creates an OpenAI Responses model under the Codex provider namespace", () => {
    const model = createCodexSubscriptionModel(
      { model: " gpt-5.4 " },
      {
        broker: fakeBroker(),
        fetch: async () => Response.json({ ok: true }),
      },
    );

    expect(model).toMatchObject({
      modelId: "gpt-5.4",
      provider: "codex.responses",
      specificationVersion: "v4",
    });
  });

  it("rejects an empty Codex model id", () => {
    expect(() => createCodexSubscriptionModel({ model: " " })).toThrow(
      'Expected "model" to name a Codex model.',
    );
  });

  it("disables response storage before OpenAI Responses prompt conversion", async () => {
    const requests: RecordedRequest[] = [];
    const model = createCodexSubscriptionModel(
      { model: "gpt-5.2-codex" },
      {
        broker: fakeBroker(),
        codexApiEndpoint: CODEX_ENDPOINT,
        fetch: createRecordingFetch(requests),
      },
    );

    await model.doGenerate({
      prompt: [
        { role: "user", content: [{ type: "text", text: "hello" }] },
        {
          role: "assistant",
          content: [
            {
              type: "text",
              text: "previous answer",
              providerOptions: {
                openai: {
                  itemId: "msg_070f78d118bbc2a4016a4565689d4c8190b455e3c0b74eaf90",
                  phase: "final_answer",
                },
              },
            },
          ],
        },
      ],
      providerOptions: { openai: { store: true } },
    });

    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe(CODEX_ENDPOINT);
    const body = JSON.parse(requests[0]?.body ?? "{}");
    expect(body.store).toBe(false);
    expect(body.input).toEqual([
      { role: "user", content: [{ type: "input_text", text: "hello" }] },
      {
        role: "assistant",
        content: "previous answer",
        phase: "final_answer",
      },
    ]);
    expect(JSON.stringify(body)).not.toContain("item_reference");
    expect(JSON.stringify(body)).not.toContain(
      "msg_070f78d118bbc2a4016a4565689d4c8190b455e3c0b74eaf90",
    );
  });

  it("shapes the request the way the Codex backend accepts", async () => {
    const requests: RecordedRequest[] = [];
    const model = createCodexSubscriptionModel(
      { model: "gpt-5.2-codex" },
      {
        broker: fakeBroker(),
        codexApiEndpoint: CODEX_ENDPOINT,
        fetch: createRecordingFetch(requests),
      },
    );

    await model.doGenerate({
      prompt: [
        { role: "system", content: "You are a helpful assistant." },
        { role: "user", content: [{ type: "text", text: "hello" }] },
      ],
      maxOutputTokens: 1024,
      temperature: 0.7,
      topP: 0.9,
      providerOptions: { openai: { reasoningEffort: "medium", reasoningSummary: "auto" } },
    });

    expect(requests).toHaveLength(1);
    const body = JSON.parse(requests[0]?.body ?? "{}");
    expect(body.instructions).toBe("You are a helpful assistant.");
    expect(body.input).toEqual([
      { role: "user", content: [{ type: "input_text", text: "hello" }] },
    ]);
    expect(body.input).not.toContainEqual(expect.objectContaining({ role: "system" }));
    expect(body.input).not.toContainEqual(expect.objectContaining({ role: "developer" }));
    expect(body.store).toBe(false);
    expect(body.max_output_tokens).toBeUndefined();
    expect(body.temperature).toBeUndefined();
    expect(body.top_p).toBeUndefined();
    expect(body.include).toContain("reasoning.encrypted_content");
  });

  it("requests Fast mode with the service tier the Codex backend accepts", async () => {
    const requests: RecordedRequest[] = [];
    const model = createCodexSubscriptionModel(
      { model: "gpt-6.1-sol" },
      {
        broker: fakeBroker(),
        fetch: createRecordingFetch(requests),
      },
    );

    await model.doGenerate({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      providerOptions: { openai: { serviceTier: "fast" } },
    });

    expect(JSON.parse(requests[0]?.body ?? "{}").service_tier).toBe("priority");
  });

  it("sends the prompt cache key to the Codex backend", async () => {
    const requests: RecordedRequest[] = [];
    const model = createCodexSubscriptionModel(
      { model: "gpt-6.1-sol" },
      { broker: fakeBroker(), fetch: createRecordingFetch(requests) },
    );

    await model.doGenerate({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      providerOptions: { openai: { promptCacheKey: "session-key" } },
    });

    expect(JSON.parse(requests[0]?.body ?? "{}").prompt_cache_key).toBe("session-key");
  });

  it("serves a -fast model id as the base slug on the priority tier", async () => {
    const requests: RecordedRequest[] = [];
    const model = createCodexSubscriptionModel(
      { model: "gpt-6-luna-fast" },
      { broker: fakeBroker(), fetch: createRecordingFetch(requests) },
    );

    await model.doGenerate({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
    });

    const body = JSON.parse(requests[0]?.body ?? "{}");
    expect(body.model).toBe("gpt-6-luna");
    expect(body.service_tier).toBe("priority");
  });

  it("groups summaries by reasoning item and preserves encrypted-only items", async () => {
    const requests: RecordedRequest[] = [];
    const model = createCodexSubscriptionModel(
      { model: "gpt-5.6-luna" },
      {
        broker: fakeBroker(),
        fetch: createRecordingFetch(requests),
      },
    );
    const result = await model.doGenerate({
      prompt: [
        {
          role: "assistant",
          content: [
            {
              type: "reasoning",
              text: "First summary.",
              providerOptions: { openai: { itemId: "rs_1" } },
            },
            {
              type: "reasoning",
              text: "Second summary.",
              providerOptions: {
                openai: { itemId: "rs_1", reasoningEncryptedContent: "encrypted-1" },
              },
            },
            {
              type: "reasoning",
              text: "",
              providerOptions: {
                openai: { itemId: "rs_2", reasoningEncryptedContent: "encrypted-2" },
              },
            },
          ],
        },
      ],
    });

    expect(result.warnings).toEqual([]);
    expect(JSON.parse(requests[0]?.body ?? "{}").input).toEqual([
      {
        type: "reasoning",
        encrypted_content: "encrypted-1",
        summary: [
          { type: "summary_text", text: "First summary." },
          { type: "summary_text", text: "Second summary." },
        ],
      },
      { type: "reasoning", encrypted_content: "encrypted-2", summary: [] },
    ]);
  });
});

describe("ChatGPT streamed reasoning replay", () => {
  interface StreamedRequest {
    readonly store: boolean;
    readonly include: string[];
    readonly input: Array<Record<string, unknown>>;
  }

  const sseResponse = (events: readonly unknown[]) =>
    new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
      headers: { "content-type": "text/event-stream" },
    });

  const completedEvent = () => ({
    type: "response.completed",
    response: {
      id: "resp_1",
      created_at: 0,
      model: "gpt-5.6-luna",
      status: "completed",
      usage: { input_tokens: 10, output_tokens: 10 },
    },
  });

  const reasoningAndToolEvents = (): unknown[] => {
    const events: unknown[] = [
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { type: "reasoning", id: "rs_1", encrypted_content: null },
      },
    ];
    for (const [summary_index, delta] of [
      "Checking invoice fields.",
      "Reading the total.",
    ].entries()) {
      events.push(
        { type: "response.reasoning_summary_part.added", item_id: "rs_1", summary_index },
        { type: "response.reasoning_summary_text.delta", item_id: "rs_1", summary_index, delta },
        { type: "response.reasoning_summary_part.done", item_id: "rs_1", summary_index },
      );
    }
    const tool = {
      type: "function_call",
      id: "fc_1",
      call_id: "call_1",
      name: "get_invoice",
      arguments: "{}",
    };
    return [
      ...events,
      {
        type: "response.output_item.done",
        output_index: 0,
        item: { type: "reasoning", id: "rs_1", encrypted_content: "encrypted-reasoning" },
      },
      { type: "response.output_item.added", output_index: 1, item: { ...tool, arguments: "" } },
      {
        type: "response.function_call_arguments.delta",
        item_id: "fc_1",
        output_index: 1,
        delta: "{}",
      },
      {
        type: "response.output_item.done",
        output_index: 1,
        item: { ...tool, status: "completed" },
      },
      completedEvent(),
    ];
  };

  const answerEvents = (): unknown[] => {
    const item = { type: "message", id: "msg_1", role: "assistant", content: [] };
    return [
      { type: "response.output_item.added", output_index: 0, item },
      {
        type: "response.output_text.delta",
        item_id: "msg_1",
        output_index: 0,
        delta: "The total is 42.",
      },
      { type: "response.output_item.done", output_index: 0, item },
      completedEvent(),
    ];
  };

  it("preserves all summaries and encrypted reasoning through a tool and durable history", async () => {
    const warnings = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    const requests: StreamedRequest[] = [];
    const model = createCodexSubscriptionModel(
      { model: "gpt-5.6-luna" },
      {
        broker: fakeBroker(),
        fetch: async (_input, init) => {
          requests.push(JSON.parse(String(init?.body)));
          return sseResponse(requests.length === 1 ? reasoningAndToolEvents() : answerEvents());
        },
      },
    );
    const execute = vi.fn(async () => ({ id: "invoice-1", total: 42 }));
    const runStep = createBareStepRunner({
      agent: { model: { id: "chatgpt-reasoning-test" } },
      handleEvent: async () => {},
      resolveModel: async () => model,
      tools: new Map([
        [
          "get_invoice",
          {
            name: "get_invoice",
            description: "Read the invoice.",
            inputSchema: jsonSchema({ type: "object", properties: {} }),
            execute,
          },
        ],
      ]),
    });
    const session: HarnessSession = {
      compaction: {},
      continuationToken: "http:chatgpt-reasoning-test",
      history: [],
      sessionId: "chatgpt-reasoning-test",
    };

    const first = await runStep(session, { message: "Check the invoice total." });
    expect(execute).toHaveBeenCalledOnce();
    expect(first.outcome.kind).toBe("continue");

    const stored: ReturnType<typeof createDurableSessionValues> = JSON.parse(
      JSON.stringify(createDurableSessionValues(first.session)),
    );
    const reasoning = stored.history.flatMap((message) =>
      message.role === "assistant" && Array.isArray(message.content)
        ? message.content.filter((part) => part.type === "reasoning")
        : [],
    );
    expect(reasoning).toMatchObject([
      { text: "Checking invoice fields.", providerOptions: { openai: { itemId: "rs_1" } } },
      {
        text: "Reading the total.",
        providerOptions: {
          openai: { itemId: "rs_1", reasoningEncryptedContent: "encrypted-reasoning" },
        },
      },
    ]);

    const second = await runStep({ ...first.session, history: stored.history });
    expect(second.outcome.kind).toBe("settled");
    expect(JSON.stringify(second.session.history)).toContain("The total is 42.");
    expect(requests).toHaveLength(2);
    expect(requests[1]?.input).toEqual(
      expect.arrayContaining([
        {
          type: "reasoning",
          encrypted_content: "encrypted-reasoning",
          summary: [
            { type: "summary_text", text: "Checking invoice fields." },
            { type: "summary_text", text: "Reading the total." },
          ],
        },
        { type: "function_call", call_id: "call_1", name: "get_invoice", arguments: "{}" },
        expect.objectContaining({
          type: "function_call_output",
          call_id: "call_1",
          output: expect.stringContaining("invoice-1"),
        }),
      ]),
    );

    const followup = await runStep(
      { ...second.session, history: JSON.parse(JSON.stringify(second.session.history)) },
      { message: "Confirm the total." },
    );
    expect(followup.outcome.kind).toBe("settled");
    expect(requests).toHaveLength(3);
    const replayedReasoning = (request: StreamedRequest | undefined) =>
      request?.input.filter((item) => item.type === "reasoning");
    expect(replayedReasoning(requests[2])).toEqual(replayedReasoning(requests[1]));

    for (const request of requests) {
      expect(request.store).toBe(false);
      expect(request.include).toContain("reasoning.encrypted_content");
      expect(request.input).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ id: expect.anything() })]),
      );
      expect(request.input).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ type: "item_reference" })]),
      );
    }
    expect(warnings).not.toHaveBeenCalled();
  });
});

function fakeBroker(): CodexTokenBroker {
  return {
    credentialOwner: () => undefined,
    getToken: async () => ({ token: "access-token" }),
    refreshState: async () => ({ kind: "ready" }),
    state: () => ({ kind: "ready" }),
  };
}

interface RecordedRequest {
  readonly body: string | undefined;
  readonly url: string;
}

function createRecordingFetch(requests: RecordedRequest[]): typeof fetch {
  return async (input, init) => {
    requests.push({
      body: typeof init?.body === "string" ? init.body : undefined,
      url: input instanceof Request ? input.url : input.toString(),
    });
    return Response.json({
      created_at: 0,
      id: "resp_1",
      model: "gpt-5.2-codex",
      output: [
        {
          content: [{ annotations: [], text: "ok", type: "output_text" }],
          id: "msg_new",
          role: "assistant",
          type: "message",
        },
      ],
    });
  };
}
