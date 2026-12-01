import type {
  DeliverHookPayload,
  DeliverPayload,
  HookPayload,
  SessionCommand,
  SessionTimeoutHookPayload,
} from "#channel/types.js";
import { validateDeliveryIdempotencyKey } from "#channel/delivery-idempotency.js";
import type { SessionPrewarmPayload } from "#execution/session-prewarm.js";
import type {
  WorkflowToolRunMessage,
  WorkflowToolRunMessageBatch,
} from "#execution/tools/workflow/messages.js";

export interface AuthorizationCallbackPayload {
  readonly kind: "authorization-callback";
  readonly payloads: DeliverPayload[];
}

export interface SessionFailurePayload {
  readonly kind: "session-failure";
  readonly error: string;
}

export interface SessionHandoverPayload {
  readonly kind: "handover";
  readonly attemptKey: string;
  readonly index: number;
  readonly final?: true;
  readonly payloads: readonly Exclude<SessionInboxPayload, SessionHandoverPayload>[];
}

export interface SessionHandoverObservation {
  readonly attemptKey: string;
  readonly payloadCount: number;
  readonly appliedAtMs: number;
}

export type SessionInboxPayload =
  | SessionPrewarmPayload
  | SessionFailurePayload
  | SessionHandoverPayload
  | HookPayload
  | SessionCommand
  | WorkflowToolRunMessage
  | AuthorizationCallbackPayload;

export interface InboxHook extends AsyncIterable<
  SessionInboxPayload | WorkflowToolRunMessageBatch
> {
  readonly token: string;
}

export interface SessionInboxTransport<Hook extends InboxHook = InboxHook> {
  open(token: string, options: { readonly force: boolean; readonly claimedAtStart: boolean }): Hook;
  confirm(hook: Hook): Promise<void>;
  dispose(hook: Hook): Promise<void>;
  isTakenOver(error: unknown): boolean;
  ownerRunId(): string;
}

interface Source<Hook extends InboxHook> {
  readonly token: string;
  readonly hook: Hook;
  registered?: Promise<void>;
  stopping: boolean;
  closed: boolean;
  replaced: boolean;
}

export interface SessionInboxReader {
  readonly handoverObservation?: SessionHandoverObservation;
  next(): Promise<SessionInboxPayload | undefined>;
  drain(): SessionInboxPayload[];
  takeLeading<T extends SessionInboxPayload>(
    accepts: (payload: SessionInboxPayload) => payload is T,
  ): T[];
  hasPending(): boolean;
  whenPending(): Promise<void>;
  onInterrupt(handler: (payload: SessionInboxPayload) => void): () => void;
  onDelivery(handler: (payload: SessionInboxPayload) => void): () => void;
  restore(payloads: readonly SessionInboxPayload[]): void;
  ownerRunId(): string;
}

export interface SessionHookClaimOptions {
  readonly force?: boolean;
  readonly confirmAfter?: Promise<unknown>;
  readonly claimedAtStart?: boolean;
}

export interface SessionHookBatchClaimOptions extends SessionHookClaimOptions {
  readonly handover?: string;
}

export interface SessionInboxOwnership {
  readonly claimedTokens: readonly string[];
  claimSessionHook(token: string, options?: SessionHookClaimOptions): Promise<void>;
  claimSessionHooks(
    tokens: readonly string[],
    options?: SessionHookBatchClaimOptions,
  ): Promise<void>;
}
export interface SessionInbox extends SessionInboxReader, SessionInboxOwnership {}
export interface SessionInboxHandle extends SessionInbox {
  readonly awaitingHandover: boolean;
  whenHandoverSettled(): Promise<void>;
  abandonHandover(attemptKey: string): void;
  whenBlockedOnHandover(): Promise<void>;
  whenArrival(): Promise<void>;
  readonly takenOver: boolean;
  whenTakenOver(signal?: AbortSignal): Promise<void>;
  dispose(): Promise<void>;
}

type DecodedSessionInbox =
  | SessionPrewarmPayload
  | DeliverHookPayload
  | SessionTimeoutHookPayload
  | Extract<SessionCommand, { readonly kind: "cancel" | "clear" | "compact" | "reset" }>;

export class SessionInboxPayloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionInboxPayloadError";
  }
}

