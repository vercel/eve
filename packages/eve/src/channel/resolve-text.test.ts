import { describe, expect, it } from "vitest";
import type { InteractionRequest } from "#protocol/session-events/families/interaction.js";
import {
  answerFromText,
  formatOverflowingOptions,
  formatPromptWithOverflowingOptions,
} from "#channel/resolve-text.js";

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
});

describe("formatOverflowingOptions", () => {
  it("ignores whitespace-only descriptions and triggers when a label exceeds the control limit", () => {
    expect(
      formatOverflowingOptions([{ description: "   ", id: "a", label: "Short" }], {
        descriptionMaxLength: 0,
        labelMaxLength: 64,
        maxLength: 500,
      }),
    ).toBeUndefined();

    const longLabel = "L".repeat(70);
    expect(
      formatOverflowingOptions(
        [
          { id: "a", label: longLabel },
          { id: "b", label: "Short" },
        ],
        { descriptionMaxLength: 0, labelMaxLength: 64, maxLength: 500 },
      ),
    ).toBe(`1. ${longLabel}\n2. Short`);
  });

  it("allocates budget fairly across many options so every option remains visible", () => {
    const options = Array.from({ length: 25 }, (_, index) => ({
      description: `Detail ${index + 1} ${"x".repeat(200)}`,
      id: `opt_${index + 1}`,
      label: `Option ${index + 1}`,
    }));
    const formatted = formatOverflowingOptions(options, {
      descriptionMaxLength: 0,
      maxLength: 1000,
    });

    expect(formatted).toBeDefined();
    expect(formatted!.length).toBeLessThanOrEqual(1000);
    expect(formatted).toContain("1. Option 1");
    expect(formatted).toContain("25. Option 25");
  });

  it("gives unused budget from short options to a longer option", () => {
    const formatted = formatPromptWithOverflowingOptions(
      "Pick",
      [
        { description: "D".repeat(300), id: "long", label: "Long" },
        { description: "Short.", id: "short", label: "Short" },
      ],
      { descriptionMaxLength: 0, maxLength: 200 },
    );

    expect(formatted).toBeDefined();
    expect(formatted!.length).toBeLessThanOrEqual(200);
    expect(formatted).toContain("2. Short - Short.");
    expect(formatted!.length).toBeGreaterThan(180);
  });
});
