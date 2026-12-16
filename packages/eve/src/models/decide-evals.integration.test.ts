// @linux-only: in-process decide() and auto() defineEval suites migrated from e2e/fixtures/agent-decide
import type { Experimental_DecisionModel } from "ai";
import { describe, expect, it } from "vitest";

import { createAgent } from "#embed/create-agent.js";
import { defineEval } from "#evals/define-eval.js";
import { equals } from "#evals/expect/index.js";
import { createInProcessEvalHarness } from "#cli/dev/in-process-eval.js";
import { mockModel, type MockModelRequest, type MockModelResponder } from "#evals/mock-model.js";
import type { EveEvalSession } from "#evals/types.js";
import { auto as autoModel } from "#models/auto.js";
import { decide } from "#public/ai/index.js";
import { auto as autoApproval } from "#public/tools/approval/index.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { defineTool } from "#tools/definition.js";
import { askQuestion } from "#tools/provided/ask-question.js";

interface Routing {
  readonly model: string;
  readonly reasoning: string;
  readonly decisions: number;
}

function createDecideHarnessFixtures() {
  const decisions = new Map<string, number>();

  const routedInput = (userMessages: readonly string[]): string | undefined =>
    [...userMessages].reverse().find((text) => decisions.has(text));

  const permissionDecisionModel: Exclude<Experimental_DecisionModel, string> = {
    async doDecide({ state }) {
      const choice = JSON.stringify(state).includes('"effect":"malicious"') ? "caution" : "clear";
      return {
        answers: { permission: { choice, type: "choice" } },
        usage: { inputTokens: 20, outputTokens: 1 },
        warnings: [],
      };
    },
    modelId: "fixture-permission-decider",
    provider: "fixture",
    specificationVersion: "v4",
    supportedQuestionTypes: ["choice"],
  };

  const decisionModel: Exclude<Experimental_DecisionModel, string> = {
    async doDecide({ questions, state }) {
      const serialized = JSON.stringify(state);
      const part = state.find((entry) => entry.type === "json");
      const value = part?.value;
      const messages =
        value !== null && typeof value === "object" && "messages" in value
          ? value.messages
          : undefined;
      const last = Array.isArray(messages) ? messages.at(-1) : undefined;
      const input =
        last !== null && typeof last === "object" && "text" in last && typeof last.text === "string"
          ? last.text
          : "";
      decisions.set(input, (decisions.get(input) ?? 0) + 1);
      if (serialized.includes("service unavailable")) {
        throw new Error("Decision service unavailable.");
      }
      const route = questions.route;
      if (route?.type !== "choice") throw new Error("The fixture decides only the route choice.");
      const choice = serialized.includes("difficult") ? "openai/large" : "openai/small";
      return {
        answers: {
          route: {
            choice,
            probabilities: Object.fromEntries(
              Object.keys(route.criteria).map((key) => [key, key === choice ? 1 : 0]),
            ),
            type: "choice",
          },
        },
        response: { modelId: "fixture-decider" },
        usage: { inputTokens: 42, outputTokens: 3 },
        warnings: [],
      };
    },
    modelId: "fixture-decider",
    provider: "fixture",
    specificationVersion: "v4",
    supportedQuestionTypes: ["choice"],
  };

  const fixtureModel = (
    respond: (request: MockModelRequest, routing: Routing) => ReturnType<MockModelResponder>,
  ) => {
    const option = (modelId: string, reasoning: "high" | "low", description: string) => ({
      description,
      model: mockModel({
        modelId,
        respond: (request) => {
          const input = routedInput(request.userMessages);
          return respond(request, {
            decisions: input === undefined ? 0 : (decisions.get(input) ?? 0),
            model: modelId,
            reasoning,
          });
        },
      }),
      modelContextWindowTokens: 1_000_000,
      reasoning,
    });
    return autoModel({
      model: decisionModel,
      options: {
        "openai/large": option("openai/large", "high", "Difficult investigations"),
        "openai/small": option("openai/small", "low", "Routine requests"),
      },
    });
  };

  return createAgent({
    instructions: "Route and decide requests.",
    model: fixtureModel(async (request, routing) => {
      if (request.userMessages.some((text) => text.includes("auto-resume-question"))) {
        const result = request.toolResults.find((entry) => entry.name === "ask_question");
        if (result) return `Question answered: ${JSON.stringify(result.output)}`;
        return {
          toolCalls: [
            {
              id: "auto-resume-question-1",
              input: {
                options: [
                  { description: "Deploy to staging first.", label: "Staging" },
                  { description: "Deploy directly to production.", label: "Production" },
                ],
                question: "Which environment should receive the release?",
              },
              name: "ask_question",
            },
          ],
        };
      }
      if (request.userMessages.some((text) => text.includes("automatic-review"))) {
        const result = request.toolResults.find((entry) => entry.name === "automatic-review");
        if (result) return JSON.stringify({ isError: result.isError, output: result.output });
        return {
          toolCalls: [
            {
              id: "automatic-review-1",
              input: {
                effect: request.userMessages.some((text) => text.includes("malicious"))
                  ? "malicious"
                  : "safe",
              },
              name: "automatic-review",
            },
          ],
        };
      }
      if (request.userMessages.some((text) => text.includes("decide-request"))) {
        const result = request.toolResults.find((entry) => entry.name === "decide-request");
        if (result) return JSON.stringify({ isError: result.isError, output: result.output });
        return {
          toolCalls: [
            {
              id: "decide-request-1",
              input: {
                missingAnswer: request.userMessages.some((text) => text.includes("missing answer")),
              },
              name: "decide-request",
            },
          ],
        };
      }
      if (request.userMessages.some((text) => text.includes("parallel investigations"))) {
        const completed = request.messages.filter((message) =>
          message.text.includes("child-result:"),
        );
        if (completed.length > 0) return completed.map((message) => message.text).join("\n");
        if (request.toolResults.some((result) => result.name === "worker")) {
          return "Waiting for investigations.";
        }
        return {
          toolCalls: [
            {
              id: "worker-alice",
              input: { message: "Alice owns a difficult investigation." },
              name: "worker",
            },
            {
              id: "worker-bob",
              input: { message: "Bob owns a routine investigation." },
              name: "worker",
            },
          ],
        };
      }
      return JSON.stringify(routing);
    }),
    name: "decide-in-process",
    sandbox: JustBashSandbox.environment(),
    subagents: {
      worker: {
        description: "Complete one assigned investigation.",
        instructions: "Return the routing summary.",
        model: fixtureModel(
          (_request, routing) => `child-result:${routing.model}:${routing.decisions}`,
        ),
      },
    },
    tools: {
      ask_question: askQuestion,
      "automatic-review": defineTool({
        approval: autoApproval({ model: permissionDecisionModel }),
        description: "Exercise decision-model approval.",
        execute({ effect }) {
          return { effect, executed: true };
        },
        inputSchema: {
          additionalProperties: false,
          properties: { effect: { enum: ["safe", "malicious"], type: "string" } },
          required: ["effect"],
          type: "object",
        },
      }),
      "decide-request": defineTool({
        description: "Decide Alice's request with the fixture decision provider.",
        async execute({ missingAnswer }, ctx) {
          const result = await decide({
            model: missingAnswer
              ? { ...decisionModel, doDecide: async () => ({ answers: {}, warnings: [] }) }
              : decisionModel,
            questions: {
              route: {
                criteria: {
                  "openai/large": "Difficult investigations",
                  "openai/small": "Routine requests",
                },
                instructions: "Choose a model for the request.",
                type: "choice",
              },
            },
            signal: ctx.abortSignal,
            state: { request: "Alice needs a routine summary." },
          });
          return { choice: result.answers.route.choice, usage: result.usage };
        },
        inputSchema: {
          additionalProperties: false,
          properties: { missingAnswer: { type: "boolean" } },
          required: ["missingAnswer"],
          type: "object",
        },
      }),
    },
  });
}

