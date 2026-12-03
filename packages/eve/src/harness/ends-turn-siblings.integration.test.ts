import { jsonSchema, simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";

import { contextStorage } from "#context/container.js";
import { SandboxKey } from "#context/keys.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { createTestKernel, type TestKernelConfig } from "#internal/testing/kernel.js";
import type { HarnessSession, HarnessStepInput, StepResult } from "#harness/types.js";
import {
  createApprovalContext,
  textStreamResult,
  toolCallsStreamResult,
  usage,
} from "#internal/testing/approval-resume.js";
import { mockSandbox } from "#internal/testing/mocks/mock-sandbox.js";
import { createProjectionRecorder } from "#internal/testing/session-projection-recorder.js";
import { eachEvent } from "#internal/testing/session-machine.js";
import type { SessionEvent } from "#protocol/session-event.js";

function local(name: string, extra: Partial<HarnessToolDefinition> = {}): HarnessToolDefinition {
  return {
    description: name,
    execute: vi.fn(async () => `${name} done`),
    inputSchema: jsonSchema({ type: "object" }),
    name,
    ...extra,
  };
}

const noReply = local("no_reply", { endsTurn: true });
const close = () => local("browser__close");
const gated = () => local("deploy", { approval: () => "user-approval" });
const workflow = (extra: Partial<HarnessToolDefinition> = {}): HarnessToolDefinition => ({
  ...local("deploy"),
  execute: undefined,
  workflowId: "workflow//./agent/tools/deploy//execute",
  ...extra,
});

type StreamPart =
  Awaited<ReturnType<MockLanguageModelV4["doStream"]>>["stream"] extends ReadableStream<infer Part>
    ? Part
    : never;

const searchCall = {
  input: "{}",
  providerExecuted: true,
  toolCallId: "srvtoolu_search",
  toolName: "web_search",
};

function searchResultThenText(text: string) {
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: "stream-start", warnings: [] },
        {
          result: { results: [] },
          toolCallId: searchCall.toolCallId,
          toolName: searchCall.toolName,
          type: "tool-result",
        },
        { id: "answer", type: "text-start" },
        { delta: text, id: "answer", type: "text-delta" },
        { id: "answer", type: "text-end" },
        { finishReason: { raw: undefined, unified: "stop" }, type: "finish", usage },
      ] satisfies StreamPart[],
    }),
  };
}

function setup(
  tools: readonly HarnessToolDefinition[],
  options: { readonly answeredAnthropicSearch?: true; readonly search?: true } = {},
) {
  const events: SessionEvent[] = [];
  const calls = [
    ...tools.map((tool) => ({
      input: "{}",
      toolCallId: `call-${tool.name}`,
      toolName: tool.name,
    })),
    ...(options.search ? [searchCall] : []),
  ];
  let searched = options.search !== true;
  const firstStep = () =>
    options.answeredAnthropicSearch
      ? {
          stream: simulateReadableStream({
            chunks: [
              { type: "stream-start", warnings: [] },
              { ...searchCall, type: "tool-call" },
              {
                result: { results: [] },
                toolCallId: searchCall.toolCallId,
                toolName: searchCall.toolName,
                type: "tool-result",
              },
              { id: "note", type: "text-start" },
              { delta: "Checked.", id: "note", type: "text-delta" },
              { id: "note", type: "text-end" },
              ...calls.map((call) => ({ ...call, type: "tool-call" as const })),
              { finishReason: { raw: undefined, unified: "tool-calls" }, type: "finish", usage },
            ] satisfies StreamPart[],
          }),
        }
      : toolCallsStreamResult(calls);
  const modelId = options.answeredAnthropicSearch ? "anthropic/claude-opus-5.5" : "ends-turn-model";
  const model = new MockLanguageModelV4({
    doStream: vi
      .fn()
      .mockImplementationOnce(async () => firstStep())
      .mockImplementation(async () => {
        if (searched) return textStreamResult("Nothing was posted.");
        searched = true;
        return searchResultThenText("Searched.");
      }),
    modelId,
    provider: options.answeredAnthropicSearch ? "gateway" : "eve-integration-mock",
  });
  const recorder = createProjectionRecorder();
  const toolEntries: [string, HarnessToolDefinition][] = tools.map((tool) => [tool.name, tool]);
  if (options.answeredAnthropicSearch) {
    toolEntries.push([
      searchCall.toolName,
      {
        behavior: { availability: [], handling: { kind: "provider-tool", provider: "native" } },
        description: searchCall.toolName,
        inputSchema: jsonSchema({ type: "object" }),
        name: searchCall.toolName,
      },
    ]);
  }
  const config: TestKernelConfig = {
    agent: { model: { id: modelId } },
    capabilities: { requestInput: true },
    handleEvent: eachEvent(async (event) => {
      recorder.record(event);
      events.push(event);
    }),
    resolveModel: async () => model,
    tools: new Map(toolEntries),
  };
  const session: HarnessSession = {
    compaction: {},
    continuationToken: "http:ends-turn",
    history: [],
    sessionId: "ends-turn",
  };
  const ctx = recorder.enter(createApprovalContext());
  ctx.set(SandboxKey, mockSandbox().access);
  const runStep = (current: HarnessSession, input?: HarnessStepInput) =>
    contextStorage.run(ctx, () => createTestKernel(config)(current, recorder.admit(input)));
  const run = async (current: HarnessSession, input?: HarnessStepInput): Promise<StepResult> => {
    let result = await runStep(current, input);
    while (typeof result.next === "function") result = await runStep(result.session);
    return result;
  };
  const approvalOf = (toolName: string): string => {
    const opened = events.find(
      (event) =>
        event.type === "interaction.opened" &&
        "callId" in event.data.subject &&
        event.data.subject.callId === `call-${toolName}`,
    );
    if (opened?.type !== "interaction.opened") throw new Error(`No approval for ${toolName}.`);
    return opened.data.interactionId;
  };
  return { approvalOf, model, run, session };
}

