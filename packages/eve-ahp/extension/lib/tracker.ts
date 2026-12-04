import {
  ActionType,
  BackgroundWorkKind,
  ChatInputResponseKind,
  ConfirmationOptionKind,
  MessageKind,
  PendingMessageKind,
  ResponsePartKind,
  SessionInputRequestKind,
  ToolCallCancellationReason,
  ToolCallConfirmationReason,
} from "@microsoft/agent-host-protocol";
import type {
  ActionEnvelope,
  ActionOrigin,
  ChatState,
  ChatSummary,
  SessionInputRequest,
  StateAction,
} from "@microsoft/agent-host-protocol";
import {
  activeTurn,
  callState,
  calls,
  children,
  contentPreviews,
  deliveries,
  emptySessionView,
  foldEvents,
  interactions,
  openInteractions,
  parts,
  position,
  queue,
  tasks,
  turns,
} from "eve/events";
import type { Interaction, SessionView } from "eve/events";

import { ACTOR_META, allowedMeta, withMeta, type AhpPrincipal } from "./multiplayer.ts";
import {
  buildTurns,
  chatInputRequestOf,
  chatStateOf,
  chatSummaryOf,
  confirmationToolCall,
  inputNeededOf,
  messageOf,
  statusOf,
  textOfUserParts,
  turnPage,
  activityOf,
} from "./projection.ts";
import type { AhpChatRecord, AhpHost, AhpSessionRecord } from "./host.ts";
import type { AhpEveEvent } from "./runtime.ts";

interface PendingTurn {
  readonly clientTurnId: string;
  readonly text: string;
  readonly origin?: ActionOrigin;
  readonly principal?: AhpPrincipal;
  readonly principalKey?: string;
  readonly issuer?: string;
}

const MAX_CLIENT_TURNS = 32;

export class ChatTracker {
  readonly chat: AhpChatRecord;
  view: SessionView = emptySessionView();
  readonly pending: AhpEveEvent[] = [];
  ready: Promise<void>;
  modifiedAt = now();

  readonly pendingTurns: PendingTurn[] = [];
  readonly turnIds = new Map<string, string>();
  readonly startedTurns = new Set<string>();
  readonly parts = new Set<string>();
  readonly calls = new Set<string>();
  readonly readyCalls = new Set<string>();
  readonly confirmations = new Set<string>();
  readonly confirmedCalls = new Set<string>();
  readonly deniedCalls = new Set<string>();
  readonly inputCompletions = new Set<string>();
  readonly signIns = new Map<string, string>();
  readonly tasks = new Map<string, string>();
  readonly children = new Set<string>();
  readonly queued = new Map<string, string>();
  readonly activeTurnIds = new Set<string>();
  readonly finishedTurns = new Set<string>();
  readonly clientCancellations = new Set<string>();
  readonly deliveryAuthors = new Map<string, AhpPrincipal>();
  readonly deliveryAuthorKeys = new Map<string, string>();
  readonly deliveryAuthorIssuers = new Map<string, string>();
  readonly turnAuthors = new Map<string, AhpPrincipal>();
  readonly turnAuthorKeys = new Map<string, string>();
  readonly turnAuthorIssuers = new Map<string, string>();
  readonly interactionPrincipals = new Map<string, readonly string[]>();
  expectedAuthor: AhpPrincipal | undefined;

  private resolveReady!: () => void;
  private rejectReady!: (error: unknown) => void;
  private controller = new AbortController();
  private started = false;

