import type { ContextReader } from "#context/key.js";
import { AuthKey, InitiatorAuthKey, ParentSessionKey, SessionKey } from "#context/keys.js";
import { harnessObserverContext } from "#definitions/harness/context.js";
import {
  hasInteractionOpenStage,
  hasInteractionRespondStage,
  runInteractionOpenStage,
  runInteractionRespondStage,
} from "#definitions/harness/stack.js";
import { nowOf, type SessionStore, type StepRuntime } from "#execution/core/step-session.js";
import type { Batch } from "#harness/session-machine/view.js";
import type { Principal } from "#protocol/session-events/envelope.js";
import type {
  InteractionRequest,
  InteractionSubject,
} from "#protocol/session-events/families/interaction.js";
import type { ResponseValue } from "#protocol/session-events/families/response.js";
import type {
  HarnessInteractionOpenContext,
  HarnessInteractionRespondContext,
  HarnessInteractionRespondDecision,
} from "#shared/harness-definition.js";
import { definedFields } from "#shared/objects.js";
import type { SessionAuthContext } from "#shared/session-types.js";

export function responderPrincipalOf(auth: SessionAuthContext | null | undefined): Principal {
  if (auth == null) return { id: "anonymous", type: "anonymous" };
  return definedFields({ id: auth.principalId, issuer: auth.issuer, type: auth.principalType });
}

export function initiatorPrincipalOf(
  auth: SessionAuthContext | null | undefined,
): Principal | undefined {
  if (auth == null || auth.principalType === "anonymous") return undefined;
  return definedFields({ id: auth.principalId, issuer: auth.issuer, type: auth.principalType });
}

export function answerValueOf(answer: ResponseValue | undefined): ResponseValue {
  if (answer === undefined) return {};
  return definedFields({ optionId: answer.optionId, text: answer.text });
}

export function initiatorAuthOf(
  ctx: ContextReader | undefined,
  batch?: Pick<Batch, "requester">,
): SessionAuthContext | null {
  if (batch?.requester !== undefined) return batch.requester;
  if (ctx === undefined) return null;
  const session = ctx.get(SessionKey);
  return (
    ctx.get(AuthKey) ??
    ctx.get(InitiatorAuthKey) ??
    session?.auth.initiator ??
    session?.auth.current ??
    null
  );
}

function baseObserverOf(runtime: StepRuntime, store: SessionStore, nowMs: number) {
  const session = store.session();
  return {
    ...harnessObserverContext(runtime.ctx, {
      at: new Date(nowMs).toISOString(),
      finalReplyOnly: runtime.finalReplyOnly,
      history: session.history,
      outputSchema: session.outputSchema,
      session,
      sessionId: session.sessionId,
      view: store.view().projection.view,
    }),
    ...(runtime.config.abortSignal !== undefined && { abortSignal: runtime.config.abortSignal }),
  };
}

export async function shapeOpenedInteraction(
  runtime: StepRuntime,
  store: SessionStore,
  input: {
    readonly interactionId: string;
    readonly request: InteractionRequest;
    readonly subject: InteractionSubject;
    readonly toolInput?: unknown;
    readonly toolName?: string;
  },
): Promise<InteractionRequest> {
  const stack = runtime.config.harness;
  if (!hasInteractionOpenStage(stack)) return input.request;
  const nowMs = nowOf(runtime);
  const isSubagent =
    store.session().rootSessionId !== undefined || runtime.ctx.get(ParentSessionKey) !== undefined;
  return await runInteractionOpenStage(
    stack,
    (): HarnessInteractionOpenContext => ({
      ...baseObserverOf(runtime, store, nowMs),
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

export async function evaluateInteractionRespond(
  runtime: StepRuntime,
  store: SessionStore,
  input: {
    readonly answer: unknown;
    readonly coreDecision: HarnessInteractionRespondDecision;
    readonly initiator?: SessionAuthContext | null;
    readonly interactionId: string;
    readonly request: InteractionRequest;
    readonly responder: SessionAuthContext | null | undefined;
    readonly toolInput?: unknown;
    readonly toolName?: string;
  },
): Promise<HarnessInteractionRespondDecision> {
  const stack = runtime.config.harness;
  if (!hasInteractionRespondStage(stack)) return input.coreDecision;
  const nowMs = nowOf(runtime);
  const initiator = initiatorPrincipalOf(input.initiator);
  return await runInteractionRespondStage(
    stack,
    (): HarnessInteractionRespondContext => ({
      ...baseObserverOf(runtime, store, nowMs),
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
