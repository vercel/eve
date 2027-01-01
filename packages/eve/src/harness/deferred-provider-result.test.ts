import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { APICallError, jsonSchema } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";

import { ContextContainer } from "#context/container.js";
import { preserveCancelledTurnMessage } from "#execution/cancelled-turn-message.js";
import { takeDeferredMessage } from "#harness/hitl/index.js";
import { eventsOf } from "#harness/publication.js";
import { cascade } from "#harness/session-machine/cascade.js";
import type { HarnessSession, StepFn, StepResult } from "#harness/types.js";
import { createStreamChecker } from "#protocol/session-events/checker.js";
import { emptySessionView, foldReceivedEvent } from "#protocol/session-projection/fold.js";
import { createBareStepRunner } from "#testing/bare-core-session.js";
import { finishChunk, streamChunks } from "#testing/scripted-model.js";

const searchId = "srvtoolu_search";
const searchResult: LanguageModelV4StreamPart = {
  result: { tools: [] },
  toolCallId: searchId,
  toolName: "tool_search_tool_bm25",
  type: "tool-result",
};

const reply: LanguageModelV4StreamPart[] = [
  { id: "text", type: "text-start" },
  { delta: "Done.", id: "text", type: "text-delta" },
  { id: "text", type: "text-end" },
  finishChunk("stop"),
];

function deferredHarness(later: (LanguageModelV4StreamPart[] | Error)[]) {
  const responses: (LanguageModelV4StreamPart[] | Error)[] = [
    [
      { input: '{"command":"ls"}', toolCallId: "toolu_bash", toolName: "bash", type: "tool-call" },
      {
        dynamic: true,
        input: '{"query":"weather"}',
        providerExecuted: true,
        toolCallId: searchId,
        toolName: "tool_search_tool_bm25",
        type: "tool-call",
      },
      finishChunk("tool-calls"),
    ],
    ...later,
  ];
  const model = new MockLanguageModelV4({
    doStream: async () => {
      const next = responses.shift() ?? [];
      if (next instanceof Error) throw next;
      return streamChunks(next);
    },
  });
  const checker = createStreamChecker();
  const written = emptySessionView();
  const violations: unknown[] = [];
  const searchFacts: string[] = [];
  let position = 0;
  const runStep = createBareStepRunner({
    agent: { model: { id: "deferred-result" } },
    handleEvent: async (publication) => {
      const facts = cascade(written, eventsOf(publication));
      for (const fact of facts) foldReceivedEvent(written, { ...fact, meta: { endOfLine: false } });
      violations.push(...checker.check({ at: "2026-10-21T00:00:00.000Z", facts }, position++));
      for (const fact of facts) {
        if ((fact.data as { callId?: string }).callId === searchId) searchFacts.push(fact.type);
      }
    },
    resolveModel: async () => model,
    tools: new Map([
      [
        "bash",
        {
          description: "Run a command",
          execute: async () => ({ stdout: "" }),
          inputSchema: jsonSchema({ type: "object" }),
          name: "bash",
        },
      ],
    ]),
  });
  const session: HarnessSession = {
    compaction: {},
    continuationToken: "http:deferred-result",
    history: [],
    sessionId: "deferred-result",
  };
  return {
    prompts: () => model.doStreamCalls.map(({ prompt }) => prompt),
    runStep,
    searchFacts,
    session,
    violations,
  };
}

type Prompt = ReturnType<ReturnType<typeof deferredHarness>["prompts"]>[number];

const partsOf = (prompt: Prompt) =>
  prompt.flatMap((message): { type: string; toolCallId?: string; providerExecuted?: boolean }[] =>
    Array.isArray(message.content) ? message.content : [],
  );

async function untilStopped(runStep: StepFn, result: StepResult): Promise<StepResult> {
  for (let steps = 0; result.outcome.kind === "continue" && steps < 5; steps += 1) {
    result = await runStep(result.session);
  }
  return result;
}

const start = "List the files and find a weather tool.";

async function runLateResult(
  later: LanguageModelV4StreamPart[][],
  options: { readonly steer?: string } = {},
) {
  const run = deferredHarness(later);
  const first = await run.runStep(run.session, { message: start });
  if (first.outcome.kind !== "continue") throw new TypeError("Expected the turn to continue.");
  await untilStopped(
    run.runStep,
    await run.runStep(
      first.session,
      options.steer === undefined ? undefined : { message: options.steer },
    ),
  );
  const requests = run.prompts().map((prompt) => ({
    last: prompt.at(-1),
    system: prompt.flatMap((message) => (message.role === "system" ? [message.content] : [])),
  }));
  return { requests, searchFacts: run.searchFacts, violations: run.violations };
}

