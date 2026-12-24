import type { InstrumentationScope } from "#instrumentation/lifecycle.js";

export function sessionIdempotencyKey(sessionId: string): string {
  return `session:${sessionId}`;
}

export function turnIdempotencyKey(sessionId: string, turnId: string): string {
  return `turn:${sessionId}:${turnId}`;
}

export function attemptIdempotencyKey(scope: InstrumentationScope): string {
  return `model-run:${scope.sessionId}:${scope.runId}:${scope.attempt}`;
}

export function modelCallIdempotencyKey(
  scope: InstrumentationScope,
  stepNumber: number,
  callIndex: number,
): string {
  return `model:${scope.sessionId}:${scope.runId}:${scope.attempt}:${String(stepNumber)}:${String(callIndex)}`;
}

export function toolCallIdempotencyKey(
  scope: InstrumentationScope,
  callId: string,
  stepNumber: number,
): string {
  return `tool:${scope.sessionId}:${scope.runId}:${scope.attempt}:${callId}:${String(stepNumber)}`;
}

export function inputIdempotencyKey(
  sessionId: string,
  turnId: string | undefined,
  interactionId: string,
): string {
  return `input:${sessionId}:${turnId}:${interactionId}`;
}

export function channelDeliveryIdempotencyKey(sessionId: string, deliveryId: string): string {
  return `channel-delivery:${sessionId}:${deliveryId}`;
}

export function actionIdempotencyKey(
  sessionId: string,
  turnId: string | undefined,
  callId: string,
): string {
  return `action:${sessionId}:${turnId}:${callId}`;
}
