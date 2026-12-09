import {
  BackgroundWorkKind,
  ChatInputQuestionKind,
  ChatOriginKind,
  MessageKind,
  PendingMessageKind,
  ResponsePartKind,
  SessionInputRequestKind,
  SessionLifecycle,
  SessionStatus,
  ToolCallConfirmationReason,
  ToolCallCancellationReason,
  ToolCallStatus,
  TurnState,
} from "@microsoft/agent-host-protocol";
import type {
  ActiveTurn,
  BackgroundWork,
  ChatInputRequest,
  ChatOrigin,
  ChatState,
  ChatSummary,
  Message,
  PendingMessage,
  ResponsePart,
  SessionInputRequest,
  SessionState,
  SessionSummary,
  ToolCallState,
  Turn,
  URI,
} from "@microsoft/agent-host-protocol";
import {
  activeTurn,
  activity,
  calls,
  children,
  contentPreviews,
  deliveries,
  openInteractions,
  parts,
  queue,
  session,
  tasks,
  turns,
} from "eve/events";
import type { DeliveryObservation, Interaction, SessionView } from "eve/events";

import { allowedMeta, authorMeta, withMeta, type AhpPrincipal } from "./multiplayer.ts";
import { chatUri } from "./uri.ts";

export const TURN_PAGE_SIZE = 20;

export interface ChatViewSource {
  readonly uri: URI;
  readonly title: string;
  readonly modifiedAt: string;
  readonly interactivity?: ChatSummary["interactivity"];
  readonly origin?: ChatOrigin;
  readonly view: SessionView;
  turnId(clientTurnId: string): string;
  authorOf?(delivery: DeliveryObservation): AhpPrincipal | undefined;
  allowedOf?(interaction: Interaction): readonly string[] | undefined;
}

export interface SessionViewSource {
  readonly uri: URI;
  readonly provider: string;
  readonly title: string;
  readonly createdAt: string;
  readonly modifiedAt: string;
  readonly defaultChat: URI;
  readonly chats: readonly {
    summary(): ChatSummary;
    inputNeeded(): SessionInputRequest[];
  }[];
}

function at(): string {
  return new Date().toISOString();
}

export function messageOf(
  text: string,
  kind: MessageKind = MessageKind.User,
  author?: AhpPrincipal,
): Message {
  return withMeta({ text, origin: { kind } }, authorMeta(author));
}

export function textOfUserParts(
  partsOfMessage: readonly { readonly kind: string; readonly text?: string }[] | undefined,
): string {
  if (partsOfMessage === undefined) return "";
  return partsOfMessage
    .flatMap((part) => (part.kind === "text" && typeof part.text === "string" ? [part.text] : []))
    .join("\n");
}

export function statusOf(view: SessionView): SessionStatus {
  if (openInteractions(view).some((row) => row.request.kind !== "sign-in")) {
    return SessionStatus.InputNeeded;
  }
  if (activeTurn(view) !== undefined) return SessionStatus.InProgress;
  if (session(view).status === "ended" && session(view).outcome === "failed")
    return SessionStatus.Error;
  return SessionStatus.Idle;
}

export function activityOf(view: SessionView): string | undefined {
  const observation = activity(view);
  switch (observation.kind) {
    case "thinking":
      return "Thinking";
    case "compacting":
      return "Compacting";
    case "calling":
      return observation.names.length === 0
        ? "Calling a tool"
        : `Calling ${observation.names.join(", ")}`;
    case "waiting-on-interaction":
      return "Waiting for input";
    case "waiting-on-tasks":
      return "Waiting for background work";
    default:
      return undefined;
  }
}

