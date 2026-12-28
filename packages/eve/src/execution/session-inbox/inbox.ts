import type { DeliverPayload, HookPayload, SessionCommand } from "#channel/types.js";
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

export type SessionInboxPayload =
  | SessionFailurePayload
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
  open(
    token: string,
    options: { readonly claimedAtStart: boolean; readonly force?: boolean },
  ): Hook;
  confirm(hook: Hook): Promise<void>;
  dispose(hook: Hook): Promise<void>;
  ownerRunId(): string;
  unwrapPayload?(payload: unknown): readonly SessionInboxPayload[] | undefined;
}

interface Source<Hook extends InboxHook> {
  readonly token: string;
  readonly hook: Hook;
  forceClaimed?: boolean;
  registered?: Promise<void>;
  stopping: boolean;
  closed: boolean;
}

export interface SessionInboxReader {
  next(): Promise<SessionInboxPayload | undefined>;
  drain(): SessionInboxPayload[];
  takeLeading<T extends SessionInboxPayload>(
    accepts: (payload: SessionInboxPayload) => payload is T,
  ): T[];
  hasPending(): boolean;
  whenPending(): Promise<void>;
  onInterrupt(handler: (payload: SessionInboxPayload) => void): () => void;
  onDelivery(handler: (payload: SessionInboxPayload) => void): () => void;
  ownerRunId(): string;
}

export interface SessionHookClaimOptions {
  readonly claimedAtStart?: boolean;
  readonly force?: boolean;
}

export interface SessionInboxOwnership {
  claimSessionHook(token: string, options?: SessionHookClaimOptions): Promise<void>;
  claimSessionHooks(tokens: readonly string[], options?: SessionHookClaimOptions): Promise<void>;
}
export interface SessionInbox extends SessionInboxReader, SessionInboxOwnership {}
export interface SessionInboxHandle extends SessionInbox {
  beginTransfer?(): () => void;
  claimedTokens?(): readonly string[];
  dispose(): Promise<void>;
  hasForceClaimed?(token?: string): boolean;
  reclaimForceClaimed?(): Promise<void>;
}

function isHookForceClaimedError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    error.name === "HookForceClaimedError"
  );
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

