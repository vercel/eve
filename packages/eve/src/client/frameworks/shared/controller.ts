import type { AppDataMap } from "#protocol/session-projection/public-view.js";
import {
  attachSessionStore,
  detachSessionStore,
  SessionStore,
  type SessionStoreSnapshot,
} from "#client/session-store.js";
import { resolveEveAgentBaseUrl } from "#client/agent-base-url.js";
import { isAbortError } from "#client/session-store-helpers.js";
import type { SessionSnapshot } from "#client/types.js";
import type {
  EveAgentBindingOptions,
  EveAgentCommands,
} from "#client/frameworks/shared/options.js";

export function assertResumePrecondition(
  options: Pick<EveAgentBindingOptions, "resume" | "initialSession" | "session">,
): void {
  if (options.resume && options.initialSession === undefined && options.session === undefined) {
    throw new Error("useEveAgent({ resume: true }) requires initialSession or session.");
  }
}

export interface EveAgentBindingPolicy {
  readonly liveOptions?: boolean;
  readonly prewarmInStore?: boolean;
}

export interface EveAgentController<TData extends AppDataMap = AppDataMap> {
  readonly store: SessionStore<TData>;
  readonly commands: EveAgentCommands;
  subscribe(listener: () => void): () => void;
  snapshot(): SessionStoreSnapshot<TData>;
  refresh(options: EveAgentBindingOptions<TData>): void;
  start(): void;
  stop(): void;
  resumeOnMount(): Promise<void>;
  cancelMountResume(): void;
  readonly mountResumePending: boolean;
}

export function createEveAgentController<TData extends AppDataMap = AppDataMap>(
  initial: EveAgentBindingOptions<TData>,
  policy: EveAgentBindingPolicy = {},
): EveAgentController<TData> {
  assertResumePrecondition(initial);
  const liveOptions = policy.liveOptions === true;
  const prewarmInStore = policy.prewarmInStore !== false;
  let current = initial;
  let mountResumePending = initial.resume === true;
  let activeMountResume: Promise<void> | undefined;
  let stopGeneration = 0;

  const store = new SessionStore<TData>({
    auth: initial.auth,
    credentials: initial.credentials,
    headers: initial.headers,
    redirect: initial.redirect,
    operationId: initial.operationId,
    baseUrl: resolveEveAgentBaseUrl({ agent: initial.agent, baseUrl: initial.baseUrl }),
    fetch: liveOptions
      ? (input, init) => {
          const fetchImpl = current.fetch ?? globalThis.fetch;
          return fetchImpl(input, init);
        }
      : initial.fetch,
    initialEvents: initial.initialEvents,
    initialSession: initial.initialSession,
    optimistic: initial.optimistic,
    followAgents: initial.followAgents,
    followWhile: liveOptions
      ? (view) => current.followWhile?.(view) ?? true
      : (view) => initial.followWhile?.(view) ?? true,
    prewarm: prewarmInStore ? initial.prewarm : undefined,
    session: initial.session,
  });

  const applyCallbacks = (next: EveAgentBindingOptions<TData>): void => {
    store.setCallbacks({
      onData: next.onData,
      onError: next.onError,
      onEvent: next.onEvent,
      onFinish: next.onFinish,
      onSessionChange: next.onSessionChange,
      prepareSend: next.prepareSend,
    });
  };
  applyCallbacks(initial);

  const cancelMountResume = (): void => {
    mountResumePending = false;
    activeMountResume = undefined;
  };

  const commands: EveAgentCommands = {
    cancel: () => store.cancel(),
    end: () => store.end(),
    clear: () => store.clear(),
    compact: () => store.compact(),
    prewarm: () => store.prewarm(),
    resume: () => store.resume(),
    follow: (receipt) => store.follow(receipt),
    send: (message, options) => store.send({ ...options, message }),
    respond: (answers, options) => store.send({ ...options, answers }),
    newSession: () => {
      cancelMountResume();
      store.newSession();
    },
    replaceSession: (snapshot: SessionSnapshot, options) => {
      const previous = store.snapshot;
      const result = store.replaceSession(snapshot, options);
      if (store.snapshot !== previous) cancelMountResume();
      return result;
    },
  };

  return {
    store,
    commands,
    subscribe: (listener) => store.subscribe(listener),
    snapshot: () => store.snapshot,
    refresh: (next) => {
      current = next;
      applyCallbacks(next);
    },
    start: () => attachSessionStore(store),
    stop: () => {
      stopGeneration += 1;
      detachSessionStore(store);
    },
    resumeOnMount: () => {
      if (!mountResumePending || initial.resume !== true) return Promise.resolve();
      const generation = stopGeneration;
      const promise = store.resume();
      activeMountResume = promise;
      return promise.then(
        () => {
          if (activeMountResume === promise) {
            activeMountResume = undefined;
            mountResumePending = false;
          }
        },
        (error: unknown) => {
          if (activeMountResume === promise) {
            activeMountResume = undefined;
            if (stopGeneration === generation && !isAbortError(error)) {
              mountResumePending = false;
            }
          }
          throw error;
        },
      );
    },
    cancelMountResume,
    get mountResumePending() {
      return mountResumePending;
    },
  };
}
