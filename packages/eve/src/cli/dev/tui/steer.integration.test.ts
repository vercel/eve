// @linux-only: in-process TUI steer and cancellation behavior over MockScreen is OS-independent
import type { LanguageModelV4CallOptions, LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";

import { createAgent } from "#embed/create-agent.js";
import { createSession } from "#hosts/local/dev-session.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { textStreamResult, usage } from "#testing/scripted-model.js";
import { startTuiRunner, waitForScreenCondition } from "#testing/process-cli/tui-runner-harness.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import type { SessionHandle } from "#shared/session.js";

const STEER_TOKEN = "STEER-MARKER-B7Q";
const CANCEL_FOLLOW_UP_TOKEN = "CANCEL-FOLLOW-UP-MARKER-P8N";

function lastUserText(options: LanguageModelV4CallOptions): string {
  for (let index = options.prompt.length - 1; index >= 0; index -= 1) {
    const part = options.prompt[index];
    if (part?.role !== "user") continue;
    const text = part.content
      .filter((entry) => entry.type === "text")
      .map((entry) => entry.text)
      .join("");
    if (text.length > 0) return text;
  }
  return "";
}

describe("EveTUIRunner steer and Esc cancellation", () => {
  it("steers an active turn on Enter, cancels on single Esc, and keeps the session usable", async () => {
    const tidesGate = Promise.withResolvers<void>();
    const lighthousesGate = Promise.withResolvers<void>();
    let waitForNextTurnStarted: (() => void) | undefined;
    const nextTurnStarted = (): Promise<void> =>
      new Promise<void>((resolve) => {
        waitForNextTurnStarted = resolve;
      });

    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async (options: LanguageModelV4CallOptions) => {
          const message = lastUserText(options);
          const token = /containing the token (\S+?)\./u.exec(message)?.[1];
          if (token !== undefined) {
            return textStreamResult(`Here is the token ${token}.`);
          }
          if (message.startsWith("Write a")) {
            const gate = message.includes("lighthouses") ? lighthousesGate : tidesGate;
            const stream = new ReadableStream<LanguageModelV4StreamPart>({
              async start(controller) {
                controller.enqueue({ type: "stream-start", warnings: [] });
                controller.enqueue({ id: "answer", type: "text-start" });
                controller.enqueue({ delta: "The tide ", id: "answer", type: "text-delta" });
                try {
                  await new Promise<void>((resolve, reject) => {
                    const onAbort = () =>
                      reject(options.abortSignal?.reason ?? new Error("Model call aborted"));
                    if (options.abortSignal?.aborted) {
                      onAbort();
                      return;
                    }
                    options.abortSignal?.addEventListener("abort", onAbort, { once: true });
                    void gate.promise.then(() => {
                      options.abortSignal?.removeEventListener("abort", onAbort);
                      resolve();
                    });
                  });
                } catch (error) {
                  controller.error(error);
                  return;
                }
                controller.enqueue({
                  delta: "rose over the harbor wall and went out again at dawn.",
                  id: "answer",
                  type: "text-delta",
                });
                controller.enqueue({ id: "answer", type: "text-end" });
                controller.enqueue({
                  finishReason: { raw: undefined, unified: "stop" },
                  type: "finish",
                  usage,
                });
                controller.close();
              },
            });
            return { stream };
          }
          return textStreamResult(`Mock reply: ${message}`);
        },
        modelId: "tui-steer-scripted",
        provider: "eve-test",
      }),
    );

    const agent = await createAgent({
      defaultTools: false,
      model,
      modelContextWindowTokens: 1_000_000,
      name: "tui-steer-agent",
      sandbox: JustBashSandbox.environment(),
    });
    const session = await createSession(agent);
    const steeredPolicies: Array<string | undefined> = [];
    const steeringAdmitted = Promise.withResolvers<void>();
    const instrumentedSession: SessionHandle = {
      ...session,
      send: async (message, sendOptions) => {
        const delivery = await session.send(message, sendOptions);
        if (typeof message === "string" && message.includes(STEER_TOKEN)) {
          steeredPolicies.push(sendOptions?.turnPolicy);
          steeringAdmitted.resolve();
        }
        return delivery;
      },
      async *stream(streamOptions) {
        for await (const event of session.stream(streamOptions)) {
          yield event;
          if (event.type === "model.started") {
            waitForNextTurnStarted?.();
            waitForNextTurnStarted = undefined;
          }
        }
      },
    };

    const { input, runPromise, screen, stop } = await startTuiRunner({
      columns: 110,
      rows: 44,
      runner: {
        name: "TUI steer smoke",
        session: instrumentedSession,
      },
    });

    try {
      const firstTurnStarted = nextTurnStarted();
      input.type("Write a short story of about 150 words about tides. Do not use any tools.");
      input.enter();
      await firstTurnStarted;
      await waitForScreenCondition(
        screen,
        () => {
          const snapshot = screen.snapshot();
          return (
            /^[•* ] (?:Thinking|Generating|Running) \(\d/mu.test(snapshot) && /^❯/mu.test(snapshot)
          );
        },
        { label: "active turn" },
      );

      input.type(`Reply with one short sentence containing the token ${STEER_TOKEN}.`);
      const steeringOutputStart = screen.rawOutput().length;
      input.enter();
      await steeringAdmitted.promise;
      expect(steeredPolicies).toEqual(["steer"]);
      tidesGate.resolve();

      await waitForScreenCondition(screen, () => screen.snapshot().split(STEER_TOKEN).length > 2, {
        label: "steered turn echo + reply",
        timeoutMs: 10_000,
      });
      expect(screen.rawOutput().slice(steeringOutputStart)).not.toContain("Queue 1/5");

      await screen.waitForIdlePrompt(5_000);

      const cancellationOutputStart = screen.rawOutput().length;
      const secondTurnStarted = nextTurnStarted();
      input.type("Write a story of about 500 words about lighthouses. Do not use any tools.");
      input.enter();
      await secondTurnStarted;
      await waitForScreenCondition(
        screen,
        () => {
          const snapshot = screen.snapshot();
          return (
            /^[•* ] (?:Thinking|Generating|Running) \(\d/mu.test(snapshot) && /^❯/mu.test(snapshot)
          );
        },
        { label: "second active turn" },
      );

      input.send("\x1b");
      await waitForScreenCondition(
        screen,
        () => screen.rawOutput().slice(cancellationOutputStart).includes("Cancelled"),
        { label: "single-Esc cancellation" },
      );
      await screen.waitForIdlePrompt(5_000);

      input.type(`Reply with one short sentence containing the token ${CANCEL_FOLLOW_UP_TOKEN}.`);
      input.enter();
      await waitForScreenCondition(
        screen,
        () => screen.snapshot().split(CANCEL_FOLLOW_UP_TOKEN).length > 2,
        { label: "post-cancellation follow-up", timeoutMs: 10_000 },
      );
      await screen.waitForIdlePrompt(5_000);

      input.ctrlC();
      await screen.waitForText("Press Ctrl+C again to exit", 5_000);
      input.ctrlC();
      await runPromise;
    } finally {
      tidesGate.resolve();
      lighthousesGate.resolve();
      await stop();
      await session
        .end()
        .then((delivery) => delivery.result())
        .catch(() => {});
    }
  });
});