export function createSessionInbox<Hook extends InboxHook>(
  transport: SessionInboxTransport<Hook>,
): SessionInboxHandle {
  const sources: Source<Hook>[] = [];
  const queue: SessionInboxPayload[] = [];
  const waiters = new Set<() => void>();
  const interruptHandlers = new Set<(payload: SessionInboxPayload) => void>();
  const deliveryHandlers = new Set<(payload: SessionInboxPayload) => void>();
  let failure: { error: unknown } | undefined;
  let transferring = false;

  const notify = (): void => {
    for (const resolve of waiters) resolve();
    waiters.clear();
  };
  const wait = (): Promise<void> => new Promise((resolve) => waiters.add(resolve));
  const closed = (): boolean =>
    !transferring && sources.every((source) => source.closed || source.stopping);
  const throwIfFailed = (): void => {
    if (failure !== undefined) throw failure.error;
  };
  const observe = (
    handlers: ReadonlySet<(payload: SessionInboxPayload) => void>,
    payload: SessionInboxPayload,
    accepts: (payload: SessionInboxPayload) => boolean,
  ): void => {
    if (accepts(payload)) for (const handler of handlers) handler(payload);
  };

  const pump = async (source: Source<Hook>): Promise<void> => {
    const iterator = source.hook[Symbol.asyncIterator]();
    try {
      while (!source.stopping) {
        const result = await iterator.next();
        if (result.done) break;
        const payload = result.value;
        if (payload.kind === "workflow-batch") {
          queue.push(...payload.messages);
          notify();
          continue;
        }
        const items = transport.unwrapPayload?.(payload) ?? [payload];
        if (items.length === 0) continue;
        queue.push(...items);
        for (const item of items) {
          observe(deliveryHandlers, item, isDelivery);
          observe(interruptHandlers, item, isInterrupt);
        }
        notify();
      }
    } catch (error) {
      if (source.stopping) return;
      if (transferring && isHookForceClaimedError(error)) {
        source.forceClaimed = true;
        return;
      }
      failure = { error };
    } finally {
      source.closed = true;
      notify();
    }
  };

  const stop = async (): Promise<void> => {
    const released = sources.splice(0);
    for (const source of released) source.stopping = true;
    notify();
    await Promise.all(
      released.map(({ forceClaimed, hook }) =>
        forceClaimed ? Promise.resolve() : transport.dispose(hook),
      ),
    );
    queue.splice(0);
    notify();
  };

  const claimSessionHook = async (
    token: string,
    options: SessionHookClaimOptions = {},
  ): Promise<void> => {
    if (!token) throw new Error("A session alias requires a nonempty continuation token.");
    const existing = sources.find((source) => source.token === token);
    if (existing !== undefined) return await existing.registered;
    if (sources.length >= 256) throw new Error("A session may claim at most 256 addresses.");
    const source: Source<Hook> = {
      token,
      hook: transport.open(token, {
        claimedAtStart: options.claimedAtStart === true,
        ...(options.force === true && { force: true }),
      }),
      stopping: false,
      closed: false,
    };
    sources.push(source);
    try {
      source.registered = transport.confirm(source.hook);
      await source.registered;
      void pump(source);
    } catch (error) {
      sources.splice(sources.indexOf(source), 1);
      throw error;
    }
  };

  return {
    ownerRunId: () => transport.ownerRunId(),
    beginTransfer: () => {
      transferring = true;
      return () => {
        if (!transferring) return;
        transferring = false;
        notify();
      };
    },
    claimedTokens: () => sources.map(({ token }) => token),
    claimSessionHook,
    hasForceClaimed: (token?: string) =>
      sources.some(
        (source) => source.forceClaimed === true && (token === undefined || source.token === token),
      ),
    reclaimForceClaimed: async () => {
      const lost: string[] = [];
      for (let i = sources.length - 1; i >= 0; i -= 1) {
        if (sources[i]!.forceClaimed === true) {
          lost.unshift(sources[i]!.token);
          sources.splice(i, 1);
        }
      }
      if (lost.length === 0) return;
      await Promise.allSettled(lost.map((token) => claimSessionHook(token, { force: true })));
    },
    async claimSessionHooks(tokens, options = {}) {
      const outcomes = await Promise.allSettled(
        [...new Set(tokens)].map((token) => claimSessionHook(token, options)),
      );
      for (const outcome of outcomes) if (outcome.status === "rejected") throw outcome.reason;
    },
    async next() {
      while (true) {
        throwIfFailed();
        if (queue.length > 0) return queue.shift();
        if (closed()) return undefined;
        await wait();
      }
    },
    drain() {
      throwIfFailed();
      return queue.splice(0);
    },
    takeLeading<T extends SessionInboxPayload>(
      accepts: (payload: SessionInboxPayload) => payload is T,
    ): T[] {
      throwIfFailed();
      const taken: T[] = [];
      for (let next = queue[0]; next !== undefined && accepts(next); next = queue[0]) {
        taken.push(next);
        queue.shift();
      }
      return taken;
    },
    hasPending() {
      throwIfFailed();
      return queue.length > 0;
    },
    async whenPending() {
      while (failure === undefined && queue.length === 0 && !closed()) {
        await wait();
      }
    },
    onInterrupt(handler) {
      interruptHandlers.add(handler);
      return () => interruptHandlers.delete(handler);
    },
    onDelivery(handler) {
      deliveryHandlers.add(handler);
      for (const payload of queue) if (isDelivery(payload)) handler(payload);
      return () => deliveryHandlers.delete(handler);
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
