import type { Delivery } from "#shared/delivery.js";
import type { DeliveryOutcome } from "#protocol/session-events/families/delivery.js";
import type { ErrorInfo } from "#protocol/session-events/envelope.js";
import {
  emptySessionView,
  foldEvents,
  openInteractions,
  type SessionView,
} from "#protocol/session-projection/public-view.js";
import type { RequestStatus } from "#protocol/session-projection/request-status.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";

import { createTextWithFileContent, messageForRequest } from "#client/file-parts.js";
import { getDeliveryReceipt, type ClientSendReceipt } from "#client/delivery.js";
import {
  followClientSession,
  sendFollowedClientSession,
  type ClientSession,
} from "#client/session.js";
import type { Client } from "#client/client.js";
import { createClientError } from "#client/client-error.js";
import { createLogger } from "#internal/logging.js";
import { createEveSessionStubsRoutePath, EVE_DEV_SESSION_ROUTE_PATH } from "#protocol/routes.js";
import { isObject, readNonEmptyString } from "#shared/guards.js";
import type { SessionHistoryMessage } from "#shared/session-history.js";
import type {
  ClientSessionState,
  SendTurnInput,
  SendTurnOptions,
  RespondTurnOptions,
  SendTurnPayload,
  SessionStreamOptions,
} from "#client/types.js";
import type { TraceContext } from "#protocol/session-events/families/session.js";
import { failureOf, ResponseSegment, summarizeTurnEvents } from "#client/session-utils.js";
import { deliveryEvents } from "#client/delivery-events.js";
import type { Answer } from "#shared/input.js";
import type { Interaction } from "#protocol/session-projection/reader.js";
import { createEmptyDerivedFacts, deriveRunFacts } from "#evals/runner/derive-run-facts.js";
import { formatEvalTranscript, inferMediaType } from "#evals/session-content.js";
import { AssertionCollector, snapshotAssertions } from "#evals/assertions/collector.js";
import { outputOf } from "#evals/output.js";
import { EvalRequirementFailed } from "#evals/control-flow.js";
import { interactionMatches, matchesValue, toolCallMatches } from "#evals/match.js";
import type {
  EveEvalAgentSession,
  EveEvalAssertions,
  EveEvalDerivedFacts,
  EveEvalLiveTurn,
  EveEvalOutputAssertions,
  EveEvalSendTiming,
  EveEvalSession,
  EveEvalSessionOptions,
  EveEvalSessionResult,
  EveEvalStreamEvent,
  EveEvalToolCall,
  EveEvalTurn,
  EveEvalWaitForEventOptions,
  EveEvalWatchOptions,
} from "#evals/types.js";
import type { EveEvalInteractionMatchOptions, EveEvalToolCallMatchOptions } from "#evals/match.js";
import { assertReportedToolName } from "#evals/reported-tool-name.js";

/* oxlint-disable typescript/no-unsafe-declaration-merging */

/**
 * Error thrown by {@link EveEvalTurn.expectOk} when a turn failed.
 */
export class EveEvalTurnFailedError extends Error {
  /** The `turn.settled` or `session.ended` that reported the failure. */
  readonly event: SessionStreamEvent | undefined;
  readonly turn: EveEvalTurn;

  constructor(turn: EveEvalTurn) {
    const event = turn.events.find((candidate) => failureOf(candidate) !== undefined);
    const error = turn.error;
    const detail =
      event === undefined || error === undefined
        ? `turn ended with status "${turn.status}"`
        : `${event.type}: ${error.code} ${error.message}`.trim();
    super(`Eval turn failed: ${detail}`);
    this.name = "EveEvalTurnFailedError";
    this.event = event;
    this.turn = turn;
  }
}

export interface EvalSessionDriver extends EveEvalAssertions, EveEvalOutputAssertions {}

export interface EvalSessionStartedEvent {
  readonly primary: boolean;
  readonly sessionId: string;
  readonly startedAt: string;
  readonly traceContext: TraceContext;
}