export function chatInputRequestOf(
  interaction: Interaction,
  allowed?: readonly string[],
): ChatInputRequest {
  const request = interaction.request;
  const options = request.options ?? [];
  const meta = allowedMeta(allowed);
  if (options.length === 0) {
    return withMeta(
      {
        id: interaction.interactionId,
        message: request.prompt,
        questions: [
          {
            id: "answer",
            kind: ChatInputQuestionKind.Text,
            message: request.prompt,
            required: true,
          },
        ],
      },
      meta,
    );
  }
  return withMeta(
    {
      id: interaction.interactionId,
      message: request.prompt,
      questions: [
        {
          id: "answer",
          kind: ChatInputQuestionKind.SingleSelect,
          message: request.prompt,
          options: options.map((option) => ({
            id: option.id,
            label: option.label,
            ...(option.description !== undefined && { description: option.description }),
          })),
          allowFreeformInput: request.allowFreeform === true,
          required: true,
        },
      ],
    },
    meta,
  );
}

export function inputNeededOf(
  interaction: Interaction,
  chat: URI,
  toolCall?: ToolCallState,
  allowed?: readonly string[],
): SessionInputRequest {
  const meta = allowedMeta(allowed);
  if (
    interaction.request.kind === "approval" &&
    toolCall !== undefined &&
    isConfirmationState(toolCall)
  ) {
    return withMeta(
      {
        id: interaction.interactionId,
        chat,
        kind: SessionInputRequestKind.ToolConfirmation,
        turnId: interaction.turnId,
        toolCall: withMeta(toolCall, meta),
      },
      meta,
    );
  }
  return withMeta(
    {
      id: interaction.interactionId,
      chat,
      kind: SessionInputRequestKind.ChatInput,
      request: chatInputRequestOf(interaction, allowed),
    },
    meta,
  );
}

function isConfirmationState(
  toolCall: ToolCallState,
): toolCall is Extract<
  SessionInputRequest,
  { kind: SessionInputRequestKind.ToolConfirmation }
>["toolCall"] {
  return (
    toolCall.status === ToolCallStatus.PendingConfirmation ||
    toolCall.status === ToolCallStatus.PendingResultConfirmation
  );
}

export function toolCallStateOf(
  call: ReturnType<typeof calls>[number],
  confirmation?: { readonly prompt: string; readonly title?: string },
  allowed?: readonly string[],
): ToolCallState {
  const meta = allowedMeta(allowed);
  const base = {
    toolCallId: call.callId,
    toolName: call.name,
    displayName: call.label,
  };
  if (confirmation !== undefined) {
    return withMeta(
      {
        ...base,
        status: ToolCallStatus.PendingConfirmation,
        invocationMessage: confirmation.prompt,
        confirmationTitle: confirmation.title ?? "Confirm tool call",
        toolInput: jsonText(call.input),
      },
      meta,
    );
  }
  if (call.state === "requested") {
    return { ...base, status: ToolCallStatus.Streaming, partialInput: jsonText(call.input) };
  }
  if (call.state === "running" || call.state === "approval" || call.state === "blocked") {
    return {
      ...base,
      status: ToolCallStatus.Running,
      invocationMessage: call.label,
      toolInput: jsonText(call.input),
      confirmed: ToolCallConfirmationReason.NotNeeded,
    };
  }
  if (call.state === "failed") {
    return {
      ...base,
      status: ToolCallStatus.Completed,
      invocationMessage: call.label,
      toolInput: jsonText(call.input),
      confirmed: ToolCallConfirmationReason.NotNeeded,
      success: false,
      pastTenseMessage: call.label,
      error: { message: call.error.message, code: call.error.code },
    };
  }
  if (call.state === "rejected" || call.state === "cancelled") {
    return {
      ...base,
      status: ToolCallStatus.Cancelled,
      invocationMessage: call.label,
      toolInput: jsonText(call.input),
      reason: ToolCallCancellationReason.Denied,
    };
  }
  return {
    ...base,
    status: ToolCallStatus.Completed,
    invocationMessage: call.label,
    toolInput: jsonText(call.input),
    confirmed: ToolCallConfirmationReason.NotNeeded,
    success: true,
    pastTenseMessage: call.label,
    ...(call.output !== undefined && { structuredContent: { value: call.output } }),
  };
}

