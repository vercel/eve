import type {
  AgentMessageResult,
  AgentSession,
  WorkflowServeCall,
  WorkflowServeContext,
  WorkflowServeReceive,
} from "#public/tools/index.js";
import type { AgentModelsToolInput } from "#public/tools/agent.js";

export type { AgentModelsToolInput };

export type AgentToolInput = Pick<AgentModelsToolInput, "message">;

type AgentToolCall = WorkflowServeCall<AgentToolInput>;

interface AgentTurn {
  readonly result: Promise<AgentMessageResult>;
  readonly signal: AbortSignal;
}

export async function agentToolServeWorkflow(
  receive: WorkflowServeReceive<AgentToolInput>,
  ctx: WorkflowServeContext<string>,
): Promise<never> {
  "use workflow";

  return await serveAgentTool(receive, ctx);
}

export async function serveAgentTool(
  receive: WorkflowServeReceive<AgentToolInput>,
  ctx: WorkflowServeContext<string>,
): Promise<never> {
  const agent = ctx.agent(ctx.toolName);
  return await serveAgentLoop(await receive(), receive, ctx, (call) => sendToAgent(agent, call));
}

export async function serveAgentLoop<TCall extends AgentToolCall>(
  first: TCall,
  receive: () => Promise<TCall>,
  ctx: WorkflowServeContext<string>,
  send: (call: TCall) => AgentTurn,
): Promise<never> {
  let turn = send(first);
  let next = receive();
  for (;;) {
    const event = await Promise.race([
      turn.result.then((result) => ({ kind: "result", result }) as const),
      next.then((call) => ({ call, kind: "call" }) as const),
    ]);
    if (event.kind === "call") {
      if (turn.signal.aborted) await turn.result.catch(() => undefined);
      turn = send(event.call);
      next = receive();
      continue;
    }
    if (!turn.signal.aborted) {
      const reply = turnReply(event.result, ctx.toolName);
      const following = receive();
      if (following !== next) {
        turn = send(await next);
        next = following;
        continue;
      }
      ctx.reply(reply);
    }
    turn = send(await next);
    next = receive();
  }
}

function turnReply(result: AgentMessageResult, toolName: string): string {
  switch (result.status) {
    case "completed":
      return result.reply ?? "";
    case "failed":
      throw new Error(
        `The agent's turn failed: ${result.error.message}\nThis task has ended; to retry, call ${toolName} without taskId.`,
      );
    case "cancelled":
      throw new Error(
        `The agent's turn was cancelled before it finished, so it has no result.\nThis task has ended; to retry, call ${toolName} without taskId.`,
      );
  }
}

export function sendToAgent(agent: AgentSession, call: AgentToolCall): AgentTurn {
  const result = agent
    .send(call.input.message, { signal: call.abortSignal })
    .then((response) => response.result());
  return { result, signal: call.abortSignal };
}
