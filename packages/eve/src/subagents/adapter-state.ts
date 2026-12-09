import { CHANNEL_CONTEXT_KEY_NAME } from "#context/key-names.js";

export const SUBAGENT_ADAPTER_KIND = "subagent";

export interface SubagentAdapterState extends Record<string, unknown> {
  readonly callId: string;
  readonly parentContinuationToken: string;
  readonly parentSessionId: string;
  readonly replyId?: string;
  readonly sessionEndedHook?: string;
  readonly sessionKey?: string;
  readonly subagentName: string;
}

export function isSubagentAdapterState(value: unknown): value is SubagentAdapterState {
  if (value === null || typeof value !== "object") {
    return false;
  }

  const state = value as Partial<SubagentAdapterState>;

  return (
    typeof state.callId === "string" &&
    state.callId.length > 0 &&
    typeof state.parentContinuationToken === "string" &&
    state.parentContinuationToken.length > 0 &&
    typeof state.parentSessionId === "string" &&
    typeof state.subagentName === "string" &&
    state.subagentName.length > 0
  );
}

export function readSubagentSessionEndedTarget(
  serializedContext: Record<string, unknown>,
): { readonly sessionKey: string; readonly token: string } | undefined {
  const adapter = serializedContext[CHANNEL_CONTEXT_KEY_NAME];
  if (
    adapter === null ||
    typeof adapter !== "object" ||
    Reflect.get(adapter, "kind") !== SUBAGENT_ADAPTER_KIND
  ) {
    return undefined;
  }
  const state = Reflect.get(adapter, "state");
  if (!isSubagentAdapterState(state)) return undefined;
  if (
    typeof state.sessionEndedHook !== "string" ||
    state.sessionEndedHook.length === 0 ||
    typeof state.sessionKey !== "string" ||
    state.sessionKey.length === 0
  ) {
    return undefined;
  }
  return { sessionKey: state.sessionKey, token: state.sessionEndedHook };
}
