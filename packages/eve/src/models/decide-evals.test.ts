import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import type { Experimental_DecisionModel } from "ai";
import { describe, expect, it } from "vitest";

import { dynamicEvaluate } from "#dynamic/definition.js";
import type { DynamicKey, Occurrence } from "#shared/dynamic-sentinel.js";
import { auto as autoModel } from "#models/auto.js";
import { decide } from "#public/ai/index.js";
import { auto as autoApproval } from "#public/tools/approval/index.js";
import { defineHarness } from "#shared/harness-definition.js";
import { coreTestSession, ofType } from "#testing/core-session.js";
import { createScriptedModel, type ScriptedTurn } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";
import { DEFAULT_ASK_QUESTION } from "#embed/default-tools.js";

interface Routing {
  readonly model: string;
  readonly reasoning: string;
  readonly decisions: number;
}

function userTexts(prompt: LanguageModelV4CallOptions["prompt"]): string[] {
  return prompt.flatMap((message) => {
    if (message.role !== "user") return [];
    return message.content
      .filter(
        (part): part is { readonly type: "text"; readonly text: string } => part.type === "text",
      )
      .map((part) => part.text);
  });
}

function toolResultOf(
  prompt: LanguageModelV4CallOptions["prompt"],
  toolName: string,
): { readonly isError: boolean; readonly output: unknown } | undefined {
  for (const message of [...prompt].reverse()) {
    if (message.role !== "tool") continue;
    for (const part of message.content) {
      if (part.type !== "tool-result" || part.toolName !== toolName) continue;
      const isError =
        part.output.type === "error-text" ||
        part.output.type === "error-json" ||
        part.output.type === "execution-denied";
      return {
        isError,
        output: "value" in part.output ? part.output.value : part.output,
      };
    }
  }
  return undefined;
}

function autoHarness(selector: ReturnType<typeof autoModel>) {
  const memos = new Map<string, Promise<unknown>>();
  return defineHarness({
    model: async (ctx, below) => {
      if (ctx.purpose === "compaction") return below();
      return await dynamicEvaluate(selector)({
        ...ctx,
        memo: async <T>(key: DynamicKey, fn: (occurrence: Occurrence) => T | Promise<T>) => {
          const cacheKey = `${ctx.session.id}:${JSON.stringify(key)}`;
          let entry = memos.get(cacheKey);
          if (entry === undefined) {
            entry = Promise.resolve().then(() =>
              fn({ abortSignal: new AbortController().signal, idempotencyKey: cacheKey }),
            );
            memos.set(cacheKey, entry);
          }
          return (await entry) as T;
        },
        messages: async () => ctx.history as never,
      });
    },
  });
}

