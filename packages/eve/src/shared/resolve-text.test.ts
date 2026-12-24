import { describe, expect, it } from "vitest";
import type { InteractionRequest } from "#protocol/session-events/families/interaction.js";
import {
  allowsPositionalReply,
  answerFromText,
  renderTextInteraction,
  textReplyInstruction,
} from "#shared/resolve-text.js";

const asked = (interactionId: string, request: InteractionRequest) => ({ interactionId, request });

const APPROVAL_REQUEST = asked("req-1", {
  allowFreeform: false,
  display: "confirmation",
  kind: "approval",
  options: [
    { id: "approve", label: "Approve", style: "primary" },
    { id: "cancel", label: "Cancel", style: "danger" },
  ],
  prompt: 'Approve tool "bash"?',
});

const SELECT_REQUEST = asked("req-2", {
  display: "select",
  kind: "question",
  options: [
    { id: "postgres", label: "Postgres" },
    { id: "mysql", label: "MySQL" },
    { id: "sqlite", label: "SQLite" },
  ],
  prompt: "Which database?",
});

const FREEFORM_REQUEST = asked("req-3", {
  allowFreeform: true,
  display: "text",
  kind: "question",
  prompt: "What is your name?",
});

const SELECT_WITH_FREEFORM_REQUEST = asked("req-4", {
  allowFreeform: true,
  display: "select",
  kind: "question",
  options: [
    { id: "red", label: "Red" },
    { id: "blue", label: "Blue" },
  ],
  prompt: "Pick a color or enter a custom one.",
});

