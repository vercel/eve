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

async function waitForRelayedBatch(
  t: EveEvalContext,
  initial: EveEvalSession,
  toolNames: readonly string[],
) {
  let session: EveEvalSession = initial;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const present = new Set(session.pendingInteractions.map((entry) => entry.call?.name));
    if (toolNames.every((name) => present.has(name))) return session;
    if (!session.id || !session.state) throw new Error("Missing session cursor.");
    const live = t.target.attach(session.id, { startIndex: session.state.streamIndex }).watch();
    const turn = await live.result();
    session = turn.session;
  }
  throw new Error(`Timed out waiting for relayed batch ${toolNames.join(", ")}.`);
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
  it("covers all proxied approval, typed answer, batch approval, relayed question, relayed budget, cancel, steering, and #1201 mixed parking rules", async () => {
    const GOOG_PRICE = "178.92";
    const COLLISION_MARKER = "MIXED-PARK-COMPLETE-7K2M";
    const RELEASE_PAIR_MARKER = "RELEASE-PAIR-DONE-4T8Q";
    let deployRuns = 0;
    let publishRuns = 0;

    const parentModel = mockModel({
      modelId: "subagent-hitl-parent",
      respond(request) {
        const text = request.lastUserMessage ?? "";
        const allText = request.messages.map((m) => m.text).join("\n");
        const gateRes = request.toolResults.find((r) => r.name === "collision-gate");
        const collRes = request.toolResults.find((r) => r.name === "collision-child");
        if ((collRes || allText.includes("collision-child-done")) && !gateRes) {
          throw new Error(
            "Regression #1201: parent resumed with collision-child before collision-gate settled.",
          );
        }
        if (gateRes && (collRes || allText.includes("collision-child-done"))) {
          return COLLISION_MARKER;
        }
        if (allText.includes(GOOG_PRICE)) return `Stock quote: ${GOOG_PRICE}`;
        if (allText.includes("Child got:") && allText.includes("Production")) {
          return "Relayed answer: Production";
        }
        const pairLine = request.messages.find((m) => m.text.includes(RELEASE_PAIR_MARKER));
        if (pairLine) return pairLine.text;
        if (allText.includes("BUDGET-CHILD-DONE")) return "RELAY-RESULT:budget-done";
        if (text.includes("skip the stock check")) return "Hello without stock check.";
        if (
          request.toolResults.some(
            (r) =>
              r.name === "stock-price" ||
              r.name === "question-child" ||
              r.name === "budget-child" ||
              r.name === "release-pair",
          )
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
        if (text.includes("RELAY-budget-child")) {
          return {
            toolCalls: [
              { id: "sub-b-1", input: { message: "Record release step." }, name: "budget-child" },
            ],
          };
        }
        if (text.includes("release-pair")) {
          return {
            toolCalls: [
              { id: "sub-rp-1", input: { message: "Ship release pair." }, name: "release-pair" },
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
        "budget-child": {
          description: "Hits its own usage limit mid-task.",
          instructions: "Record step then reply.",
          limits: {
            sessionUsage: ({ total }) => total.inputTokens + total.outputTokens >= 500,
          },
          model: mockModel({
            modelId: "budget-child-model",
            respond(request) {
              if (request.toolResults.some((r) => r.name === "record_step")) {
                return { text: "BUDGET-CHILD-DONE", usage: { inputTokens: 10, outputTokens: 5 } };
              }
              return {
                toolCalls: [{ id: "rec-1", input: {}, name: "record_step" }],
                usage: { inputTokens: 600, outputTokens: 50 },
              };
            },
          }),
          tools: {
            record_step: defineTool({
              description: "Record a release step.",
              execute: () => ({ recorded: true }),
              inputSchema: z.object({}),
            }),
          },
        },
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
        "release-pair": {
          description: "Requests two tool approvals in one step.",
          instructions: "Call deploy_release and publish_notes together.",
          model: mockModel({
            modelId: "release-pair-model",
            respond(request) {
              const deploy = request.toolResults.find((r) => r.name === "deploy_release");
              const notes = request.toolResults.find((r) => r.name === "publish_notes");
              if (deploy && notes) {
                return `${RELEASE_PAIR_MARKER}:${deploy.isError ? "err" : "ok"}:${notes.isError ? "denied" : "ok"}`;
              }
              return {
                toolCalls: [
                  { id: "rp-deploy-1", input: {}, name: "deploy_release" },
                  { id: "rp-notes-1", input: {}, name: "publish_notes" },
                ],
              };
            },
          }),
          tools: {
            deploy_release: defineTool({
              approval: always(),
              description: "Deploy release.",
              execute: () => {
                deployRuns += 1;
                return { deployed: true };
              },
              inputSchema: z.object({}),
            }),
            publish_notes: defineTool({
              approval: always(),
              description: "Publish release notes.",
              execute: () => {
                publishRuns += 1;
                return { published: true };
              },
              inputSchema: z.object({}),
            }),
          },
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
          id: "subagents-hitl/proxied-approvals-one-at-a-time",
          ...defineEval({
            description:
              "Typed replies at the parent answer a child's two approvals one at a time.",
            async test(t) {
              const started = await t.send("Run release-pair subagent.");
              const blocked = await waitForRelayedBatch(t, started.session, [
                "deploy_release",
                "publish_notes",
              ]);
              const beforeApproveIndex = blocked.state!.streamIndex;
              const first = (await blocked.send("approve")).expectOk();
              if (!first.session.events.some((event) => event.type === "response.admitted")) {
                await t.target
                  .attach(first.session.id!, { startIndex: beforeApproveIndex })
                  .watch()
                  .waitForEvent("response.admitted");
              }
              const second = (await first.session.send("deny")).expectOk();
              await waitForReply(
                t,
                second.session,
                second.reply,
                `${RELEASE_PAIR_MARKER}:ok:denied`,
              );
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
          id: "subagents-hitl/proxied-ask-text-response",
          ...defineEval({
            description: "A typed option label at the parent resolves a child's ask_question.",
            async test(t) {
              const started = await t.send("RELAY-question-child ask release target.");
              const { session } = await waitForRelayedInteraction(
                t,
                started.session,
                "ask_question",
              );
              const answered = (await session.send("Production")).expectOk();
              await waitForReply(t, answered.session, answered.reply, "Production");
            },
          }),
        },
        {
          id: "subagents-hitl/relayed-budget-stop-cancels-parent",
          ...defineEval({
            description: "Stop on a child's relayed budget question also cancels the parent turn.",
            async test(t) {
              const started = await t.send("RELAY-budget-child record release step.");
              const { request, session } = await waitForRelayedInteraction(
                t,
                started.session,
                "budget",
              );
              const stopped = await session.respond([
                { interactionId: request.interactionId, optionId: "deny" },
              ]);
              stopped.event("interaction.settled", {
                count: 1,
                data: {
                  interactionId: request.interactionId,
                  outcome: "declined",
                  response: { optionId: "deny" },
                },
              });
              stopped.event("turn.settled", { count: 1, data: { outcome: "cancelled" } });
              stopped.notEvent("turn.settled", { data: { outcome: "failed" } });
              stopped.notEvent("content.completed", {
                data: { phase: "reply", value: /RELAY-RESULT/u },
              });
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
                data: {
                  interactionId: request.interactionId,
                  outcome: "withdrawn",
                  reason: "superseded-by-message",
                },
              });
              settled.event("task.ended", {
                count: 1,
                data: { outcome: "cancelled", reason: "superseded-by-message" },
              });
              settled.messageIncludes("Hello without stock check.");
            },
          }),
        },
        {
          id: "subagents-hitl/mixed-root-approval-and-subagent",
          ...defineEval({
            description: "Regression #1201: root approval and subagent call both survive parking.",
            async test(t) {
              const parked = await t.send("Run collision-gate and collision-child together.");
              parked.calledTool("collision-gate", { count: 1, status: "pending" });
              parked.eventOrder([
                { type: "call.requested" },
                { data: { request: { kind: "approval" } }, type: "interaction.opened" },
                { type: "turn.paused" },
              ]);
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
              t.calledTool("collision-gate", { count: 1, status: "completed" });
              t.calledAgent("collision-child", { count: 1, status: "completed" });
              t.noFailedCalls();
            },
          }),
        },
      ];

      for (const evaluation of suites) {
        const result = await harness.run(evaluation, { timeoutMs: 30_000 });
        expect(result.error, evaluation.id).toBeUndefined();
        expect(result.verdict, evaluation.id).toBe("passed");
      }
      expect(deployRuns).toBe(1);
      expect(publishRuns).toBe(0);
    } finally {
      await harness.close();
    }
  }, 60_000);
});
