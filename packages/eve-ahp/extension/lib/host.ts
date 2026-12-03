import {
  negotiateProtocolVersion,
  SUPPORTED_PROTOCOL_VERSIONS,
  AhpErrorCodes,
  JsonRpcErrorCodes,
} from "@microsoft/agent-host-protocol";
import type {
  ActionEnvelope,
  ActionOrigin,
  ActiveTurn,
  AgentInfo,
  ChatInputRequest,
  ChatOrigin,
  ChatState,
  ChatSummary,
  Message,
  RootState,
  SessionAddedParams,
  SessionInputRequest,
  SessionRemovedParams,
  SessionState,
  SessionSummary,
  SessionSummaryChangedParams,
  Snapshot,
  StateAction,
  ToolCallState,
  Turn,
  TurnState,
  URI,
} from "@microsoft/agent-host-protocol";
import type { Answer } from "eve/events";
import {
  activeTurn,
  activity,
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
  session,
  tasks,
  turns,
} from "eve/events";
import type { Interaction, SessionView } from "eve/events";

import {
  channelAddress,
  chatUri,
  parseChatUri,
  parseSessionUri,
  ROOT_URI,
  sessionUri,
} from "./uri.ts";
import type { AhpEveEvent, AhpRuntime, AhpSessionOps } from "./runtime.ts";

export interface AhpHostOptions {
  readonly provider: string;
  readonly name: string;
  readonly description: string;
  readonly models?: readonly string[];
  readonly version?: string;
}

export interface AhpPeer {
  send(data: string): void;
  close?(code?: number, reason?: string): void;
}

export interface SessionListOptions {
  readonly limit?: number;
  readonly cursor?: string;
}

export interface SessionListPage {
  readonly items: SessionSummary[];
  readonly nextCursor?: string;
}

export class AhpRequestError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "AhpRequestError";
    this.code = code;
    if (data !== undefined) this.data = data;
  }
}

const IDLE = 1;
const ERROR = 2;
const IN_PROGRESS = 8;
const INPUT_NEEDED = 24;
const REPLAY_LIMIT = 2048;
const DEFAULT_PAGE = 50;
const MAX_PAGE = 200;

function now(): string {
  return new Date().toISOString();
}

function textOfParts(
  userParts: readonly { readonly kind: string; readonly text?: string }[] | undefined,
): string {
  if (userParts === undefined) return "";
  return userParts
    .flatMap((part) => (part.kind === "text" && typeof part.text === "string" ? [part.text] : []))
    .join("\n");
}

function message(text: string, kind: "user" | "agent" | "tool" = "user"): Message {
  return { text, origin: { kind } } as Message;
}

function jsonText(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  return typeof value === "string" ? value : JSON.stringify(value);
}

function valueText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return undefined;
  return JSON.stringify(value);
}

function statusOf(view: SessionView): number {
  const ended = session(view).status === "ended" && session(view).outcome === "failed";
  if (openInteractions(view).some((row) => row.request.kind !== "sign-in")) return INPUT_NEEDED;
  if (activeTurn(view) !== undefined) return IN_PROGRESS;
  if (ended) return ERROR;
  return IDLE;
}

function activityOf(view: SessionView): string | undefined {
  const current = activityName(view);
  return current;
}