export function decodeSessionInboxPayload(value: unknown): DecodedSessionInbox {
  if (value === null || typeof value !== "object" || !("kind" in value)) {
    throw new SessionInboxPayloadError("Session inbox payload must be an object with a kind.");
  }
  const payload = value as Record<string, unknown>;
  if (payload.kind === "send" || payload.kind === "deliver") {
    try {
      validateDeliveryIdempotencyKey(payload.idempotencyKey);
    } catch (error) {
      throw new SessionInboxPayloadError((error as Error).message);
    }
  }
  switch (payload.kind) {
    case "send": {
      if (payload.payload === null || typeof payload.payload !== "object") {
        throw new SessionInboxPayloadError("Session send payload must be an object.");
      }
      const command = value as Extract<SessionCommand, { readonly kind: "send" }>;
      return {
        idempotencyKey: command.idempotencyKey,
        auth: command.auth,
        schedule: command.schedule,
        title: command.title,
        caller: command.caller,
        deliveryMetadata:
          command.delivery === undefined ? undefined : [{ ...command.delivery, payloadIndex: 0 }],
        kind: "deliver",
        payloads: [withoutPreV27Answers(command.payload)],
        requestId: command.requestId,
        turnPolicy: command.turnPolicy,
        ...(command.principalPolicy !== undefined && {
          principalPolicy: command.principalPolicy,
        }),
        ...(command.steeredBy !== undefined && { steeredBy: command.steeredBy }),
      };
    }
    case "deliver": {
      if (!Array.isArray(payload.payloads)) {
        throw new SessionInboxPayloadError("Session delivery payloads must be an array.");
      }
      const delivery = value as DeliverHookPayload;
      return { ...delivery, payloads: delivery.payloads.map(withoutPreV27Answers) };
    }
    case "session-prewarm":
      if (
        typeof payload.expectedOwnerRunId !== "string" ||
        typeof payload.targetDeploymentId !== "string" ||
        payload.targetDeploymentId.length === 0 ||
        payload.targetDeploymentId === "latest"
      )
        throw new SessionInboxPayloadError("Invalid session prewarm hint.");
      return value as SessionPrewarmPayload;
    case "cancel":
    case "clear":
    case "compact":
    case "reset":
      if (typeof payload.deliveryId !== "string" || payload.deliveryId.length === 0) {
        throw new SessionInboxPayloadError("Session controls require a nonempty deliveryId.");
      }
      return value as DecodedSessionInbox;
    case "session-timeout":
      return value as DecodedSessionInbox;
    default:
      throw new SessionInboxPayloadError(
        `This session does not support the ${JSON.stringify(payload.kind)} command.`,
      );
  }
}

const PRE_V27_ANSWERS_KEY = "inputResponses";

export function withPreV27Answers<T>(command: T): T {
  const value = command as { readonly kind?: unknown; payload?: unknown; payloads?: unknown };
  if (value.kind === "send" && isPayload(value.payload)) {
    return { ...command, payload: withAnswersAlias(value.payload) };
  }
  if (value.kind === "deliver" && Array.isArray(value.payloads)) {
    return { ...command, payloads: value.payloads.map(withAnswersAlias) };
  }
  return command;
}

export function withoutPreV27Answers(payload: DeliverPayload): DeliverPayload {
  if (!(PRE_V27_ANSWERS_KEY in payload)) return payload;
  const { [PRE_V27_ANSWERS_KEY]: _alias, ...rest } = payload;
  return rest;
}

function withAnswersAlias(payload: DeliverPayload): DeliverPayload {
  if (payload.answers === undefined || payload.answers.length === 0) return payload;
  return {
    ...payload,
    [PRE_V27_ANSWERS_KEY]: payload.answers.map((answer) => {
      const legacy: { requestId: string; optionId?: string; text?: string } = {
        requestId: answer.interactionId,
      };
      if (answer.optionId !== undefined) legacy.optionId = answer.optionId;
      if (answer.text !== undefined) legacy.text = answer.text;
      return legacy;
    }),
  };
}

function isPayload(value: unknown): value is DeliverPayload {
  return value !== null && typeof value === "object";
}

export function isInterrupt(value: SessionInboxPayload): boolean {
  return (
    value.kind === "cancel" ||
    value.kind === "clear" ||
    value.kind === "reset" ||
    value.kind === "session-timeout" ||
    value.kind === "session-failure"
  );
}

function isDelivery(value: SessionInboxPayload): boolean {
  return value.kind === "send" || value.kind === "deliver";
}

const MAX_SOURCES = 256;