export class EvalSessionDriver implements EveEvalSession {
  readonly #session: ClientSession;
  readonly #onTurn: (session: EvalSessionDriver) => void;
  #lastInput = "";
  readonly #signal: AbortSignal | undefined;
  readonly #collector: AssertionCollector;
  readonly #events: SessionStreamEvent[] = [];
  readonly #history: readonly SessionStreamEvent[];
  readonly #receivedAt: number[] = [];
  readonly #sends: EveEvalSendTiming[] = [];
  readonly #primary: boolean;
  readonly #onSessionStart: ((event: EvalSessionStartedEvent) => void) | undefined;
  readonly #traceContexts: TraceContext[] = [];
  readonly #traceKeys = new Set<string>();
  #lastTurn: EvalTurn | undefined;
  #sessionStartReported = false;
  #pendingInteractions: readonly Interaction[] = [];

  constructor(input: {
    readonly collector: AssertionCollector;
    readonly onSessionStart?: (event: EvalSessionStartedEvent) => void;
    readonly primary: boolean;
    readonly session: ClientSession;
    readonly onTurn: (session: EvalSessionDriver) => void;
    readonly signal?: AbortSignal;
    readonly history?: readonly SessionStreamEvent[];
  }) {
    this.#history = input.history ?? [];
    this.#collector = input.collector;
    this.#onSessionStart = input.onSessionStart;
    this.#primary = input.primary;
    this.#session = input.session;
    this.#onTurn = input.onTurn;
    this.#signal = input.signal;
    Object.assign(
      this,
      snapshotAssertions(this.#collector, () => this.#assertionSubject()),
    );
  }

  get events(): readonly SessionStreamEvent[] {
    return this.#events;
  }

  get view(): SessionView {
    return foldEvents(emptySessionView(), [...this.#history, ...this.#events]);
  }

  get transcript(): string {
    return formatEvalTranscript(this.#events);
  }

  get lastInput(): string {
    return this.#lastInput;
  }

  get lastTurn(): EveEvalTurn | undefined {
    return this.#lastTurn;
  }

  get pendingInteractions(): readonly Interaction[] {
    return this.#pendingInteractions;
  }

  get id(): string {
    return this.#session.state.sessionId;
  }

  get state(): ClientSessionState {
    return this.#session.state;
  }

  async cancel(): Promise<Delivery> {
    return await this.#session.cancel();
  }

  async compact(): Promise<EveEvalTurn> {
    const startIndex = this.#session.state.streamIndex;
    const delivery = await this.#session.compact({ signal: this.#signal });
    return this.consume(this.#session.stream({ startIndex, signal: this.#signal }), undefined, {
      deliveryId: delivery.deliveryId,
    }).result();
  }

  agent(opened: Extract<SessionStreamEvent, { type: "child.opened" }>): EveEvalAgentSession {
    const child = this.#session.agent(opened);
    const signal = this.#signal;
    return {
      name: child.name,
      id: child.id,
      stream: (options: SessionStreamOptions = {}) =>
        child.stream({ ...options, signal: options.signal ?? signal }),
      taskId: child.taskId,
    };
  }

  /** @internal */
  async cleanup(signal: AbortSignal): Promise<void> {
    await this.#session.end({ reason: "Eval timed out", signal });
  }

  requireInteraction(filter: EveEvalInteractionMatchOptions = {}): Interaction {
    if (this.#pendingInteractions.length === 0) {
      this.#failRequirement(
        "requireInteraction",
        "expected one pending input request, but the last turn did not park",
      );
    }

    const matching = this.#pendingInteractions.filter((request) =>
      interactionMatches(request, filter),
    );
    if (this.#pendingInteractions.length !== 1 || matching.length !== 1) {
      this.#failRequirement(
        "requireInteraction",
        `expected exactly one pending input request matching ${formatInteractionFilter(filter)}, found ${matching.length} match(es) across ${this.#pendingInteractions.length} pending request(s)`,
      );
    }

    this.#collector.recordOutcome({ name: "requireInteraction", outcome: { score: 1 } });
    return matching[0]!;
  }

