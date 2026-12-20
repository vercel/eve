import { hasStage, stepCatalog, type StepSource } from "#definitions/harness/stack.js";
import { TaskOutputObserverKey } from "#context/keys.js";
import { changeHistory } from "#harness/session-machine/history.js";
import { projectModelOutput } from "#execution/tool-port/project-tool-output.js";
import { toolModelOutputContext } from "#execution/tool-port/tool-model-output.js";
import {
  anchorToTurn,
  createFrameworkUserMessage,
  type HarnessModelMessage,
  normalizeModelMessages,
  turnAnchorOf,
  validateHarnessModelMessages,
} from "#harness/messages.js";
import { hasUnansweredToolCall } from "#execution/model-port/call/response.js";
import { toAiSdkMessage } from "#execution/model-port/message-codec.js";
import type { EveModelMessage } from "#shared/eve-message.js";
import { awaitedProviderToolCallIndex } from "#shared/provider-tool-history.js";
import { repairToolHistory } from "#execution/model-port/tool-history-repair.js";
import {
  getTurnClientContextState,
  setTurnClientContextState,
} from "#harness/turn-client-context.js";
import type { HostPorts, ResolvedCoreHost } from "#context/core-host.js";
import type { HarnessSession } from "#harness/types.js";
import type { TurnInput } from "./intake.js";

type ClientContext = NonNullable<ReturnType<typeof getTurnClientContextState>>;

export interface Prompt {
  messages: HarnessModelMessage[];
  clientContext: ClientContext | undefined;
}

type PromptStepSource = StepSource & {
  readonly config: StepSource["config"] & { readonly hostPorts?: HostPorts };
  readonly hostPorts?: ResolvedCoreHost;
  readonly session: HarnessSession;
};

async function settleHistory(
  step: PromptStepSource,
  turn: TurnInput,
): Promise<{
  readonly messages: HarnessModelMessage[];
  readonly session: HarnessSession;
  readonly turn: TurnInput;
}> {
  const repaired = repairToolHistory({
    endsRequest: turn.messages.length === 0,
    messages: step.session.history,
    insertionIndex: turn.storedClientContext?.insertionIndex,
  });
  let session = changeHistory(step.session, { repaired: repaired.messages });
  const messages = [...session.history];
  if (turn.storedClientContext !== undefined && repaired.insertionIndex !== undefined) {
    const storedClientContext = {
      ...turn.storedClientContext,
      insertionIndex: repaired.insertionIndex,
    };
    turn = { ...turn, storedClientContext };
    session = setTurnClientContextState(session, storedClientContext);
  }
  const backgroundTasks =
    step.hostPorts?.host.backgroundTasks ?? step.config.hostPorts?.host?.backgroundTasks;
  if (!hasUnansweredToolCall(messages) && backgroundTasks !== undefined) {
    const observeOutput = step.ctx.get(TaskOutputObserverKey);
    const taskContext = await backgroundTasks.appendContext({
      messages,
      observeOutput,
      outputContext: (toolName, callId) => toolModelOutputContext(step.ctx, toolName, callId),
      ...(hasStage(step.config.harness, "projectToolOutput") && {
        projectOutput: async (input) =>
          (
            await projectModelOutput(
              {
                ctx: step.ctx,
                history: messages,
                stack: step.config.harness,
                view: step.view?.().projection.view,
              },
              { ...input, withStorage: false },
            )
          ).output,
      }),
      session,
      tools: () => stepCatalog(step),
    });
    session = taskContext.session;
    messages.push(
      ...taskContext.messages.map((message) =>
        message.role === "user" ? anchorToTurn(message, turn.turnId) : message,
      ),
    );
  }
  return { messages, session, turn };
}

