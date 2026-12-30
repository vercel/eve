import { describe, expect, it } from "vitest";

import { createCoreSession, memory } from "#embed/core-session.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { DEFAULT_ASK_QUESTION } from "#tools/core-default-tools.js";
import {
  ASK_QUESTION_INPUT_SCHEMA,
  ASK_QUESTION_TOOL_DESCRIPTION,
  askQuestion,
  toAskQuestionOutput,
  toAskQuestionRequest,
} from "#tools/provided/ask-question.js";

function accepts(value: unknown): boolean {
  const result = ASK_QUESTION_INPUT_SCHEMA["~standard"].validate(value);
  if (result instanceof Promise) throw new Error("Expected synchronous validation.");
  return result.issues === undefined;
}

const colorQuestion = {
  options: [
    { description: "Warm and bold.", label: "Red (Recommended)" },
    { description: "Calm and cool.", label: "Blue" },
  ],
  question: "Which color should the banner use?",
};

describe("askQuestion", () => {
  it("defines a resumable tool that asks through a session interaction", async () => {
    const definition = askQuestion;

    expect(definition.description).toBe(ASK_QUESTION_TOOL_DESCRIPTION);
    const session = createCoreSession({
      agent: {
        defaultTools: false,
        model: createScriptedModel([
          { toolCall: { id: "ask-1", input: colorQuestion, name: "ask_question" } },
          ({ prompt }) => `Chose:${JSON.stringify(prompt.at(-1))}`,
        ]).model,
        name: "ask-question-test",
        tools: { ask_question: definition },
      },
      storage: memory(),
    });
    const parked = await session.send("Pick a color.");
    expect(parked.status).toBe("parked");
    const pending = await session.pending();
    expect(pending).toHaveLength(1);
    expect(pending[0]?.request).toMatchObject({
      allowFreeform: true,
      display: "select",
      kind: "question",
      prompt: toAskQuestionRequest(colorQuestion).prompt,
    });
    const settled = await session.answer(pending[0]!.interactionId, { optionId: "Blue" });
    expect(settled.status).toBe("idle");
    expect(settled.settledTurn?.output).toContain("Blue");
  });

  it("accepts one question with at most three label and description options", () => {
    expect(accepts(colorQuestion)).toBe(true);
    expect(accepts({ question: "What should we call it?" })).toBe(true);
    expect(
      accepts({
        options: [colorQuestion.options[0]],
        question: "Only one choice?",
      }),
    ).toBe(false);
    expect(
      accepts({
        options: [...colorQuestion.options, ...colorQuestion.options],
        question: "Too many choices?",
      }),
    ).toBe(false);
    expect(
      accepts({
        options: colorQuestion.options.map((option, index) => ({ ...option, id: `opt_${index}` })),
        question: colorQuestion.question,
      }),
    ).toBe(true);
    expect(
      accepts({
        options: colorQuestion.options.map((option) => ({ ...option, id: "dup" })),
        question: colorQuestion.question,
      }),
    ).toBe(false);
    expect(
      accepts({
        options: colorQuestion.options.map((option) => ({ ...option, extra: "nope" })),
        question: colorQuestion.question,
      }),
    ).toBe(false);
    expect(accepts({ ...colorQuestion, questions: [colorQuestion] })).toBe(false);
    expect(
      accepts({
        options: [colorQuestion.options[1], colorQuestion.options[1]],
        question: "Blue or blue?",
      }),
    ).toBe(false);
  });

  it("keeps portable DEFAULT_ASK_QUESTION schema validation in sync with optional option ids", () => {
    const schema = DEFAULT_ASK_QUESTION.inputSchema as {
      "~standard": { validate(value: unknown): { issues?: readonly unknown[] } };
    };
    expect(
      schema["~standard"].validate({
        options: [
          { description: "Warm and bold.", id: "red", label: "Red (Recommended)" },
          { description: "Calm and cool.", id: "blue", label: "Blue" },
        ],
        question: colorQuestion.question,
      }).issues,
    ).toBeUndefined();
    expect(
      schema["~standard"].validate({
        options: [
          { description: "Warm and bold.", id: "dup", label: "Red (Recommended)" },
          { description: "Calm and cool.", id: "dup", label: "Blue" },
        ],
        question: colorQuestion.question,
      }).issues,
    ).toBeDefined();
    expect(
      schema["~standard"].validate({
        options: [
          { description: "Warm and bold.", id: "Blue", label: "Red (Recommended)" },
          { description: "Calm and cool.", label: "Blue" },
        ],
        question: colorQuestion.question,
      }).issues,
    ).toBeDefined();
  });
});

describe("toAskQuestionRequest", () => {
  it("always allows free text", () => {
    expect(toAskQuestionRequest(colorQuestion)).toEqual({
      allowFreeform: true,
      display: "select",
      options: [
        { description: "Warm and bold.", id: "Red (Recommended)", label: "Red (Recommended)" },
        { description: "Calm and cool.", id: "Blue", label: "Blue" },
      ],
      prompt: "Which color should the banner use?",
    });
    expect(toAskQuestionRequest({ question: "What should we call it?" })).toEqual({
      allowFreeform: true,
      display: "text",
      prompt: "What should we call it?",
    });
    expect(
      toAskQuestionRequest({
        options: [
          { description: "Rewrite.", id: "rewrite", label: "Rewrite the plan" },
          { description: "Keep.", label: "Keep as is" },
        ],
        question: "How should we proceed?",
      }),
    ).toEqual({
      allowFreeform: true,
      display: "select",
      options: [
        { description: "Rewrite.", id: "rewrite", label: "Rewrite the plan" },
        { description: "Keep.", id: "Keep as is", label: "Keep as is" },
      ],
      prompt: "How should we proceed?",
    });
  });
});

describe("toAskQuestionOutput", () => {
  it("returns the chosen label or the user's own words", () => {
    expect(toAskQuestionOutput({ optionId: "Red (Recommended)", status: "answered" })).toEqual({
      answer: "Red (Recommended)",
      status: "answered",
    });
    expect(toAskQuestionOutput({ status: "answered", text: "Green" })).toEqual({
      answer: "Green",
      status: "answered",
    });
  });

  it("reports a withdrawn question as interrupted and passes through unavailable", () => {
    expect(toAskQuestionOutput({ status: "cancelled" })).toEqual({ interrupted: true });
    expect(toAskQuestionOutput({ status: "unavailable" })).toEqual({
      status: "unavailable",
    });
  });
});