function activityName(view: SessionView): string | undefined {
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

function actionOf(value: unknown): StateAction {
  return value as StateAction;
}

function chatInputRequest(interaction: Interaction): ChatInputRequest {
  const request = interaction.request;
  const options = request.options ?? [];
  const base = { id: interaction.interactionId, message: request.prompt };
  if (options.length === 0) {
    return {
      ...base,
      questions: [{ id: "answer", kind: "text", message: request.prompt, required: true }],
    } as ChatInputRequest;
  }
  return {
    ...base,
    questions: [
      {
        id: "answer",
        kind: "single-select",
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
  } as ChatInputRequest;
}

function inputNeededOf(
  interaction: Interaction,
  chat: URI,
  toolCall?: ToolCallState,
): SessionInputRequest {
  if (interaction.request.kind === "approval" && toolCall !== undefined) {
    return {
      id: interaction.interactionId,
      chat,
      kind: "toolConfirmation",
      turnId: interaction.turnId,
      toolCall: toolCall as never,
    } as SessionInputRequest;
  }
  return {
    id: interaction.interactionId,
    chat,
    kind: "chatInput",
    request: chatInputRequest(interaction),
  } as SessionInputRequest;
}

function toolCallOf(
  call: ReturnType<typeof calls>[number],
  confirmation?: { readonly prompt: string; readonly title?: string },
): ToolCallState {
  const base = {
    toolCallId: call.callId,
    toolName: call.name,
    displayName: call.label,
  };
  if (confirmation !== undefined) {
    return {
      ...base,
      status: "pending-confirmation",
      invocationMessage: confirmation.prompt,
      confirmationTitle: confirmation.title ?? "Confirm tool call",
      toolInput: jsonText(call.input),
    } as ToolCallState;
  }
  if (call.state === "requested") {
    return { ...base, status: "streaming", partialInput: jsonText(call.input) } as ToolCallState;
  }
  if (call.state === "running" || call.state === "approval" || call.state === "blocked") {
    return {
      ...base,
      status: "running",
      invocationMessage: call.label,
      toolInput: jsonText(call.input),
      confirmed: "not-needed",
    } as ToolCallState;
  }
  if (call.state === "failed") {
    return {
      ...base,
      status: "completed",
      invocationMessage: call.label,
      toolInput: jsonText(call.input),
      confirmed: "not-needed",
      success: false,
      pastTenseMessage: call.label,
      error: { message: call.error.message, code: call.error.code },
    } as ToolCallState;
  }
  return {
    ...base,
    status: "completed",
    invocationMessage: call.label,
    toolInput: jsonText(call.input),
    confirmed: "not-needed",
    success: true,
    pastTenseMessage: call.label,
    structuredContent: call.output === undefined ? undefined : { value: call.output as never },
  } as ToolCallState;
}

function turnStateOf(outcome: string | undefined): TurnState {
  if (outcome === "failed") return "error" as TurnState;
  if (outcome === "cancelled") return "cancelled" as TurnState;
  return "complete" as TurnState;
}

function responsePartOfContent(
  part: ReturnType<typeof parts>[number],
): ChatState["turns"][number]["responseParts"][number] | undefined {
  if (part.kind === "reasoning") {
    return {
      kind: "reasoning",
      id: part.partId,
      content: valueText(part.value) ?? "",
      ...(part.startedAt !== undefined && { startedAt: part.startedAt }),
    } as never;
  }
  if (part.kind === "text") {
    return { kind: "markdown", id: part.partId, content: valueText(part.value) ?? "" } as never;
  }
  return undefined;
}

function callStateForTurn(view: SessionView, turnId: string): ToolCallState[] {
  return calls(view, { turnId })
    .filter((call) => call.kind !== "control" && call.hidden !== true)
    .map((call) => {
      const pending = openInteractions(view, { kind: "approval" }).find(
        (row) => row.call?.callId === call.callId,
      );
      return toolCallOf(
        call,
        pending === undefined ? undefined : { prompt: pending.request.prompt },
      );
    });
}

export class AhpHost {
  readonly provider: string;
  readonly name: string;
  readonly description: string;
  readonly models: readonly string[];
  readonly version: string;
  readonly sessions = new Map<string, AhpSessionRecord>();
  readonly connections = new Set<AhpConnection>();
  readonly tokens = new Map<string, string>();

  private seq = 0;
  private readonly replay: ActionEnvelope[] = [];

  constructor(options: AhpHostOptions) {
    this.provider = options.provider;
    this.name = options.name;
    this.description = options.description;
    this.models =
      options.models === undefined || options.models.length === 0
        ? [options.provider]
        : options.models;
    this.version = options.version ?? "1.0.0";
  }

  get serverSeq(): number {
    return this.seq;
  }

  agents(): AgentInfo[] {
    return [
      {
        provider: this.provider,
        displayName: this.name,
        description: this.description,
        models: this.models.map((id) => ({ id, provider: this.provider, name: id })),
      },
    ];
  }

  connect(peer: AhpPeer, runtime: AhpRuntime): AhpConnection {
    const connection = new AhpConnection(this, peer, runtime);
    this.connections.add(connection);
    return connection;
  }

  disconnect(connection: AhpConnection): void {
    this.connections.delete(connection);
  }

  broadcastAction(channel: URI, action: StateAction, origin?: ActionOrigin): ActionEnvelope {
    this.seq += 1;
    const envelope: ActionEnvelope = { channel, action, serverSeq: this.seq, origin };
    this.replay.push(envelope);
    if (this.replay.length > REPLAY_LIMIT) this.replay.shift();
    for (const connection of this.connections) {
      if (connection.subscribed(channel)) connection.sendNotification("action", envelope);
    }
    return envelope;
  }

  broadcastNotification(method: string, params: object): void {
    const channel = (params as { channel?: URI }).channel;
    if (channel === undefined) return;
    for (const connection of this.connections) {
      if (connection.subscribed(channel)) connection.sendNotification(method, params);
    }
  }

  rootState(): RootState {
    return { agents: this.agents(), activeSessions: this.sessions.size };
  }

  rootSnapshot(): Snapshot {
    return { resource: ROOT_URI, state: this.rootState(), fromSeq: this.seq };
  }

  async snapshot(channel: URI): Promise<Snapshot | undefined> {
    if (channel === ROOT_URI) return this.rootSnapshot();
    const sessionId = parseSessionUri(channel);
    if (sessionId !== undefined) {
      const record = this.sessions.get(sessionId);
      if (record === undefined)
        throw new AhpRequestError(AhpErrorCodes.SessionNotFound, "Session not found");
      await Promise.all([...record.chats.values()].map((chat) => chat.tracker.ready));
      return record.snapshot(this.seq);
    }
    const chatId = parseChatUri(channel);
    if (chatId !== undefined) {
      const found = this.findChat(channel);
      if (found === undefined)
        throw new AhpRequestError(AhpErrorCodes.SessionNotFound, "Chat not found");
      await found.chat.tracker.ready;
      return found.chat.snapshot(found.session, this.seq);
    }
    throw new AhpRequestError(JsonRpcErrorCodes.InvalidParams, "Unknown channel");
  }

  findChat(channel: URI): { session: AhpSessionRecord; chat: AhpChatRecord } | undefined {
    for (const session of this.sessions.values()) {
      for (const chat of session.chats.values()) {
        if (chat.uri === channel) return { session, chat };
      }
    }
    return undefined;
  }

  listSessions(options: SessionListOptions = {}): SessionListPage {
    const all = [...this.sessions.values()]
      .map((record) => record.summary())
      .sort((a, b) =>
        a.modifiedAt === b.modifiedAt
          ? a.resource.localeCompare(b.resource)
          : b.modifiedAt.localeCompare(a.modifiedAt),
      );
    const limit = Math.min(Math.max(options.limit ?? DEFAULT_PAGE, 1), MAX_PAGE);
    let offset = 0;
    if (options.cursor !== undefined) {
      try {
        const decoded = JSON.parse(Buffer.from(options.cursor, "base64url").toString("utf8")) as {
          offset?: unknown;
        };
        if (
          typeof decoded.offset !== "number" ||
          !Number.isInteger(decoded.offset) ||
          decoded.offset < 0
        )
          throw new Error("bad");
        offset = decoded.offset;
      } catch {
        throw new AhpRequestError(JsonRpcErrorCodes.InvalidParams, "Invalid cursor");
      }
    }
    const items = all.slice(offset, offset + limit);
    const next =
      offset + items.length < all.length
        ? Buffer.from(JSON.stringify({ offset: offset + items.length })).toString("base64url")
        : undefined;
    return next === undefined ? { items } : { items, nextCursor: next };
  }

  replayFrom(lastSeen: number, subscriptions: readonly URI[]): ActionEnvelope[] {
    const subscribed = new Set(subscriptions);
    return this.replay.filter(
      (envelope) => envelope.serverSeq > lastSeen && subscribed.has(envelope.channel),
    );
  }

  canReplay(lastSeen: number): boolean {
    if (lastSeen >= this.seq) return true;
    const oldest = this.replay[0];
    return oldest !== undefined && lastSeen + 1 >= oldest.serverSeq;
  }

  async createSession(
    runtime: AhpRuntime,
    input: {
      readonly id: string;
      readonly provider?: string;
      readonly title?: string;
    },
  ): Promise<AhpSessionRecord> {
    if (input.provider !== undefined && input.provider !== this.provider) {
      throw new AhpRequestError(AhpErrorCodes.ProviderNotFound, "No agent for provider");
    }
    if (this.sessions.has(input.id)) {
      throw new AhpRequestError(AhpErrorCodes.SessionAlreadyExists, "Session already exists");
    }
    const id = input.id;
    const title = input.title ?? this.name;
    const createdAt = now();
    const ops = await runtime.create(
      channelAddress(id, id),
      { ahpSession: sessionUri(id), ahpChat: chatUri(id), title },
      title,
    );
    const sessionRecord = new AhpSessionRecord(this, {
      id,
      title,
      createdAt,
      defaultChat: chatUri(id),
    });
    const chat = new AhpChatRecord(sessionRecord, {
      id,
      title,
      uri: chatUri(id),
      ops,
      attach: (childId) => runtime.attach(childId),
    });
    sessionRecord.chats.set(id, chat);
    this.sessions.set(id, sessionRecord);
    sessionRecord.modifiedAt = createdAt;
    void chat.start();
    this.broadcastNotification("root/sessionAdded", {
      channel: ROOT_URI,
      summary: sessionRecord.summary(),
    } satisfies SessionAddedParams);
    return sessionRecord;
  }

  async createChat(
    runtime: AhpRuntime,
    input: {
      readonly session: AhpSessionRecord;
      readonly id: string;
      readonly title?: string;
      readonly initialText?: string;
      readonly parentCallId?: string;
    },
  ): Promise<AhpChatRecord> {
    if (input.session.chats.has(input.id)) {
      throw new AhpRequestError(JsonRpcErrorCodes.InvalidParams, "Chat already exists");
    }
    const title = input.title ?? "Chat";
    const ops = await runtime.create(
      channelAddress(input.session.id, input.id),
      {
        ahpSession: input.session.uri,
        ahpChat: chatUri(input.id),
        title,
        ...(input.parentCallId !== undefined && { parentCallId: input.parentCallId }),
      },
      title,
    );
    const chat = new AhpChatRecord(input.session, {
      id: input.id,
      title,
      uri: chatUri(input.id),
      ops,
      attach: (childId) => runtime.attach(childId),
      ...(input.parentCallId !== undefined && { parentCallId: input.parentCallId }),
    });
    input.session.chats.set(input.id, chat);
    input.session.modifiedAt = now();
    void chat.start();
    this.broadcastAction(
      input.session.uri,
      actionOf({
        type: "session/chatAdded",
        summary: chat.summary(),
      }),
      { clientId: "eve", clientSeq: this.seq },
    );
    if (input.initialText !== undefined && input.initialText.length > 0) {
      await chat.send(input.initialText, `ahp-chat:${input.id}`);
    }
    this.summaryChanged(input.session);
    return chat;
  }

  async childChat(
    session: AhpSessionRecord,
    childSessionId: string,
    name: string,
    attach: (sessionId: string) => AhpSessionOps,
    parentCallId?: string,
  ): Promise<AhpChatRecord> {
    const existing = session.chats.get(childSessionId);
    if (existing !== undefined) return existing;
    const ops = attach(childSessionId);
    const chat = new AhpChatRecord(session, {
      id: childSessionId,
      title: name,
      uri: chatUri(childSessionId),
      ops,
      attach,
      interactivity: "read-only" as ChatSummary["interactivity"],
      origin:
        parentCallId === undefined
          ? undefined
          : ({ kind: "tool", chat: session.defaultChat, toolCallId: parentCallId } as ChatOrigin),
    });
    session.chats.set(childSessionId, chat);
    session.modifiedAt = now();
    void chat.start();
    this.broadcastAction(
      session.uri,
      actionOf({
        type: "session/chatAdded",
        summary: chat.summary(),
      }),
      { clientId: "eve", clientSeq: this.seq },
    );
    this.summaryChanged(session);
    return chat;
  }

  ensureSession(input: { readonly id: string; readonly title?: string }): AhpSessionRecord {
    const existing = this.sessions.get(input.id);
    if (existing !== undefined) return existing;
    const createdAt = now();
    const record = new AhpSessionRecord(this, {
      id: input.id,
      title: input.title ?? "Session",
      createdAt,
      defaultChat: chatUri(input.id),
    });
    this.sessions.set(input.id, record);
    this.broadcastNotification("root/sessionAdded", {
      channel: ROOT_URI,
      summary: record.summary(),
    } satisfies SessionAddedParams);
    return record;
  }

  removeSession(record: AhpSessionRecord): void {
    this.sessions.delete(record.id);
    for (const chat of record.chats.values()) chat.stop();
    this.broadcastNotification("root/sessionRemoved", {
      channel: ROOT_URI,
      session: record.uri,
    } satisfies SessionRemovedParams);
  }

  summaryChanged(record: AhpSessionRecord): void {
    record.modifiedAt = now();
    const summary = record.summary();
    this.broadcastNotification("root/sessionSummaryChanged", {
      channel: ROOT_URI,
      session: record.uri,
      changes: {
        title: summary.title,
        status: summary.status,
        activity: summary.activity,
        modifiedAt: summary.modifiedAt,
        chats: summary.chats,
        defaultChat: summary.defaultChat,
      },
    } satisfies SessionSummaryChangedParams);
  }
}

export class AhpSessionRecord {
  readonly host: AhpHost;
  readonly id: string;
  readonly uri: URI;
  title: string;
  createdAt: string;
  modifiedAt: string;
  defaultChat: URI;
  readonly chats = new Map<string, AhpChatRecord>();

  constructor(
    host: AhpHost,
    input: {
      readonly id: string;
      readonly title: string;
      readonly createdAt: string;
      readonly defaultChat: URI;
    },
  ) {
    this.host = host;
    this.id = input.id;
    this.uri = sessionUri(input.id);
    this.title = input.title;
    this.createdAt = input.createdAt;
    this.modifiedAt = input.createdAt;
    this.defaultChat = input.defaultChat;
  }

  summary(): SessionSummary {
    const chatSummaries = [...this.chats.values()].map((chat) => chat.summary());
    const status = chatSummaries.reduce(
      (current, chat) => (chat.status & INPUT_NEEDED ? INPUT_NEEDED : current | chat.status),
      IDLE,
    );
    const active = chatSummaries.find((chat) => chat.activity !== undefined);
    return {
      resource: this.uri,
      provider: this.host.provider,
      title: this.title,
      status,
      ...(active?.activity !== undefined && { activity: active.activity }),
      createdAt: this.createdAt,
      modifiedAt: this.modifiedAt,
      chats: chatSummaries.map((chat) => ({
        resource: chat.resource,
        title: chat.title,
        status: chat.status,
        ...(chat.activity !== undefined && { activity: chat.activity }),
        ...(chat.interactivity !== undefined && { interactivity: chat.interactivity }),
        ...(chat.provider !== undefined && { provider: chat.provider }),
        ...(chat.origin !== undefined && { origin: chat.origin }),
      })),
      defaultChat: this.defaultChat,
    };
  }

  snapshot(seq: number): Snapshot {
    const chats = [...this.chats.values()];
    const inputNeeded = chats.flatMap((chat) => chat.inputNeeded());
    const state: SessionState = {
      provider: this.host.provider,
      title: this.title,
      status: this.summary().status,
      ...(this.summary().activity !== undefined && { activity: this.summary().activity }),
      lifecycle: "ready" as never,
      activeClients: [],
      chats: chats.map((chat) => chat.summary()),
      defaultChat: this.defaultChat,
      ...(inputNeeded.length > 0 && { inputNeeded }),
    };
    return { resource: this.uri, state, fromSeq: seq };
  }
}

export class AhpChatRecord {
  readonly session: AhpSessionRecord;
  readonly id: string;
  readonly uri: URI;
  readonly ops: AhpSessionOps;
  readonly attach: (sessionId: string) => AhpSessionOps;
  readonly interactivity?: ChatSummary["interactivity"];
  readonly origin?: ChatOrigin;
  title: string;
  readonly parentCallId?: string;

  readonly tracker: ChatTracker;

  constructor(
    session: AhpSessionRecord,
    input: {
      readonly id: string;
      readonly title: string;
      readonly uri: URI;
      readonly ops: AhpSessionOps;
      readonly attach: (sessionId: string) => AhpSessionOps;
      readonly interactivity?: ChatSummary["interactivity"];
      readonly origin?: ChatOrigin;
      readonly parentCallId?: string;
    },
  ) {
    this.session = session;
    this.id = input.id;
    this.uri = input.uri;
    this.ops = input.ops;
    this.attach = input.attach;
    this.title = input.title;
    this.interactivity = input.interactivity;
    this.origin = input.origin;
    this.parentCallId = input.parentCallId;
    this.tracker = new ChatTracker(this);
  }

  get host(): AhpHost {
    return this.session.host;
  }

  start(): Promise<void> {
    return this.tracker.start();
  }

  stop(): void {
    this.tracker.stop();
  }

  async send(text: string, idempotencyKey: string): Promise<void> {
    this.tracker.sentMessages.push({ id: idempotencyKey, text });
    await this.ops.send(text, { idempotencyKey });
  }

  status(): number {
    return this.tracker.status();
  }

  summary(): ChatSummary {
    const status = this.status();
    const activity = this.tracker.activity();
    return {
      resource: this.uri,
      title: this.title,
      status,
      ...(activity !== undefined && { activity }),
      modifiedAt: this.tracker.modifiedAt,
      ...(this.interactivity !== undefined && { interactivity: this.interactivity }),
      ...(this.origin !== undefined && { origin: this.origin }),
    };
  }

  inputNeeded(): SessionInputRequest[] {
    return this.tracker.inputNeeded();
  }

  snapshot(session: AhpSessionRecord, seq: number): Snapshot {
    const state = this.tracker.snapshot(session, seq);
    return { resource: this.uri, state, fromSeq: seq };
  }
}

export class ChatTracker {
  readonly chat: AhpChatRecord;
  view: SessionView = emptySessionView();
  readonly pending: AhpEveEvent[] = [];
  ready: Promise<void>;
  modifiedAt = now();

  readonly clientTurnIds: string[] = [];
  readonly sentMessages: { id: string; text: string }[] = [];
  readonly turnIds = new Map<string, string>();
  readonly startedTurns = new Set<string>();
  readonly parts = new Set<string>();
  readonly calls = new Set<string>();
  readonly readyCalls = new Set<string>();
  readonly confirmations = new Set<string>();
  readonly inputCompletions = new Set<string>();
  readonly signIns = new Map<string, string>();
  readonly tasks = new Map<string, string>();
  readonly children = new Set<string>();
  readonly queued = new Map<string, string>();
  readonly activeTurnIds = new Set<string>();
  readonly finishedTurns = new Set<string>();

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

  status(): number {
    return statusOf(this.view);
  }

  activity(): string | undefined {
    return activityOf(this.view);
  }

  inputNeeded(): SessionInputRequest[] {
    return openInteractions(this.view)
      .filter((interaction) => interaction.request.kind !== "sign-in")
      .map((interaction) => {
        const confirmation = this.confirmationToolCall(interaction);
        return inputNeededOf(interaction, this.chat.uri, confirmation);
      });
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
      this.resolveReady();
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
      const summary = this.sessionRecord.summary();
      this.host.summaryChanged(this.sessionRecord);
      if (this.sessionRecord.chats.size === 1 && summary.status === IDLE) {
        this.emitSession(
          actionOf({
            type: "session/creationFailed",
            error: {
              errorType: "session-failed",
              message: error instanceof Error ? error.message : String(error),
            },
          }),
        );
      }
    }
  }

  stop(): void {
    this.controller.abort();
  }

  emit(action: StateAction, origin?: ActionOrigin): ActionEnvelope {
    return this.host.broadcastAction(this.chat.uri, action, origin);
  }

  emitSession(action: StateAction): ActionEnvelope {
    return this.host.broadcastAction(this.sessionRecord.uri, action);
  }

  apply(event: AhpEveEvent, live: boolean): void {
    this.pending.push(event);
    this.modifiedAt = event.meta.at;
    if (event.meta.endOfLine === false) return;
    const batch = this.pending.splice(0, this.pending.length);
    this.view = foldEvents(this.view, batch);
    if (live) {
      for (const item of batch) this.translate(item);
    }
    this.host.summaryChanged(this.sessionRecord);
  }

  private translate(event: AhpEveEvent): void {
    switch (event.type) {
      case "turn.started":
        this.onTurnStarted(event.data as { turnId: string; startedAt?: string });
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
        this.onDeliveryAdmitted(event.data as { deliveryId: string });
        break;
      case "content.delta":
        this.onContentDelta(event.data as { partId: string; delta: string; kind?: string });
        break;
      case "content.completed":
        this.onContentCompleted(
          event.data as {
            partId: string;
            runId?: string;
            kind: string;
            value?: unknown;
            phase?: string;
          },
        );
        break;
      case "call.requested":
        this.onCallRequested(
          event.data as {
            callId: string;
            owner: { turnId?: string };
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
        this.onInteractionOpened(event.data as never);
        break;
      case "interaction.settled":
        this.onInteractionSettled(event.data as never);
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
          event.data as {
            sessionId: string;
            owner: { callId?: string; taskId?: string };
            name: string;
          },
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
      case "session.ended":
        this.host.summaryChanged(this.sessionRecord);
        break;
      default:
        break;
    }
  }

  private clientTurnId(turnId: string): string {
    const mapped = this.turnIds.get(turnId);
    if (mapped !== undefined) return mapped;
    const client = this.clientTurnIds.shift();
    const resolved = client ?? turnId;
    this.turnIds.set(turnId, resolved);
    return resolved;
  }

  private onTurnStarted(data: { turnId: string; startedAt?: string }): void {
    this.activeTurnIds.add(data.turnId);
    this.clientTurnId(data.turnId);
  }

  private ensureTurnStarted(turnId: string, text?: string): void {
    if (this.startedTurns.has(turnId)) return;
    const mapped = this.clientTurnId(turnId);
    const pendingText = text ?? this.sentMessages[0]?.text ?? "";
    this.startedTurns.add(turnId);
    this.emit(
      actionOf({
        type: "chat/turnStarted",
        turnId: mapped,
        startedAt: this.viewStartedAt(turnId),
        message: message(pendingText),
      }),
    );
    this.startedTurns.add(turnId);
  }

  private viewStartedAt(turnId: string): string {
    const found = turns(this.view).find((turn) => turn.turnId === turnId);
    return found?.startedAt ?? now();
  }

  private onDeliveryConsumed(data: {
    turnId: string;
    deliveryId: string;
    parts: readonly { kind: string; text?: string }[];
  }): void {
    const queuedId = this.queued.get(data.deliveryId);
    if (queuedId !== undefined) {
      this.queued.delete(data.deliveryId);
      this.emit(actionOf({ type: "chat/pendingMessageRemoved", id: queuedId }));
    }
    this.ensureTurnStarted(data.turnId, textOfParts(data.parts));
  }

  private onDeliveryAdmitted(data: { deliveryId: string }): void {
    if (this.activeTurnIds.size === 0) return;
    const pending = this.sentMessages.shift();
    const id = `pending-${data.deliveryId}`;
    this.queued.set(data.deliveryId, id);
    this.emit(
      actionOf({
        type: "chat/pendingMessageSet",
        pending: { id, kind: "queued", message: message(pending?.text ?? "") },
      }),
    );
  }

  private onContentDelta(data: { partId: string; delta: string; kind?: string }): void {
    const turnId = this.currentTurnId();
    this.ensureTurnStarted(turnId);
    const kind = data.kind ?? "text";
    if (!this.parts.has(data.partId)) {
      this.parts.add(data.partId);
      if (kind === "reasoning") {
        this.emit(
          actionOf({
            type: "chat/responsePart",
            turnId: this.clientTurnId(turnId),
            part: { kind: "reasoning", id: data.partId, content: "" },
          }),
        );
      } else if (kind === "text" || kind === "narration" || kind === "reply") {
        this.emit(
          actionOf({
            type: "chat/responsePart",
            turnId: this.clientTurnId(turnId),
            part: { kind: "markdown", id: data.partId, content: "" },
          }),
        );
      }
    }
    if (kind === "reasoning") {
      this.emit(
        actionOf({
          type: "chat/reasoning",
          turnId: this.clientTurnId(turnId),
          partId: data.partId,
          content: data.delta,
        }),
      );
    } else {
      this.emit(
        actionOf({
          type: "chat/delta",
          turnId: this.clientTurnId(turnId),
          partId: data.partId,
          content: data.delta,
        }),
      );
    }
  }

  private onContentCompleted(data: {
    partId: string;
    kind: string;
    value?: unknown;
    phase?: string;
  }): void {
    const turnId = this.currentTurnId();
    this.ensureTurnStarted(turnId);
    if (data.kind === "reasoning" && !this.parts.has(data.partId)) {
      this.parts.add(data.partId);
      this.emit(
        actionOf({
          type: "chat/responsePart",
          turnId: this.clientTurnId(turnId),
          part: { kind: "reasoning", id: data.partId, content: valueText(data.value) ?? "" },
        }),
      );
      return;
    }
    if (data.kind === "text" && !this.parts.has(data.partId)) {
      this.parts.add(data.partId);
      this.emit(
        actionOf({
          type: "chat/responsePart",
          turnId: this.clientTurnId(turnId),
          part: { kind: "markdown", id: data.partId, content: valueText(data.value) ?? "" },
        }),
      );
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
    const turnId = this.currentTurnId();
    this.ensureTurnStarted(turnId);
    if (this.calls.has(data.callId)) return;
    this.calls.add(data.callId);
    this.emit(
      actionOf({
        type: "chat/toolCallStart",
        turnId: this.clientTurnId(turnId),
        toolCallId: data.callId,
        toolName: data.capability.name,
        displayName: data.capability.label ?? data.capability.name,
        ...(jsonText(data.input) !== undefined && { intention: jsonText(data.input) }),
      }),
    );
    this.host.summaryChanged(this.sessionRecord);
  }

  private onCallStarted(data: { callId: string }): void {
    if (this.readyCalls.has(data.callId)) return;
    const pending = this.pendingConfirmationForCall(data.callId);
    if (pending !== undefined) return;
    this.readyCalls.add(data.callId);
    const call = calls(this.view).find((item) => item.callId === data.callId);
    if (call === undefined) return;
    const turnId = this.currentTurnId();
    this.emit(
      actionOf({
        type: "chat/toolCallReady",
        turnId: this.clientTurnId(turnId),
        toolCallId: data.callId,
        invocationMessage: call.label,
        ...(jsonText(call.input) !== undefined && { toolInput: jsonText(call.input) }),
        confirmed: "not-needed",
      }),
    );
  }

  private onCallSettled(data: {
    callId: string;
    outcome: string;
    output?: unknown;
    error?: { code?: string; message?: string };
  }): void {
    const turnId = this.currentTurnId();
    const call = calls(this.view).find((item) => item.callId === data.callId);
    const label = call?.label ?? data.callId;
    if (
      data.outcome === "rejected" ||
      data.outcome === "interrupted" ||
      data.outcome === "abandoned"
    ) {
      this.emit(
        actionOf({
          type: "chat/toolCallConfirmed",
          turnId: this.clientTurnId(turnId),
          toolCallId: data.callId,
          approved: false,
          reason: "denied",
        }),
      );
      return;
    }
    this.emit(
      actionOf({
        type: "chat/toolCallComplete",
        turnId: this.clientTurnId(turnId),
        toolCallId: data.callId,
        result: {
          success: data.outcome === "completed",
          pastTenseMessage: label,
          ...(data.output !== undefined && { structuredContent: { value: data.output } }),
          ...(data.error !== undefined && {
            error: { message: data.error.message ?? "Tool call failed", code: data.error.code },
          }),
        },
      }),
    );
  }

  private pendingConfirmationForCall(callId: string): Interaction | undefined {
    return openInteractions(this.view, { kind: "approval" }).find(
      (interaction) => interaction.call?.callId === callId,
    );
  }

  private confirmationToolCall(interaction: Interaction): ToolCallState | undefined {
    if (interaction.request.kind !== "approval") return undefined;
    const callId = interaction.call?.callId;
    if (callId === undefined) return undefined;
    const call = calls(this.view).find((item) => item.callId === callId);
    if (call === undefined) return undefined;
    return toolCallOf(call, {
      prompt: interaction.request.prompt,
      title: interaction.request.title,
    });
  }

  private onInteractionOpened(data: {
    interactionId: string;
    subject: { callId?: string; turnId?: string };
    request: {
      kind: string;
      prompt: string;
      title?: string;
      options?: readonly { id: string; label: string; description?: string }[];
      allowFreeform?: boolean;
      signIn?: { name: string; displayName?: string; url?: string; grant?: string };
    };
  }): void {
    const interaction = openInteractions(this.view).find(
      (row) => row.interactionId === data.interactionId,
    );
    if (interaction === undefined) return;
    const turnId = this.clientTurnId(interaction.turnId);
    if (data.request.kind === "approval") {
      const callId = interaction.call?.callId;
      if (callId !== undefined && !this.readyCalls.has(callId)) {
        this.readyCalls.add(callId);
        this.emit(
          actionOf({
            type: "chat/toolCallReady",
            turnId,
            toolCallId: callId,
            invocationMessage: data.request.prompt,
            confirmationTitle: data.request.title ?? "Confirm tool call",
            ...(interaction.call?.input !== undefined && {
              toolInput: jsonText(interaction.call.input),
            }),
          }),
        );
      }
      const toolCall = this.confirmationToolCall(interaction);
      this.emitSession(
        actionOf({
          type: "session/inputNeededSet",
          request: inputNeededOf(interaction, this.chat.uri, toolCall),
        }),
      );
      return;
    }
    if (data.request.kind === "sign-in") {
      const resource =
        data.request.signIn?.grant ??
        data.request.signIn?.url ??
        `https://eve.local/auth/${data.interactionId}`;
      this.signIns.set(data.interactionId, resource);
      this.host.broadcastNotification("auth/required", {
        channel: this.sessionRecord.uri,
        resource: {
          resource,
          ...(data.request.signIn?.displayName !== undefined && {
            resource_name: data.request.signIn.displayName,
          }),
          ...(data.request.signIn?.name !== undefined && {
            resource_name: data.request.signIn.name,
          }),
        },
        reason: "required",
      });
      return;
    }
    const request = chatInputRequest(interaction);
    this.emit(actionOf({ type: "chat/inputRequested", request }));
    this.emitSession(
      actionOf({
        type: "session/inputNeededSet",
        request: { id: interaction.interactionId, chat: this.chat.uri, kind: "chatInput", request },
      }),
    );
  }

  private onInteractionSettled(data: { interactionId: string; outcome: string }): void {
    this.emitSession(actionOf({ type: "session/inputNeededRemoved", id: data.interactionId }));
    const interaction = interactions(this.view).find(
      (row) => row.interactionId === data.interactionId,
    );
    if (interaction === undefined) return;
    const kind = interaction.request.kind;
    if (this.signIns.delete(data.interactionId)) return;
    if (kind === "approval") {
      if (this.confirmations.delete(data.interactionId)) return;
      const callId = interaction?.call?.callId;
      if (callId === undefined) return;
      this.emit(
        actionOf({
          type: "chat/toolCallConfirmed",
          turnId: this.clientTurnId(interaction.turnId),
          toolCallId: callId,
          approved: data.outcome === "accepted",
          ...(data.outcome !== "accepted" && { reason: "denied" }),
        }),
      );
      return;
    }
    if (this.inputCompletions.delete(data.interactionId)) return;
    this.emit(
      actionOf({
        type: "chat/inputCompleted",
        requestId: data.interactionId,
        response:
          data.outcome === "accepted"
            ? "accept"
            : data.outcome === "declined"
              ? "decline"
              : "cancel",
      }),
    );
  }

  private onTaskStarted(data: {
    taskId: string;
    startedBy: { callId: string };
    kind: string;
    name: string;
  }): void {
    if (data.kind !== "tool") return;
    this.tasks.set(data.taskId, data.name);
    this.emit(
      actionOf({
        type: "chat/backgroundWorkSet",
        work: {
          id: data.taskId,
          kind: "shell",
          label: data.name,
          startedAt: now(),
          command: data.name,
        },
      }),
    );
  }

  private onTaskEnded(data: { taskId: string }): void {
    if (!this.tasks.delete(data.taskId)) return;
    this.emit(actionOf({ type: "chat/backgroundWorkRemoved", id: data.taskId }));
  }

  private async onChildOpened(data: {
    sessionId: string;
    owner: { callId?: string; taskId?: string };
    name: string;
  }): Promise<void> {
    if (this.children.has(data.sessionId)) return;
    this.children.add(data.sessionId);
    const child = await this.host.childChat(
      this.sessionRecord,
      data.sessionId,
      data.name,
      this.chat.attach,
      data.owner.callId,
    );
    const startedAt = now();
    this.emit(
      actionOf({
        type: "chat/backgroundWorkSet",
        work: {
          id: data.sessionId,
          kind: "subagent",
          label: data.name,
          startedAt,
          chat: child.uri,
        },
      }),
    );
  }

  private onTurnSettled(data: {
    turnId: string;
    outcome: string;
    error?: { code?: string; message?: string };
  }): void {
    this.ensureTurnStarted(data.turnId);
    const mapped = this.clientTurnId(data.turnId);
    if (this.finishedTurns.has(data.turnId)) return;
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
      this.emit(
        actionOf({
          type: "chat/error",
          turnId: mapped,
          duration,
          part: {
            kind: "error",
            error: {
              errorType: data.error?.code ?? "turn-failed",
              message: data.error?.message ?? "The turn failed.",
            },
          },
        }),
      );
      return;
    }
    if (data.outcome === "cancelled") {
      this.emit(actionOf({ type: "chat/turnCancelled", turnId: mapped, duration }));
      return;
    }
    this.emit(actionOf({ type: "chat/turnComplete", turnId: mapped, duration }));
  }

  snapshot(_session: AhpSessionRecord, _seq: number): ChatState {
    const chatTurns = this.buildTurns();
    const active = this.buildActiveTurn();
    const queuedMessages = queue(this.view).map((delivery) => ({
      id: `pending-${delivery.deliveryId}`,
      kind: "queued" as const,
      message: message(textOfParts(delivery.parts)),
    }));
    const backgroundWork = [
      ...tasks(this.view, { status: "working" }).map((task) => ({
        id: task.taskId,
        kind: "shell" as const,
        label: task.name,
        startedAt: task.startedAt ?? now(),
        command: task.name,
      })),
      ...tasks(this.view, { status: "idle" }).map((task) => ({
        id: task.taskId,
        kind: "shell" as const,
        label: task.name,
        startedAt: task.startedAt ?? now(),
        command: task.name,
      })),
      ...children(this.view).map((child) => ({
        id: child.sessionId,
        kind: "subagent" as const,
        label: child.name,
        startedAt: now(),
        chat: chatUri(child.sessionId),
      })),
    ];
    const state = {
      resource: this.chat.uri,
      title: this.chat.title,
      status: statusOf(this.view),
      ...(activityOf(this.view) !== undefined && { activity: activityOf(this.view) }),
      modifiedAt: this.modifiedAt,
      ...(this.chat.interactivity !== undefined && { interactivity: this.chat.interactivity }),
      ...(this.chat.origin !== undefined && { origin: this.chat.origin }),
      turns: chatTurns,
      ...(active !== undefined && { activeTurn: active }),
      ...(queuedMessages.length > 0 && { queuedMessages }),
      ...(backgroundWork.length > 0 && { backgroundWork }),
    } as ChatState;
    return state;
  }

  private buildTurns(): Turn[] {
    return turns(this.view)
      .filter((turn) => turn.status === "settled")
      .map((turn) => {
        const delivery = deliveries(this.view, { turnId: turn.turnId })[0];
        const responseParts = [
          ...parts(this.view, { turnId: turn.turnId })
            .map(responsePartOfContent)
            .filter((part) => part !== undefined),
          ...callStateForTurn(this.view, turn.turnId).map((toolCall) => ({
            kind: "toolCall" as const,
            toolCall,
          })),
        ] as never;
        return {
          id: this.clientTurnId(turn.turnId),
          ...(turn.startedAt !== undefined && { startedAt: turn.startedAt }),
          ...(turn.startedAt !== undefined &&
            turn.endedAt !== undefined && {
              duration: Math.max(
                0,
                new Date(turn.endedAt).getTime() - new Date(turn.startedAt).getTime(),
              ),
            }),
          message: message(textOfParts(delivery?.parts)),
          responseParts,
          usage: undefined,
          state: turnStateOf(turn.outcome),
        };
      });
  }

  private buildActiveTurn(): ActiveTurn | undefined {
    const active = activeTurn(this.view);
    if (active === undefined) return undefined;
    const delivery = deliveries(this.view, { turnId: active.turnId })[0];
    const committed = parts(this.view, { turnId: active.turnId })
      .map(responsePartOfContent)
      .filter((part) => part !== undefined);
    const committedIds = new Set(
      committed
        .filter((part) => part !== undefined)
        .map((part) => (part.kind === "markdown" || part.kind === "reasoning" ? part.id : "")),
    );
    const previewParts = contentPreviews(this.view)
      .filter((preview) => !committedIds.has(preview.partId))
      .map((preview) =>
        preview.kind === "reasoning"
          ? { kind: "reasoning" as const, id: preview.partId, content: preview.text }
          : { kind: "markdown" as const, id: preview.partId, content: preview.text },
      );
    const inputs = openInteractions(this.view)
      .filter(
        (interaction) =>
          interaction.request.kind !== "approval" && interaction.request.kind !== "sign-in",
      )
      .map((interaction) => ({
        kind: "inputRequest" as const,
        request: chatInputRequest(interaction),
      }));
    return {
      id: this.clientTurnId(active.turnId),
      startedAt: active.startedAt ?? now(),
      message: message(textOfParts(delivery?.parts)),
      responseParts: [
        ...committed,
        ...previewParts,
        ...callStateForTurn(this.view, active.turnId).map((toolCall) => ({
          kind: "toolCall" as const,
          toolCall,
        })),
        ...inputs,
      ] as never,
      usage: undefined,
    } as never;
  }

  async send(text: string, idempotencyKey: string): Promise<void> {
    await this.chat.send(text, idempotencyKey);
  }

  async respond(answers: readonly Answer[]): Promise<void> {
    await this.chat.ops.respond(answers);
  }
}

export class AhpConnection {
  readonly host: AhpHost;
  readonly peer: AhpPeer;
  readonly runtime: AhpRuntime;
  clientId: string | undefined;
  initialized = false;
  closed = false;
  readonly subscriptions = new Set<URI>();

  constructor(host: AhpHost, peer: AhpPeer, runtime: AhpRuntime) {
    this.host = host;
    this.peer = peer;
    this.runtime = runtime;
  }

  subscribed(channel: URI): boolean {
    return this.subscriptions.has(channel);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.host.disconnect(this);
    this.peer.close?.();
  }

  receive(text: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      this.sendRaw({
        jsonrpc: "2.0",
        id: null,
        error: { code: JsonRpcErrorCodes.ParseError, message: "Invalid JSON" },
      });
      return;
    }
    if (Array.isArray(parsed)) {
      for (const message of parsed) void this.handle(message);
      return;
    }
    void this.handle(parsed);
  }

  private async handle(raw: unknown): Promise<void> {
    if (typeof raw !== "object" || raw === null) {
      this.sendRaw({
        jsonrpc: "2.0",
        id: null,
        error: { code: JsonRpcErrorCodes.InvalidRequest, message: "Invalid request" },
      });
      return;
    }
    const message = raw as { id?: unknown; method?: unknown; params?: unknown };
    if (typeof message.method !== "string") {
      this.sendRaw({
        jsonrpc: "2.0",
        id: null,
        error: { code: JsonRpcErrorCodes.InvalidRequest, message: "Invalid request" },
      });
      return;
    }
    const isRequest = typeof message.id === "number";
    const params = (message.params ?? {}) as Record<string, unknown>;
    if (!isRequest) {
      try {
        await this.handleNotification(message.method, params);
      } catch {
        return;
      }
      return;
    }
    try {
      const result = await this.handleRequest(message.method, params);
      this.sendRaw({ jsonrpc: "2.0", id: message.id, result });
    } catch (error) {
      const requestError =
        error instanceof AhpRequestError
          ? error
          : new AhpRequestError(
              JsonRpcErrorCodes.InternalError,
              error instanceof Error ? error.message : String(error),
            );
      this.sendRaw({
        jsonrpc: "2.0",
        id: message.id,
        error: {
          code: requestError.code,
          message: requestError.message,
          ...(requestError.data !== undefined && { data: requestError.data }),
        },
      });
    }
  }

  private async handleRequest(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case "initialize":
        return this.initialize(params);
      case "reconnect":
        return this.reconnect(params);
      case "ping":
        return {};
      case "subscribe":
        return this.subscribe(params);
      case "listSessions":
        return this.host.listSessions({
          ...(typeof params.limit === "number" && { limit: params.limit }),
          ...(typeof params.cursor === "string" && { cursor: params.cursor }),
        });
      case "createSession":
        return this.createSession(params);
      case "createChat":
        return this.createChat(params);
      case "disposeSession":
        return this.disposeSession(params);
      case "disposeChat":
        return this.disposeChat(params);
      case "authenticate":
        return this.authenticate(params);
      case "fetchTurns":
      case "sessionConfigCompletions":
      case "resolveSessionConfig":
      case "completions":
        return method === "completions"
          ? { items: [] }
          : method === "resolveSessionConfig"
            ? { schema: { type: "object" }, values: {} }
            : method === "sessionConfigCompletions"
              ? { items: [] }
              : {};
      default:
        throw new AhpRequestError(JsonRpcErrorCodes.MethodNotFound, `Unknown method: ${method}`);
    }
  }

  private async handleNotification(method: string, params: Record<string, unknown>): Promise<void> {
    switch (method) {
      case "unsubscribe":
        if (typeof params.channel === "string") this.subscriptions.delete(params.channel);
        return;
      case "dispatchAction":
        await this.dispatch(params);
        return;
      default:
        return;
    }
  }

  private async initialize(params: Record<string, unknown>): Promise<unknown> {
    if (params.channel !== ROOT_URI) {
      throw new AhpRequestError(JsonRpcErrorCodes.InvalidParams, "initialize targets ahp-root://");
    }
    if (
      !Array.isArray(params.protocolVersions) ||
      params.protocolVersions.some((version) => typeof version !== "string")
    ) {
      throw new AhpRequestError(
        JsonRpcErrorCodes.InvalidParams,
        "protocolVersions must be strings",
      );
    }
    let protocolVersion: string | undefined;
    try {
      protocolVersion = negotiateProtocolVersion(params.protocolVersions as string[]);
    } catch {
      protocolVersion = undefined;
    }
    if (protocolVersion === undefined) {
      throw new AhpRequestError(
        AhpErrorCodes.UnsupportedProtocolVersion,
        "Unsupported protocol version",
        {
          supportedVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
        },
      );
    }
    this.clientId = typeof params.clientId === "string" ? params.clientId : undefined;
    this.initialized = true;
    const requested = Array.isArray(params.initialSubscriptions)
      ? (params.initialSubscriptions as unknown[]).filter(
          (uri): uri is URI => typeof uri === "string",
        )
      : [];
    const snapshots: Snapshot[] = [];
    for (const uri of requested) {
      const snapshot = await this.trySnapshot(uri);
      if (snapshot !== undefined) {
        this.subscriptions.add(uri);
        snapshots.push(snapshot);
      }
    }
    return {
      protocolVersion,
      serverSeq: this.host.serverSeq,
      serverInfo: { name: "eve-ahp", version: this.host.version, title: "eve" },
      snapshots,
    };
  }

  private async reconnect(params: Record<string, unknown>): Promise<unknown> {
    if (params.channel !== ROOT_URI) {
      throw new AhpRequestError(JsonRpcErrorCodes.InvalidParams, "reconnect targets ahp-root://");
    }
    this.clientId = typeof params.clientId === "string" ? params.clientId : this.clientId;
    const requested = Array.isArray(params.subscriptions)
      ? (params.subscriptions as unknown[]).filter((uri): uri is URI => typeof uri === "string")
      : [];
    this.subscriptions.clear();
    for (const uri of requested) this.subscriptions.add(uri);
    const lastSeen = typeof params.lastSeenServerSeq === "number" ? params.lastSeenServerSeq : 0;
    if (this.host.canReplay(lastSeen)) {
      const missing: URI[] = [];
      for (const uri of requested) {
        if (uri === ROOT_URI) continue;
        const snapshot = await this.trySnapshot(uri);
        if (snapshot === undefined) missing.push(uri);
      }
      return {
        type: "replay",
        actions: this.host.replayFrom(lastSeen, requested),
        missing,
      };
    }
    const snapshots: Snapshot[] = [];
    const missing: URI[] = [];
    for (const uri of requested) {
      const snapshot = await this.trySnapshot(uri);
      if (snapshot === undefined) missing.push(uri);
      else snapshots.push(snapshot);
    }
    return { type: "snapshot", snapshots, ...(missing.length > 0 && { missing }) };
  }

  private async subscribe(params: Record<string, unknown>): Promise<unknown> {
    if (typeof params.channel !== "string") {
      throw new AhpRequestError(JsonRpcErrorCodes.InvalidParams, "subscribe requires a channel");
    }
    const channel = params.channel;
    const snapshot = await this.host.snapshot(channel);
    this.subscriptions.add(channel);
    return { snapshot };
  }

  private async createSession(params: Record<string, unknown>): Promise<unknown> {
    if (typeof params.channel !== "string") {
      throw new AhpRequestError(
        JsonRpcErrorCodes.InvalidParams,
        "createSession requires a session URI",
      );
    }
    const id = parseSessionUri(params.channel);
    if (id === undefined)
      throw new AhpRequestError(JsonRpcErrorCodes.InvalidParams, "Invalid session URI");
    await this.host.createSession(this.runtime, {
      id,
      ...(typeof params.provider === "string" && { provider: params.provider }),
    });
    return null;
  }

  private async createChat(params: Record<string, unknown>): Promise<unknown> {
    if (typeof params.channel !== "string" || typeof params.chat !== "string") {
      throw new AhpRequestError(
        JsonRpcErrorCodes.InvalidParams,
        "createChat requires a session and a chat URI",
      );
    }
    const sessionId = parseSessionUri(params.channel);
    const chatId = parseChatUri(params.chat);
    if (sessionId === undefined || chatId === undefined) {
      throw new AhpRequestError(JsonRpcErrorCodes.InvalidParams, "Invalid session or chat URI");
    }
    const session = this.host.sessions.get(sessionId);
    if (session === undefined)
      throw new AhpRequestError(AhpErrorCodes.SessionNotFound, "Session not found");
    const initial = params.initialMessage as Message | undefined;
    await this.host.createChat(this.runtime, {
      session,
      id: chatId,
      ...(typeof params.title === "string" && { title: params.title }),
      ...(initial !== undefined &&
        typeof initial.text === "string" && { initialText: initial.text }),
    });
    return null;
  }

  private async disposeSession(params: Record<string, unknown>): Promise<unknown> {
    if (typeof params.channel !== "string") {
      throw new AhpRequestError(
        JsonRpcErrorCodes.InvalidParams,
        "disposeSession requires a session URI",
      );
    }
    const id = parseSessionUri(params.channel);
    const session = id === undefined ? undefined : this.host.sessions.get(id);
    if (session === undefined)
      throw new AhpRequestError(AhpErrorCodes.SessionNotFound, "Session not found");
    for (const chat of session.chats.values()) {
      try {
        await chat.ops.end();
      } catch {
        continue;
      }
    }
    this.host.removeSession(session);
    return null;
  }

  private async disposeChat(params: Record<string, unknown>): Promise<unknown> {
    if (typeof params.channel !== "string") {
      throw new AhpRequestError(JsonRpcErrorCodes.InvalidParams, "disposeChat requires a chat URI");
    }
    const found = this.host.findChat(params.channel);
    if (found === undefined)
      throw new AhpRequestError(JsonRpcErrorCodes.InvalidParams, "Chat not found");
    try {
      await found.chat.ops.end();
    } catch {
      void 0;
    }
    found.chat.stop();
    found.session.chats.delete(found.chat.id);
    this.host.broadcastAction(
      found.session.uri,
      actionOf({ type: "session/chatRemoved", chat: found.chat.uri }),
      {
        clientId: "eve",
        clientSeq: this.host.serverSeq,
      },
    );
    this.host.summaryChanged(found.session);
    return null;
  }

  private async authenticate(params: Record<string, unknown>): Promise<unknown> {
    if (typeof params.resource !== "string" || typeof params.token !== "string") {
      throw new AhpRequestError(
        JsonRpcErrorCodes.InvalidParams,
        "authenticate requires a resource and token",
      );
    }
    this.host.tokens.set(params.resource, params.token);
    for (const session of this.host.sessions.values()) {
      for (const chat of session.chats.values()) {
        for (const [interactionId, resource] of chat.tracker.signIns) {
          if (resource !== params.resource) continue;
          const interaction = interactions(chat.tracker.view).find(
            (row) => row.interactionId === interactionId,
          );
          const optionId = interaction?.request.options?.[0]?.id;
          await chat.ops.respond([
            {
              interactionId,
              ...(optionId !== undefined && { optionId }),
              ...(optionId === undefined && { text: "authenticated" }),
            },
          ]);
          return {};
        }
      }
    }
    return {};
  }

  private async trySnapshot(uri: URI): Promise<Snapshot | undefined> {
    try {
      return await this.host.snapshot(uri);
    } catch {
      return undefined;
    }
  }

  private async dispatch(params: Record<string, unknown>): Promise<void> {
    if (
      typeof params.channel !== "string" ||
      typeof params.action !== "object" ||
      params.action === null
    )
      return;
    const channel = params.channel;
    const action = params.action as StateAction;
    const clientSeq = typeof params.clientSeq === "number" ? params.clientSeq : 0;
    const origin: ActionOrigin = { clientId: this.clientId ?? "unknown", clientSeq };
    const chat = this.host.findChat(channel);
    if (chat !== undefined) {
      await this.dispatchChat(chat.session, chat.chat, action, origin);
      return;
    }
    const sessionId = parseSessionUri(channel);
    if (sessionId !== undefined) {
      await this.dispatchSession(this.host.sessions.get(sessionId), action, origin);
      return;
    }
    await this.dispatchRoot(action, origin);
  }

  private echo(channel: URI, action: StateAction, origin: ActionOrigin): void {
    this.host.broadcastAction(channel, action, origin);
  }

  private async dispatchChat(
    session: AhpSessionRecord,
    chat: AhpChatRecord,
    action: StateAction,
    origin: ActionOrigin,
  ): Promise<void> {
    switch (action.type) {
      case "chat/turnStarted": {
        chat.tracker.clientTurnIds.push(action.turnId);
        try {
          await chat.send(action.message.text, `ahp:${origin.clientId}:${origin.clientSeq}`);
        } catch (error) {
          this.host.broadcastAction(
            chat.uri,
            actionOf({
              type: "chat/error",
              turnId: action.turnId,
              duration: 0,
              part: {
                kind: "error",
                error: {
                  errorType: "send-failed",
                  message: error instanceof Error ? error.message : String(error),
                },
              },
            }),
          );
        }
        return;
      }
      case "chat/toolCallConfirmed": {
        const interaction = openInteractions(chat.tracker.view, { kind: "approval" }).find(
          (row) => row.call?.callId === action.toolCallId,
        );
        this.echo(chat.uri, action, origin);
        if (interaction === undefined) return;
        chat.tracker.confirmations.add(interaction.interactionId);
        const options = interaction.request.options ?? [];
        const optionId = action.approved
          ? ((action as { selectedOptionId?: string }).selectedOptionId ??
            options.find((option) => option.style === "primary")?.id ??
            options[0]?.id ??
            "approve")
          : (options.find((option) => option.style === "danger")?.id ??
            options.at(-1)?.id ??
            "deny");
        try {
          await chat.ops.respond([{ interactionId: interaction.interactionId, optionId }]);
        } catch {
          return;
        }
        return;
      }
      case "chat/inputCompleted": {
        const interaction = openInteractions(chat.tracker.view).find(
          (row) => row.interactionId === action.requestId,
        );
        this.echo(chat.uri, action, origin);
        if (interaction === undefined) return;
        chat.tracker.inputCompletions.add(interaction.interactionId);
        const answer = action.answers?.answer as { value?: unknown } | undefined;
        const rawValue = answer?.value;
        const answerValue =
          typeof rawValue === "string" && rawValue.length > 0
            ? rawValue
            : typeof rawValue === "object" && rawValue !== null && "value" in rawValue
              ? Array.isArray((rawValue as { value?: unknown }).value)
                ? ((rawValue as { value?: unknown[] }).value?.[0] as string | undefined)
                : typeof (rawValue as { value?: unknown }).value === "string"
                  ? (rawValue as { value: string }).value
                  : undefined
              : undefined;
        const optionId = answerValue;
        const text = answerValue ?? (action.response === "accept" ? "yes" : action.response);
        try {
          await chat.ops.respond([
            {
              interactionId: interaction.interactionId,
              ...(optionId !== undefined && { optionId }),
              text,
            },
          ]);
        } catch {
          return;
        }
        return;
      }
      case "chat/turnCancelled": {
        this.echo(chat.uri, action, origin);
        try {
          await chat.ops.cancel();
        } catch {
          return;
        }
        return;
      }
      case "chat/toolCallResultConfirmed": {
        this.echo(chat.uri, action, origin);
        return;
      }
      default:
        this.echo(chat.uri, action, origin);
        this.host.summaryChanged(session);
        return;
    }
  }

  private async dispatchSession(
    session: AhpSessionRecord | undefined,
    action: StateAction,
    origin: ActionOrigin,
  ): Promise<void> {
    if (session === undefined) return;
    if (action.type === "session/titleChanged") {
      session.title = action.title;
    }
    this.echo(session.uri, action, origin);
    this.host.summaryChanged(session);
  }

  private async dispatchRoot(action: StateAction, origin: ActionOrigin): Promise<void> {
    this.echo(ROOT_URI, action, origin);
  }

  sendNotification(method: string, params: object): void {
    this.sendRaw({ jsonrpc: "2.0", method, params });
  }

  private sendRaw(message: unknown): void {
    if (this.closed) return;
    try {
      this.peer.send(JSON.stringify(message));
    } catch {
      this.closed = true;
      this.host.disconnect(this);
    }
  }
}
