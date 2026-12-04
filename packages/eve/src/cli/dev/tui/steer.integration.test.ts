// @linux-only: in-process TUI steer and cancellation behavior over MockScreen is OS-independent
import { Buffer } from "node:buffer";
import { setTimeout as sleep } from "node:timers/promises";

import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";

import { createAgent } from "#embed/create-agent.js";
import { createSession } from "#embed/session.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { textStreamResult } from "#internal/testing/approval-resume.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";

import { EveTUIRunner } from "./runner.js";
import { TerminalRenderer } from "./terminal-renderer.js";
import { MockScreen, MockUserInput } from "./test/mock-terminal.js";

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

async function waitForActiveTurn(screen: MockScreen, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snapshot = screen.snapshot();
    if (/^[•* ] (?:Thinking|Generating|Running) \(\d/mu.test(snapshot) && /^❯/mu.test(snapshot)) {
      return;
    }
    await sleep(25);
  }
  throw new Error(`Timed out waiting for an active turn.\n\nScreen:\n${screen.snapshot()}`);
}

async function waitForTwice(
  screen: MockScreen,
  token: string,
  timeoutMs = 10_000,
  label = token,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (screen.snapshot().split(token).length > 2) return;
    await sleep(25);
  }
  throw new Error(`Timed out waiting for: ${label}\n\nScreen:\n${screen.snapshot()}`);
}

async function waitForRawOutput(
  screen: MockScreen,
  text: string,
  start: number,
  timeoutMs = 5_000,
  label = text,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (screen.rawOutput().slice(start).includes(text)) return;
    await sleep(25);
  }
  throw new Error(`Timed out waiting for: ${label}\n\nScreen:\n${screen.snapshot()}`);
}

describe("EveTUIRunner steer and Esc cancellation", () => {
  it("steers an active turn on Enter, cancels on single Esc, and keeps the session usable", async () => {
    const slowGates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    let slowIndex = 0;

    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async (options: LanguageModelV4CallOptions) => {
          const message = lastUserText(options);
          const token = /containing the token (\S+?)\./u.exec(message)?.[1];
          if (token !== undefined) {
            return textStreamResult(`Here is the token ${token}.`);
          }
          if (message.startsWith("Write a")) {
            const gate = slowGates[slowIndex++];
            if (gate !== undefined) {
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
            }
            return textStreamResult(
              "The tide rose over the harbor wall and went out again at dawn.",
            );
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
    const screen = new MockScreen({ columns: 110, rows: 44 });
    const input = new MockUserInput();
    const renderer = new TerminalRenderer({
      input,
      output: screen,
      unicode: true,
    });
    const runner = new EveTUIRunner({
      name: "TUI steer smoke",
      renderer,
      session,
    });

    const runPromise = runner.run().catch((error: unknown) => {
      if (error instanceof Error && error.message === "Interrupted") {
        return;
      }
      throw error;
    });

    try {
      await screen.waitForIdlePrompt(5_000);

      input.type("Write a short story of about 150 words about tides. Do not use any tools.");
      input.enter();
      await waitForActiveTurn(screen, 5_000);

      input.type(`Reply with one short sentence containing the token ${STEER_TOKEN}.`);
      const steeringOutputStart = screen.rawOutput().length;
      input.enter();
      slowGates[0]!.resolve();

      await waitForTwice(screen, STEER_TOKEN, 10_000, "steered turn echo + reply");
      expect(screen.rawOutput().slice(steeringOutputStart)).not.toContain("Queue 1/5");

      await screen.waitForIdlePrompt(5_000);

      const cancellationOutputStart = screen.rawOutput().length;
      input.type("Write a story of about 500 words about lighthouses. Do not use any tools.");
      input.enter();
      await waitForActiveTurn(screen, 5_000);

      input.emit("data", Buffer.from("\x1b"));
      await sleep(60);
      await waitForRawOutput(
        screen,
        "Cancelled",
        cancellationOutputStart,
        5_000,
        "single-Esc cancellation",
      );
      await screen.waitForIdlePrompt(5_000);

      input.type(`Reply with one short sentence containing the token ${CANCEL_FOLLOW_UP_TOKEN}.`);
      input.enter();
      await waitForTwice(screen, CANCEL_FOLLOW_UP_TOKEN, 10_000, "post-cancellation follow-up");
      await screen.waitForIdlePrompt(5_000);

      input.ctrlC();
      await screen.waitForText("Press Ctrl+C again to exit", 5_000);
      input.ctrlC();
      await runPromise;
    } finally {
      slowGates[0]!.resolve();
      slowGates[1]!.resolve();
      input.ctrlC();
      input.ctrlC();
      await runPromise.catch(() => {});
      await session.end().catch(() => {});
    }
  });
});