  constructor(chat: AhpChatRecord) {
    this.chat = chat;
    this.ready = new Promise<void>((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    this.ready.catch(() => undefined);
  }

  get host(): AhpHost {
    return this.chat.host;
  }

  get sessionRecord(): AhpSessionRecord {
    return this.chat.session;
  }

  status() {
    return statusOf(this.view);
  }

  activity(): string | undefined {
    return activityOf(this.view);
  }

  summary(): ChatSummary {
    return chatSummaryOf({
      uri: this.chat.uri,
      title: this.chat.title,
      modifiedAt: this.modifiedAt,
      view: this.view,
      turnId: (turnId) => this.turnId(turnId),
      ...(this.chat.interactivity !== undefined && { interactivity: this.chat.interactivity }),
      ...(this.chat.origin !== undefined && { origin: this.chat.origin }),
    });
  }

  inputNeeded(): SessionInputRequest[] {
    return openInteractions(this.view)
      .filter((interaction) => interaction.request.kind !== "sign-in")
      .map((interaction) =>
        inputNeededOf(
          interaction,
          this.chat.uri,
          confirmationToolCall(this.view, interaction, this.allowedFor(interaction)),
          this.allowedFor(interaction),
        ),
      );
  }

  authorOfDelivery(delivery: {
    readonly deliveryId: string;
    readonly turnId?: string;
    readonly principal?: { readonly id: string; readonly type: string; readonly issuer?: string };
    readonly source?: {
      readonly channel?: string;
      readonly control?: string;
      readonly callback?: string;
    };
  }): AhpPrincipal | undefined {
    const recorded =
      this.deliveryAuthors.get(delivery.deliveryId) ??
      (delivery.turnId === undefined ? undefined : this.turnAuthors.get(delivery.turnId));
    if (recorded !== undefined) return recorded;
    return this.host.principalForDelivery(
      this.chat.session.namespace,
      delivery.principal,
      delivery.source,
    );
  }

  authorOfTurn(turnId: string): AhpPrincipal | undefined {
    return this.turnAuthors.get(turnId);
  }

  authorKeyOfTurn(turnId: string): string | undefined {
    return this.turnAuthorKeys.get(turnId);
  }

  authorIssuerOfTurn(turnId: string): string | undefined {
    return this.turnAuthorIssuers.get(turnId);
  }

  setNextAuthor(principal: AhpPrincipal | undefined): void {
    this.expectedAuthor = principal;
  }

  allowedFor(interaction: Interaction): readonly string[] | undefined {
    const stored = this.interactionPrincipals.get(interaction.interactionId);
    if (stored !== undefined) return stored;
    const author = this.turnAuthors.get(interaction.turnId);
    return this.host.allowedPrincipalsFor({
      interactionId: interaction.interactionId,
      chat: this.chat.uri,
      ...(author !== undefined && { principal: author, turnId: interaction.turnId }),
    });
  }

  registerTurn(
    turnId: string,
    text: string,
    origin?: ActionOrigin,
    principal?: AhpPrincipal,
    principalKey?: string,
    issuer?: string,
  ): void {
    this.pendingTurns.push({
      clientTurnId: turnId,
      text,
      ...(origin !== undefined && { origin }),
      ...(principal !== undefined && { principal }),
      ...(principalKey !== undefined && { principalKey }),
      ...(issuer !== undefined && { issuer }),
    });
    if (this.pendingTurns.length > MAX_CLIENT_TURNS) this.pendingTurns.shift();
  }

  registerCancellation(turnId: string): void {
    this.clientCancellations.add(turnId);
  }

  registerConfirmation(interactionId: string, callId: string, approved = true): void {
    this.confirmations.add(interactionId);
    if (approved) this.confirmedCalls.add(callId);
    else this.deniedCalls.add(callId);
  }

  registerInputCompletion(requestId: string): void {
    this.inputCompletions.add(requestId);
  }

  async start(): Promise<void> {
    if (this.started) return this.ready;
    this.started = true;
    try {
      for await (const event of this.chat.ops.stream({
        follow: false,
        signal: this.controller.signal,
      })) {
        this.apply(event, false);
      }
      this.seedFromView();
      this.resolveReady();
      this.host.summaryChanged(this.sessionRecord);
      for await (const event of this.chat.ops.stream({
        startIndex: position(this.view),
        follow: true,
        signal: this.controller.signal,
      })) {
        this.apply(event, true);
      }
    } catch (error) {
      if (this.controller.signal.aborted) return;
      this.rejectReady(error);
      this.host.summaryChanged(this.sessionRecord);
      this.emitSession({
        type: ActionType.SessionCreationFailed,
        error: {
          errorType: "session-failed",
          message: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  private seedFromView(): void {
    for (const delivery of deliveries(this.view)) {
      const author = this.authorOfDelivery(delivery);
      if (author === undefined) continue;
      this.deliveryAuthors.set(delivery.deliveryId, author);
      if (delivery.turnId === undefined) continue;
      this.turnAuthors.set(delivery.turnId, author);
      const principalKey = this.host.principalKeyFor(
        this.chat.session.namespace,
        author.id,
        delivery.principal?.issuer,
      );
      if (principalKey !== undefined) {
        this.deliveryAuthorKeys.set(delivery.deliveryId, principalKey);
        this.turnAuthorKeys.set(delivery.turnId, principalKey);
      }
      if (delivery.principal?.issuer !== undefined) {
        this.deliveryAuthorIssuers.set(delivery.deliveryId, delivery.principal.issuer);
        this.turnAuthorIssuers.set(delivery.turnId, delivery.principal.issuer);
      }
    }
    for (const turn of turns(this.view)) {
      this.startedTurns.add(turn.turnId);
      if (turn.status === "settled") this.finishedTurns.add(turn.turnId);
      else this.activeTurnIds.add(turn.turnId);
    }
    const active = activeTurn(this.view);
    if (active !== undefined) this.activeTurnIds.add(active.turnId);
    for (const part of parts(this.view)) this.parts.add(part.partId);
    for (const preview of contentPreviews(this.view)) this.parts.add(preview.partId);
    for (const call of calls(this.view)) {
      this.calls.add(call.callId);
      if (callState(this.view, call.callId) !== "requested") this.readyCalls.add(call.callId);
    }
    for (const delivery of queue(this.view)) {
      this.queued.set(delivery.deliveryId, `pending-${delivery.deliveryId}`);
    }
    for (const task of tasks(this.view)) {
      if (task.status === "running") this.tasks.set(task.taskId, task.name);
    }
    for (const child of children(this.view)) this.children.add(child.sessionId);
    for (const interaction of openInteractions(this.view)) {
      if (interaction.request.kind !== "sign-in") continue;
      const resource =
        interaction.request.signIn?.grant ??
        interaction.request.signIn?.url ??
        `https://eve.local/auth/${interaction.interactionId}`;
      this.signIns.set(interaction.interactionId, resource);
      const target = this.signInIdentity(interaction);
      this.host.registerSignIn({
        namespace: this.sessionRecord.namespace,
        sessionId: this.sessionRecord.id,
        resource,
        interactionId: interaction.interactionId,
        ...(target?.principalKey !== undefined && { principalKey: target.principalKey }),
        ...(target?.principal.id !== undefined && { principalId: target.principal.id }),
        ...(target?.issuer !== undefined && { issuer: target.issuer }),
      });
    }
  }

  private signInIdentity(
    interaction: Interaction,
  ):
    | { readonly principal: AhpPrincipal; readonly principalKey?: string; readonly issuer?: string }
    | undefined {
    const challenge = interaction.request.signIn?.principal;
    const resolved = this.host.principalForSignIn(challenge, this.sessionRecord.namespace);
    if (resolved !== undefined) {
      return { ...resolved, ...(challenge?.issuer !== undefined && { issuer: challenge.issuer }) };
    }
    const author = this.authorOfTurn(interaction.turnId);
    if (author === undefined) return undefined;
    const principalKey = this.turnAuthorKeys.get(interaction.turnId);
    const issuer = this.turnAuthorIssuers.get(interaction.turnId);
    return {
      principal: author,
      ...(principalKey !== undefined && { principalKey }),
      ...(issuer !== undefined && { issuer }),
    };
  }

  stop(): void {
    this.controller.abort();
  }

  emit(action: StateAction, origin?: ActionOrigin): ActionEnvelope {
    return this.host.broadcastAction(this.chat.session.namespace, this.chat.uri, action, origin);
  }

  emitSession(action: StateAction): ActionEnvelope {
    return this.host.broadcastAction(this.sessionRecord.namespace, this.sessionRecord.uri, action);
  }

  apply(event: AhpEveEvent, live: boolean): void {
    this.pending.push(event);
    this.modifiedAt = event.meta.at;
    if (event.meta.endOfLine === false) return;
    const batch = this.pending.splice(0, this.pending.length);
    this.view = foldEvents(this.view, batch);
    if (live) {
      for (const item of batch) this.translate(item);
      this.host.summaryChanged(this.sessionRecord);
      return;
    }
    if (this.modifiedAt > this.sessionRecord.modifiedAt) {
      this.sessionRecord.modifiedAt = this.modifiedAt;
    }
  }

  turnId(eveTurnId: string): string {
    return this.turnIds.get(eveTurnId) ?? this.pendingTurns[0]?.clientTurnId ?? eveTurnId;
  }

  snapshot(turnsPage?: {
    readonly turns: ReturnType<typeof buildTurns>;
    readonly turnsNextCursor?: string;
  }): ChatState {
    const page =
      turnsPage ??
      turnPage(
        buildTurns(
          this.view,
          (id) => this.turnId(id),
          (delivery) => this.authorOfDelivery(delivery),
          (interaction) => this.allowedFor(interaction),
        ),
        undefined,
      );
    return chatStateOf(
      {
        uri: this.chat.uri,
        title: this.chat.title,
        modifiedAt: this.modifiedAt,
        view: this.view,
        turnId: (turnId) => this.turnId(turnId),
        authorOf: (delivery) => this.authorOfDelivery(delivery),
        allowedOf: (interaction) => this.allowedFor(interaction),
        ...(this.chat.interactivity !== undefined && { interactivity: this.chat.interactivity }),
        ...(this.chat.origin !== undefined && { origin: this.chat.origin }),
      },
      page,
    );
  }

  private translate(event: AhpEveEvent): void {
    switch (event.type) {
      case "turn.started":
        this.onTurnStarted(event.data as { turnId: string });
        break;
      case "delivery.consumed":
        this.onDeliveryConsumed(
          event.data as {
            turnId: string;
            deliveryId: string;
            parts: readonly { kind: string; text?: string }[];
          },
        );
        break;
      case "delivery.admitted":
        this.onDeliveryAdmitted(
          event.data as {
            deliveryId: string;
            principal?: { id: string; type: string; issuer?: string };
            source?: { channel: string };
          },
        );
        break;
      case "content.delta":
        this.onContentDelta(event.data as { partId: string; delta: string; kind?: string });
        break;
      case "content.completed":
        this.onContentCompleted(event.data as { partId: string; kind: string; value?: unknown });
        break;
      case "call.requested":
        this.onCallRequested(
          event.data as {
            callId: string;
            capability: { kind: string; name: string; label?: string; hidden?: boolean };
            input?: unknown;
          },
        );
        break;
      case "call.started":
        this.onCallStarted(event.data as { callId: string });
        break;
      case "call.settled":
        this.onCallSettled(
          event.data as {
            callId: string;
            outcome: string;
            output?: unknown;
            error?: { code?: string; message?: string };
          },
        );
        break;
      case "interaction.opened":
        this.onInteractionOpened(
          event.data as {
            interactionId: string;
          },
        );
        break;
      case "interaction.settled":
        this.onInteractionSettled(event.data as { interactionId: string; outcome: string });
        break;
      case "task.started":
        this.onTaskStarted(
          event.data as {
            taskId: string;
            startedBy: { callId: string };
            kind: string;
            name: string;
          },
        );
        break;
      case "task.ended":
        this.onTaskEnded(event.data as { taskId: string });
        break;
      case "child.opened":
        void this.onChildOpened(
          event.data as { sessionId: string; owner: { callId?: string }; name: string },
        );
        break;
      case "turn.settled":
        this.onTurnSettled(
          event.data as {
            turnId: string;
            outcome: string;
            error?: { code?: string; message?: string };
          },
        );
        break;
      default:
        break;
    }
  }

  private onTurnStarted(data: { turnId: string }): void {
    this.activeTurnIds.add(data.turnId);
  }

  private ensureTurnStarted(
    eveTurnId: string,
    text?: string,
    author?: AhpPrincipal,
    authorKey?: string,
    authorIssuer?: string,
  ): void {
    if (this.startedTurns.has(eveTurnId)) return;
    const pending = this.pendingTurns.shift();
    const clientTurnId = pending?.clientTurnId ?? this.turnId(eveTurnId);
    const resolved =
      this.turnAuthors.get(eveTurnId) ?? author ?? pending?.principal ?? this.expectedAuthor;
    if (resolved !== undefined) this.turnAuthors.set(eveTurnId, resolved);
    const resolvedIssuer = this.turnAuthorIssuers.get(eveTurnId) ?? authorIssuer ?? pending?.issuer;
    const resolvedKey =
      this.turnAuthorKeys.get(eveTurnId) ??
      authorKey ??
      pending?.principalKey ??
      (resolved === undefined
        ? undefined
        : this.host.principalKeyFor(this.chat.session.namespace, resolved.id, resolvedIssuer));
    if (resolvedKey !== undefined) this.turnAuthorKeys.set(eveTurnId, resolvedKey);
    if (resolvedIssuer !== undefined) this.turnAuthorIssuers.set(eveTurnId, resolvedIssuer);
    this.expectedAuthor = undefined;
    this.turnIds.set(eveTurnId, clientTurnId);
    this.startedTurns.add(eveTurnId);
    const started = turns(this.view).find((turn) => turn.turnId === eveTurnId);
    this.emit(
      {
        type: ActionType.ChatTurnStarted,
        turnId: clientTurnId,
        startedAt: started?.startedAt ?? now(),
        message: messageOf(pending?.text ?? text ?? "", MessageKind.User, resolved),
      },
      pending?.origin,
    );
  }

  private onDeliveryConsumed(data: {
    turnId: string;
    deliveryId: string;
    parts: readonly { kind: string; text?: string }[];
  }): void {
    const queuedId = this.queued.get(data.deliveryId);
    if (queuedId !== undefined) {
      this.queued.delete(data.deliveryId);
      this.emit({
        type: ActionType.ChatPendingMessageRemoved,
        id: queuedId,
        kind: PendingMessageKind.Queued,
      });
    }
    const fromView = deliveries(this.view).find(
      (delivery) => delivery.deliveryId === data.deliveryId,
    );
    const author =
      this.deliveryAuthors.get(data.deliveryId) ??
      (fromView === undefined ? undefined : this.authorOfDelivery(fromView));
    const authorIssuer =
      this.deliveryAuthorIssuers.get(data.deliveryId) ?? fromView?.principal?.issuer;
    this.ensureTurnStarted(
      data.turnId,
      textOfUserParts(data.parts),
      author,
      this.deliveryAuthorKeys.get(data.deliveryId),
      authorIssuer,
    );
  }

  private onDeliveryAdmitted(data: {
    deliveryId: string;
    principal?: { id: string; type: string; issuer?: string };
    source?: { channel: string };
  }): void {
    const author =
      this.host.principalForDelivery(this.chat.session.namespace, data.principal, data.source) ??
      this.expectedAuthor;
    if (author !== undefined) this.deliveryAuthors.set(data.deliveryId, author);
    if (data.principal !== undefined) {
      if (data.principal.issuer !== undefined) {
        this.deliveryAuthorIssuers.set(data.deliveryId, data.principal.issuer);
      }
      const key = this.host.principalKeyFor(
        this.chat.session.namespace,
        data.principal.id,
        data.principal.issuer,
      );
      if (key !== undefined) this.deliveryAuthorKeys.set(data.deliveryId, key);
    }
    if (this.activeTurnIds.size === 0) return;
    const pending = this.pendingTurns[0];
    const id = `pending-${data.deliveryId}`;
    this.queued.set(data.deliveryId, id);
    this.emit({
      type: ActionType.ChatPendingMessageSet,
      id,
      kind: PendingMessageKind.Queued,
      message: messageOf(pending?.text ?? "", MessageKind.User, author),
    });
  }

  private onContentDelta(data: { partId: string; delta: string; kind?: string }): void {
    const eveTurnId = this.currentTurnId();
    this.ensureTurnStarted(eveTurnId);
    const turnId = this.turnId(eveTurnId);
    const kind = data.kind ?? "text";
    if (!this.parts.has(data.partId)) {
      this.parts.add(data.partId);
      if (kind === "reasoning") {
        this.emit({
          type: ActionType.ChatResponsePart,
          turnId,
          part: { kind: ResponsePartKind.Reasoning, id: data.partId, content: "" },
        });
      } else if (kind === "text" || kind === "narration" || kind === "reply") {
        this.emit({
          type: ActionType.ChatResponsePart,
          turnId,
          part: { kind: ResponsePartKind.Markdown, id: data.partId, content: "" },
        });
      }
    }
    if (kind === "reasoning") {
      this.emit({
        type: ActionType.ChatReasoning,
        turnId,
        partId: data.partId,
        content: data.delta,
      });
    } else {
      this.emit({ type: ActionType.ChatDelta, turnId, partId: data.partId, content: data.delta });
    }
  }

  private onContentCompleted(data: { partId: string; kind: string; value?: unknown }): void {
    const eveTurnId = this.currentTurnId();
    this.ensureTurnStarted(eveTurnId);
    const turnId = this.turnId(eveTurnId);
    if (data.kind === "reasoning" && !this.parts.has(data.partId)) {
      this.parts.add(data.partId);
      this.emit({
        type: ActionType.ChatResponsePart,
        turnId,
        part: {
          kind: ResponsePartKind.Reasoning,
          id: data.partId,
          content: typeof data.value === "string" ? data.value : "",
        },
      });
      return;
    }
    if (data.kind === "text" && !this.parts.has(data.partId)) {
      this.parts.add(data.partId);
      this.emit({
        type: ActionType.ChatResponsePart,
        turnId,
        part: {
          kind: ResponsePartKind.Markdown,
          id: data.partId,
          content: typeof data.value === "string" ? data.value : "",
        },
      });
    }
  }

  private currentTurnId(): string {
    const active = activeTurn(this.view);
    return active?.turnId ?? [...this.activeTurnIds].at(-1) ?? "turn_0";
  }

  private onCallRequested(data: {
    callId: string;
    capability: { kind: string; name: string; label?: string; hidden?: boolean };
    input?: unknown;
  }): void {
    if (data.capability.kind === "control" || data.capability.hidden === true) return;
    const eveTurnId = this.currentTurnId();
    this.ensureTurnStarted(eveTurnId);
    if (this.calls.has(data.callId)) return;
    this.calls.add(data.callId);
    this.emit({
      type: ActionType.ChatToolCallStart,
      turnId: this.turnId(eveTurnId),
      toolCallId: data.callId,
      toolName: data.capability.name,
      displayName: data.capability.label ?? data.capability.name,
    });
  }

  private onCallStarted(data: { callId: string }): void {
    if (this.readyCalls.has(data.callId)) return;
    if (this.pendingConfirmationForCall(data.callId) !== undefined) return;
    this.readyCalls.add(data.callId);
    const call = calls(this.view).find((item) => item.callId === data.callId);
    if (call === undefined) return;
    this.emit({
      type: ActionType.ChatToolCallReady,
      turnId: this.turnId(this.currentTurnId()),
      toolCallId: data.callId,
      invocationMessage: call.label,
      ...(call.input !== undefined && { toolInput: JSON.stringify(call.input) }),
      confirmed: ToolCallConfirmationReason.NotNeeded,
    });
  }

  private onCallSettled(data: {
    callId: string;
    outcome: string;
    output?: unknown;
    error?: { code?: string; message?: string };
  }): void {
    const clientTurnId = this.turnId(this.currentTurnId());
    const call = calls(this.view).find((item) => item.callId === data.callId);
    const label = call?.label ?? data.callId;
    if (
      data.outcome === "rejected" ||
      data.outcome === "interrupted" ||
      data.outcome === "abandoned"
    ) {
      if (this.confirmedCalls.delete(data.callId) || this.deniedCalls.delete(data.callId)) return;
      const actor = this.turnAuthors.get(this.currentTurnId());
      this.emit(
        withMeta(
          {
            type: ActionType.ChatToolCallConfirmed,
            turnId: clientTurnId,
            toolCallId: data.callId,
            approved: false,
            reason: ToolCallCancellationReason.Denied,
          },
          actor === undefined ? undefined : { [ACTOR_META]: actor },
        ),
      );
      return;
    }
    this.confirmedCalls.delete(data.callId);
    this.emit({
      type: ActionType.ChatToolCallComplete,
      turnId: clientTurnId,
      toolCallId: data.callId,
      result: {
        success: data.outcome === "completed",
        pastTenseMessage: label,
        ...(data.output !== undefined && { structuredContent: { value: data.output } }),
        ...(data.error !== undefined && {
          error: { message: data.error.message ?? "Tool call failed", code: data.error.code },
        }),
      },
    });
  }

  private pendingConfirmationForCall(callId: string): Interaction | undefined {
    return openInteractions(this.view, { kind: "approval" }).find(
      (interaction) => interaction.call?.callId === callId,
    );
  }

  private onInteractionOpened(data: { interactionId: string }): void {
    const interaction = openInteractions(this.view).find(
      (row) => row.interactionId === data.interactionId,
    );
    if (interaction === undefined) return;
    const allowed = this.allowedFor(interaction) ?? [];
    this.interactionPrincipals.set(interaction.interactionId, allowed);
    const meta = allowedMeta(allowed);
    const clientTurnId = this.turnId(interaction.turnId);
    if (interaction.request.kind === "approval") {
      const callId = interaction.call?.callId;
      if (callId !== undefined && !this.readyCalls.has(callId)) {
        this.readyCalls.add(callId);
        this.emit(
          withMeta(
            {
              type: ActionType.ChatToolCallReady,
              turnId: clientTurnId,
              toolCallId: callId,
              invocationMessage: interaction.request.prompt,
              confirmationTitle: interaction.request.title ?? "Confirm tool call",
              ...(interaction.call?.input !== undefined && {
                toolInput: JSON.stringify(interaction.call.input),
              }),
              ...(interaction.request.options !== undefined && {
                options: interaction.request.options.map((option, index) => ({
                  id: option.id,
                  label: option.label,
                  kind:
                    option.style === "danger"
                      ? ConfirmationOptionKind.Deny
                      : ConfirmationOptionKind.Approve,
                  group: index === 0 ? 0 : 1,
                })),
              }),
            },
            meta,
          ),
        );
      }
      this.emitSession({
        type: ActionType.SessionInputNeededSet,
        request: inputNeededOf(
          interaction,
          this.chat.uri,
          confirmationToolCall(this.view, interaction, allowed),
          allowed,
        ),
      });
      return;
    }
    if (interaction.request.kind === "sign-in") {
      const resource =
        interaction.request.signIn?.grant ??
        interaction.request.signIn?.url ??
        `https://eve.local/auth/${interaction.interactionId}`;
      this.signIns.set(interaction.interactionId, resource);
      const target = this.signInIdentity(interaction);
      this.host.registerSignIn({
        namespace: this.sessionRecord.namespace,
        sessionId: this.sessionRecord.id,
        resource,
        interactionId: interaction.interactionId,
        ...(target?.principalKey !== undefined && { principalKey: target.principalKey }),
        ...(target?.principal.id !== undefined && { principalId: target.principal.id }),
        ...(target?.issuer !== undefined && { issuer: target.issuer }),
      });
      this.host.authRequired(
        this.sessionRecord,
        resource,
        {
          ...(interaction.request.signIn?.displayName !== undefined && {
            resource_name: interaction.request.signIn.displayName,
          }),
          ...(interaction.request.signIn?.name !== undefined && {
            resource_name: interaction.request.signIn.name,
          }),
        },
        target,
      );
      return;
    }
    const request = chatInputRequestOf(interaction, allowed);
    this.emit(withMeta({ type: ActionType.ChatInputRequested, request }, meta));
    this.emitSession({
      type: ActionType.SessionInputNeededSet,
      request: {
        id: interaction.interactionId,
        chat: this.chat.uri,
        kind: SessionInputRequestKind.ChatInput,
        request,
        ...(meta !== undefined && { _meta: meta }),
      },
    });
  }

  private onInteractionSettled(data: { interactionId: string; outcome: string }): void {
    this.emitSession({ type: ActionType.SessionInputNeededRemoved, id: data.interactionId });
    const signInResource = this.signIns.get(data.interactionId);
    if (signInResource !== undefined) {
      this.host.clearSignIn(this.sessionRecord.namespace, signInResource, data.interactionId);
    }
    const interaction = interactions(this.view).find(
      (row) => row.interactionId === data.interactionId,
    );
    if (interaction === undefined) return;
    const actor = this.turnAuthors.get(interaction.turnId);
    const meta = actor === undefined ? undefined : { [ACTOR_META]: actor };
    if (this.signIns.delete(data.interactionId)) return;
    if (interaction.request.kind === "approval") {
      if (this.confirmations.delete(data.interactionId)) return;
      const callId = interaction.call?.callId;
      if (callId === undefined) return;
      if (data.outcome !== "accepted") this.deniedCalls.add(callId);
      if (data.outcome === "accepted") {
        this.emit(
          withMeta(
            {
              type: ActionType.ChatToolCallConfirmed,
              turnId: this.turnId(interaction.turnId),
              toolCallId: callId,
              approved: true,
              confirmed: ToolCallConfirmationReason.UserAction,
            },
            meta,
          ),
        );
      } else {
        this.emit(
          withMeta(
            {
              type: ActionType.ChatToolCallConfirmed,
              turnId: this.turnId(interaction.turnId),
              toolCallId: callId,
              approved: false,
              reason: ToolCallCancellationReason.Denied,
            },
            meta,
          ),
        );
      }
      return;
    }
    if (this.inputCompletions.delete(data.interactionId)) return;
    this.emit(
      withMeta(
        {
          type: ActionType.ChatInputCompleted,
          requestId: data.interactionId,
          response:
            data.outcome === "accepted"
              ? ChatInputResponseKind.Accept
              : data.outcome === "declined"
                ? ChatInputResponseKind.Decline
                : ChatInputResponseKind.Cancel,
        },
        meta,
      ),
    );
  }

  private onTaskStarted(data: { taskId: string; kind: string; name: string }): void {
    if (data.kind !== "tool") return;
    this.tasks.set(data.taskId, data.name);
    this.emit({
      type: ActionType.ChatBackgroundWorkSet,
      work: {
        id: data.taskId,
        kind: BackgroundWorkKind.Shell,
        label: data.name,
        startedAt: now(),
        command: data.name,
      },
    });
  }

  private onTaskEnded(data: { taskId: string }): void {
    if (!this.tasks.delete(data.taskId)) return;
    this.emit({ type: ActionType.ChatBackgroundWorkRemoved, id: data.taskId });
  }

  private async onChildOpened(data: {
    sessionId: string;
    owner: { callId?: string };
    name: string;
  }): Promise<void> {
    if (this.children.has(data.sessionId)) return;
    this.children.add(data.sessionId);
    await this.host.childChat(
      this.sessionRecord,
      data.sessionId,
      data.name,
      this.chat.attach,
      data.owner.callId,
    );
    this.emit({
      type: ActionType.ChatBackgroundWorkSet,
      work: {
        id: data.sessionId,
        kind: BackgroundWorkKind.Subagent,
        label: data.name,
        startedAt: now(),
        chat: `ahp-chat:/${data.sessionId}`,
      },
    });
  }

  private onTurnSettled(data: {
    turnId: string;
    outcome: string;
    error?: { code?: string; message?: string };
  }): void {
    this.ensureTurnStarted(data.turnId);
    const clientTurnId = this.turnId(data.turnId);
    if (this.finishedTurns.has(data.turnId)) return;
    if (this.clientCancellations.delete(clientTurnId)) return;
    this.finishedTurns.add(data.turnId);
    this.activeTurnIds.delete(data.turnId);
    const started = turns(this.view).find((turn) => turn.turnId === data.turnId);
    const duration =
      started?.startedAt === undefined
        ? 0
        : Math.max(
            0,
            new Date(started.endedAt ?? now()).getTime() - new Date(started.startedAt).getTime(),
          );
    if (data.outcome === "failed") {
      this.emit({
        type: ActionType.ChatError,
        turnId: clientTurnId,
        duration,
        part: {
          kind: ResponsePartKind.Error,
          error: {
            errorType: data.error?.code ?? "turn-failed",
            message: data.error?.message ?? "The turn failed.",
          },
        },
      });
      return;
    }
    if (data.outcome === "cancelled") {
      const actor = this.turnAuthors.get(data.turnId);
      this.emit(
        withMeta(
          { type: ActionType.ChatTurnCancelled, turnId: clientTurnId, duration },
          actor === undefined ? undefined : { [ACTOR_META]: actor },
        ),
      );
      return;
    }
    this.emit({ type: ActionType.ChatTurnComplete, turnId: clientTurnId, duration });
  }
}

function now(): string {
  return new Date().toISOString();
}