  async respond(
    responses: readonly Answer[],
    options: RespondTurnOptions = {},
  ): Promise<EveEvalTurn> {
    if (responses.length === 0) {
      throw new Error("respond() requires at least one answer.");
    }

    return await (await this.#start({ ...options, answers: responses })).result();
  }

  async startRespond(
    responses: readonly Answer[],
    options: RespondTurnOptions = {},
  ): Promise<EveEvalLiveTurn> {
    if (responses.length === 0) throw new Error("startRespond() requires input responses.");
    return await this.#start({ ...options, answers: responses });
  }

  async respondAll(optionId: string): Promise<EveEvalTurn> {
    const requests = this.#pendingInteractions;
    if (requests.length === 0) {
      throw new Error("respondAll() requires at least one pending input request.");
    }
    for (const request of requests) {
      assertRequestHasOption(request, optionId);
    }

    return await this.respond(
      requests.map((request) => ({
        interactionId: request.interactionId,
        optionId,
      })),
    );
  }

  async send(
    message: SendTurnInput["message"],
    options: SendTurnOptions = {},
  ): Promise<EveEvalTurn> {
    return await (await this.#start({ turnPolicy: "queue", ...options, message })).result();
  }

  async start(message: string, options: SendTurnOptions = {}): Promise<EveEvalLiveTurn> {
    return await this.#start({ turnPolicy: "queue", ...options, message });
  }

  async #start(input: SendTurnPayload): Promise<EveEvalLiveTurn> {
    const payload = attachSignal(input, this.#signal);
    const startIndex = this.#session.state.streamIndex;
    const response = await sendFollowedClientSession(this.#session, payload);
    this.recordSend(
      payload.answers === undefined ? "message" : "respond",
      getDeliveryReceipt(response),
    );
    const deliveryId = response.deliveryId;
    return this.consume(
      followClientSession(this.#session, {
        startIndex,
        signal: payload.signal,
        headers: payload.headers,
        reconnect: payload.reconnect,
      }),
      payload.message,
      { deliveryId },
    );
  }

  /** @internal */
  recordSend(kind: EveEvalSendTiming["kind"], receipt: ClientSendReceipt | undefined): void {
    if (receipt !== undefined) this.#sends.push({ kind, ...receipt });
  }

  /** @internal */
  consume(
    events: AsyncIterable<SessionStreamEvent>,
    message?: SendTurnInput["message"],
    ending: {
      readonly deliveryId?: string;
      readonly endsWith?: (event: SessionStreamEvent) => boolean;
    } = {},
  ): EveEvalLiveTurn {
    return new EvalTurn({
      collector: this.#collector,
      session: this,
      sessionId: this.id,
      initialView: this.view,
      source: events,
      deliveryId: ending.deliveryId,
      endsWith: ending.endsWith,
      observe: (event) => this.#observeEvent(this.id, event),
      settle: (turn, observed, earlier, receivedAt) => {
        this.#events.push(...earlier);
        this.#receivedAt.push(...receivedAt.earlier);
        if (message !== undefined) this.#lastInput = messageText(message);
        return this.#recordTurn(turn, observed, receivedAt.events, ending.deliveryId);
      },
    });
  }

  async sendFile(text: string, filePath: string, mediaType?: string): Promise<EveEvalTurn> {
    const bytes = await readFile(filePath);
    const message = createTextWithFileContent({
      bytes,
      filename: basename(filePath),
      mediaType: mediaType ?? inferMediaType(filePath),
      text,
    });
    return await this.send(message);
  }

  async nextTurn(options?: EveEvalWatchOptions): Promise<EveEvalTurn> {
    return await this.watch(options).result();
  }

  watch(options?: EveEvalWatchOptions): EveEvalLiveTurn {
    return this.consume(
      this.#session.stream({ signal: this.#signal, startIndex: options?.startIndex }),
      undefined,
      { endsWith: options?.until },
    );
  }

  snapshot(): EveEvalSessionResult {
    const sessionId = this.id;
    return {
      view: this.view,
      derived: deriveRunFacts(this.#events, { sessionId }),
      events: [...this.#events],
      primary: this.#primary,
      sessionId,
      state: this.#session.state,
      traceContexts: [...this.#traceContexts],
      clock: { receivedAt: [...this.#receivedAt], sends: [...this.#sends] },
    };
  }

  #observeEvent(sessionId: string, event: SessionStreamEvent): void {
    if (event.type !== "session.started" && event.type !== "turn.started") return;
    const traceContext = event.data.trace;
    if (traceContext === undefined) return;

    const key = `${traceContext.traceId}:${traceContext.spanId}`;
    if (this.#traceKeys.has(key)) return;
    this.#traceKeys.add(key);
    this.#traceContexts.push(traceContext);

    if (this.#sessionStartReported) return;
    this.#sessionStartReported = true;
    this.#onSessionStart?.({
      primary: this.#primary,
      sessionId,
      startedAt: event.meta.at,
      traceContext,
    });
  }

  #recordTurn(
    turn: EvalTurn,
    events: readonly SessionStreamEvent[],
    receivedAt: readonly number[],
    deliveryId?: string,
  ): SettledTurn {
    this.#events.push(...events);
    this.#receivedAt.push(...receivedAt);
    const summary = summarizeTurnEvents(events, deliveryId);
    const interactions = openInteractions(this.view);
    this.#pendingInteractions = summary.status === "awaiting-input" ? interactions : [];
    const derived = deriveRunFacts(events, {
      sessionId: this.id,
      usageEvents: this.#history.length === 0 ? this.#events : [...this.#history, ...this.#events],
    });
    this.#lastTurn = turn;
    this.#onTurn(this);
    return {
      data: summary.result,
      reply: summary.message,
      outcome: summary.outcome,
      error: summary.failure,
      sessionEnded: summary.sessionEnded,
      status: summary.status,
      interactions,
      toolCalls: derived.toolCalls,
      derived,
    };
  }

  #assertionSubject() {
    const sessionId = this.id;
    const derived = deriveRunFacts(this.#events, { sessionId });
    return {
      derived,
      events: [...this.#events],
      output: outputOf(this.#lastTurn),
      status: this.#lastTurn?.status ?? "completed",
    } as const;
  }

  #failRequirement(name: string, message: string): never {
    this.#collector.recordOutcome({ name, outcome: { score: 0, message } });
    throw new EvalRequirementFailed();
  }
}

interface EvalReceivedAt {
  readonly earlier: readonly number[];
  readonly events: readonly number[];
}

interface LiveEventWaiter {
  readonly take: (event: SessionStreamEvent) => unknown;
  readonly reject: (error: Error) => void;
  readonly resolve: (value: unknown) => void;
}

type SettleTurn = (
  turn: EvalTurn,
  events: readonly SessionStreamEvent[],
  earlier: readonly SessionStreamEvent[],
  receivedAt: EvalReceivedAt,
) => SettledTurn;

interface SettledTurn {
  readonly data: unknown;
  readonly reply: string | undefined;
  readonly outcome?: DeliveryOutcome;
  readonly error?: ErrorInfo;
  readonly sessionEnded: boolean;
  readonly status: RequestStatus | "working";
  readonly interactions: readonly Interaction[];
  readonly toolCalls: readonly EveEvalToolCall[];
  readonly derived: EveEvalDerivedFacts;
}

interface EvalTurn extends EveEvalAssertions, EveEvalOutputAssertions {}

class EvalTurn implements EveEvalLiveTurn, EveEvalTurn {
  readonly session: EveEvalSession;
  readonly sessionId: string;
  readonly #collector: AssertionCollector;
  readonly #completion: Promise<EvalTurn>;
  readonly #initialView: SessionView;
  readonly #source: AsyncIterable<SessionStreamEvent>;
  readonly #deliveryId: string | undefined;
  readonly #endsWith: ((event: SessionStreamEvent) => boolean) | undefined;
  readonly #observe: (event: SessionStreamEvent) => void;
  readonly #settle: SettleTurn;
  readonly #earlier: SessionStreamEvent[] = [];
  readonly #events: SessionStreamEvent[] = [];
  readonly #earlierReceivedAt: number[] = [];
  readonly #receivedAt: number[] = [];
  readonly #waiters = new Set<LiveEventWaiter>();
  #waitError: Error | undefined;
  #settled: SettledTurn | undefined;

  constructor(input: {
    readonly collector: AssertionCollector;
    readonly session: EveEvalSession;
    readonly sessionId: string;
    readonly initialView: SessionView;
    readonly source: AsyncIterable<SessionStreamEvent>;
    readonly deliveryId?: string;
    readonly endsWith?: (event: SessionStreamEvent) => boolean;
    readonly observe: (event: SessionStreamEvent) => void;
    readonly settle: SettleTurn;
  }) {
    this.session = input.session;
    this.sessionId = input.sessionId;
    this.#collector = input.collector;
    this.#initialView = input.initialView;
    this.#source = input.source;
    this.#deliveryId = input.deliveryId;
    this.#endsWith = input.endsWith;
    this.#observe = input.observe;
    this.#settle = input.settle;
    this.#completion = this.#consume();
    void this.#completion.catch(() => {});
    Object.assign(
      this,
      snapshotAssertions(input.collector, () => this.#assertionSubject()),
    );
  }

  get events(): readonly SessionStreamEvent[] {
    return this.#events;
  }

  get view(): SessionView {
    return foldEvents(this.#initialView, [...this.#earlier, ...this.#events]);
  }

  get data(): unknown {
    return this.#settled?.data;
  }

  get reply(): string | undefined {
    return this.#settled?.reply;
  }

  get outcome(): DeliveryOutcome | undefined {
    return this.#settled?.outcome;
  }

  get error(): ErrorInfo | undefined {
    return this.#settled?.error;
  }

  get sessionEnded(): boolean {
    return this.#settled?.sessionEnded ?? false;
  }

  get status(): RequestStatus | "working" {
    return this.#settled?.status ?? "working";
  }

  get interactions(): readonly Interaction[] {
    return this.#settled?.interactions ?? [];
  }

  get toolCalls(): readonly EveEvalToolCall[] {
    return this.#settled?.toolCalls ?? [];
  }

  async cancel(): Promise<Delivery> {
    return await this.session.cancel();
  }

  async result(): Promise<EveEvalTurn> {
    return await this.#completion;
  }

  expectOk(): this {
    if (this.status !== "failed") return this;
    throw new EveEvalTurnFailedError(this);
  }

  requireToolCall(
    name: string,
    options: Omit<EveEvalToolCallMatchOptions, "count"> = {},
  ): EveEvalToolCall {
    assertReportedToolName(name, this.#collector.tools);
    const matching = this.toolCalls.filter(
      (call) => call.name === name && toolCallMatches(call, options),
    );
    if (matching.length !== 1) {
      inputRequirementFailed(
        this.#collector,
        "requireToolCall",
        `expected exactly one matching "${name}" tool call in this turn, found ${matching.length}; observed [${this.toolCalls.map((call) => call.name).join(", ")}]`,
      );
    }
    this.#collector.recordOutcome({ name: "requireToolCall", outcome: { score: 1 } });
    return matching[0]!;
  }

  async waitForEvent<TType extends SessionStreamEvent["type"]>(
    type: TType,
    options?: EveEvalWaitForEventOptions<TType>,
  ): Promise<EveEvalStreamEvent<TType>> {
    const matches = (event: SessionStreamEvent): boolean =>
      event.type === type &&
      (options?.data === undefined ||
        matchesValue(options.data, "data" in event ? event.data : undefined)) &&
      (options?.scope === undefined || matchesValue(options.scope, event.scope ?? {}));
    const take = (event: SessionStreamEvent) =>
      matches(event) ? (event as EveEvalStreamEvent<TType>) : undefined;
    return await this.#waitFor(take, this.#events.find(matches) as EveEvalStreamEvent<TType>);
  }

  async waitForToolCall(
    name: string,
    options: Omit<EveEvalToolCallMatchOptions, "count"> = {},
  ): Promise<EveEvalToolCall> {
    const find = () =>
      deriveRunFacts(this.#events, { sessionId: this.sessionId }).toolCalls.find(
        (call) =>
          call.name === name &&
          call.status !== "pending" &&
          toolCallMatches(call, { ...options, status: options.status ?? call.status }),
      );
    const take = (event: SessionStreamEvent) =>
      event.type === "call.settled" ? find() : undefined;
    return await this.#waitFor(take, find());
  }

  async #waitFor<T>(
    take: (event: SessionStreamEvent) => T | undefined,
    observed: T | undefined,
  ): Promise<T> {
    if (observed !== undefined) return observed;
    if (this.#waitError !== undefined) throw this.#waitError;
    return await new Promise<T>((resolve, reject) => {
      const waiter: LiveEventWaiter = { reject, resolve: (value) => resolve(value as T), take };
      this.#waiters.add(waiter);
    });
  }

  async #consume(): Promise<EvalTurn> {
    const deliveryId = this.#deliveryId;
    const endsWith = this.#endsWith;
    let matched = false;
    try {
      let sawBoundary = false;
      const turn = new ResponseSegment();
      const delivery = deliveryId === undefined ? undefined : new ResponseSegment({ deliveryId });
      const earlier = this.#earlier;
      const events =
        deliveryId === undefined
          ? this.#source
          : deliveryEvents(this.#source, deliveryId, undefined, (event) => {
              earlier.push(event);
              this.#earlierReceivedAt.push(Date.now());
              this.#observe(event);
            });
      for await (const event of events) {
        this.#events.push(event);
        this.#receivedAt.push(Date.now());
        const endsTurn = turn.observe(event);
        if (endsWith?.(event) === true) matched = true;
        const endsSegment =
          endsWith === undefined
            ? delivery === undefined
              ? endsTurn
              : delivery.observe(event)
            : matched && event.meta.endOfLine !== false;
        this.#observe(event);
        this.#resolveWaiters(event);

        if (failureOf(event) !== undefined) {
          this.#closeWaiters(
            new Error(
              `Session ${this.sessionId} failed before the expected event (${event.type}).`,
            ),
          );
        }

        if (endsSegment) {
          sawBoundary = true;
          this.#closeWaiters(
            new Error(`Session ${this.sessionId} reached ${event.type} before the expected event.`),
          );
          break;
        }
      }

      if (!sawBoundary) {
        throw new Error(`Stream for session "${this.sessionId}" closed before a turn boundary.`);
      }

      this.#settled = this.#settle(this, this.#events, earlier, {
        earlier: this.#earlierReceivedAt,
        events: this.#receivedAt,
      });
      this.#publishSettled(this.#settled);
      return this;
    } catch (error) {
      const normalized = error instanceof Error ? error : new Error(String(error));
      this.#closeWaiters(normalized);
      throw error;
    }
  }

  #resolveWaiters(event: SessionStreamEvent): void {
    for (const waiter of this.#waiters) {
      const value = waiter.take(event);
      if (value === undefined) continue;
      this.#waiters.delete(waiter);
      waiter.resolve(value);
    }
  }

  #publishSettled(settled: SettledTurn): void {
    const fields: Record<string, unknown> = {
      data: settled.data,
      reply: settled.reply,
      outcome: settled.outcome,
      error: settled.error,
      sessionEnded: settled.sessionEnded,
      status: settled.status,
      interactions: settled.interactions,
      toolCalls: settled.toolCalls,
      view: foldEvents(this.#initialView, [...this.#earlier, ...this.#events]),
    };
    for (const [key, value] of Object.entries(fields)) {
      Object.defineProperty(this, key, { enumerable: true, value });
    }
  }

  #closeWaiters(error: Error): void {
    if (this.#waitError !== undefined) return;
    this.#waitError = error;
    for (const waiter of this.#waiters) {
      waiter.reject(error);
    }
    this.#waiters.clear();
  }

  #assertionSubject() {
    return {
      derived: this.#settled?.derived ?? createEmptyDerivedFacts(),
      events: this.#events,
      output: outputOf(this),
      status: this.status,
    } as const;
  }
}

function attachSignal(input: SendTurnPayload, signal: AbortSignal | undefined): SendTurnPayload {
  if (signal === undefined) return input;
  return input.signal === undefined ? { ...input, signal } : input;
}

function formatInteractionFilter(filter: EveEvalInteractionMatchOptions): string {
  return JSON.stringify(filter);
}

function messageText(message: SendTurnInput["message"]): string {
  return typeof message === "string"
    ? message
    : message
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("\n");
}

function inputRequirementFailed(
  collector: AssertionCollector,
  name: string,
  message: string,
): never {
  collector.recordOutcome({ name, outcome: { score: 0, message } });
  throw new EvalRequirementFailed();
}

function assertRequestHasOption(request: Interaction, optionId: string): void {
  if (request.request.options === undefined || request.request.options.length === 0) {
    throw new Error(`Input request "${request.interactionId}" has no selectable options.`);
  }

  if (!request.request.options.some((option) => option.id === optionId)) {
    throw new Error(
      `Input request "${request.interactionId}" does not offer option "${optionId}".`,
    );
  }
}

const managerLog = createLogger("eve.evals");

export class EvalSessionManager {
  readonly #client: Client;
  readonly #devRoutes: boolean;
  readonly #signal: AbortSignal | undefined;
  readonly #collector: AssertionCollector;
  readonly #onSessionStart: ((event: EvalSessionStartedEvent) => void) | undefined;
  readonly #sessions: EvalSessionDriver[] = [];
  readonly #stubbedSessions: {
    readonly sessionId: string;
    readonly ruleIds: readonly string[];
    readonly headers?: Readonly<Record<string, string>>;
  }[] = [];
  #lastTurnSession: EvalSessionDriver | undefined;

