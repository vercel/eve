// @linux-only: in-process TUI freeform question behavior over MockScreen is OS-independent
import { describe, expect, it } from "vitest";

import { createAgent } from "#embed/create-agent.js";
import { createEmbeddedSession as createSession } from "#hosts/runtime/fenced-channel-runtime.js";
import { mockModel, type MockModelRequest, type MockModelResponse } from "#evals/mock-model.js";
import { startTuiRunner, waitForScreenCondition } from "#testing/process-cli/tui-runner-harness.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { askQuestion } from "#tools/provided/ask-question.js";

const FREEFORM_ANSWER = "indigo-sandbox-eu";

function askForEnvironment(request: MockModelRequest): MockModelResponse | string {
  const result = request.toolResults.find((entry) => entry.name === "ask_question");
  if (result !== undefined) {
    const output = result.output as { answer?: string };
    return `You said: ${output.answer ?? JSON.stringify(result.output)}`;
  }
  return {
    toolCalls: [
      {
        input: {
          options: [
            { description: "Live traffic.", label: "Production" },
            { description: "Pre-release testing.", label: "Staging" },
            { description: "Per-branch builds.", label: "Preview" },
          ],
          question: "Which environment?",
        },
        name: "ask_question",
      },
    ],
  };
}

function assistantReplyAfter(snapshot: string, afterMarker: string, needle: string): boolean {
  const markerIndex = snapshot.indexOf(afterMarker);
  if (markerIndex === -1) return false;
  const region = snapshot.slice(markerIndex + afterMarker.length);
  const brandIndex = region.indexOf("▲ ");
  if (brandIndex === -1) return false;
  return region.slice(brandIndex).toLowerCase().includes(needle.toLowerCase());
}

describe("EveTUIRunner ask_question freeform input", () => {
  it("submits a freeform answer from the select drawer and renders the follow-up reply", async () => {
    const agent = await createAgent({
      defaultTools: false,
      model: mockModel(askForEnvironment),
      modelContextWindowTokens: 1_000_000,
      name: "tui-questions-agent",
      sandbox: JustBashSandbox.environment(),
      tools: {
        ask_question: askQuestion,
      },
    });
    const session = await createSession(agent);
    const { input, runPromise, screen, stop } = await startTuiRunner({
      runner: {
        name: "TUI smoke",
        session,
      },
    });

    try {
      input.type("Use the ask_question tool to ask which environment to deploy.");
      input.enter();

      await screen.waitForText("↑/↓ move · enter to select · esc to dismiss", 10_000);

      input.down();
      input.down();
      input.down();
      await screen.waitForText("Type your own answer", 2_000);

      input.type(FREEFORM_ANSWER);
      await screen.waitForText(FREEFORM_ANSWER, 2_000);

      input.enter();

      await screen.waitForText(`└  ${FREEFORM_ANSWER}`, 5_000);

      await waitForScreenCondition(
        screen,
        () => assistantReplyAfter(screen.snapshot(), `└  ${FREEFORM_ANSWER}`, FREEFORM_ANSWER),
        {
          label: "follow-up assistant section echoing the freeform answer",
          timeoutMs: 10_000,
        },
      );

      const finalSnapshot = screen.snapshot();
      expect(finalSnapshot).not.toContain("Error");
      expect(finalSnapshot).toContain(FREEFORM_ANSWER);

      await screen.waitForIdlePrompt(5_000);
      input.ctrlC();
      input.ctrlC();
      await runPromise;
    } finally {
      await stop();
      await session
        .end()
        .then((delivery) => delivery.result())
        .catch(() => {});
    }
  });
});
