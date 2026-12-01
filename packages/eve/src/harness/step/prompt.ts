import { stepCatalog } from "#definitions/step.js";
import { changeHistory } from "#harness/session-machine/history.js";
import { appendTaskContext } from "#execution/tasks/model-step.js";
import { toolModelOutputContext } from "#harness/tool-model-output.js";
import {
  anchorToTurn,
  createFrameworkUserMessage,
  followsToolResults,
  type HarnessModelMessage,
  normalizeModelMessages,
  turnAnchorOf,
  validateHarnessModelMessages,
  TOOL_RESULT_BOUNDARY,
} from "#harness/messages.js";
import { hasUnansweredToolCall } from "#harness/model-call/response.js";
import { repairToolHistory } from "#harness/tool-history-repair.js";
import {
  getTurnClientContextState,
  setTurnClientContextState,
} from "#harness/turn-client-context.js";
import type { Step } from "./context.js";
import type { TurnInput } from "./intake.js";

type ClientContext = NonNullable<ReturnType<typeof getTurnClientContextState>>;

export interface Prompt {
  messages: HarnessModelMessage[];
  clientContext: ClientContext | undefined;
}

interface PreparedPrompt extends Prompt {
  readonly session: Step["session"];
  readonly turn: TurnInput;
}

export async function previewPrompt(step: Step, turn: TurnInput): Promise<PreparedPrompt> {
  const repaired = repairToolHistory({
    endsRequest: turn.messages.length === 0,
    messages: step.session.history,
    insertionIndex: turn.storedClientContext?.insertionIndex,
  });
  let session = changeHistory(step.session, { repaired: repaired.messages });
  const history = [...session.history];
  if (turn.storedClientContext !== undefined && repaired.insertionIndex !== undefined) {
    const storedClientContext = {
      ...turn.storedClientContext,
      insertionIndex: repaired.insertionIndex,
    };
    turn = { ...turn, storedClientContext };
    session = setTurnClientContextState(session, storedClientContext);
  }
  let messages = history;
  if (!hasUnansweredToolCall(history)) {
    const taskContext = await appendTaskContext({
      messages: history,
      outputContext: toolModelOutputContext,
      session,
      tools: await stepCatalog(step),
    });
    session = taskContext.session;
    messages = [
      ...history,
      ...taskContext.messages.map((message) =>
        message.role === "user" ? anchorToTurn(message, turn.turnId) : message,
      ),
    ];
  }
  const settled = validateHarnessModelMessages(messages);
  return {
    clientContext: turnClientContext(settled, turn),
    messages: [...settled, ...turnMessages(settled, turn)],
    session,
    turn,
  };
}

export function commitTurnInput(step: Step, prepared: PreparedPrompt): Prompt {
  step.session = prepared.session;
  if (prepared.clientContext !== undefined) {
    step.session = setTurnClientContextState(step.session, prepared.clientContext);
  }
  step.session = changeHistory(step.session, { extend: prepared.messages });
  return {
    clientContext: getTurnClientContextState(step.session.state, prepared.turn.turnId),
    messages: [...step.session.history],
  };
}

function turnClientContext(
  messages: readonly HarnessModelMessage[],
  turn: TurnInput,
): ClientContext | undefined {
  if (turn.clientContext === undefined) return turn.storedClientContext;
  return {
    insertionIndex: turn.storedClientContext?.insertionIndex ?? messages.length,
    messages: turn.clientContext,
    turnId: turn.turnId,
  };
}

function turnMessages(
  messages: readonly HarnessModelMessage[],
  turn: TurnInput,
): readonly HarnessModelMessage[] {
  if (!followsToolResults(messages)) return turn.messages;
  return [
    ...(turn.hasUserMessage ? [{ content: TOOL_RESULT_BOUNDARY, role: "assistant" } as const] : []),
    ...turn.messages,
  ];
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

export function compactPrompt(step: Step, prompt: Prompt, messages: HarnessModelMessage[]): void {
  const { clientContext } = prompt;
  if (clientContext !== undefined) {
    const tail = Math.max(0, prompt.messages.length - clientContext.insertionIndex);
    prompt.clientContext = {
      ...clientContext,
      insertionIndex: Math.max(0, messages.length - tail),
    };
    step.session = setTurnClientContextState(step.session, prompt.clientContext);
  }
  prompt.messages = messages;
}