  constructor(input: {
    readonly client: Client;
    readonly collector?: AssertionCollector;
    readonly devRoutes?: boolean;
    readonly onSessionStart?: (event: EvalSessionStartedEvent) => void;
    readonly signal?: AbortSignal;
  }) {
    this.#client = input.client;
    this.#devRoutes = input.devRoutes ?? false;
    this.#collector = input.collector ?? new AssertionCollector();
    this.#onSessionStart = input.onSessionStart;
    this.#signal = input.signal;
  }

  async session(options: EveEvalSessionOptions = {}): Promise<EvalSessionDriver> {
    const startedAt = Date.now();
    const signal = options.signal ?? this.#signal;
    const session =
      options.history === undefined
        ? (await this.#client.sessions.create({ ...options, signal })).session
        : await this.#createDevSession({ ...options, history: options.history, signal });
    const created = { startedAt, notReadyMs: 0, acceptedAt: Date.now() };
    if (options.stubs !== undefined)
      this.#stubbedSessions.push({
        sessionId: session.state.sessionId,
        headers: options.headers,
        ruleIds: options.stubs.map((rule) => rule.id),
      });
    const driver = this.#register(session);
    driver.recordSend("prewarm", created);
    return driver;
  }

  async #createDevSession(
    options: EveEvalSessionOptions & { readonly history: readonly SessionHistoryMessage[] },
  ): Promise<ClientSession> {
    if (!this.#devRoutes) {
      throw new Error(
        "t.session({ history }) requires a target with dev routes enabled (such as local `eve eval`). Production deployments do not expose fixed-history session creation.",
      );
    }
    const headers = new Headers(options.headers);
    headers.set("content-type", "application/json");
    const body: Record<string, unknown> = {
      history: Array.isArray(options.history)
        ? options.history.map((message: unknown) =>
            isObject(message) && message.role === "user" && Array.isArray(message.parts)
              ? { ...message, parts: messageForRequest(message.parts) }
              : message,
          )
        : options.history,
    };
    if (options.stubs !== undefined) body.stubs = options.stubs;
    const response = await this.#client.fetch(EVE_DEV_SESSION_ROUTE_PATH, {
      body: JSON.stringify(body),
      headers,
      method: "POST",
      signal: options.signal,
    });
    if (!response.ok) {
      const text = await response.text();
      throw createClientError(response.status, text, response.headers);
    }
    const payload: unknown = await response.json();
    const sessionId = isObject(payload) ? readNonEmptyString(payload.sessionId) : undefined;
    if (sessionId === undefined) {
      throw new Error("Dev session creation returned an unexpected response without a sessionId.");
    }
    return this.#client.sessions.attach(sessionId);
  }

  async verifyStubs(): Promise<void> {
    for (const session of this.#stubbedSessions) {
      const response = await this.#client.fetch(createEveSessionStubsRoutePath(session.sessionId), {
        headers: session.headers,
        signal: this.#signal,
      });
      if (!response.ok)
        throw new Error(
          `Could not verify tool stubs for session ${session.sessionId} (HTTP ${response.status}).`,
        );
      const result: unknown = await response.json();
      if (typeof result !== "object" || result === null || !("error" in result))
        throw new Error("Invalid tool stub verification response.");
      if (result.error !== null) throw new Error(`Tool stubbing failed: ${String(result.error)}`);
      if (
        !("matchedRuleIds" in result) ||
        !Array.isArray(result.matchedRuleIds) ||
        !result.matchedRuleIds.every((id) => typeof id === "string")
      )
        throw new Error("Invalid tool stub verification response.");
      const matchedRuleIds = result.matchedRuleIds;
      const unused = session.ruleIds.filter((id) => !matchedRuleIds.includes(id));
      if (unused.length > 0) {
        managerLog.warn(`Tool stubs did not match any calls: ${unused.join(", ")}.`, {
          sessionId: session.sessionId,
        });
      }
    }
  }

  async send(message: SendTurnInput["message"], options: SendTurnOptions = {}) {
    const { session, delivery } = await this.#client.sessions.create({
      turnPolicy: "queue",
      ...options,
      message,
      signal: options.signal ?? this.#signal,
    });
    const driver = this.#register(session);
    driver.recordSend("create", getDeliveryReceipt(delivery));
    return await driver
      .consume(delivery.stream({ signal: options.signal ?? this.#signal }), message, {
        deliveryId: delivery.deliveryId,
      })
      .result();
  }

  attach(sessionId: string, options?: { readonly startIndex?: number }): EvalSessionDriver {
    return this.#createAttachedSession(sessionId, options);
  }

  snapshots(): readonly EveEvalSessionResult[] {
    return this.#sessions.map((session) => session.snapshot());
  }

  lastTurnSession(): EvalSessionDriver | undefined {
    return this.#lastTurnSession;
  }

  hasActivity(): boolean {
    return this.#sessions.length > 0;
  }

  /** @internal */
  async cleanup(signal: AbortSignal): Promise<readonly PromiseSettledResult<void>[]> {
    return await this.#cleanupSessions(signal);
  }

  #register(session: ClientSession, history?: readonly SessionStreamEvent[]): EvalSessionDriver {
    const driver = new EvalSessionDriver({
      collector: this.#collector,
      history,
      onSessionStart: this.#onSessionStart,
      onTurn: (completed) => {
        this.#lastTurnSession = completed;
      },
      primary: this.#sessions.length === 0,
      session,
      signal: this.#signal,
    });
    this.#sessions.push(driver);
    return driver;
  }

  #createAttachedSession(
    sessionId: string,
    options?: { readonly startIndex?: number },
  ): EvalSessionDriver {
    const startIndex = options?.startIndex ?? 0;
    const history = this.#sessions
      .filter((driver) => driver.id === sessionId)
      .flatMap((driver) => driver.events)
      .filter((event) => event.meta.position.line < startIndex);
    return this.#register(
      this.#client.sessions.attach(sessionId, { streamIndex: startIndex }),
      history,
    );
  }

  async #cleanupSessions(signal: AbortSignal): Promise<readonly PromiseSettledResult<void>[]> {
    const known = new Map<string, EvalSessionDriver>();
    for (const session of this.#sessions) {
      if (!known.has(session.id)) known.set(session.id, session);
    }
    return await Promise.allSettled(
      [...known.values()].map(async (session) => await session.cleanup(signal)),
    );
  }
}
