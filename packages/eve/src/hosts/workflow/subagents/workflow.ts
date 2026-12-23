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
): Promise<string> {
  "use workflow";

  return await serveAgentTool(receive, ctx);
}

export async function serveAgentTool(
  receive: WorkflowServeReceive<AgentToolInput>,
  ctx: WorkflowServeContext<string>,
): Promise<string> {
  const agent = ctx.agent(ctx.toolName);
  return await serveAgentLoop(
    await receive(),
    receive,
    ctx,
    (call) => sendToAgent(agent, call),
    agent.ended,
  );
}

export async function agentModelsServeWorkflow(
  receive: WorkflowServeReceive<AgentModelsToolInput>,
  ctx: WorkflowServeContext<string>,
): Promise<string> {
  "use workflow";

  const first = await receive();
  const model = first.input.model;
  const reasoning = first.input.reasoning;
  const options =
    model === undefined && reasoning === undefined
      ? undefined
      : {
          ...(model !== undefined && { model }),
          ...(reasoning !== undefined && { reasoning }),
        };
  const agent = ctx.agent("agent", options);
  return await serveAgentLoop(
    first,
    receive,
    ctx,
    (call) => {
      if (call.input.model !== undefined && call.input.model !== model) {
        throw new Error(
          "An agent task keeps the model it started with. This task has ended; start a new task to use another model.",
        );
      }
      if (call.input.reasoning !== undefined && call.input.reasoning !== reasoning) {
        throw new Error(
          "An agent task keeps the reasoning effort it started with. This task has ended; start a new task to use another reasoning effort.",
        );
      }
      return sendToAgent(agent, call);
    },
    agent.ended,
  );
}

async function serveAgentLoop<TCall extends AgentToolCall>(
  first: TCall,
  receive: () => Promise<TCall>,
  ctx: WorkflowServeContext<string>,
  send: (call: TCall) => AgentTurn,
  ended: Promise<void>,
): Promise<string> {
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
      if (event.result.sessionEnded) {
        ctx.reply(reply);
        next.catch(() => undefined);
        return "";
      }
      const following = receive();
      if (following !== next) {
        turn = send(await next);
        next = following;
        continue;
      }
      ctx.reply(reply);
    }
    const idle = await Promise.race([
      next.then((call) => ({ call, kind: "call" }) as const),
      ended.then(() => ({ kind: "ended" }) as const),
    ]);
    if (idle.kind === "ended") {
      next.catch(() => undefined);
      return "";
    }
    turn = send(idle.call);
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

function sendToAgent(agent: AgentSession, call: AgentToolCall): AgentTurn {
  const result = agent
    .send(call.input.message, { signal: call.abortSignal })
    .then((response) => response.result());
  return { result, signal: call.abortSignal };
}
