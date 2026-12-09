// @linux-only: in-process subagent HITL relay evals migrated from e2e/fixtures/agent-subagents-hitl
import { describe, expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";

import { createAgent } from "#embed/create-agent.js";
import { defineEval } from "#evals/define-eval.js";
import { createInProcessEvalHarness } from "#evals/in-process-eval.js";
import { mockModel } from "#evals/mock-model.js";
import type { EveEvalContext, EveEvalSession } from "#evals/types.js";
import { always, once } from "#public/tools/approval/index.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { defineTool } from "#tools/definition.js";
import { askQuestion } from "#tools/provided/ask-question.js";

async function waitForRelayedInteraction(
  t: EveEvalContext,
  initial: EveEvalSession,
  toolOrKind: string,
) {
  let session: EveEvalSession = initial;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const match = session.pendingInteractions.find(
      (entry) => (entry.call?.name ?? entry.request.kind) === toolOrKind,
    );
    if (match !== undefined) return { request: match, session };
    if (!session.id || !session.state) throw new Error("Missing session cursor.");
    const live = t.target.attach(session.id, { startIndex: session.state.streamIndex }).watch();
    const turn = await live.result();
    session = turn.session;
  }
  throw new Error(`Timed out waiting for relayed interaction "${toolOrKind}".`);
}

async function waitForReply(
  t: EveEvalContext,
  initial: EveEvalSession,
  initialReply: string | undefined,
  needle: string,
) {
  if (initialReply?.includes(needle)) return initialReply;
  let session: EveEvalSession = initial;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    if (!session.id || !session.state) throw new Error("Missing session cursor.");
    const live = t.target.attach(session.id, { startIndex: session.state.streamIndex }).watch();
    const turn = await live.result();
    turn.expectOk();
    if (turn.reply?.includes(needle)) return turn.reply;
    session = turn.session;
  }
  throw new Error(`Timed out waiting for reply containing "${needle}".`);
}

