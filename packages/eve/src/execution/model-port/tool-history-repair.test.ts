import { jsonSchema, type ModelMessage } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";

import { ContextContainer, contextStorage } from "#context/container.js";
import { repairToolHistory } from "#execution/model-port/tool-history-repair.js";
import { createUserMessage } from "#harness/messages.js";
import { enterSessionProjection } from "#harness/session-machine/current.js";
import { setTurnClientContextState } from "#harness/turn-client-context.js";
import type { HarnessSession } from "#harness/types.js";
import { createBareStepRunner } from "#testing/bare-core-session.js";
import { textStreamResult } from "#testing/scripted-model.js";
import { foldingHandler, withOpenTurn } from "#testing/session-machine.js";

const call = { type: "tool-call" as const, toolCallId: "old-call", toolName: "work", input: {} };
const calling: ModelMessage = { role: "assistant", content: [call] };
const user = createUserMessage("user", "What happened?");
const result = {
  type: "tool-result" as const,
  toolCallId: call.toolCallId,
  toolName: call.toolName,
  output: { type: "json" as const, value: { saved: true } },
};
const unknownResult = {
  ...result,
  output: { type: "error-text", value: expect.stringContaining("execution outcome is unknown") },
};

const results = (messages: readonly ModelMessage[]) =>
  messages.flatMap((message) =>
    message.role === "tool" ? message.content.filter((part) => part.type === "tool-result") : [],
  );

