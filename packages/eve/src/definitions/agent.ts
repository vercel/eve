import type { ContextReader } from "#context/key.js";
import { EMPTY_STACK, type HarnessStack } from "#definitions/harness/stack.js";
import { SessionAgentKey } from "#runtime/sessions/session-agent-key.js";
import type { SessionAgent } from "#runtime/sessions/session-agent.js";

export function sessionAgent(ctx: Pick<ContextReader, "get">): SessionAgent {
  const agent = ctx.get(SessionAgentKey);
  if (agent === undefined) throw new Error("The session has no agent in its context.");
  return agent;
}

export const sessionHarness = async (ctx: Pick<ContextReader, "get">): Promise<HarnessStack> =>
  (await ctx.get(SessionAgentKey)?.harness(ctx)) ?? EMPTY_STACK;