describe("a provider result that arrives a step late", () => {
  it("settles the call the earlier step introduced", async () => {
    const { searchFacts, violations } = await runLateResult([[searchResult, ...reply]]);
    expect(violations).toEqual([]);
    expect(searchFacts).toEqual(["call.requested", "call.started", "call.settled"]);
  });

  it("leaves the answered call to the provider in later requests", async () => {
    const run = deferredHarness([[searchResult, ...reply], reply]);
    const first = await run.runStep(run.session, { message: start });
    if (first.outcome.kind !== "continue") throw new TypeError("Expected the turn to continue.");
    const answered = await untilStopped(run.runStep, await run.runStep(first.session));

    await untilStopped(
      run.runStep,
      await run.runStep(answered.session, { message: "Thanks, Bob will use it." }),
    );

    expect(run.prompts()).toHaveLength(3);
    expect(partsOf(run.prompts()[2]!).filter((part) => part.toolCallId === searchId)).toEqual([
      expect.objectContaining({ providerExecuted: true, type: "tool-call" }),
      expect.objectContaining({
        output: { type: "json", value: { tools: [] } },
        type: "tool-result",
      }),
    ]);
  });

  it("settles it once when the step's first attempt fails after the result", async () => {
    const overloaded: LanguageModelV4StreamPart = {
      error: { message: "Overloaded", type: "overloaded_error" },
      type: "error",
    };
    const { searchFacts, violations } = await runLateResult([
      [searchResult, overloaded],
      [searchResult, ...reply],
    ]);

    expect(violations).toEqual([]);
    expect(searchFacts).toEqual(["call.requested", "call.started", "call.settled"]);
  });
});

describe("input while a provider result is still to come", () => {
  const steer = "Also check whether it covers Lisbon.";
  const localResult = {
    content: [expect.objectContaining({ toolCallId: "toolu_bash" })],
    role: "tool",
  };
  const steered = { content: [{ text: steer, type: "text" }], role: "user" };

  it("holds a steering message until the result arrives", async () => {
    const { requests, violations } = await runLateResult([[searchResult, ...reply], reply], {
      steer,
    });
    expect(violations).toEqual([]);
    expect(requests.map(({ last }) => last)).toEqual([expect.anything(), localResult, steered]);
  });

  it("releases the message after a response without the result", async () => {
    const { requests } = await runLateResult([reply, reply], { steer });
    expect(requests.map(({ last }) => last)).toEqual([expect.anything(), localResult, steered]);
  });

  it("sends an empty-response retry's note as instructions", async () => {
    const { requests } = await runLateResult([[], [searchResult, ...reply]]);
    expect(requests).toHaveLength(3);
    expect(requests[2]).toEqual({
      last: localResult,
      system: expect.arrayContaining([expect.stringContaining("was not delivered")]),
    });
  });
});

describe("a provider result that can no longer come", () => {
  const failure = new APICallError({
    isRetryable: false,
    message: "The account is out of credits.",
    requestBodyValues: {},
    statusCode: 402,
    url: "https://provider.test",
  });
  const followUp = "Alice is back: which files were there?";

  function danglingServerCalls(prompt: Prompt) {
    const parts = partsOf(prompt);
    const answered = new Set(
      parts.flatMap((part) => (part.type === "tool-result" ? [part.toolCallId] : [])),
    );
    return parts.filter(
      (part) =>
        part.type === "tool-call" &&
        part.providerExecuted === true &&
        !answered.has(part.toolCallId),
    );
  }

  it("answers it for a new turn instead of holding the message", async () => {
    const run = deferredHarness([failure, reply]);
    const first = await run.runStep(run.session, { message: start });
    if (first.outcome.kind !== "continue") throw new TypeError("Expected the turn to continue.");
    const failed = await untilStopped(run.runStep, await run.runStep(first.session));

    await untilStopped(run.runStep, await run.runStep(failed.session, { message: followUp }));

    const [, , request] = run.prompts();
    expect(run.prompts()).toHaveLength(3);
    expect(request?.at(-1)).toMatchObject({ content: [{ text: followUp }], role: "user" });
    expect(danglingServerCalls(request!)).toEqual([]);
    expect(run.violations).toEqual([]);
    expect(run.searchFacts).toEqual(["call.requested", "call.started", "call.settled"]);
  });

  it("answers it once a message follows the local results", async () => {
    const steer = "Also check whether it covers Lisbon.";
    const run = deferredHarness([failure, reply]);
    const first = await run.runStep(run.session, { message: start });
    if (first.outcome.kind !== "continue") throw new TypeError("Expected the turn to continue.");
    const stopped = await untilStopped(
      run.runStep,
      await run.runStep(first.session, { message: steer }),
    );
    const held = takeDeferredMessage(stopped.session);
    const cancelled = await preserveCancelledTurnMessage(
      held.session,
      { message: held.message },
      new ContextContainer(),
    );

    await untilStopped(run.runStep, await run.runStep(cancelled, { message: followUp }));

    const request = run.prompts().at(-1)!;
    expect(held.message).toBe(steer);
    expect(request.at(-1)).toMatchObject({ content: [{ text: followUp }], role: "user" });
    expect(danglingServerCalls(request)).toEqual([]);
    expect(run.violations).toEqual([]);
    expect(run.searchFacts).toEqual(["call.requested", "call.started", "call.settled"]);
  });
});
