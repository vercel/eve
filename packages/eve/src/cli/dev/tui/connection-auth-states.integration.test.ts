// @linux-only: in-process TUI connection authorization rendering over MockScreen is OS-independent
import { setTimeout as sleep } from "node:timers/promises";

import { describe, it } from "vitest";

import type { SessionEvent } from "#protocol/session-event.js";
import type { InteractionSettledData } from "#protocol/session-events/families/interaction.js";

import { EveTUIRunner } from "./runner.js";
import { TerminalRenderer } from "./terminal-renderer.js";
import { MockScreen, MockUserInput } from "./test/mock-terminal.js";
import { createStubSessionHandle } from "./test/stub-session.js";

function signInTurn(input: {
  readonly deliveryId: string;
  readonly turnId: string;
  readonly name: string;
  readonly description: string;
  readonly signIn: {
    readonly url: string;
    readonly userCode?: string;
    readonly instructions?: string;
  };
  readonly started?: boolean;
}): SessionEvent[] {
  const { deliveryId, turnId } = input;
  const runId = `${turnId}.run`;
  const scope = { turnId };
  const interactionId = `${input.name}-attempt`;
  const opening: SessionEvent[] =
    input.started === true ? [] : [{ type: "session.started", data: {} }];
  return [
    ...opening,
    { type: "delivery.admitted", data: { deliveryId } },
    {
      type: "turn.started",
      data: { cause: { deliveryId }, follows: input.started === true ? "turn_0" : null, turnId },
      scope,
    },
    { type: "delivery.consumed", data: { deliveryId, parts: [], turnId }, scope },
    { type: "model.requested", data: { owner: { turnId }, runId }, scope: { runId, turnId } },
    {
      type: "model.started",
      data: { attempt: 0, modelId: "eve-mock/test", runId },
      scope: { runId, turnId },
    },
    {
      type: "model.settled",
      data: { finishReason: "stop", outcome: "completed", runId },
      scope: { runId, turnId },
    },
    {
      type: "interaction.opened",
      data: {
        interactionId,
        request: {
          kind: "sign-in",
          prompt: input.description,
          signIn: { name: input.name, ...input.signIn },
        },
        subject: { turnId },
      },
      scope,
    },
    { type: "turn.paused", data: { awaiting: [{ interactionId }], turnId }, scope },
  ];
}

function callbackTurn(input: {
  readonly turnId: string;
  readonly name: string;
  readonly outcome: "accepted" | "failed";
  readonly messageDeliveryId: string;
  readonly reason?: string;
}): SessionEvent[] {
  const { turnId } = input;
  const scope = { turnId };
  const interactionId = `${input.name}-attempt`;
  const deliveryId = `${input.name}-callback`;
  const responseId = `${input.name}-response`;
  const settled: { -readonly [K in keyof InteractionSettledData]: InteractionSettledData[K] } = {
    cause: { responseId },
    interactionId,
    outcome: input.outcome,
  };
  if (input.reason !== undefined) settled.reason = input.reason;
  return [
    { type: "delivery.admitted", data: { deliveryId, source: { callback: input.name } } },
    { type: "response.submitted", data: { deliveryId, interactionId, responseId } },
    {
      type: "response.settled",
      data: { outcome: input.outcome === "accepted" ? "applied" : "failed", responseId },
    },
    {
      type: "interaction.settled",
      data: settled,
      scope,
    },
    { type: "delivery.settled", data: { deliveryId, outcome: "applied", turnId } },
    { type: "turn.settled", data: { outcome: "completed", turnId }, scope },
    {
      type: "delivery.settled",
      data: { deliveryId: input.messageDeliveryId, outcome: "handled", turnId },
    },
  ];
}

async function waitForCondition(
  predicate: () => boolean,
  options: { timeoutMs: number; label: string; onTimeout?: () => string },
): Promise<void> {
  const deadline = Date.now() + options.timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(25);
  }
  const extra = options.onTimeout?.() ?? "";
  throw new Error(`Timed out waiting for: ${options.label}${extra ? `\n\n${extra}` : ""}`);
}

