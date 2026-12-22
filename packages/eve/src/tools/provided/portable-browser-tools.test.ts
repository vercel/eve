import { describe, expect, it } from "vitest";
import { askQuestion } from "#public/tools/ask-question-browser.js";
import { sleep } from "#public/tools/sleep-browser.js";
import {
  DEFAULT_ASK_QUESTION,
  DEFAULT_SLEEP,
  lowerPortableTool,
} from "#tools/core-default-tools.js";
import { isFrameworkTool, isInteractionOnly } from "#tools/provided/framework-tool.js";

describe("browser-safe portable tool entries", () => {
  it("lowers browser askQuestion and sleep to portable core tools while keeping framework markers", () => {
    expect(isFrameworkTool(askQuestion)).toBe(true);
    expect(isInteractionOnly(askQuestion.execute)).toBe(true);
    expect(lowerPortableTool("ask_question", askQuestion)).toBe(DEFAULT_ASK_QUESTION);

    expect(isFrameworkTool(sleep)).toBe(true);
    expect(isInteractionOnly(sleep.execute)).toBe(true);
    expect(lowerPortableTool("sleep", sleep)).toBe(DEFAULT_SLEEP);
  });
});
