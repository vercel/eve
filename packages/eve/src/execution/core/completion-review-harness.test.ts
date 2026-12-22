import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  COMPLETION_REVIEW_PROMPT,
  createCompletionReviewHarness,
} from "#execution/core/completion-review-harness.js";
import { REPLY_TOOL_NAME } from "#protocol/reply-tool.js";
import { createBareCoreTestSession } from "#testing/bare-core-session.js";
import { createScriptedModel, type ScriptedTurn } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";

const workTool = defineTool({
  description: "Do one piece of work.",
  execute: async () => ({ ok: true }),
  inputSchema: z.object({}),
});

type SendInput = Parameters<ReturnType<typeof createBareCoreTestSession>["send"]>;

const work = (id: string): ScriptedTurn => ({ toolCalls: [{ id, input: {}, name: "work" }] });

async function runTurns(
  replies: readonly ScriptedTurn[],
  sends: readonly SendInput[] = [["Do the work."]],
) {
  const { calls, model } = createScriptedModel(
    (_options, index) => replies[index - 1] ?? "Unexpected extra step.",
  );
  const session = createBareCoreTestSession({
    harness: createCompletionReviewHarness(),
    instructions: "Work.",
    model,
    modelContextWindowTokens: 128_000,
    tools: { work: workTool },
  });
  for (const send of sends) await session.send(...send);
  const outcomes = (await session.events()).flatMap((event) =>
    event.type === "turn.settled" ? [event.data.outcome] : [],
  );
  const marker = COMPLETION_REVIEW_PROMPT.split("\n")[0]!;
  return {
    outcomes,
    reviews: calls.map(({ prompt }) => JSON.stringify(prompt).split(marker).length - 1),
  };
}

describe("createCompletionReviewHarness", () => {
  it("reviews once after tool work, and lets the review call tools", async () => {
    const result = await runTurns([work("a"), "Done.", work("b"), "Reviewed."]);
    expect(result).toEqual({ outcomes: ["completed"], reviews: [0, 0, 1, 1] });
  });

  it("reviews again in the next turn that uses tools", async () => {
    const result = await runTurns(
      [work("a"), "Done.", "Reviewed.", work("b"), "Done.", "Reviewed."],
      [["First."], ["Second."]],
    );
    expect(result).toEqual({ outcomes: ["completed", "completed"], reviews: [0, 0, 1, 1, 1, 2] });
  });

  it("does not review a turn without tool calls", async () => {
    expect(await runTurns(["Hello."])).toEqual({ outcomes: ["completed"], reviews: [0] });
  });

  it("does not carry an earlier turn's tool calls into a later turn", async () => {
    const result = await runTurns(
      [work("a"), "Done.", "Reviewed.", "Hello."],
      [["First."], ["Hi."]],
    );
    expect(result).toEqual({ outcomes: ["completed", "completed"], reviews: [0, 0, 1, 1] });
  });

  it("does not review a turn that must return structured output", async () => {
    const outputSchema = {
      properties: { ok: { type: "boolean" } },
      required: ["ok"],
      type: "object",
    } as const;
    const reply: ScriptedTurn = {
      toolCalls: [{ id: "r", input: { ok: true }, name: REPLY_TOOL_NAME }],
    };
    const result = await runTurns([work("a"), reply], [["Work.", { outputSchema }]]);
    expect(result).toEqual({ outcomes: ["completed"], reviews: [0, 0] });
  });

  it("does not review a reply that stopped abnormally", async () => {
    const result = await runTurns([work("a"), { finishReason: "other", text: "Partial." }]);
    expect(result).toEqual({ outcomes: ["completed"], reviews: [0, 0] });
  });
});
