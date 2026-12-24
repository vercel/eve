import type { DynamicContext, SessionFrame } from "#dynamic/definition.js";
import type { ContextReader } from "#context/key.js";
import { AgentIdentityKey, SessionIdKey } from "#context/keys.js";
import { readDynamicMemos } from "#definitions/cached-slot.js";
import { sessionFrameOf } from "#definitions/frame.js";
import { effectiveModelId } from "#definitions/harness/stack.js";
import { openMemos } from "#definitions/memos.js";
import { latestTurn } from "#definitions/turn.js";
import { hasSessionLineStore, sessionLineStore } from "#execution/hosts.js";
import { streamSessionLines } from "#execution/session-event-stream.js";
import { SessionAgentKey } from "#execution/session/runtime-context-keys.js";
import { configuredModelIdOf } from "#models/options.js";
import { emptySessionView, foldLine } from "#protocol/session-projection/fold.js";
import { sessionTables, snapshotOf } from "#protocol/session-projection/session-view.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import type { JsonObject, JsonValue } from "#shared/json.js";

export interface DynamicSlotBinding {
  readonly session: SessionFrame["session"];
  readonly channel: SessionFrame["channel"];
  readonly conversation?: SessionFrame["conversation"];
  readonly model?: string;
  readonly outputSchema?: JsonObject;
  readonly at: string;
  readonly position: number;
  readonly memos: Readonly<Record<string, JsonValue>>;
}

export function captureDynamicSlotBinding(ctx: ContextReader, scope: string): DynamicSlotBinding {
  const frame = sessionFrameOf(ctx);
  const configuredModel = ctx.get(SessionAgentKey)?.config?.model;
  const model =
    effectiveModelId(ctx) ??
    ctx.get(AgentIdentityKey)?.defaultModelId ??
    configuredModelIdOf(configuredModel);
  return {
    at: frame.now.toISOString(),
    channel: structuredClone(frame.channel),
    ...(frame.conversation !== undefined && {
      conversation: structuredClone(frame.conversation),
    }),
    memos: readDynamicMemos(ctx, scope) ?? {},
    ...(model !== undefined && { model }),
    ...(frame.turn?.outputSchema !== undefined && {
      outputSchema: structuredClone(frame.turn.outputSchema),
    }),
    position: Math.max(0, sessionTables(frame.view).position - 1),
    session: {
      auth: structuredClone(frame.session.auth),
      id: ctx.get(SessionIdKey) ?? frame.session.id,
      ...(frame.session.parent !== undefined && { parent: structuredClone(frame.session.parent) }),
      ...(frame.session.predecessor !== undefined && {
        predecessor: structuredClone(frame.session.predecessor),
      }),
      ...(frame.session.schedule !== undefined && {
        schedule: structuredClone(frame.session.schedule),
      }),
    },
  };
}

export function serializeDynamicSlotBinding(binding: DynamicSlotBinding): JsonObject {
  return JSON.parse(JSON.stringify(binding));
}

function asDynamicSlotBinding(binding: DynamicSlotBinding | JsonObject): DynamicSlotBinding {
  return JSON.parse(JSON.stringify(binding));
}

export async function restoreDynamicSlot<T>(input: {
  readonly abortSignal?: AbortSignal;
  readonly allowMissingHost?: boolean;
  readonly binding: DynamicSlotBinding | JsonObject;
  readonly evaluate: (ctx: DynamicContext) => Promise<T> | T;
  readonly label: string;
  readonly purpose: string;
  readonly restoring: string;
  readonly scope: string;
}): Promise<T> {
  const { allowMissingHost, evaluate, label, purpose, restoring, scope } = input;
  const binding = asDynamicSlotBinding(input.binding);
  const view = await foldSessionViewTo(
    binding.session.id,
    binding.position,
    input.abortSignal,
    allowMissingHost === true,
  );
  const memos = openMemos({
    abortSignal: input.abortSignal ?? new AbortController().signal,
    kept: binding.memos,
    label,
    restoring,
    scope,
    sessionId: binding.session.id,
  });
  const markerIdx = binding.session.id.lastIndexOf("::sub::");
  const parentSessionId =
    binding.session.parent?.sessionId ??
    (markerIdx > 0 ? binding.session.id.slice(0, markerIdx) : undefined);
  const frame: SessionFrame = {
    channel: binding.channel,
    ...(binding.conversation !== undefined && { conversation: binding.conversation }),
    now: new Date(binding.at),
    ...(parentSessionId !== undefined && { parentSessionId }),
    session: binding.session,
    turn: latestTurn(view, binding.outputSchema),
    view: snapshotOf(view),
  };
  const context: DynamicContext = {
    ...frame,
    memo: memos.memo,
    messages: async () => {
      throw new Error(
        `"${label}" read ctx.messages() while eve rebuilt ${purpose} for its child, where the conversation as it was isn't available. Decide from the conversation inside a memo, so the child keeps the decision.`,
      );
    },
    getSandbox: () => {
      throw new Error(
        `"${label}" called ctx.getSandbox() while eve rebuilt ${purpose} for its child, where the parent's sandbox isn't available. Read the sandbox inside a memo, so the child keeps what it read.`,
      );
    },
    model: { id: binding.model ?? "" },
  };
  try {
    return await evaluate(context);
  } finally {
    memos.close();
  }
}

async function foldSessionViewTo(
  sessionId: string,
  position: number,
  signal?: AbortSignal,
  allowMissingHost = false,
): Promise<SessionView> {
  const view = emptySessionView();
  const isMissingRunError = (error: unknown): boolean =>
    error instanceof Error && error.name === "WorkflowRunNotFoundError";
  if (allowMissingHost && !hasSessionLineStore(sessionId)) {
    try {
      sessionLineStore(sessionId);
    } catch (error) {
      if (isMissingRunError(error)) return view;
      throw error;
    }
  }
  try {
    for await (const { line, position: at } of streamSessionLines(sessionId, {
      follow: false,
      signal,
    })) {
      if (at > position) break;
      if (line !== undefined) foldLine(view, line, at);
    }
  } catch (error) {
    if (allowMissingHost && isMissingRunError(error)) return view;
    throw error;
  }
  return view;
}