export function callStateForTurn(
  view: SessionView,
  turnId: string,
  allowedOf?: (interaction: Interaction) => readonly string[] | undefined,
): ToolCallState[] {
  return calls(view, { turnId })
    .filter((call) => call.kind !== "control" && call.hidden !== true)
    .map((call) => {
      const pending = openInteractions(view, { kind: "approval" }).find(
        (row) => row.call?.callId === call.callId,
      );
      return toolCallStateOf(
        call,
        pending === undefined
          ? undefined
          : { prompt: pending.request.prompt, title: pending.request.title },
        pending === undefined ? undefined : allowedOf?.(pending),
      );
    });
}

export function confirmationToolCall(
  view: SessionView,
  interaction: Interaction,
  allowed?: readonly string[],
): ToolCallState | undefined {
  if (interaction.request.kind !== "approval") return undefined;
  const callId = interaction.call?.callId;
  if (callId === undefined) return undefined;
  const call = calls(view).find((item) => item.callId === callId);
  if (call === undefined) return undefined;
  return toolCallStateOf(
    call,
    {
      prompt: interaction.request.prompt,
      title: interaction.request.title,
    },
    allowed,
  );
}

function responsePartOfContent(part: ReturnType<typeof parts>[number]): ResponsePart | undefined {
  if (part.kind === "reasoning") {
    return {
      kind: ResponsePartKind.Reasoning,
      id: part.partId,
      content: valueText(part.value) ?? "",
      ...(part.startedAt !== undefined && { startedAt: part.startedAt }),
    };
  }
  if (part.kind === "text") {
    return {
      kind: ResponsePartKind.Markdown,
      id: part.partId,
      content: valueText(part.value) ?? "",
    };
  }
  return undefined;
}

function turnStateOf(outcome: string | undefined): TurnState {
  if (outcome === "failed") return TurnState.Error;
  if (outcome === "cancelled") return TurnState.Cancelled;
  return TurnState.Complete;
}

export function buildTurns(
  view: SessionView,
  clientTurnId: (turnId: string) => string,
  authorOf?: (delivery: DeliveryObservation) => AhpPrincipal | undefined,
  allowedOf?: (interaction: Interaction) => readonly string[] | undefined,
): Turn[] {
  return turns(view)
    .filter((turn) => turn.status === "settled")
    .map((turn) => {
      const delivery = deliveries(view, { turnId: turn.turnId })[0];
      const responseParts: ResponsePart[] = [
        ...parts(view, { turnId: turn.turnId })
          .map(responsePartOfContent)
          .filter((part): part is ResponsePart => part !== undefined),
        ...callStateForTurn(view, turn.turnId, allowedOf).map((toolCall): ResponsePart => ({
          kind: ResponsePartKind.ToolCall,
          toolCall,
        })),
      ];
      return {
        id: clientTurnId(turn.turnId),
        ...(turn.startedAt !== undefined && { startedAt: turn.startedAt }),
        ...(turn.startedAt !== undefined &&
          turn.endedAt !== undefined && {
            duration: Math.max(
              0,
              new Date(turn.endedAt).getTime() - new Date(turn.startedAt).getTime(),
            ),
          }),
        message: messageOf(
          textOfUserParts(delivery?.parts),
          MessageKind.User,
          delivery === undefined ? undefined : authorOf?.(delivery),
        ),
        responseParts,
        usage: undefined,
        state: turnStateOf(turn.outcome),
      };
    });
}

