import { jsonSchema } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";

import { contextStorage } from "#context/container.js";
import { SandboxKey } from "#context/keys.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import type { HarnessSession, HarnessStepInput, StepResult } from "#harness/types.js";
import { createApprovalContext } from "#testing/core-session.js";
import { createBareStepRunner, type BareStepRunnerConfig } from "#testing/bare-core-session.js";
import { mockSandbox } from "#testing/mocks/mock-sandbox.js";
import {
  finishChunk,
  streamChunks,
  textStreamResult,
  toolCallsStreamResult,
} from "#testing/scripted-model.js";
import { eachEvent } from "#testing/session-machine.js";
import { createProjectionRecorder } from "#testing/session-projection-recorder.js";

const local = (
  name: string,
  extra: Partial<HarnessToolDefinition> = {},
): HarnessToolDefinition => ({
  description: name,
  execute: vi.fn(async () => `${name} done`),
  inputSchema: jsonSchema({ type: "object" }),
  name,
  ...extra,
});

const noReply = local("no_reply", { endsTurn: true });
const workflow = (extra: Partial<HarnessToolDefinition> = {}): HarnessToolDefinition => ({
  ...local("deploy"),
  execute: undefined,
  workflowId: "workflow//./agent/tools/deploy//execute",
  ...extra,
});

const searchCall = {
  input: "{}",
  providerExecuted: true,
  toolCallId: "srvtoolu_search",
  toolName: "web_search",
};

const searchResultChunk = {
  result: { results: [] },
  toolCallId: searchCall.toolCallId,
  toolName: searchCall.toolName,
  type: "tool-result" as const,
};

const searchResultThenText = (text: string) =>
  streamChunks([
    { type: "stream-start", warnings: [] },
    searchResultChunk,
    { id: "answer", type: "text-start" },
    { delta: text, id: "answer", type: "text-delta" },
    { id: "answer", type: "text-end" },
    finishChunk("stop"),
  ]);

function setup(
  tools: readonly HarnessToolDefinition[],
  options: { readonly answeredAnthropicSearch?: true; readonly search?: true } = {},
) {
  const calls = [
    ...tools.map((tool) => ({ input: "{}", toolCallId: `call-${tool.name}`, toolName: tool.name })),
    ...(options.search ? [searchCall] : []),
  ];
  let searched = options.search !== true;
  const firstStep = () =>
    options.answeredAnthropicSearch
      ? streamChunks([
          { type: "stream-start", warnings: [] },
          { ...searchCall, type: "tool-call" },
          searchResultChunk,
          { id: "note", type: "text-start" },
          { delta: "Checked.", id: "note", type: "text-delta" },
          { id: "note", type: "text-end" },
          ...calls.map((call) => ({ ...call, type: "tool-call" as const })),
          finishChunk("tool-calls"),
        ])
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
  const config: BareStepRunnerConfig = {
    agent: { model: { id: modelId } },
    capabilities: { requestInput: true },
    handleEvent: eachEvent(async (event) => void recorder.record(event)),
    hostPorts: {
      host: {
        workflowRuns: {
          interrupt: async () => {},
          send: async () => false,
          start: async (request) => ({
            hookToken: request.hookToken,
            runId: `run-${request.callId}`,
          }),
          stop: async () => {},
        },
      },
    },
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
    contextStorage.run(ctx, () => createBareStepRunner(config)(current, recorder.admit(input)));
  const run = async (current: HarnessSession, input?: HarnessStepInput): Promise<StepResult> => {
    let result = await runStep(current, input);
    while (result.outcome.kind === "continue") result = await runStep(result.session);
    return result;
  };
  return { model, run, session };
}

const deployed = {
  continuationWakes: [
    {
      hookToken: "eve:wf-call:ends-turn:turn_0:call-deploy",
      payload: {
        from: {
          callId: "call-deploy",
          input: {},
          runId: "run-call-deploy",
          sequence: 0,
          stepIndex: 0,
          toolName: "deploy",
          turnId: "turn_0",
        },
        kind: "outcome",
        result: { output: "deployed", status: "completed" },
      },
    },
  ],
};

describe("an endsTurn call beside provider-tool siblings", () => {
  it("ends the turn when a parked workflow call that ends it settles beside an answered Anthropic provider tool", async () => {
    const fixture = setup([workflow({ endsTurn: true })], { answeredAnthropicSearch: true });
    const parked = await fixture.run(fixture.session, { message: "Check and deploy." });
    const result = await fixture.run(parked.session, deployed);

    expect(fixture.model.doStreamCalls).toHaveLength(1);
    expect(result.outcome).toEqual({ kind: "settled", turn: { output: "" } });
  });

  it("lets the model read a message that arrives with the parked results while a provider result is still to come", async () => {
    const fixture = setup([noReply, workflow()], { search: true });
    const parked = await fixture.run(fixture.session, { message: "Check the count." });
    const result = await fixture.run(parked.session, {
      ...deployed,
      message: "Alice asks for the total too.",
    });

    expect(fixture.model.doStreamCalls).toHaveLength(3);
    expect(JSON.stringify(fixture.model.doStreamCalls.at(-1)?.prompt)).toContain(
      "Alice asks for the total too.",
    );
    expect(result.outcome).toEqual({ kind: "settled", turn: { output: "Nothing was posted." } });
  });
});
