import { afterEach, beforeEach, expect, it } from "vitest";

import { TerminalRenderer } from "./terminal-renderer.js";
import { MockScreen, MockUserInput } from "./test/mock-terminal.js";

let screen: MockScreen;
let input: MockUserInput;
let renderer: TerminalRenderer;

beforeEach(() => {
  screen = new MockScreen({ columns: 80, rows: 24 });
  input = new MockUserInput();
  renderer = new TerminalRenderer({
    input,
    output: screen,
    captureForeignOutput: false,
    unicode: true,
  });
});

afterEach(() => {
  renderer.shutdown();
});

async function settleWithin(promise: Promise<unknown>, ms: number): Promise<"settled" | "pending"> {
  return Promise.race([
    promise.then(() => "settled" as const),
    new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), ms)),
  ]);
}

it("reports Escape as a flow interrupt while no prompt is open", async () => {
  const interrupt = renderer.setupFlow.waitForInterrupt();
  interrupt.dispose();

  const armed = renderer.setupFlow.waitForInterrupt();
  input.send("\x1b");

  await expect(armed.promise).resolves.toBe("escape");
});

it("leaves Escape to an open prompt and resumes the trap afterwards", async () => {
  const interrupt = renderer.setupFlow.waitForInterrupt();
  renderer.setupFlow.prompterStreams().onPromptStateChange?.(true);

  input.send("\x1b");
  expect(await settleWithin(interrupt.promise, 80)).toBe("pending");

  renderer.setupFlow.prompterStreams().onPromptStateChange?.(false);
  input.send("\x1b");

  await expect(interrupt.promise).resolves.toBe("escape");
});

it("reports Ctrl-C as a flow interrupt instead of quitting the renderer", async () => {
  const onExitRequest: number[] = [];
  renderer.shutdown();
  renderer = new TerminalRenderer({
    input,
    output: screen,
    captureForeignOutput: false,
    unicode: true,
    onExitRequest: () => onExitRequest.push(Date.now()),
  });

  const interrupt = renderer.setupFlow.waitForInterrupt();
  input.ctrlC();

  await expect(interrupt.promise).resolves.toBe("ctrl-c");
  expect(onExitRequest).toHaveLength(1);
  expect(renderer.exitRequested()).toBe(true);
});