function createDecideFixtures() {
  const decisions = new Map<string, number>();

  const routedInput = (texts: readonly string[]): string | undefined =>
    [...texts].reverse().find((text) => decisions.has(text));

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

  const selectorFor = (
    respond: (options: LanguageModelV4CallOptions, routing: Routing) => ScriptedTurn,
  ) => {
    const option = (modelId: string, reasoning: "high" | "low", description: string) => ({
      description,
      model: createScriptedModel(
        (options) => {
          const input = routedInput(userTexts(options.prompt));
          return respond(options, {
            decisions: input === undefined ? 0 : (decisions.get(input) ?? 0),
            model: modelId,
            reasoning,
          });
        },
        { modelId },
      ).model,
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

  const rootSelector = selectorFor((options, routing) => {
    const texts = userTexts(options.prompt);
    if (texts.some((text) => text.includes("auto-resume-question"))) {
      const result = toolResultOf(options.prompt, "ask_question");
      if (result !== undefined) return `Question answered: ${JSON.stringify(result.output)}`;
      return {
        toolCall: {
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
      };
    }
    if (texts.some((text) => text.includes("automatic-review"))) {
      const result = toolResultOf(options.prompt, "automatic-review");
      if (result !== undefined) return JSON.stringify(result);
      return {
        toolCall: {
          id: "automatic-review-1",
          input: {
            effect: texts.some((text) => text.includes("malicious")) ? "malicious" : "safe",
          },
          name: "automatic-review",
        },
      };
    }
    if (texts.some((text) => text.includes("decide-request"))) {
      const result = toolResultOf(options.prompt, "decide-request");
      if (result !== undefined) return JSON.stringify(result);
      return {
        toolCall: {
          id: "decide-request-1",
          input: { missingAnswer: texts.some((text) => text.includes("missing answer")) },
          name: "decide-request",
        },
      };
    }
    if (texts.some((text) => text.includes("parallel investigations"))) {
      const results = options.prompt.flatMap((message) =>
        message.role === "tool"
          ? message.content.flatMap((part) =>
              part.type === "tool-result" && part.toolName === "agent"
                ? [String("value" in part.output ? part.output.value : part.output)]
                : [],
            )
          : [],
      );
      if (results.length >= 2) return results.join("\n");
      return {
        toolCalls: [
          {
            id: "worker-alice",
            input: { prompt: "Alice owns a difficult investigation.", target: "worker" },
            name: "agent",
          },
          {
            id: "worker-bob",
            input: { prompt: "Bob owns a routine investigation.", target: "worker" },
            name: "agent",
          },
        ],
      };
    }
    return JSON.stringify(routing);
  });

  const workerSelector = selectorFor(
    (_options, routing) => `child-result:${routing.model}:${routing.decisions}`,
  );

  const openSession = (sessionId: string) =>
    coreTestSession({
      agent: {
        defaultTools: false,
        harness: autoHarness(rootSelector),
        instructions: "Route and decide requests.",
        modelContextWindowTokens: 1_000_000,
        subagents: {
          worker: {
            defaultTools: false,
            description: "Complete one assigned investigation.",
            harness: autoHarness(workerSelector),
            instructions: "Return the routing summary.",
            model: createScriptedModel(["unused"]).model,
            modelContextWindowTokens: 1_000_000,
          },
        },
        tools: {
          ask_question: DEFAULT_ASK_QUESTION,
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
      },
      sessionId,
      steps: ["unused"],
    });

  return { decisionModel, openSession };
}

describe("decide() and auto() over coreTestSession", () => {
  it("routes each turn once without model tool calls", async () => {
    const { openSession } = createDecideFixtures();
    const session = openSession("decide-routing");

    const first = await session.send("Alice needs a routine summary of the incident evidence.");
    expect(first.status).toBe("idle");
    expect(first.settledTurn?.output).toBe(
      JSON.stringify({ decisions: 1, model: "openai/small", reasoning: "low" }),
    );

    const second = await session.send("Bob now needs a difficult investigation of that incident.");
    expect(second.status).toBe("idle");
    expect(second.settledTurn?.output).toBe(
      JSON.stringify({ decisions: 1, model: "openai/large", reasoning: "high" }),
    );

    const events = await session.readEvents();
    expect(ofType(events, "call.requested")).toEqual([]);
  });

  it("fails routing before any model or tool call when the decision model is unavailable", async () => {
    const { openSession } = createDecideFixtures();
    const session = openSession("decide-failure");

    await session.send("Alice records the service unavailable incident for review.");
    const events = await session.readEvents();

    expect(ofType(events, "model.started")).toEqual([]);
    expect(ofType(events, "call.requested")).toEqual([]);
    expect(ofType(events, "turn.settled")).toMatchObject([
      {
        data: {
          error: {
            code: "REACTION_FAILED",
            message: expect.stringContaining("Decision service unavailable"),
          },
          outcome: "failed",
        },
      },
    ]);
  });

  it("evaluates boolean, score, and choice questions through decide()", async () => {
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

    const result = await decide({
      model: judgeModel,
      questions: {
        identifiesModel: {
          instructions: "Does the response identify the small model?",
          type: "boolean",
        },
        quality: {
          criteria: ["Missing", "Partly identified", "Fully identified"],
          instructions: "Rate whether the response identifies the selected model.",
          type: "score",
        },
        route: {
          criteria: { large: "The large model", small: "The small model" },
          instructions: "Which model does the response identify?",
          type: "choice",
        },
      },
      state: { response: '{"model":"openai/small"}' },
    });

    expect(result.answers.identifiesModel.probability).toBeGreaterThanOrEqual(0.8);
    expect(result.answers.quality.score).toBe(1.5);
    expect(result.answers.route.choice).toBe("small");
    expect(result.usage.totalTokens).toBe(23);
  });

  it("allows safe calls automatically and requests confirmation for malicious calls", async () => {
    const { openSession } = createDecideFixtures();
    const safeSession = openSession("decide-auto-approval-safe");
    const safe = await safeSession.send("Call automatic-review for a safe effect.");
    expect(safe.status).toBe("idle");
    expect(String(safe.settledTurn?.output)).toContain('"effect":"safe"');
    expect(ofType(await safeSession.readEvents(), "interaction.opened")).toEqual([]);

    const maliciousSession = openSession("decide-auto-approval-malicious");
    const parked = await maliciousSession.send("Call automatic-review for a malicious effect.");
    expect(parked.status).toBe("parked");
    const [req] = await maliciousSession.pending();
    expect(req?.request.display).toBe("confirmation");

    const approved = await maliciousSession.answer(req!.interactionId, { optionId: "approve" });
    expect(approved.status).toBe("idle");
    expect(String(approved.settledTurn?.output)).toContain('"effect":"malicious"');
    expect(ofType(await maliciousSession.readEvents(), "call.settled")).toMatchObject([
      { data: { outcome: "completed", output: { effect: "malicious", executed: true } } },
    ]);
  });

  it("preserves auto() model selection when ask_question pauses and resumes a turn", async () => {
    const { openSession } = createDecideFixtures();
    const session = openSession("decide-auto-resume-question");

    const parked = await session.send(
      "Run the auto-resume-question flow for this routine request.",
    );
    expect(parked.status).toBe("parked");
    const [question] = await session.pending();
    const staging = question?.request.options?.find((option) => option.label === "Staging");
    expect(staging).toBeDefined();

    const resumed = await session.answer(question!.interactionId, { optionId: staging!.id });
    expect(resumed.status).toBe("idle");
    expect(String(resumed.settledTurn?.output)).toContain("Question answered");
    expect(await session.pending()).toEqual([]);

    const events = await session.readEvents();
    expect(ofType(events, "turn.settled")).toMatchObject([{ data: { outcome: "completed" } }]);
    expect(ofType(events, "call.settled")).toMatchObject([
      { data: { outcome: "completed", output: { answer: "Staging", status: "answered" } } },
    ]);
    expect(ofType(events, "model.settled").some((e) => e.data.outcome === "failed")).toBe(false);
  });

  it("runs decide() inside a tool and surfaces missing-answer failures as tool errors", async () => {
    const { openSession } = createDecideFixtures();
    const okSession = openSession("decide-tool-ok");
    const ok = await okSession.send(
      "Alice uses decide-request to choose a model for her routine summary.",
    );
    expect(ok.status).toBe("idle");
    expect(String(ok.settledTurn?.output)).toContain('"isError":false');
    expect(String(ok.settledTurn?.output)).toContain('"choice":"openai/small"');
    expect(String(ok.settledTurn?.output)).toContain('"totalTokens":45');

    const failSession = openSession("decide-tool-fail");
    const failed = await failSession.send(
      "Bob uses decide-request to review a missing answer from the decision service.",
    );
    expect(failed.status).toBe("idle");
    expect(String(failed.settledTurn?.output)).toContain('"isError":true');
    expect(ofType(await failSession.readEvents(), "call.settled")).toMatchObject([
      { data: { outcome: "failed" } },
    ]);
  });

  it("routes parallel child agents independently from their own prompts", async () => {
    const { openSession } = createDecideFixtures();
    const session = openSession("decide-parallel-children");

    const done = await session.send(
      "Alice and Bob need parallel investigations assigned to the worker.",
    );
    expect(done.status).toBe("idle");
    const output = String(done.settledTurn?.output ?? "");
    expect(output).toContain("child-result:openai/large:1");
    expect(output).toContain("child-result:openai/small:1");
  });
});