describe("EveTUIRunner connection authorization states", () => {
  it("renders sign-in challenge details, replaces them on acceptance, and surfaces failure reasons", async () => {
    const firstTurn = signInTurn({
      deliveryId: "delivery_1",
      description: "Stub MCP server",
      name: "stub-mcp",
      signIn: {
        instructions: "Visit the URL above and enter the user code.",
        url: "https://example.com/authorize/stub-mcp",
        userCode: "STUB-1234",
      },
      turnId: "turn_0",
    });
    const firstCallbackTurn = callbackTurn({
      messageDeliveryId: "delivery_1",
      name: "stub-mcp",
      outcome: "accepted",
      turnId: "turn_0",
    });
    const secondTurn = signInTurn({
      deliveryId: "delivery_2",
      description: "Other MCP server",
      name: "other-mcp",
      signIn: { url: "https://example.com/authorize/other-mcp" },
      started: true,
      turnId: "turn_1",
    });
    const secondCallbackTurn = callbackTurn({
      messageDeliveryId: "delivery_2",
      name: "other-mcp",
      outcome: "failed",
      reason: "access_denied",
      turnId: "turn_1",
    });

    const session = createStubSessionHandle({
      respond: ({ deliveryId }) => (deliveryId === "delivery_1" ? firstTurn : secondTurn),
    });
    const screen = new MockScreen({ columns: 100, rows: 40 });
    const input = new MockUserInput();
    const renderer = new TerminalRenderer({
      input,
      output: screen,
      unicode: true,
    });
    const runner = new EveTUIRunner({
      name: "TUI states smoke",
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

      input.type("turn 1, drive stub-mcp through required → authorized");
      input.enter();

      await screen.waitForText("● stub-mcp · authorization", 5_000);

      await waitForCondition(
        () => {
          const snap = screen.snapshot();
          return (
            snap.includes("https://example.com/authorize/stub-mcp") &&
            snap.includes("Code: STUB-1234") &&
            snap.includes("Visit the URL above")
          );
        },
        {
          label: "challenge URL + user code + instructions in section body",
          onTimeout: () => screen.snapshot(),
          timeoutMs: 5_000,
        },
      );

      session.emit(firstCallbackTurn);

      await waitForCondition(() => screen.snapshot().includes("authorized"), {
        label: "authorized right-title",
        onTimeout: () => screen.snapshot(),
        timeoutMs: 5_000,
      });

      await waitForCondition(
        () => {
          const snap = screen.snapshot();
          return (
            snap.includes("Authorization complete") &&
            !snap.includes("Authorization required for stub-mcp") &&
            !snap.includes("https://example.com/authorize/stub-mcp") &&
            !snap.includes("Code: STUB-1234") &&
            !snap.includes("Visit the URL above")
          );
        },
        {
          label: "completed authorization replaces the stale challenge body",
          onTimeout: () => screen.snapshot(),
          timeoutMs: 5_000,
        },
      );

      await screen.waitForIdlePrompt(5_000);

      input.type("turn 2, drive other-mcp through required → failed");
      input.enter();

      await screen.waitForText("● other-mcp · authorization", 5_000);
      session.emit(secondCallbackTurn);

      await waitForCondition(() => screen.snapshot().includes("failed"), {
        label: "failed right-title",
        onTimeout: () => screen.snapshot(),
        timeoutMs: 5_000,
      });

      await waitForCondition(() => screen.snapshot().includes("Reason: access_denied"), {
        label: "failure reason in section body",
        onTimeout: () => screen.snapshot(),
        timeoutMs: 2_000,
      });

      await screen.waitForIdlePrompt(5_000);
      input.ctrlC();
      input.ctrlC();
      await runPromise;
    } finally {
      input.ctrlC();
      input.ctrlC();
      await runPromise.catch(() => {});
      session.close();
    }
  });
});