const deployed = {
  runtimeActionResults: [
    { callId: "call-deploy", kind: "tool-result" as const, output: "deployed", toolName: "deploy" },
  ],
};

describe("an endsTurn call beside other calls", () => {
  it("ends the turn after an inline sibling, with no second model call", async () => {
    const fixture = setup([close(), noReply]);

    const result = await fixture.run(fixture.session, { message: "Check the count." });

    expect(fixture.model.doStreamCalls).toHaveLength(1);
    expect(result.settledTurn?.output).toBe("");
  });

  it.each([
    ["true", true],
    ["a function that accepts the output", (output: unknown) => output === "no_reply done"],
  ])("ends the turn once a parked workflow sibling settles (endsTurn: %s)", async (_, endsTurn) => {
    const fixture = setup([local("no_reply", { endsTurn }), workflow()]);
    const parked = await fixture.run(fixture.session, { message: "Check the count." });

    const result = await fixture.run(parked.session, deployed);

    expect(fixture.model.doStreamCalls).toHaveLength(1);
    expect(result.settledTurn?.output).toBe("");
  });

  it("lets the model answer when a parked step's endsTurn function rejects the output", async () => {
    const fixture = setup([local("no_reply", { endsTurn: () => false }), workflow()]);
    const parked = await fixture.run(fixture.session, { message: "Check the count." });

    const result = await fixture.run(parked.session, deployed);

    expect(fixture.model.doStreamCalls).toHaveLength(2);
    expect(result.settledTurn?.output).toBe("Nothing was posted.");
  });

  it("ends the turn when a parked workflow call that ends it settles beside an inline sibling", async () => {
    const fixture = setup([close(), workflow({ endsTurn: true })]);
    const parked = await fixture.run(fixture.session, { message: "Deploy." });

    const result = await fixture.run(parked.session, deployed);

    expect(fixture.model.doStreamCalls).toHaveLength(1);
    expect(result.settledTurn?.output).toBe("");
  });

  it.each(["approve", "deny"])(
    "ends the turn once an approval-gated sibling is answered (%s)",
    async (optionId) => {
      const fixture = setup([noReply, gated()]);
      const parked = await fixture.run(fixture.session, { message: "Check the count." });

      const result = await fixture.run(parked.session, {
        answers: [
          {
            deliveryId: "d-answer",
            interactionId: fixture.approvalOf("deploy"),
            optionId,
            responseId: "r-answer",
          },
        ],
      });

      expect(fixture.model.doStreamCalls).toHaveLength(1);
      expect(result.settledTurn?.output).toBe("");
    },
  );

  it("ends the turn when a parked workflow call that ends it settles beside an answered Anthropic provider tool", async () => {
    const fixture = setup([workflow({ endsTurn: true })], { answeredAnthropicSearch: true });
    const parked = await fixture.run(fixture.session, { message: "Check and deploy." });

    const result = await fixture.run(parked.session, deployed);

    expect(fixture.model.doStreamCalls).toHaveLength(1);
    expect(result.settledTurn?.output).toBe("");
  });

  it("lets the model read a message that arrives with the parked results while a provider result is still to come", async () => {
    const fixture = setup([noReply, workflow()], { search: true });
    const parked = await fixture.run(fixture.session, { message: "Check the count." });

    const result = await fixture.run(parked.session, {
      ...deployed,
      message: "Alice asks for the total too.",
    });

    const lastPrompt = JSON.stringify(fixture.model.doStreamCalls.at(-1)?.prompt);
    expect(fixture.model.doStreamCalls).toHaveLength(3);
    expect(lastPrompt).toContain("Alice asks for the total too.");
    expect(result.settledTurn?.output).toBe("Nothing was posted.");
  });

  it("lets the model answer when the ending call fails", async () => {
    const failing = local("no_reply", {
      endsTurn: true,
      execute: vi.fn(async () => {
        throw new Error("no");
      }),
    });
    const fixture = setup([close(), failing]);

    const result = await fixture.run(fixture.session, { message: "Check the count." });

    expect(fixture.model.doStreamCalls).toHaveLength(2);
    expect(result.settledTurn?.output).toBe("Nothing was posted.");
  });
});
