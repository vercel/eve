// @linux-only: in-process host semantics
import { MockLanguageModelV4 } from "ai/test";
import { expect, it } from "vitest";

import { createChannelAddress } from "#channel/channel-address.js";
import type { Runtime } from "#channel/types.js";
import { defineDynamic } from "#dynamic/definition.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { defineAgent } from "#public/definitions/agent.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import { textStreamResult, toolCallStreamResult } from "#testing/approval-resume.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { createStepAttempts, type StepAttempts } from "#testing/workflow-emulator/step-attempts.js";
import { createFaultedStepAttempts } from "#testing/workflow-emulator/step-faults.js";
import { createTestInProcessRuntime } from "#testing/workflow-emulator/runtime.js";
import { always } from "#tools/approval/policies.js";
import { defineTool } from "#tools/definition.js";

async function recorded(runtime: Runtime, sessionId: string): Promise<SessionStreamEvent[]> {
  const reader = (await runtime.getEventStream(sessionId, { follow: false })).getReader();
  const events: SessionStreamEvent[] = [];
  for (let next = await reader.read(); !next.done; next = await reader.read())
    events.push(next.value);
  return events;
}

async function approveDeploy(name: string, stepAttempts: StepAttempts) {
  const ran: string[] = [];
  const model = markMockModel(
    new MockLanguageModelV4({
      doStream: async ({ prompt }) =>
        prompt.some((message) => message.role === "tool")
          ? textStreamResult("Deployed.")
          : toolCallStreamResult({ input: "{}", toolCallId: "deploy", toolName: "deploy" }),
      modelId: name,
      provider: "eve-test",
    }),
  );
  const test = await createTestRuntime({
    agent: {
      definition: defineAgent({
        model: defineDynamic(() => ({ model, modelContextWindowTokens: 200_000 })),
      }),
      name,
    },
    tools: {
      deploy: defineTool({
        approval: always(),
        description: "Deploy billing.",
        execute: async () => {
          ran.push("deploy");
          return { ran: "deploy" };
        },
        inputSchema: {},
      }),
    },
  });
  return await test.run(async () => {
    const runtime = createTestInProcessRuntime(
      { compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource() },
      { stepAttempts },
    );
    try {
      const alice = createChannelAddress({
        adapter: { kind: "http" },
        channelName: "http",
        continuationToken: `${name}-alice`,
        runtime,
      });
      const asked = await (await alice.send("Deploy billing.", { auth: null })).result();
      const answers = asked.interactions.map(({ interactionId }) => ({
        interactionId,
        optionId: "approve",
      }));
      const answered = await (await alice.deliver({ answers }, { auth: null })).result();
      return { answered, events: await recorded(runtime, asked.sessionId), ran };
    } finally {
      await runtime.dispose();
    }
  });
}

it("refuses to run an approved call on a session stream that can't confirm its writes are stored", async () => {
  const attempts = createStepAttempts();
  const hiding: StepAttempts = {
    ...attempts,
    writable: (_step, stream) =>
      new WritableStream<Uint8Array>({
        async write(chunk) {
          const writer = stream.getWriter();
          try {
            await writer.write(chunk);
          } finally {
            writer.releaseLock();
          }
        },
      }),
  };
  const { answered, events, ran } = await approveDeploy("approved-call-hidden-drain", hiding);
  expect(ran).toEqual([]);
  expect(
    events.flatMap((event) =>
      event.type === "call.settled" ? [[event.data.outcome, event.data.output]] : [],
    ),
  ).toEqual([["failed", "The session stream cannot confirm that its writes are stored."]]);
  expect(answered.reply).toBe("Deployed.");
});

it("runs an approved call through the fault wrapper, which keeps the stream's drain", async () => {
  const { answered, events, ran } = await approveDeploy(
    "approved-call-faulted-stream",
    createFaultedStepAttempts({ failWrite: () => false }),
  );
  expect(ran).toEqual(["deploy"]);
  expect(events.filter(({ type }) => type === "call.started")).toHaveLength(1);
  expect(answered.reply).toBe("Deployed.");
});