describe("answerFromText", () => {
  it("returns undefined for empty text", () => {
    expect(answerFromText("", APPROVAL_REQUEST)).toBeUndefined();
  });

  it("returns undefined for whitespace-only text", () => {
    expect(answerFromText("   ", APPROVAL_REQUEST)).toBeUndefined();
  });

  it("matches option by exact ID (case-insensitive)", () => {
    expect(answerFromText("approve", APPROVAL_REQUEST)).toEqual({
      interactionId: "req-1",
      optionId: "approve",
    });
    expect(answerFromText("APPROVE", APPROVAL_REQUEST)).toEqual({
      interactionId: "req-1",
      optionId: "approve",
    });
  });

  it("matches option by exact label (case-insensitive)", () => {
    expect(answerFromText("Postgres", SELECT_REQUEST)).toEqual({
      interactionId: "req-2",
      optionId: "postgres",
    });
    expect(answerFromText("mysql", SELECT_REQUEST)).toEqual({
      interactionId: "req-2",
      optionId: "mysql",
    });
  });

  it("matches option by 1-based numeric index", () => {
    expect(answerFromText("1", SELECT_REQUEST)).toEqual({
      interactionId: "req-2",
      optionId: "postgres",
    });
    expect(answerFromText("3", SELECT_REQUEST)).toEqual({
      interactionId: "req-2",
      optionId: "sqlite",
    });
  });

  it("does not match out-of-range numeric index", () => {
    expect(answerFromText("0", SELECT_REQUEST)).toBeUndefined();
    expect(answerFromText("4", SELECT_REQUEST)).toBeUndefined();
  });

  it("reads a position only from plain digits", () => {
    for (const text of ["2.0", "+2", "0x2", "2e0", " 2.00 "]) {
      expect(answerFromText(text, SELECT_REQUEST)).toBeUndefined();
    }
  });

  it("does not read a typed number as a position when option labels are numbers", () => {
    const numeric = asked("req-5", {
      display: "select",
      kind: "question",
      options: [
        { id: "a", label: "1" },
        { id: "b", label: "2" },
        { id: "c", label: "5" },
        { id: "d", label: "10" },
        { id: "e", label: "25" },
      ],
      prompt: "How many?",
    });
    expect(answerFromText("5", numeric)).toEqual({ interactionId: "req-5", optionId: "c" });
    expect(answerFromText("3", numeric)).toBeUndefined();
    expect(
      answerFromText("3", {
        ...numeric,
        request: { ...numeric.request, allowFreeform: true },
      }),
    ).toEqual({ interactionId: "req-5", text: "3" });
  });

  it("does not read a typed number as a position when option ids are numbers", () => {
    const numericIds = asked("req-6", {
      display: "select",
      kind: "question",
      options: [
        { id: "1", label: "One" },
        { id: "5", label: "Five" },
        { id: "9", label: "Nine" },
      ],
      prompt: "Pick",
    });
    expect(answerFromText("5", numericIds)).toEqual({ interactionId: "req-6", optionId: "5" });
    expect(answerFromText("3", numericIds)).toBeUndefined();
  });

  it("returns undefined when text does not match any option and freeform is disabled", () => {
    expect(answerFromText("yes", APPROVAL_REQUEST)).toBeUndefined();
    expect(answerFromText("sure", APPROVAL_REQUEST)).toBeUndefined();
    expect(answerFromText("maybe", SELECT_REQUEST)).toBeUndefined();
  });

  it("falls back to freeform text when allowFreeform is true", () => {
    expect(answerFromText("Alice", FREEFORM_REQUEST)).toEqual({
      interactionId: "req-3",
      text: "Alice",
    });
  });

  it("matches option first, freeform second when both available", () => {
    expect(answerFromText("red", SELECT_WITH_FREEFORM_REQUEST)).toEqual({
      interactionId: "req-4",
      optionId: "red",
    });
    expect(answerFromText("green", SELECT_WITH_FREEFORM_REQUEST)).toEqual({
      interactionId: "req-4",
      text: "green",
    });
  });

  it("falls back to freeform for requests with no options", () => {
    const noOptions = asked("req-5", { kind: "question", prompt: "Tell me something." });
    expect(answerFromText("anything", noOptions)).toEqual({
      interactionId: "req-5",
      text: "anything",
    });
  });

  it("trims whitespace from input", () => {
    expect(answerFromText("  approve  ", APPROVAL_REQUEST)).toEqual({
      interactionId: "req-1",
      optionId: "approve",
    });
  });

  it("never matches typed text when acceptsTypedAnswers is false", () => {
    const buttonsOnlyApproval = asked("req-no-typed", {
      acceptsTypedAnswers: false,
      allowFreeform: false,
      kind: "approval",
      options: [
        { id: "approve", label: "Approve" },
        { id: "deny", label: "Deny" },
      ],
      prompt: "Approve send?",
    });
    expect(answerFromText("approve", buttonsOnlyApproval)).toBeUndefined();
    expect(answerFromText("1", buttonsOnlyApproval)).toBeUndefined();

    const buttonsOnlyFreeform = asked("req-no-typed-q", {
      acceptsTypedAnswers: false,
      allowFreeform: true,
      kind: "question",
      prompt: "Pick an option",
    });
    expect(answerFromText("freeform text", buttonsOnlyFreeform)).toBeUndefined();
  });
});

describe("renderTextInteraction", () => {
  it("numbers options that can be picked by position", () => {
    expect(renderTextInteraction(SELECT_REQUEST.request)).toBe(
      "Which database?\n\n1. Postgres\n2. MySQL\n3. SQLite",
    );
  });

  it("does not number options whose labels are numbers", () => {
    expect(
      renderTextInteraction({
        options: [
          { id: "a", label: "1" },
          { id: "b", label: "5" },
        ],
        prompt: "How many?",
      }),
    ).toBe("How many?\n\n- 1\n- 5");
  });

  it("matches reply instructions to whether positional replies are allowed", () => {
    const numericIds = {
      options: [
        { id: "1", label: "One" },
        { id: "5", label: "Five" },
        { id: "9", label: "Nine" },
      ],
    };
    expect(allowsPositionalReply(SELECT_REQUEST.request.options)).toBe(true);
    expect(allowsPositionalReply(numericIds.options)).toBe(false);
    expect(textReplyInstruction(SELECT_REQUEST.request)).toBe("Reply with a number to choose.");
    expect(textReplyInstruction(SELECT_WITH_FREEFORM_REQUEST.request)).toBe(
      "Reply with a number, or with your own answer.",
    );
    expect(textReplyInstruction(numericIds)).toBe("Reply with an option to choose.");
    expect(textReplyInstruction({ ...numericIds, allowFreeform: true })).toBe(
      "Reply with an option, or with your own answer.",
    );
  });
});
