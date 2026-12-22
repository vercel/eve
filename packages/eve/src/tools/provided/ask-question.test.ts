import { describe, expect, it, vi } from "vitest";

import { WorkflowToolRunAsks } from "#hosts/workflow/tools/ask.js";
import { DEFAULT_ASK_QUESTION } from "#tools/core-default-tools.js";
import {
  ASK_QUESTION_INPUT_SCHEMA,
  ASK_QUESTION_TOOL_DESCRIPTION,
  askQuestion,
} from "#tools/provided/ask-question.js";
import { toAskQuestionOutput, toAskQuestionRequest } from "#tools/provided/ask-question-body.js";
import { isWorkflowToolDefinition } from "#tools/workflow-definition.js";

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
  it("defines a blocking workflow tool that asks through ctx.ask()", async () => {
    const definition = askQuestion;
    const ask = vi.fn().mockResolvedValue({ optionId: "Blue", status: "answered" });

    expect(isWorkflowToolDefinition(definition)).toBe(true);
    expect(definition.description).toBe(ASK_QUESTION_TOOL_DESCRIPTION);
    await expect(definition.execute(colorQuestion, { ask } as never)).resolves.toEqual({
      answer: "Blue",
      status: "answered",
    });
    expect(ask).toHaveBeenCalledExactlyOnceWith(toAskQuestionRequest(colorQuestion));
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

  it("reports a withdrawn question as interrupted and passes through expired and unavailable", () => {
    expect(toAskQuestionOutput({ status: "cancelled" })).toEqual({ interrupted: true });
    expect(toAskQuestionOutput({ status: "expired" })).toEqual({ status: "expired" });
    expect(toAskQuestionOutput({ status: "unavailable" })).toEqual({
      status: "unavailable",
    });

    const asks = new WorkflowToolRunAsks("run-1");
    const { answer, requestId } = asks.open(() => async () => {});
    asks.settle({ kind: "expired", requestId });
    return expect(answer).resolves.toEqual({ status: "expired" });
  });
});
