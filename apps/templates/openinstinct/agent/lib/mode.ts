import type { DynamicContext } from "eve";
import { defineInstructions } from "eve/instructions";

interface AgentModeContext {
  readonly session: {
    readonly auth: Pick<
      DynamicContext["session"]["auth"],
      "current" | "initiator"
    >;
  };
}

type AgentMode = "interactive" | "scheduled-report" | "scheduled-worker";

function sessionAgentMode(
  auth: AgentModeContext["session"]["auth"]
): AgentMode {
  if (auth.initiator?.authenticator === "scheduled-worker") {
    return "scheduled-worker";
  }
  const authenticator = (auth.current ?? auth.initiator)?.authenticator;
  if (authenticator === "scheduled-worker") return "scheduled-worker";
  if (authenticator === "scheduled-result") return "scheduled-report";
  return "interactive";
}

export function resolveModeValue<
  const V extends Partial<Record<AgentMode, unknown>>,
>(context: AgentModeContext, valueByMode: V): V[keyof V] | null {
  const value = valueByMode[sessionAgentMode(context.session.auth)];
  if (value === undefined) return null;
  // SAFETY: `value` was read from `valueByMode` under one of its own keys, so it
  // is one of V's property values.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Indexing a generic record by a key union cannot narrow to V[keyof V].
  return value as V[keyof V];
}

export function resolveModeInstructions(
  context: DynamicContext,
  contentByMode: Partial<Record<AgentMode, string>>
) {
  const content = resolveModeValue(context, contentByMode);
  return content == null ? null : defineInstructions({ content });
}
