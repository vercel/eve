// @linux-only: in-process dynamic-model session evals migrated from e2e/fixtures/agent-dynamic-model-session
import { describe, expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";

import { never } from "#public/tools/approval/index.js";
import { createAgent } from "#embed/create-agent.js";
import { defineEval } from "#evals/define-eval.js";
import { satisfies } from "#evals/expect/index.js";
import { createInProcessEvalHarness } from "#evals/in-process-eval.js";
import { mockModel } from "#evals/mock-model.js";
import { defineDynamic as defineDynamicModel } from "#public/models/index.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { defineTool } from "#tools/definition.js";

const SELECTED_MODEL_ID = "openai/gpt-6.1-sol";
const TOOL_NAME = "wait-for-cancellation";

function createDynamicModelFixtureAgent() {
  const backingModel = mockModel({
    modelId: SELECTED_MODEL_ID,
    respond(request) {
      const text = request.lastUserMessage ?? "";
      if (text.includes("wait-for-cancellation")) {
        return { toolCalls: [{ id: "wait-cancel-1", input: {}, name: TOOL_NAME }] };
      }
      if (text.includes("session model turn one")) return "session model turn one";
      if (text.includes("session model turn two")) return "session model turn two";
      if (text.includes("session model after cancellation")) {
        return "session model after cancellation";
      }
      return "ok";
    },
  });

  return createAgent({
    instructions: "Follow instructions verbatim.",
    model: defineDynamicModel(() => ({
      model: backingModel,
      modelContextWindowTokens: 1_000_000,
    })),
    name: "dynamic-model-session-in-process",
    sandbox: JustBashSandbox.environment(),
    tools: {
      [TOOL_NAME]: defineTool({
        approval: never(),
        description: "Waits until the current turn is cancelled.",
        execute(_input, ctx) {
          return new Promise<string>((resolve, reject) => {
            const timer = setTimeout(() => {
              resolve("wait-for-cancellation: fallback timeout reached without cancellation");
            }, 15_000);
            const abort = (): void => {
              clearTimeout(timer);
              reject(ctx.abortSignal.reason);
            };
            if (ctx.abortSignal.aborted) {
              abort();
              return;
            }
            ctx.abortSignal.addEventListener("abort", abort, { once: true });
          });
        },
        inputSchema: z.object({}),
      }),
    },
  });
}

describe("dynamic-model-session defineEval suite (in-process over createAgent)", () => {
  it("resolves a session-scoped dynamic model once and keeps it across turns", async () => {
    const agent = await createDynamicModelFixtureAgent();
    const harness = await createInProcessEvalHarness(agent);
    try {
      const result = await harness.run({
        ...defineEval({
          description:
            "A session-scoped dynamic model resolves once and remains selected across turns.",
          async test(t) {
            const first = await t.send(
              'Reply with exactly the text "session model turn one" and nothing else.',
            );
            const session = first.session;
            first.expectOk();
            first.messageIncludes("session model turn one");
            first.eventsSatisfy("the session resolver selects the configured model", (events) =>
              events.some(
                (event) =>
                  event.type === "model.started" && event.data.modelId.includes(SELECTED_MODEL_ID),
              ),
            );

            const second = await session.send(
              'Reply with exactly the text "session model turn two" and nothing else.',
            );
            second.expectOk();
            second.messageIncludes("session model turn two");
            second.eventsSatisfy(
              "the second turn reuses the session selection",
              (events) =>
                events.some(
                  (event) =>
                    event.type === "model.started" &&
                    event.data.modelId.includes(SELECTED_MODEL_ID),
                ) && events.every((event) => event.type !== "session.started"),
            );

            t.succeeded();
            t.usedNoTools();
          },
        }),
        id: "dynamic-model/session-selection",
      });
      expect(result.error).toBeUndefined();
      expect(result.verdict, JSON.stringify(result)).toBe("passed");
    } finally {
      await harness.close();
    }
  });

  it("retains the session-scoped dynamic model when the first turn is cancelled", async () => {
    const agent = await createDynamicModelFixtureAgent();
    const harness = await createInProcessEvalHarness(agent);
    try {
      const result = await harness.run({
        ...defineEval({
          description:
            "A session-scoped dynamic model remains selected when the first turn is cancelled.",
          async test(t) {
            const session = await t.session();
            const live = await session.start(
              "Call the wait-for-cancellation tool and wait until this turn is cancelled.",
            );
            await live.waitForEvent("call.requested", {
              data: { capability: { name: TOOL_NAME } },
            });

            const cancelled = await live.cancel();
            await t.require(
              cancelled,
              satisfies(
                (value: typeof cancelled) =>
                  typeof value.deliveryId === "string" && value.sessionId === live.sessionId,
                "the first-turn cancellation is accepted",
              ),
            );

            const cancelledTurn = await live.result();
            cancelledTurn.event("turn.settled", { count: 1, data: { outcome: "cancelled" } });
            cancelledTurn.eventOrder([{ data: { outcome: "cancelled" }, type: "turn.settled" }]);
            cancelledTurn.notEvent("turn.settled", { data: { outcome: "failed" } });
            cancelledTurn.notEvent("session.ended", { data: { outcome: "failed" } });

            const resumed = await session.send(
              'Reply with exactly the text "session model after cancellation" and nothing else.',
            );
            resumed.expectOk();
            resumed.messageIncludes("session model after cancellation");
            resumed.eventsSatisfy(
              "the resumed turn reuses the session selection without restarting the session",
              (events) =>
                events.some(
                  (event) =>
                    event.type === "model.started" &&
                    event.data.modelId.includes(SELECTED_MODEL_ID),
                ) && events.every((event) => event.type !== "session.started"),
            );

            t.succeeded();
          },
        }),
        id: "dynamic-model/cancelled-first-turn",
      });
      expect(result.error).toBeUndefined();
      expect(result.verdict, JSON.stringify(result)).toBe("passed");
    } finally {
      await harness.close();
    }
  });
});