describe("subagent HITL relay defineEval suite (in-process over createAgent)", () => {
  it("covers proxied approval, typed approve, relayed ask_question, cancel withdrawal, steering supersede, and mixed parking", async () => {
    const GOOG_PRICE = "178.92";
    const COLLISION_MARKER = "MIXED-PARK-COMPLETE-7K2M";

    const parentModel = mockModel({
      modelId: "subagent-hitl-parent",
      respond(request) {
        const text = request.lastUserMessage ?? "";
        const allText = request.messages.map((m) => m.text).join("\n");
        const gateRes = request.toolResults.find((r) => r.name === "collision-gate");
        const collRes = request.toolResults.find((r) => r.name === "collision-child");
        if (gateRes && (collRes || allText.includes("collision-child-done"))) {
          return COLLISION_MARKER;
        }
        if (allText.includes(GOOG_PRICE)) return `Stock quote: ${GOOG_PRICE}`;
        if (allText.includes("Child got:") && allText.includes("Production")) {
          return "Relayed answer: Production";
        }
        if (text.includes("skip the stock check")) return "Hello without stock check.";
        if (
          request.toolResults.some((r) => r.name === "stock-price" || r.name === "question-child")
        ) {
          return "Waiting for child.";
        }
        if (text.includes("stock-price")) {
          return {
            toolCalls: [
              { id: "sub-stock-1", input: { message: "Quote GOOG." }, name: "stock-price" },
            ],
          };
        }
        if (text.includes("RELAY-question-child")) {
          return {
            toolCalls: [
              { id: "sub-q-1", input: { message: "Ask release target." }, name: "question-child" },
            ],
          };
        }
        if (text.includes("collision-gate")) {
          return {
            toolCalls: [
              {
                id: "gate-1",
                input: { marker: COLLISION_MARKER },
                name: "collision-gate",
              },
              {
                id: "sub-coll-1",
                input: { message: "Complete collision child." },
                name: "collision-child",
              },
            ],
          };
        }
        return "ok";
      },
    });

    const agent = await createAgent({
      instructions: "Delegate and relay subagent interactions.",
      model: parentModel,
      modelContextWindowTokens: 128_000,
      name: "subagents-hitl-in-process",
      sandbox: JustBashSandbox.environment(),
      subagents: {
        "collision-child": {
          description: "Returns quickly while parent awaits approval.",
          instructions: "Return immediately.",
          model: mockModel({
            modelId: "collision-child-model",
            respond: () => "collision-child-done",
          }),
        },
        "question-child": {
          description: "Asks the user a question via ask_question.",
          instructions: "Ask where the release should go.",
          model: mockModel({
            modelId: "question-child-model",
            respond(request) {
              const answered = request.toolResults.find((r) => r.name === "ask_question");
              if (answered) return `Child got: ${JSON.stringify(answered.output)}`;
              return {
                toolCalls: [
                  {
                    id: "child-q-1",
                    input: {
                      options: [
                        { description: "Stage first", label: "Staging" },
                        { description: "Ship live", label: "Production" },
                      ],
                      question: "Where should the release go?",
                    },
                    name: "ask_question",
                  },
                ],
              };
            },
          }),
          tools: { ask_question: askQuestion },
        },
        "stock-price": {
          description: "Fetches a stock quote behind once() approval.",
          instructions: "Call get_stock_price for GOOG.",
          model: mockModel({
            modelId: "stock-price-model",
            respond(request) {
              const res = request.toolResults.find((r) => r.name === "get_stock_price");
              if (res) return `GOOG is ${GOOG_PRICE}`;
              return {
                toolCalls: [
                  { id: "stock-call-1", input: { ticker: "GOOG" }, name: "get_stock_price" },
                ],
              };
            },
          }),
          tools: {
            get_stock_price: defineTool({
              approval: once(),
              description: "Fetch quote for ticker.",
              execute: ({ ticker }) => ({ price: GOOG_PRICE, ticker }),
              inputSchema: z.object({ ticker: z.string() }),
            }),
          },
        },
      },
      tools: {
        "collision-gate": defineTool({
          approval: always(),
          description: "Root tool gated by approval alongside a subagent.",
          execute: ({ marker }) => ({ marker }),
          inputSchema: z.object({ marker: z.string() }),
        }),
      },
    });

    const harness = await createInProcessEvalHarness(agent);
    try {
      const suites = [
        {
          id: "subagents-hitl/proxied-approval",
          ...defineEval({
            description: "Subagent tool approval is proxied through the parent and answered.",
            async test(t) {
              const started = await t.send("Call stock-price subagent for GOOG.");
              const { request, session } = await waitForRelayedInteraction(
                t,
                started.session,
                "get_stock_price",
              );
              const resumed = (
                await session.respond([
                  { interactionId: request.interactionId, optionId: "approve" },
                ])
              ).expectOk();
              await waitForReply(t, resumed.session, resumed.reply, GOOG_PRICE);
            },
          }),
        },
        {
          id: "subagents-hitl/typed-approve",
          ...defineEval({
            description:
              "Plain-text approve at the parent settles the subagent's proxied approval.",
            async test(t) {
              const started = await t.send("Call stock-price subagent for GOOG.");
              const { session } = await waitForRelayedInteraction(
                t,
                started.session,
                "get_stock_price",
              );
              const resumed = (await session.send("approve")).expectOk();
              await waitForReply(t, resumed.session, resumed.reply, GOOG_PRICE);
            },
          }),
        },
        {
          id: "subagents-hitl/relayed-question",
          ...defineEval({
            description: "A child's ask_question is relayed through the parent and answered there.",
            async test(t) {
              const started = await t.send("RELAY-question-child ask release target.");
              const { request, session } = await waitForRelayedInteraction(
                t,
                started.session,
                "ask_question",
              );
              const prod = request.request.options?.find((o) => o.label === "Production");
              if (!prod) throw new Error("Missing Production option.");
              const answered = (
                await session.respond([{ interactionId: request.interactionId, optionId: prod.id }])
              ).expectOk();
              await waitForReply(t, answered.session, answered.reply, "Production");
            },
          }),
        },
        {
          id: "subagents-hitl/cancel-withdraws-question",
          ...defineEval({
            description: "Cancelling the parent withdraws a child's relayed question.",
            async test(t) {
              const started = await t.send("RELAY-question-child ask release target.");
              const { request, session } = await waitForRelayedInteraction(
                t,
                started.session,
                "ask_question",
              );
              const live = t.target
                .attach(session.id!, { startIndex: session.state!.streamIndex })
                .watch();
              await session.cancel();
              const cancelled = await live.result();
              cancelled.event("interaction.settled", {
                count: 1,
                data: { interactionId: request.interactionId, outcome: "withdrawn" },
              });
              cancelled.event("turn.settled", { count: 1, data: { outcome: "cancelled" } });
            },
          }),
        },
        {
          id: "subagents-hitl/steering-cancels-approval",
          ...defineEval({
            description: "Unrelated follow-up stops a subagent waiting on approval and settles.",
            async test(t) {
              const started = await t.send("Call stock-price subagent for GOOG.");
              const { request, session } = await waitForRelayedInteraction(
                t,
                started.session,
                "get_stock_price",
              );
              const settled = (await session.send("Actually skip the stock check.")).expectOk();
              settled.event("interaction.settled", {
                count: 1,
                data: { interactionId: request.interactionId, outcome: "withdrawn" },
              });
              settled.messageIncludes("Hello without stock check.");
            },
          }),
        },
        {
          id: "subagents-hitl/mixed-root-approval-and-subagent",
          ...defineEval({
            description: "A root approval and subagent call from one step both survive parking.",
            async test(t) {
              const parked = await t.send("Run collision-gate and collision-child together.");
              const req = parked.session.requireInteraction({
                display: "confirmation",
                toolName: "collision-gate",
              });
              const resumed = (
                await parked.session.respond([
                  { interactionId: req.interactionId, optionId: "approve" },
                ])
              ).expectOk();
              await waitForReply(t, resumed.session, resumed.reply, COLLISION_MARKER);
            },
          }),
        },
      ];

      for (const evaluation of suites) {
        const result = await harness.run(evaluation);
        expect(result.error, evaluation.id).toBeUndefined();
        expect(result.verdict, evaluation.id).toBe("passed");
      }
    } finally {
      await harness.close();
    }
  });
});