export function buildActiveTurn(
  view: SessionView,
  clientTurnId: (turnId: string) => string,
  authorOf?: (delivery: DeliveryObservation) => AhpPrincipal | undefined,
  allowedOf?: (interaction: Interaction) => readonly string[] | undefined,
): ActiveTurn | undefined {
  const active = activeTurn(view);
  if (active === undefined) return undefined;
  const delivery = deliveries(view, { turnId: active.turnId })[0];
  const committed = parts(view, { turnId: active.turnId })
    .map(responsePartOfContent)
    .filter((part): part is ResponsePart => part !== undefined);
  const committedIds = new Set(
    committed.flatMap((part) =>
      part.kind === ResponsePartKind.Markdown || part.kind === ResponsePartKind.Reasoning
        ? [part.id]
        : [],
    ),
  );
  const previews: ResponsePart[] = contentPreviews(view)
    .filter((preview) => !committedIds.has(preview.partId))
    .map((preview) =>
      preview.kind === "reasoning"
        ? { kind: ResponsePartKind.Reasoning, id: preview.partId, content: preview.text }
        : { kind: ResponsePartKind.Markdown, id: preview.partId, content: preview.text },
    );
  const requests: ResponsePart[] = openInteractions(view)
    .filter(
      (interaction) =>
        interaction.request.kind !== "approval" && interaction.request.kind !== "sign-in",
    )
    .map((interaction): ResponsePart => ({
      kind: ResponsePartKind.InputRequest,
      request: chatInputRequestOf(interaction, allowedOf?.(interaction)),
    }));
  return {
    id: clientTurnId(active.turnId),
    startedAt: active.startedAt ?? at(),
    message: messageOf(
      textOfUserParts(delivery?.parts),
      MessageKind.User,
      delivery === undefined ? undefined : authorOf?.(delivery),
    ),
    responseParts: [
      ...committed,
      ...previews,
      ...callStateForTurn(view, active.turnId, allowedOf).map((toolCall): ResponsePart => ({
        kind: ResponsePartKind.ToolCall,
        toolCall,
      })),
      ...requests,
    ],
    usage: undefined,
  };
}

export function buildQueuedMessages(
  view: SessionView,
  authorOf?: (delivery: DeliveryObservation) => AhpPrincipal | undefined,
): PendingMessage[] {
  return queue(view).map((delivery) => ({
    id: `pending-${delivery.deliveryId}`,
    kind: PendingMessageKind.Queued,
    message: messageOf(textOfUserParts(delivery.parts), MessageKind.User, authorOf?.(delivery)),
  }));
}

export function buildBackgroundWork(view: SessionView): BackgroundWork[] {
  const shells: BackgroundWork[] = tasks(view)
    .filter((task) => task.kind !== "agent" && task.status !== "ended")
    .map((task) => ({
      id: task.taskId,
      kind: BackgroundWorkKind.Shell,
      label: task.name,
      startedAt: task.startedAt ?? at(),
      command: task.name,
    }));
  const subagents: BackgroundWork[] = children(view).map((child) => ({
    id: child.sessionId,
    kind: BackgroundWorkKind.Subagent,
    label: child.name,
    startedAt: at(),
    chat: chatUri(child.sessionId),
  }));
  return [...shells, ...subagents];
}

export function chatStateOf(
  source: ChatViewSource,
  page: { readonly turns: Turn[]; readonly turnsNextCursor?: string },
): ChatState {
  const active = buildActiveTurn(source.view, source.turnId, source.authorOf, source.allowedOf);
  const queuedMessages = buildQueuedMessages(source.view, source.authorOf);
  const backgroundWork = buildBackgroundWork(source.view);
  const activityText = activityOf(source.view);
  return {
    resource: source.uri,
    title: source.title,
    status: statusOf(source.view),
    ...(activityText !== undefined && { activity: activityText }),
    modifiedAt: source.modifiedAt,
    ...(source.interactivity !== undefined && { interactivity: source.interactivity }),
    ...(source.origin !== undefined && { origin: source.origin }),
    turns: page.turns,
    ...(page.turnsNextCursor !== undefined && { turnsNextCursor: page.turnsNextCursor }),
    ...(active !== undefined && { activeTurn: active }),
    ...(queuedMessages.length > 0 && { queuedMessages }),
    ...(backgroundWork.length > 0 && { backgroundWork }),
  };
}

