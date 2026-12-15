// @linux-only: in-process TUI connection authorization rendering over MockScreen is OS-independent
import { describe, it } from "vitest";

import { startTuiRunner, waitForScreenCondition } from "#testing/process-cli/tui-runner-harness.js";
import type { SessionEvent } from "#protocol/session-event.js";
import type { InteractionSettledData } from "#protocol/session-events/families/interaction.js";

import { createStubSessionHandle } from "#testing/tui/stub-session.js";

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
  readonly follows?: string | null;
}): SessionEvent[] {
  const { deliveryId, turnId } = input;
  const runId = `${turnId}.run`;
  const scope = { turnId };
  const interactionId = `${input.name}-attempt`;
  return [
    { type: "delivery.admitted", data: { deliveryId } },
    {
      type: "turn.started",
      data: { cause: { deliveryId }, follows: input.follows ?? null, turnId },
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
      follows: "turn_0",
      name: "other-mcp",
      signIn: { url: "https://example.com/authorize/other-mcp" },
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
    const { input, runPromise, screen, stop } = await startTuiRunner({
      runner: {
        name: "TUI states smoke",
        session,
      },
    });

    try {
      input.type("turn 1, drive stub-mcp through required → authorized");
      input.enter();

      await screen.waitForText("● stub-mcp · authorization", 5_000);

      await waitForScreenCondition(
        screen,
        () => {
          const snap = screen.snapshot();
          return (
            snap.includes("https://example.com/authorize/stub-mcp") &&
            snap.includes("Code: STUB-1234") &&
            snap.includes("Visit the URL above")
          );
        },
        { label: "challenge URL + user code + instructions in section body" },
      );

      session.emit(firstCallbackTurn);

      await waitForScreenCondition(screen, () => screen.snapshot().includes("authorized"), {
        label: "authorized right-title",
      });

      await waitForScreenCondition(
        screen,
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
        { label: "completed authorization replaces the stale challenge body" },
      );

      await screen.waitForIdlePrompt(5_000);

      input.type("turn 2, drive other-mcp through required → failed");
      input.enter();

      await screen.waitForText("● other-mcp · authorization", 5_000);
      session.emit(secondCallbackTurn);

      await waitForScreenCondition(screen, () => screen.snapshot().includes("failed"), {
        label: "failed right-title",
      });

      await waitForScreenCondition(
        screen,
        () => screen.snapshot().includes("Reason: access_denied"),
        { label: "failure reason in section body", timeoutMs: 2_000 },
      );

      await screen.waitForIdlePrompt(5_000);
      input.ctrlC();
      input.ctrlC();
      await runPromise;
    } finally {
      await stop();
      session.close();
    }
  });
});