describe("saved tool history", () => {
  it.each(["missing result", "partial results", "failed request"])(
    "repairs seeded history across followups: %s",
    async (kind) => {
      const execute = vi.fn(async () => ({ saved: true }));
      const doStream = vi.fn<MockLanguageModelV4["doStream"]>(async () =>
        textStreamResult("Continuing safely."),
      );
      if (kind === "failed request") doStream.mockRejectedValueOnce(new Error("Model unavailable"));
      const sibling = { ...result, toolCallId: "sibling" };
      const partial = kind === "partial results";
      const history: HarnessSession["history"] = partial
        ? [
            { role: "assistant", content: [call, { ...call, toolCallId: sibling.toolCallId }] },
            { role: "tool", content: [sibling] },
            user,
          ]
        : [calling, user];
      const step = createBareStepRunner({
        agent: { model: { id: "repair-test" } },
        handleEvent: foldingHandler(),
        resolveModel: async () => new MockLanguageModelV4({ doStream }),
        tools: new Map([
          [
            "work",
            {
              name: "work",
              description: "Save work",
              inputSchema: jsonSchema({ type: "object" }),
              execute,
            },
          ],
        ]),
      });
      const run = (session: HarnessSession) => {
        const ctx = new ContextContainer();
        enterSessionProjection(ctx, session.state);
        return contextStorage.run(ctx, () => step(session, { message: "Continue" }));
      };
      const initial = setTurnClientContextState(
        withOpenTurn(
          {
            compaction: {},
            continuationToken: "http:repair-test",
            sessionId: "repair-test",
            history,
          },
          { sequence: 1, turnId: "retry-turn" },
        ),
        { turnId: "retry-turn", insertionIndex: partial ? 2 : 1, messages: ["Client context"] },
      );

      const first = await run(initial);
      expect(first.outcome.kind).toBe("settled");
      expect(results(first.session.history)).toEqual(
        partial ? [sibling, unknownResult] : [unknownResult],
      );
      const prompt = doStream.mock.calls[0]![0].prompt;
      const contextIndex = prompt.findIndex(
        (message) =>
          message.role === "user" &&
          message.content.some((part) => part.type === "text" && part.text === "Client context"),
      );
      expect(contextIndex).toBeGreaterThan(0);
      expect(prompt[contextIndex - 1]).toMatchObject({
        role: "tool",
        content: expect.arrayContaining([expect.objectContaining({ toolCallId: call.toolCallId })]),
      });
      expect(prompt[contextIndex + 1]).toMatchObject({
        role: "user",
        content: [{ type: "text", text: "What happened?" }],
      });

      const next = await run(first.session);
      expect(doStream).toHaveBeenCalledTimes(2);
      expect(results(next.session.history)).toEqual(results(first.session.history));
      expect(JSON.stringify(next.session.history)).toContain("Continuing safely.");
      expect(JSON.stringify(next.session.history)).not.toContain("Client context");
      expect(execute).not.toHaveBeenCalled();
    },
  );

  it("closes a gateway-executed call that never got a result before the next user message", async () => {
    const doStream = vi.fn<MockLanguageModelV4["doStream"]>(async () =>
      textStreamResult("Recovered."),
    );
    const search = {
      type: "tool-call" as const,
      toolCallId: "toolu_search",
      toolName: "web_search",
      input: { objective: "finance agents" },
      providerExecuted: true,
    };
    const step = createBareStepRunner({
      agent: { model: { id: "repair-test" } },
      handleEvent: foldingHandler(),
      resolveModel: async () => new MockLanguageModelV4({ doStream }),
      tools: new Map(),
    });
    const session = withOpenTurn(
      {
        compaction: {},
        continuationToken: "http:repair-test",
        sessionId: "repair-test",
        history: [
          createUserMessage("user", "Research finance agents."),
          { role: "assistant", content: [{ type: "text", text: "Searching." }, search] },
        ],
      },
      { sequence: 1, turnId: "continue-turn" },
    );
    const ctx = new ContextContainer();
    enterSessionProjection(ctx, session.state);
    const next = await contextStorage.run(ctx, () => step(session, { message: "continue" }));

    expect(next.outcome.kind).toBe("settled");
    const prompt = doStream.mock.calls[0]![0].prompt;
    const callIndex = prompt.findIndex(
      (message) =>
        message.role === "assistant" &&
        message.content.some(
          (part) => part.type === "tool-call" && part.toolCallId === search.toolCallId,
        ),
    );
    expect(prompt[callIndex + 1]).toMatchObject({
      role: "tool",
      content: [{ type: "tool-result", toolCallId: search.toolCallId }],
    });
  });

  it.each(["late result", "parallel late results", "inline local result"])(
    "moves misplaced local result across followups: %s",
    async (kind) => {
      const execute = vi.fn(async () => ({ saved: true }));
      const doStream = vi.fn<MockLanguageModelV4["doStream"]>(async () =>
        textStreamResult("Continuing safely."),
      );
      const callB = { ...call, toolCallId: "call-b" };
      const callC = { ...call, toolCallId: "call-c" };
      const resultB = {
        ...result,
        toolCallId: callB.toolCallId,
        output: { type: "json" as const, value: { saved: "b" } },
      };
      const resultC = {
        ...result,
        toolCallId: callC.toolCallId,
        output: { type: "json" as const, value: { saved: "c" } },
      };
      const history: HarnessSession["history"] =
        kind === "parallel late results"
          ? [
              { role: "assistant", content: [call, callB, callC] },
              { role: "tool", content: [result] },
              user,
              { role: "tool", content: [resultB, resultC] },
            ]
          : kind === "inline local result"
            ? [{ role: "assistant", content: [call, result] }, user]
            : [calling, user, { role: "tool", content: [result] }];
      const expectedResults =
        kind === "parallel late results" ? [result, resultB, resultC] : [result];

      const step = createBareStepRunner({
        agent: { model: { id: "repair-test" } },
        handleEvent: foldingHandler(),
        resolveModel: async () => new MockLanguageModelV4({ doStream }),
        tools: new Map([
          [
            "work",
            {
              name: "work",
              description: "Save work",
              inputSchema: jsonSchema({ type: "object" }),
              execute,
            },
          ],
        ]),
      });
      const run = (session: HarnessSession) => {
        const ctx = new ContextContainer();
        enterSessionProjection(ctx, session.state);
        return contextStorage.run(ctx, () => step(session, { message: "Continue" }));
      };
      const initial = setTurnClientContextState(
        withOpenTurn(
          {
            compaction: {},
            continuationToken: "http:repair-test",
            sessionId: "repair-test",
            history,
          },
          { sequence: 1, turnId: "misplaced-turn" },
        ),
        {
          turnId: "misplaced-turn",
          insertionIndex: kind === "parallel late results" ? 2 : 1,
          messages: ["Client context"],
        },
      );

      const first = await run(initial);
      expect(first.outcome.kind).toBe("settled");
      expect(results(first.session.history)).toEqual(expectedResults);
      expect(
        first.session.history.some(
          (message) =>
            message.role === "assistant" &&
            Array.isArray(message.content) &&
            message.content.some((part) => part.type === "tool-result"),
        ),
      ).toBe(false);
      const prompt = doStream.mock.calls[0]![0].prompt;
      const contextIndex = prompt.findIndex(
        (message) =>
          message.role === "user" &&
          message.content.some((part) => part.type === "text" && part.text === "Client context"),
      );
      expect(contextIndex).toBeGreaterThan(0);
      expect(prompt[contextIndex - 1]).toMatchObject({
        role: "tool",
        content: expectedResults.map((part) =>
          expect.objectContaining({ toolCallId: part.toolCallId }),
        ),
      });
      expect(prompt[contextIndex + 1]).toMatchObject({
        role: "user",
        content: [{ type: "text", text: "What happened?" }],
      });

      const next = await run(first.session);
      expect(next.outcome.kind).toBe("settled");
      expect(doStream).toHaveBeenCalledTimes(2);
      expect(results(next.session.history)).toEqual(expectedResults);
      expect(execute).not.toHaveBeenCalled();
    },
  );

  it("adjusts insertionIndex when removing a late tool block before it", () => {
    const callB = { ...call, toolCallId: "call-b" };
    const resultB = { ...result, toolCallId: callB.toolCallId };
    const laterUser = createUserMessage("user", "Next turn");
    const messages: ModelMessage[] = [
      { role: "assistant", content: [call, callB] },
      { role: "tool", content: [result] },
      user,
      { role: "tool", content: [resultB] },
      laterUser,
    ];
    expect(repairToolHistory({ messages, insertionIndex: 4 })).toEqual({
      insertionIndex: 3,
      messages: [
        { role: "assistant", content: [call, callB] },
        { role: "tool", content: [result, resultB] },
        user,
        laterUser,
      ],
    });
  });

  it.each([
    "provider-inline-result",
    "sdk-approval",
    "duplicate-call",
    "ambiguous-late-result",
    "mismatched-tool-name",
    "earlier-inline-result",
    "earlier-result",
    "nested-provider-call",
    "provider-approval",
  ])("leaves %s history untouched", (kind) => {
    let messages: ModelMessage[] = [calling, user];
    if (kind === "provider-inline-result") {
      messages = [
        { role: "assistant", content: [{ ...call, providerExecuted: true }, result] },
        user,
      ];
    }
    if (kind === "sdk-approval") {
      messages = [
        {
          role: "assistant",
          content: [
            call,
            { type: "tool-approval-request", approvalId: "approval", toolCallId: call.toolCallId },
          ],
        },
        user,
      ];
    }
    if (kind === "duplicate-call") messages.push(calling);
    if (kind === "ambiguous-late-result") {
      messages.push({ role: "tool", content: [result] }, { role: "tool", content: [result] });
    }
    if (kind === "mismatched-tool-name") {
      messages.push({ role: "tool", content: [{ ...result, toolName: "other" }] });
    }
    if (kind === "earlier-inline-result") {
      messages = [{ role: "assistant", content: [result, call] }, user];
    }
    if (kind === "earlier-result") messages.unshift({ role: "tool", content: [result] });
    if (kind === "nested-provider-call") {
      const run = { ...call, providerExecuted: true, toolCallId: "srvtoolu_run" };
      const fromRun = {
        anthropic: { caller: { toolId: run.toolCallId, type: "code_execution_20260120" } },
      };
      const nested = { ...run, providerOptions: fromRun, toolCallId: "srvtoolu_nested" };
      messages = [
        { role: "assistant", content: [run, { ...call, providerOptions: fromRun }, nested] },
        { role: "tool", content: [result] },
        { role: "assistant", content: [{ ...result, toolCallId: run.toolCallId }] },
        user,
      ];
    }
    if (kind === "provider-approval") {
      const asked = { ...call, providerExecuted: true, toolCallId: "mcp_call" };
      messages = [
        {
          role: "assistant",
          content: [
            asked,
            { type: "tool-approval-request", approvalId: "approval", toolCallId: asked.toolCallId },
            call,
          ],
        },
        { role: "tool", content: [result] },
        user,
      ];
    }
    const original = structuredClone(messages);
    expect(repairToolHistory({ messages, insertionIndex: 1 })).toEqual({
      messages: original,
      insertionIndex: 1,
    });
    expect(messages).toEqual(original);
  });

  it("closes a dangling provider call without local siblings unless the request still awaits it", () => {
    const search = { ...call, providerExecuted: true, toolCallId: "toolu_search" };
    const searching: ModelMessage = { role: "assistant", content: [search] };

    expect(repairToolHistory({ endsRequest: true, messages: [user, searching] }).messages).toEqual([
      user,
      searching,
    ]);
    expect(repairToolHistory({ messages: [searching, user] }).messages).toEqual([
      { role: "assistant", content: [{ ...search, providerExecuted: false }] },
      { role: "tool", content: [{ ...unknownResult, toolCallId: search.toolCallId }] },
      user,
    ]);
    expect(
      repairToolHistory({
        endsRequest: true,
        messages: [user, { role: "assistant", content: [call, search] }],
      }).messages,
    ).toEqual([
      user,
      { role: "assistant", content: [call, { ...search, providerExecuted: false }] },
      {
        role: "tool",
        content: [unknownResult, { ...unknownResult, toolCallId: search.toolCallId }],
      },
    ]);
  });

  it("closes a dangling provider call across split assistant messages without splicing between them", () => {
    const deferred = { ...call, providerExecuted: true, toolCallId: "srvtoolu_code" };
    const search = { ...call, providerExecuted: true, toolCallId: "srvtoolu_search" };
    const searchResult = { ...result, toolCallId: search.toolCallId };
    const split: ModelMessage[] = [
      { role: "assistant", content: [deferred, search, searchResult] },
      { role: "assistant", content: [call] },
      { role: "tool", content: [result] },
    ];

    expect(repairToolHistory({ endsRequest: true, messages: split }).messages).toEqual(split);
    expect(
      repairToolHistory({ endsRequest: true, insertionIndex: 3, messages: [...split, user] }),
    ).toEqual({
      insertionIndex: 3,
      messages: [
        {
          role: "assistant",
          content: [{ ...deferred, providerExecuted: false }, search, searchResult],
        },
        { role: "assistant", content: [call] },
        {
          role: "tool",
          content: [result, { ...unknownResult, toolCallId: deferred.toolCallId }],
        },
        user,
      ],
    });
  });
});