export function chatSummaryOf(source: ChatViewSource): ChatSummary {
  const activityText = activityOf(source.view);
  return {
    resource: source.uri,
    title: source.title,
    status: statusOf(source.view),
    ...(activityText !== undefined && { activity: activityText }),
    modifiedAt: source.modifiedAt,
    ...(source.interactivity !== undefined && { interactivity: source.interactivity }),
    ...(source.origin !== undefined && { origin: source.origin }),
  };
}

export function sessionSummaryOf(source: SessionViewSource): SessionSummary {
  const chats = source.chats.map((chat) => chat.summary());
  let status: SessionStatus = SessionStatus.Idle;
  for (const chat of chats) {
    if ((chat.status & SessionStatus.InputNeeded) !== 0) status = SessionStatus.InputNeeded;
    else if ((chat.status & SessionStatus.Error) !== 0) status = SessionStatus.Error;
    else if ((chat.status & SessionStatus.InProgress) !== 0 && status === SessionStatus.Idle) {
      status = SessionStatus.InProgress;
    }
  }
  const active = chats.find((chat) => chat.activity !== undefined);
  return {
    resource: source.uri,
    provider: source.provider,
    title: source.title,
    status,
    ...(active?.activity !== undefined && { activity: active.activity }),
    createdAt: source.createdAt,
    modifiedAt: source.modifiedAt,
    chats: chats.map((chat) => ({
      resource: chat.resource,
      title: chat.title,
      status: chat.status,
      ...(chat.activity !== undefined && { activity: chat.activity }),
      ...(chat.interactivity !== undefined && { interactivity: chat.interactivity }),
      ...(chat.provider !== undefined && { provider: chat.provider }),
      ...(chat.origin !== undefined && { origin: chat.origin }),
    })),
    defaultChat: source.defaultChat,
  };
}

export function sessionStateOf(source: SessionViewSource): SessionState {
  const summary = sessionSummaryOf(source);
  const inputNeeded = source.chats.flatMap((chat) => chat.inputNeeded());
  return {
    provider: source.provider,
    title: source.title,
    status: summary.status,
    ...(summary.activity !== undefined && { activity: summary.activity }),
    lifecycle: SessionLifecycle.Ready,
    activeClients: [],
    chats: source.chats.map((chat) => chat.summary()),
    defaultChat: source.defaultChat,
    ...(inputNeeded.length > 0 && { inputNeeded }),
  };
}

export function turnPage(
  allTurns: readonly Turn[],
  cursor: string | undefined,
  limit = TURN_PAGE_SIZE,
): { turns: Turn[]; turnsNextCursor?: string; before: number } {
  if (cursor === undefined) {
    const start = Math.max(0, allTurns.length - limit);
    return {
      turns: allTurns.slice(start),
      before: start,
      ...(start > 0 && { turnsNextCursor: encodeCursor(start) }),
    };
  }
  const before = decodeCursor(cursor);
  const start = Math.max(0, before - limit);
  return {
    turns: allTurns.slice(start, before),
    before: start,
    ...(start > 0 && { turnsNextCursor: encodeCursor(start) }),
  };
}

export function encodeCursor(before: number): string {
  return Buffer.from(JSON.stringify({ before })).toString("base64url");
}

export function decodeCursor(cursor: string): number {
  try {
    const decoded = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as {
      before?: unknown;
    };
    if (
      typeof decoded.before !== "number" ||
      !Number.isInteger(decoded.before) ||
      decoded.before < 0
    ) {
      throw new Error("invalid cursor");
    }
    return decoded.before;
  } catch {
    throw new Error("invalid cursor");
  }
}

export function jsonText(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  return typeof value === "string" ? value : JSON.stringify(value);
}

export function valueText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return undefined;
  return JSON.stringify(value);
}

export { ChatOriginKind };