export function commitTurnInput(
  prepared: PreparedPrompt,
  turnContext: readonly EveModelMessage[] = [],
): {
  readonly prompt: Prompt;
  readonly session: HarnessSession;
} {
  let session = prepared.session;
  if (prepared.clientContext !== undefined) {
    session = setTurnClientContextState(session, prepared.clientContext);
  }
  const injected = normalizeInjectedTurnContext(turnContext, prepared.turn.turnId);
  let messages = prepared.messages;
  if (injected.length > 0) {
    const anchorIndex = prepared.messages.findIndex(
      (message) => turnAnchorOf(message) === prepared.turn.turnId,
    );
    const insertAt = anchorIndex === -1 ? prepared.turnInputStart : anchorIndex;
    messages = [
      ...prepared.messages.slice(0, insertAt),
      ...injected,
      ...prepared.messages.slice(insertAt),
    ];
  }
  session = changeHistory(session, { extend: messages });
  return {
    prompt: {
      clientContext: getTurnClientContextState(session.state, prepared.turn.turnId),
      messages: [...session.history],
    },
    session,
  };
}

function normalizeInjectedTurnContext(
  messages: readonly EveModelMessage[],
  turnId: string,
): HarnessModelMessage[] {
  if (messages.length === 0) return [];
  return validateHarnessModelMessages(
    messages.map((message) =>
      anchorToTurn(
        toAiSdkMessage({ ...message, origin: "injected" }) as HarnessModelMessage,
        turnId,
      ),
    ),
  );
}

export async function previewPrompt(
  step: PromptStepSource,
  turn: TurnInput,
): Promise<PreparedPrompt> {
  const settled = await settleHistory(step, turn);
  const messages = validateHarnessModelMessages(settled.messages);
  return {
    ...settled,
    clientContext: turnClientContext(messages, settled.turn),
    messages: withTurnInput(messages, settled.turn),
    turnInputStart: messages.length,
  };
}

interface PreparedPrompt extends Prompt {
  readonly session: HarnessSession;
  readonly turn: TurnInput;
  readonly turnInputStart: number;
}

function turnClientContext(
  messages: readonly HarnessModelMessage[],
  turn: TurnInput,
): ClientContext | undefined {
  if (turn.clientContext === undefined) return turn.storedClientContext;
  return {
    insertionIndex:
      turn.storedClientContext?.insertionIndex ??
      awaitedProviderToolCallIndex(messages) ??
      messages.length,
    messages: turn.clientContext,
    turnId: turn.turnId,
  };
}

function withTurnInput(
  messages: readonly HarnessModelMessage[],
  turn: TurnInput,
): HarnessModelMessage[] {
  return [...messages, ...turn.messages];
}

export function withClientContext(
  prompt: Prompt,
  messages: readonly HarnessModelMessage[] = prompt.messages,
): HarnessModelMessage[] {
  const { clientContext } = prompt;
  if (clientContext === undefined || clientContext.messages.length === 0) return [...messages];
  let insertionIndex = Math.min(Math.max(0, clientContext.insertionIndex), messages.length);
  while (insertionIndex < messages.length && isAnnouncement(messages[insertionIndex]!)) {
    insertionIndex += 1;
  }
  return [
    ...messages.slice(0, insertionIndex),
    ...clientContext.messages.map((content) =>
      createFrameworkUserMessage("context.instruction", content),
    ),
    ...messages.slice(insertionIndex),
  ];
}

function isAnnouncement(message: HarnessModelMessage): boolean {
  return (
    message.role === "user" &&
    (message.kind === "context.state" || message.kind === "context.instruction") &&
    turnAnchorOf(message) === undefined
  );
}

export function projectPrompt(prompt: Prompt): HarnessModelMessage[] {
  return validateHarnessModelMessages(normalizeModelMessages(withClientContext(prompt)));
}

export function compactPrompt(
  session: HarnessSession,
  prompt: Prompt,
  messages: HarnessModelMessage[],
): HarnessSession {
  const { clientContext } = prompt;
  let nextSession = session;
  if (clientContext !== undefined) {
    const tail = Math.max(0, prompt.messages.length - clientContext.insertionIndex);
    prompt.clientContext = {
      ...clientContext,
      insertionIndex: Math.max(0, messages.length - tail),
    };
    nextSession = setTurnClientContextState(nextSession, prompt.clientContext);
  }
  prompt.messages = messages;
  return nextSession;
}
