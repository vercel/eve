import type { ContextReader } from "#context/key.js";
import { ParentSessionKey } from "#context/keys.js";
import { harnessObserverContext } from "#definitions/harness/context.js";
import {
  hasInteractionOpenStage,
  hasInteractionRespondStage,
  runInteractionOpenStage,
  runInteractionRespondStage,
  type HarnessStack,
} from "#definitions/harness/stack.js";
import {
  answerValueOf,
  initiatorAuthOf,
  initiatorPrincipalOf,
  responderPrincipalOf,
} from "#execution/core/interaction-stage.js";
import type {
  InteractionRequest,
  InteractionSubject,
} from "#protocol/session-events/families/interaction.js";
import type { SessionView as SessionTables } from "#protocol/session-projection/tables.js";
import type {
  HarnessInteractionOpenContext,
  HarnessInteractionRespondContext,
  HarnessInteractionRespondDecision,
} from "#shared/harness-definition.js";
import type { SessionAuthContext } from "#shared/session-types.js";

export { answerValueOf, initiatorAuthOf };

export async function shapeOpenedInteractionOnStack(
  stack: HarnessStack,
  ctx: ContextReader,
  input: {
    readonly interactionId: string;
    readonly nowMs?: number;
    readonly request: InteractionRequest;
    readonly sessionId: string;
    readonly subject: InteractionSubject;
    readonly toolInput?: unknown;
    readonly toolName?: string;
    readonly view: SessionTables;
  },
): Promise<InteractionRequest> {
  if (!hasInteractionOpenStage(stack)) return input.request;
  const nowMs = input.nowMs ?? Date.now();
  const isSubagent = ctx.get(ParentSessionKey) !== undefined;
  return await runInteractionOpenStage(
    stack,
    (): HarnessInteractionOpenContext => ({
      ...harnessObserverContext(ctx, {
        at: new Date(nowMs).toISOString(),
        history: [],
        sessionId: input.sessionId,
        view: input.view,
      }),
      interactionId: input.interactionId,
      ...(isSubagent && { isSubagent: true }),
      kind: input.request.kind,
      subject: input.subject,
      ...(input.toolInput !== undefined && { toolInput: input.toolInput }),
      ...(input.toolName !== undefined && { toolName: input.toolName }),
    }),
    input.request,
    nowMs,
  );
}

export async function evaluateInteractionRespondOnStack(
  stack: HarnessStack,
  ctx: ContextReader,
  input: {
    readonly answer: unknown;
    readonly coreDecision: HarnessInteractionRespondDecision;
    readonly initiator?: SessionAuthContext | null;
    readonly interactionId: string;
    readonly nowMs?: number;
    readonly request: InteractionRequest;
    readonly responder: SessionAuthContext | null | undefined;
    readonly sessionId: string;
    readonly toolInput?: unknown;
    readonly toolName?: string;
    readonly view: SessionTables;
  },
): Promise<HarnessInteractionRespondDecision> {
  if (!hasInteractionRespondStage(stack)) return input.coreDecision;
  const nowMs = input.nowMs ?? Date.now();
  const initiator = initiatorPrincipalOf(input.initiator);
  return await runInteractionRespondStage(
    stack,
    (): HarnessInteractionRespondContext => ({
      ...harnessObserverContext(ctx, {
        at: new Date(nowMs).toISOString(),
        history: [],
        sessionId: input.sessionId,
        view: input.view,
      }),
      answer: input.answer,
      ...(initiator !== undefined && { initiator }),
      interactionId: input.interactionId,
      kind: input.request.kind,
      request: input.request,
      responder: responderPrincipalOf(input.responder),
      ...(input.toolInput !== undefined && { toolInput: input.toolInput }),
      ...(input.toolName !== undefined && { toolName: input.toolName }),
    }),
    input.coreDecision,
  );
}