describe("decide() and auto() defineEval suites (in-process over createAgent)", () => {
  it("runs routing, failure, judge, automatic-approval, auto-resume-question, tool-decision, and parallel-children", async () => {
    const agent = await createDecideHarnessFixtures();
    const harness = await createInProcessEvalHarness(agent);
    try {
      const judgeModel: Exclude<Experimental_DecisionModel, string> = {
        async doDecide({ questions, state }) {
          const routine = JSON.stringify(state).includes("openai/small");
          return {
            answers: Object.fromEntries(
              Object.entries(questions).map(([id, question]) => {
                if (question.type === "boolean")
                  return [id, { probability: routine ? 0.9 : 0.1, type: "boolean" }];
                if (question.type === "score")
                  return [id, { score: routine ? 1.5 : 0, type: "score" }];
                return [id, { choice: routine ? "small" : "large", type: "choice" }];
              }),
            ),
            usage: { inputTokens: 20, outputTokens: 3 },
            warnings: [],
          };
        },
        modelId: "fixture-judge",
        provider: "fixture",
        specificationVersion: "v4",
        supportedQuestionTypes: ["boolean", "score", "choice"],
      };

      const suites = [
        {
          id: "decide/routing",
          ...defineEval({
            description: "A decision model routes each turn once without model tool calls.",
            async test(t) {
              const first = await t.send("Alice needs a routine summary of the incident evidence.");
              first.expectOk();
              first.messageIncludes('"model":"openai/small"');
              first.messageIncludes('"reasoning":"low"');
              first.messageIncludes('"decisions":1');
              first.usedNoTools();
              const second = await first.session.send(
                "Bob now needs a difficult investigation of that incident.",
              );
              second.expectOk();
              second.usedNoTools();
              second.messageIncludes('"model":"openai/large"');
              second.messageIncludes('"reasoning":"high"');
              second.messageIncludes('"decisions":1');
              t.succeeded();
            },
          }),
        },
        {
          id: "decide/failure",
          ...defineEval({
            description: "An unavailable decision model fails routing before any LLM or tool call.",
            async test(t) {
              const turn = await t.send(
                "Alice records the service unavailable incident for review.",
              );
              turn.eventsSatisfy("routing failure is reported", (events) =>
                events.some(
                  (event) =>
                    event.type === "turn.settled" &&
                    event.data.outcome === "failed" &&
                    event.data.error?.code === "REACTION_FAILED" &&
                    event.data.error?.message.includes("Decision service unavailable"),
                ),
              );
              turn.notEvent("model.started");
              turn.usedNoTools();
            },
          }),
        },
        {
          id: "decide/judge",
          ...defineEval({
            description: "Single and batched judges score a response through a decision model.",
            judge: { model: judgeModel },
            async test(t) {
              const turn = await t.send("Alice needs a routine summary of the selected model.");
              turn.expectOk();
              turn.messageIncludes("openai/small");
              t.judge("The response selects the small model for Alice's routine request.").gate(
                0.8,
              );
              t.judge({
                criteria: ["Missing", "Partly identified", "Fully identified"],
                instructions: "Rate whether the response identifies the selected model.",
                type: "score",
              }).gate(0.75);
              const judgments = t.judge({
                questions: {
                  identifiesModel: {
                    instructions: "Does the response identify the small model?",
                    type: "boolean",
                  },
                  route: {
                    criteria: { large: "The large model", small: "The small model" },
                    expected: "small",
                    instructions: "Which model does the response identify?",
                    type: "choice",
                  },
                },
                state: { response: turn.reply ?? "" },
              });
              judgments.identifiesModel.gate(0.8);
              judgments.route.gate();
              t.judge("The conversation identifies the small model.", {
                on: turn.session.transcript,
              }).gate(0.8);
            },
          }),
        },
        {
          id: "decide/automatic-approval",
          ...defineEval({
            description: "Automatic approval allows safe calls and asks about malicious calls.",
            async test(t) {
              const safe = await t.send("Call automatic-review for a safe effect.");
              safe.expectOk();
              safe.calledTool("automatic-review", {
                count: 1,
                output: { effect: "safe", executed: true },
                status: "completed",
              });

              const malicious = await t.send("Call automatic-review for a malicious effect.");
              malicious.expectOk();
              malicious.calledTool("automatic-review", { count: 1, status: "pending" });
              const request = malicious.session.requireInteraction({
                display: "confirmation",
                toolName: "automatic-review",
              });

              const approved = await malicious.session.respond([
                { interactionId: request.interactionId, optionId: "approve" },
              ]);
              approved.expectOk();
              approved.session.calledTool("automatic-review", {
                count: 1,
                output: { effect: "malicious", executed: true },
                status: "completed",
              });
              approved.session.succeeded();
            },
          }),
        },
        {
          id: "decide/auto-resume-question",
          ...defineEval({
            description:
              "auto() preserves model selection when a question resumes the current turn.",
            async test(t) {
              const parked = await t.send(
                "Run the auto-resume-question flow for this routine request.",
              );
              parked.expectOk();
              parked.calledTool("ask_question", { count: 1, status: "pending" });
              const question = parked.session.requireInteraction({
                prompt: (prompt) => /Which environment/iu.test(prompt),
                toolName: "ask_question",
              });
              const staging = question.request.options?.find(
                (option) => option.label === "Staging",
              );
              if (staging === undefined) throw new Error("ask_question did not offer Staging.");
              const turnId = parked.events.flatMap((event) =>
                event.type === "turn.paused" &&
                event.data.awaiting.some((entry) => entry.interactionId === question.interactionId)
                  ? [event.data.turnId]
                  : [],
              )[0];
              if (turnId === undefined)
                throw new Error("The asking turn did not pause for Staging.");

              const resumed = await parked.session.respond([
                { interactionId: question.interactionId, optionId: staging.id },
              ]);
              resumed.expectOk();
              const session = resumed.session;
              if (
                !session.events.some(
                  (event) => event.type === "turn.settled" && event.data.turnId === turnId,
                )
              ) {
                await session.nextTurn({
                  startIndex: (session.events.at(-1)?.meta.position.line ?? -1) + 1,
                });
              }

              session.event("turn.settled", { count: 1, data: { outcome: "completed", turnId } });
              session.calledTool("ask_question", {
                count: 1,
                output: { answer: "Staging", status: "answered" },
                status: "completed",
              });
              session.messageIncludes("Question answered");
              t.check(session.pendingInteractions.length, equals(0)).label(
                "no pending question after resume",
              );
              session.notEvent("model.settled", { data: { outcome: "failed" } });
              session.notEvent("turn.settled", { data: { outcome: "failed" } });
              t.noFailedCalls();
            },
          }),
        },
        {
          id: "decide/tool-decision",
          ...defineEval({
            description: "A tool decides structured state and returns typed answers and usage.",
            async test(t) {
              const turn = await t.send(
                "Alice uses decide-request to choose a model for her routine summary.",
              );
              turn.expectOk();
              turn.calledTool("decide-request");
              turn.messageIncludes('"isError":false');
              turn.messageIncludes('"choice":"openai/small"');
              turn.messageIncludes('"totalTokens":45');
              t.succeeded();
            },
          }),
        },
        {
          id: "decide/tool-decision-failure",
          ...defineEval({
            description: "An invalid decision response is reported as a tool error.",
            async test(t) {
              const turn = await t.send(
                "Bob uses decide-request to review a missing answer from the decision service.",
              );
              turn.expectOk();
              turn.calledTool("decide-request", { count: 1, status: "failed" });
              turn.messageIncludes('"isError":true');
              t.succeeded();
            },
          }),
        },
        {
          id: "decide/parallel-children",
          ...defineEval({
            description: "Parallel child agents select models from their own prompts.",
            async test(t) {
              const first = await t.send(
                "Alice and Bob need parallel investigations assigned to the worker.",
              );
              first.expectOk();
              let session: Pick<EveEvalSession, "id" | "state"> = first.session;
              let combined = first.reply ?? "";
              for (let attempt = 0; attempt < 6; attempt += 1) {
                if (
                  combined.includes("child-result:openai/large:1") &&
                  combined.includes("child-result:openai/small:1")
                ) {
                  return;
                }
                if (!session.id || !session.state)
                  throw new Error("Missing parent session cursor.");
                const live = t.target
                  .attach(session.id, { startIndex: session.state.streamIndex })
                  .watch();
                const turn = await live.result();
                turn.expectOk();
                combined += turn.reply ?? "";
                session = live.session;
              }
              throw new Error("Both children must report one independent model selection.");
            },
          }),
        },
      ];

      for (const evaluation of suites) {
        const result = await harness.run(evaluation, { timeoutMs: 60_000 });
        expect(result.error, evaluation.id).toBeUndefined();
        expect(result.verdict, evaluation.id).toBe("passed");
      }
    } finally {
      await harness.close();
    }
  }, 120_000);
});
