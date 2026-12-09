import {
  AgentSessionEndedError,
  type AgentMessageResult,
  type AgentSession,
  type AgentSessionOptions,
  type WorkflowServeCall,
  type WorkflowServeContext,
  type WorkflowServeReceive,
} from "#public/tools/index.js";

/** The model's input to an agent tool; eve adds the optional `taskId`. */
export interface AgentToolInput {
  readonly message: string;
}

/** The model's input to an `agent({ models })` tool. */
export interface AgentModelsToolInput extends AgentToolInput {
  /** Model key, AI Gateway model ID, or model name for a new task. */
  readonly model?: string;
  /** Reasoning effort for a new task when configured with open-ended model selection. */
  readonly reasoning?: Exclude<NonNullable<AgentSessionOptions["reasoning"]>, "provider-default">;
}

type AgentToolCall = WorkflowServeCall<AgentToolInput>;

interface AgentTurn {
  readonly result: Promise<AgentMessageResult>;
  readonly signal: AbortSignal;
}

export async function agentToolServeWorkflow(
  receive: WorkflowServeReceive<AgentToolInput>,
  ctx: WorkflowServeContext<string>,
): Promise<string | undefined> {
  "use workflow";

  return await serveAgentTool(receive, ctx);
}

export async function serveAgentTool(
  receive: WorkflowServeReceive<AgentToolInput>,
  ctx: WorkflowServeContext<string>,
): Promise<string | undefined> {
  const agent = ctx.agent(ctx.toolName);
  return await serveAgentLoop(await receive(), receive, ctx, (call) => sendToAgent(agent, call));
}

export async function agentModelsServeWorkflow(
  receive: WorkflowServeReceive<AgentModelsToolInput>,
  ctx: WorkflowServeContext<string>,
): Promise<string | undefined> {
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
  return await serveAgentLoop(first, receive, ctx, (call) => {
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
  });
}

async function serveAgentLoop<TCall extends AgentToolCall>(
  first: TCall,
  receive: () => Promise<TCall>,
  ctx: WorkflowServeContext<string>,
  send: (call: TCall) => Promise<AgentTurn>,
): Promise<string | undefined> {
  let childEnded = false;
  const sendUntilEnded = async (call: TCall): Promise<AgentTurn | undefined> => {
    try {
      return await send(call);
    } catch (error) {
      if (!AgentSessionEndedError.is(error)) throw error;
      childEnded = true;
      return undefined;
    }
  };
  const opening = send(first);
  let next = receive();
  let turn = await opening;
  for (;;) {
    if (childEnded)
      return await answerEveryCallWithTheFinalReply(await turn.result, next, receive, ctx);
    const event = await Promise.race([
      turn.result.then((result) => ({ kind: "result", result }) as const),
      next.then((call) => ({ call, kind: "call" }) as const),
    ]);
    if (event.kind === "call") {
      if (turn.signal.aborted) await turn.result.catch(() => undefined);
      const sending = sendUntilEnded(event.call);
      next = receive();
      turn = (await sending) ?? turn;
      continue;
    }
    if (!turn.signal.aborted) {
      const reply = turnReply(event.result, ctx.toolName);
      if (event.result.sessionEnded) return reply;
      const following = receive();
      if (following !== next) {
        const sending = sendUntilEnded(await next);
        next = following;
        turn = (await sending) ?? turn;
        continue;
      }
      ctx.reply(reply);
    } else if (event.result.sessionEnded) {
      return undefined;
    }
    const sending = sendUntilEnded(await next);
    next = receive();
    turn = (await sending) ?? turn;
  }
}

async function answerEveryCallWithTheFinalReply<TCall extends AgentToolCall>(
  result: AgentMessageResult,
  next: Promise<TCall>,
  receive: () => Promise<TCall>,
  ctx: WorkflowServeContext<string>,
): Promise<string> {
  const reply = turnReply(result, ctx.toolName);
  if (result.sessionEnded) return reply;
  for (;;) {
    ctx.reply(reply);
    await next;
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

async function sendToAgent(agent: AgentSession, call: AgentToolCall): Promise<AgentTurn> {
  const response = await agent.send(call.input.message, { signal: call.abortSignal });
  return { result: response.result(), signal: call.abortSignal };
}