export function createSessionInbox<Hook extends InboxHook>(
  transport: SessionInboxTransport<Hook>,
): SessionInboxHandle {
  const sources: Source<Hook>[] = [];
  const queue: SessionInboxPayload[] = [];
  const waiters = new Set<() => void>();
  const interruptHandlers = new Set<(payload: SessionInboxPayload) => void>();
  const deliveryHandlers = new Set<(payload: SessionInboxPayload) => void>();
  const blockedWaiters = new Set<() => void>();
  const arrivalWaiters = new Set<() => void>();
  const lateParts = new Map<string, Set<number>>();
  let failure: { error: unknown } | undefined;
  let handover:
    | {
        readonly attemptKey: string;
        index: number;
        nextPart: number;
        readonly parts: Map<number, SessionHandoverPayload>;
      }
    | undefined;
  let handoverObservation: SessionHandoverObservation | undefined;
  let takenOver = false;
  let stopped = false;

  const wake = (set: Set<() => void>): void => {
    for (const resolve of set) resolve();
    set.clear();
  };
  const wait = (set: Set<() => void>): Promise<void> => new Promise((resolve) => set.add(resolve));
  const notify = (): void => wake(waiters);
  const closed = (): boolean => sources.every((source) => source.closed || source.stopping);
  const gated = (): boolean => handover !== undefined && sources.length > 0;
  const hasReadable = (): boolean => !gated() && queue.length > 0;
  const throwIfFailed = (): void => {
    if (failure !== undefined) throw failure.error;
  };
  const observe = (
    handlers: ReadonlySet<(payload: SessionInboxPayload) => void>,
    payloads: readonly SessionInboxPayload[],
    accepts: (payload: SessionInboxPayload) => boolean,
  ): void => {
    for (const payload of payloads)
      if (accepts(payload)) for (const handler of handlers) handler(payload);
  };
  const insert = (index: number, payloads: readonly SessionInboxPayload[]): void => {
    queue.splice(index, 0, ...payloads);
  };

  const openHandover = (): void => {
    handover = undefined;
    observe(deliveryHandlers, queue, isDelivery);
    notify();
  };
  const blockedOnHandover = (): void => {
    if (gated()) wake(blockedWaiters);
  };

  const acceptHandover = (part: SessionHandoverPayload): void => {
    const current = handover;
    if (current === undefined) {
      acceptLatePart(part);
      return;
    }
    if (part.attemptKey !== current.attemptKey) return;
    if (part.index < current.nextPart || current.parts.has(part.index)) return;
    current.parts.set(part.index, part);
    const restored: SessionInboxPayload[] = [];
    while (true) {
      const next = current.parts.get(current.nextPart);
      if (next === undefined) break;
      if (next.final === true) {
        handoverObservation = {
          attemptKey: current.attemptKey,
          payloadCount: current.nextPart,
          appliedAtMs: Date.now(),
        };
        observe(interruptHandlers, restored, isInterrupt);
        openHandover();
        return;
      }
      current.parts.delete(current.nextPart);
      current.nextPart += 1;
      insert(current.index, next.payloads);
      current.index += next.payloads.length;
      restored.push(...next.payloads);
    }
    observe(interruptHandlers, restored, isInterrupt);
    notify();
  };

  const acceptLatePart = (part: SessionHandoverPayload): void => {
    const seen = lateParts.get(part.attemptKey);
    if (seen === undefined) return;
    if (part.final === true) {
      lateParts.delete(part.attemptKey);
      return;
    }
    if (seen.has(part.index)) return;
    seen.add(part.index);
    queue.push(...part.payloads);
    observe(deliveryHandlers, part.payloads, isDelivery);
    observe(interruptHandlers, part.payloads, isInterrupt);
    notify();
  };

  const pump = async (source: Source<Hook>): Promise<void> => {
    const iterator = source.hook[Symbol.asyncIterator]();
    try {
      while (!source.stopping) {
        const result = await iterator.next();
        if (result.done) break;
        const payload = result.value;
        wake(arrivalWaiters);
        if (payload.kind === "workflow-batch") {
          queue.push(...payload.messages);
          notify();
          continue;
        }
        if (payload.kind === "handover") {
          acceptHandover(payload);
          continue;
        }
        queue.push(payload);
        if (!gated()) observe(deliveryHandlers, [payload], isDelivery);
        observe(interruptHandlers, [payload], isInterrupt);
        notify();
      }
    } catch (error) {
      if (source.stopping || source.replaced) return;
      if (transport.isTakenOver(error)) {
        sources.splice(sources.indexOf(source), 1);
        takenOver = true;
      } else {
        failure = { error };
      }
    } finally {
      source.closed = true;
      notify();
    }
  };

  const stop = async (): Promise<void> => {
    const released = sources.splice(0);
    handover = undefined;
    lateParts.clear();
    takenOver = false;
    stopped = true;
    for (const source of released) source.stopping = true;
    notify();
    await Promise.all(released.map(({ hook }) => transport.dispose(hook)));
    queue.splice(0);
    notify();
  };

  const claimSessionHook = async (
    token: string,
    options: SessionHookClaimOptions = {},
  ): Promise<void> => {
    if (!token) throw new Error("A session alias requires a nonempty continuation token.");
    const force = options.force === true;
    const existing = sources.find((source) => source.token === token);
    if (existing !== undefined && !force) return await existing.registered;
    if (existing === undefined && sources.length >= MAX_SOURCES)
      throw new Error(`A session may claim at most ${String(MAX_SOURCES)} addresses.`);
    const source: Source<Hook> = {
      token,
      hook: transport.open(token, { force, claimedAtStart: options.claimedAtStart === true }),
      stopping: false,
      closed: false,
      replaced: false,
    };
    if (existing === undefined) {
      sources.push(source);
    } else {
      existing.replaced = true;
      sources.splice(sources.indexOf(existing), 1, source);
    }
    stopped = false;
    try {
      const confirm = () => transport.confirm(source.hook);
      source.registered = options.confirmAfter?.then(confirm, confirm) ?? confirm();
      await source.registered;
      takenOver = false;
      void pump(source);
    } catch (error) {
      if (existing === undefined || existing.closed) {
        sources.splice(sources.indexOf(source), 1);
      } else {
        existing.replaced = false;
        sources.splice(sources.indexOf(source), 1, existing);
      }
      throw error;
    }
  };

  return {
    ownerRunId: () => transport.ownerRunId(),
    get handoverObservation() {
      return handoverObservation;
    },
    get claimedTokens() {
      return sources.map(({ token }) => token);
    },
    get awaitingHandover() {
      return handover !== undefined;
    },
    async whenHandoverSettled() {
      while (handover !== undefined) await wait(waiters);
    },
    abandonHandover(attemptKey) {
      const current = handover;
      if (current?.attemptKey !== attemptKey) return;
      const seen = new Set(Array.from({ length: current.nextPart }, (_, index) => index));
      const held = [...current.parts.values()].sort((a, b) => a.index - b.index);
      const restored = held.flatMap((part) => (part.final === true ? [] : part.payloads));
      for (const part of held) seen.add(part.index);
      insert(current.index, restored);
      lateParts.set(attemptKey, seen);
      observe(interruptHandlers, restored, isInterrupt);
      openHandover();
    },
    whenBlockedOnHandover() {
      return wait(blockedWaiters);
    },
    whenArrival() {
      return wait(arrivalWaiters);
    },
    get takenOver() {
      return takenOver && sources.length === 0;
    },
    claimSessionHook,
    async claimSessionHooks(tokens, options = {}) {
      if (options.handover !== undefined)
        handover = {
          attemptKey: options.handover,
          index: queue.length,
          nextPart: 0,
          parts: new Map(),
        };
      const outcomes = await Promise.allSettled(
        [...new Set(tokens)].map((token) => claimSessionHook(token, options)),
      );
      for (const outcome of outcomes) if (outcome.status === "rejected") throw outcome.reason;
    },
    async whenTakenOver(signal) {
      signal?.addEventListener("abort", notify, { once: true });
      while (sources.length > 0 || !takenOver) {
        throwIfFailed();
        if (stopped) throw new Error("The session inbox was disposed before a takeover.");
        if (signal?.aborted === true) throw signal.reason;
        await wait(waiters);
      }
    },
    async next() {
      while (true) {
        throwIfFailed();
        if (hasReadable()) return queue.shift();
        if (closed()) return undefined;
        blockedOnHandover();
        await wait(waiters);
      }
    },
    drain() {
      throwIfFailed();
      return gated() ? [] : queue.splice(0);
    },
    takeLeading<T extends SessionInboxPayload>(
      accepts: (payload: SessionInboxPayload) => payload is T,
    ): T[] {
      throwIfFailed();
      const taken: T[] = [];
      if (gated()) return taken;
      for (let next = queue[0]; next !== undefined && accepts(next); next = queue[0]) {
        taken.push(next);
        queue.shift();
      }
      return taken;
    },
    hasPending() {
      throwIfFailed();
      return hasReadable();
    },
    async whenPending() {
      while (failure === undefined && !hasReadable() && !closed()) {
        blockedOnHandover();
        await wait(waiters);
      }
    },
    onInterrupt(handler) {
      interruptHandlers.add(handler);
      return () => interruptHandlers.delete(handler);
    },
    onDelivery(handler) {
      deliveryHandlers.add(handler);
      if (!gated()) for (const payload of queue) if (isDelivery(payload)) handler(payload);
      return () => deliveryHandlers.delete(handler);
    },
    restore(payloads) {
      if (sources.length === 0)
        throw new Error("Cannot restore session commands before reclaiming the session hooks.");
      queue.unshift(...payloads);
      if (handover !== undefined) handover.index += payloads.length;
      notify();
    },
    async dispose() {
      await stop();
    },
  };
}

export function isWorkflowMessage(value: SessionInboxPayload): value is WorkflowToolRunMessage {
  return (
    value.kind === "agent-started" ||
    value.kind === "agent-sent" ||
    value.kind === "started" ||
    value.kind === "report" ||
    value.kind === "reply" ||
    value.kind === "request" ||
    value.kind === "withdraw" ||
    value.kind === "usage" ||
    value.kind === "outcome"
  );
}
