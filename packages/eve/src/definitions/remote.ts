import type { ModelMessage } from "ai";
import type { SessionFrame } from "#dynamic/session-frame.js";
import type { ContextReader } from "#context/key.js";
import { AgentIdentityKey, SessionIdKey } from "#context/keys.js";
import { sessionTables } from "#protocol/session-projection/session-view.js";
import { compiledBundleOf } from "#runtime/sessions/runtime-context-keys.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import { sessionFrameOf } from "./frame.js";
import { effectiveModelId } from "./harness/stack.js";
import { readDynamicMemos } from "./cached-slot.js";

export interface DynamicRemoteBinding {
  readonly session: SessionFrame["session"];
  readonly channel: SessionFrame["channel"];
  readonly conversation?: SessionFrame["conversation"];
  readonly model?: string;
  readonly messages?: readonly ModelMessage[];
  readonly outputSchema?: JsonObject;
  readonly at: string;
  readonly position: number;
  readonly memos: Readonly<Record<string, JsonValue>>;
}

export function bindingOf(ctx: ContextReader, nodeId: string): DynamicRemoteBinding {
  const frame = sessionFrameOf(ctx);
  const model =
    effectiveModelId(ctx) ??
    ctx.get(AgentIdentityKey)?.defaultModelId ??
    compiledBundleOf(ctx)?.turnAgent.model?.id;
  return {
    at: frame.now.toISOString(),
    channel: structuredClone(frame.channel),
    ...(frame.conversation !== undefined && {
      conversation: structuredClone(frame.conversation),
    }),
    memos: readDynamicMemos(ctx, `subagent:${nodeId}`) ?? {},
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
