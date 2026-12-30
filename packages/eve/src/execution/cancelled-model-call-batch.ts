import { contextStorage, type ContextContainer } from "#context/container.js";
import { createLogger } from "#context/logging.js";
import { ChannelInstrumentationKey, SandboxKey } from "#context/keys.js";
import { copySerializedTurnAuthority } from "#context/turn-authority-host.js";
import { ChannelKey } from "#execution/session/runtime-context-keys.js";
import { DefinitionsStateKey } from "#definitions/cached-slot.js";
import { withContextScope } from "#execution/session/step-scope/run-step.js";
import { serializeContext } from "#execution/session/serialize-context.js";
import { preserveCancelledTurnMessage } from "#execution/cancelled-turn-message.js";
import { createDurableSessionValues } from "#execution/durable-session-store.js";
import type { DurableStepResult } from "#execution/session/turn-step-types.js";
import type { HarnessSession, HarnessStepInput, StepResult } from "#harness/types.js";
import { appliedSession, saveSessionProjection } from "#harness/session-machine/current.js";
import { takeDeferredMessage } from "#harness/hitl/index.js";
import { preserveSerializedInstrumentationState } from "#instrumentation/state.js";
import { preserveSerializedAgentTraceState } from "#instrumentation/tracing/eve/agent-trace-context-store.js";
import { markSandboxRunning } from "#sandbox/state.js";

const log = createLogger("execution.cancelled-turn");
const STATE_LAYOUT_KEY = "eve.stateLayout";

function preserveSerializedUserState(
  base: Record<string, unknown>,
  interrupted: Record<string, unknown>,
): Record<string, unknown> {
  let next: Record<string, unknown> | undefined;
  let copiedMountedState = false;
  for (const [key, value] of Object.entries(interrupted)) {
    if (key.startsWith("eve.")) continue;
    next ??= { ...base };
    if (value === undefined) {
      delete next[key];
    } else {
      next[key] = value;
      if (key.startsWith("eve:mount.")) copiedMountedState = true;
    }
  }
  if (next === undefined) return base;
  if (
    copiedMountedState &&
    next[STATE_LAYOUT_KEY] === undefined &&
    interrupted[STATE_LAYOUT_KEY] !== undefined
  ) {
    next[STATE_LAYOUT_KEY] = interrupted[STATE_LAYOUT_KEY];
  }
  return next;
}

export interface CompletedModelCallCheckpoint {
  readonly result: StepResult;
  readonly serializedContext: Record<string, unknown>;
}

async function cancelledWithoutCheckpoint(
  ctx: ContextContainer,
  initial: HarnessSession,
  stepInput: HarnessStepInput | undefined,
): Promise<HarnessSession> {
  const applied = appliedSession<HarnessSession>(ctx);
  let session = applied ?? initial;
  let preserved = stepInput;
  if (applied !== undefined) {
    const deferred = takeDeferredMessage(applied);
    session = deferred.session;
    if (deferred.message !== undefined) preserved = { ...stepInput, message: deferred.message };
  }
  return await preserveStoppedTurnMessage(ctx, session, preserved);
}

export async function withAttachmentStagingScope(
  ctx: ContextContainer,
  session: HarnessSession,
  hasFiles: boolean,
  run: (current: HarnessSession) => Promise<HarnessSession>,
): Promise<HarnessSession> {
  if (ctx.get(SandboxKey) === undefined && hasFiles) {
    try {
      const scoped = await withContextScope(ctx, session, async (current) => ({
        result: undefined,
        session: await run(current),
      }));
      return scoped.session;
    } catch (error) {
      log.warn("staging turn attachments failed", { error });
      ctx.clearVirtualContext();
    }
  }
  return await contextStorage.run(ctx, () => run(session));
}

export async function preserveStoppedTurnMessage(
  ctx: ContextContainer,
  session: HarnessSession,
  preserved: HarnessStepInput | undefined,
): Promise<HarnessSession> {
  return await withAttachmentStagingScope(
    ctx,
    session,
    hasMessageFileParts(preserved?.message),
    (current) => preserveCancelledTurnMessage(current, preserved, ctx),
  );
}

export function hasMessageFileParts(message: HarnessStepInput["message"]): boolean {
  return Array.isArray(message) && message.some((part) => part.type === "file");
}

export async function createCancelledModelCallBatchResult(input: {
  readonly beforeBatchContext: Record<string, unknown>;
  readonly checkpoint: CompletedModelCallCheckpoint | undefined;
  readonly ctx: ContextContainer;
  readonly initialSession: HarnessSession;
  readonly sandboxIdleTimeoutMs: number | undefined;
  readonly stepInput: HarnessStepInput | undefined;
}): Promise<DurableStepResult> {
  const interruptedContext = serializeContext(input.ctx);
  const cancelledSession =
    input.checkpoint?.result.session ??
    (await cancelledWithoutCheckpoint(input.ctx, input.initialSession, input.stepInput));
  const checkpointContext = copySerializedTurnAuthority(
    {
      ...(input.checkpoint?.serializedContext ?? input.beforeBatchContext),
      [DefinitionsStateKey.name]: interruptedContext[DefinitionsStateKey.name],
      [ChannelKey.name]: interruptedContext[ChannelKey.name],
      ...(ChannelInstrumentationKey.name in interruptedContext && {
        [ChannelInstrumentationKey.name]: interruptedContext[ChannelInstrumentationKey.name],
      }),
    },
    interruptedContext,
  );

  return {
    action: "cancelled",
    serializedContext: preserveSerializedUserState(
      preserveSerializedInstrumentationState(
        preserveSerializedAgentTraceState(checkpointContext, interruptedContext),
        interruptedContext,
      ),
      interruptedContext,
    ),
    ...createDurableSessionValues(
      saveSessionProjection(
        markSandboxRunning(cancelledSession, input.sandboxIdleTimeoutMs),
        input.ctx,
      ),
    ),
  };
}
