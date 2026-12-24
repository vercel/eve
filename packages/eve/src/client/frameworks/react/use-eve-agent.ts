import type { AppDataMap } from "#protocol/session-projection/public-view.js";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import type {
  EveAgentBindingOptions,
  EveAgentCommands,
  EveAgentSnapshot,
  EveAgentStatus,
  PrepareSend,
  ReplaceSessionOptions,
  SessionSnapshot,
} from "#client/frameworks/shared/options.js";
import {
  createEveAgentController,
  type EveAgentController,
} from "#client/frameworks/shared/controller.js";
import type { Delivery } from "#shared/delivery.js";
import type { MessageContent } from "#shared/message-content.js";
import type { SendTurnOptions } from "#client/types.js";

export type { PrepareSend, ReplaceSessionOptions, SessionSnapshot };

/**
 * Outstanding work this binding has observed or still owes. Failures are reported separately in
 * `error`.
 *
 * - `"idle"`: no command, answer, or followed receipt is pending, and the last observed view is
 *   idle. A turn waiting only on a person can still be open; read `activeTurn(view)`.
 * - `"resuming"`: catching up on an attached session; submission is disabled.
 * - `"busy"`: a send, answer, or control command is pending, a followed receipt has not settled,
 *   or the session has running or queued work.
 *
 * After `followWhile` closes the stream, `status` reflects the last observed view, not the
 * current server state.
 */
export type UseEveAgentStatus = EveAgentStatus;

/**
 * Snapshot of an eve agent session: the conversation (`messages`, `agents`, `view`),
 * `events` (the authoritative server stream), `session` (resumable cursor),
 * `status`, and `error`.
 */
export type UseEveAgentSnapshot<TData extends AppDataMap = AppDataMap> = EveAgentSnapshot<TData>;

/**
 * Snapshot plus commands returned by `useEveAgent`.
 */
export interface UseEveAgentReturn<TData extends AppDataMap = AppDataMap>
  extends UseEveAgentSnapshot<TData>, EveAgentCommands {
  /** Resets the session: detaches any local stream and clears events and projected data. */
  readonly newSession: () => void;
  /** Resolves on acceptance. Use `turnPolicy` to steer or queue during a running turn. */
  readonly send: <TOutput = unknown>(
    message: MessageContent,
    options?: SendTurnOptions<TOutput>,
  ) => Promise<Delivery<TOutput>>;
}

/**
 * Configuration for creating or binding a React eve agent session.
 *
 * Session configuration is read when the hook creates its internal store;
 * remount the component to point at a different base URL or session.
 * Lifecycle callbacks update on every render.
 *
 * For credentials or headers that must change without remounting, pass function
 * values to `auth` or `headers`; the client resolves those before each request.
 */
export interface UseEveAgentOptions<
  TData extends AppDataMap = AppDataMap,
> extends EveAgentBindingOptions<TData> {
  /**
   * Custom fetch implementation for HTTP requests and streams. Defaults to
   * `globalThis.fetch`. Refreshes on every render so inline wrappers and
   * updated transports take effect without recreating the session store.
   * Ignored when `session` is supplied.
   */
  readonly fetch?: typeof fetch;
  /**
   * Create a session or prepare its existing idle owner when true. React observes
   * this value across renders; changing it from false to true prepares the current
   * session, and `newSession()` checks the latest rendered value before preparing
   * the next session.
   *
   * Changing the value to false does not discard an existing session or abort
   * session creation already in flight.
   *
   * @default false
   */
  readonly prewarm?: boolean;
}

/**
 * React hook that drives an eve session and projects its event stream into UI data.
 *
 * Returns the current snapshot (the conversation's `messages`, `agents`, and `view`, plus
 * `events`, `session`, `status`, and `error`) and the commands `prewarm`, `send`, `respond`,
 * `resume`, `cancel`, `newSession`, and `end`. Read lifecycle from `view` with selectors
 * from `eve/events`.
 *
 * Session-shaping options (`baseUrl`, `session`, `initialEvents`,
 * `initialSession`, `auth`, `headers`, `optimistic`, `resume`) are read once
 * when the store is created; remount to change them. `prewarm`, `fetch`,
 * lifecycle callbacks (`onError`, `onEvent`, `onFinish`, `onSessionChange`,
 * `prepareSend`), and `followWhile` refresh on every render.
 */
export function useEveAgent<TData extends AppDataMap = AppDataMap>(
  options: UseEveAgentOptions<TData> = {},
): UseEveAgentReturn<TData> {
  const controllerRef = useRef<EveAgentController<TData> | undefined>(undefined);
  const mountedRef = useRef(false);
  const resumeOnMountRef = useRef(options.resume ?? false);
  const [autoResumePending, setAutoResumePending] = useState(resumeOnMountRef.current);
  const [prewarmResetGeneration, setPrewarmResetGeneration] = useState(0);
  const shouldPrewarm = options.prewarm ?? false;

  if (!controllerRef.current) {
    controllerRef.current = createEveAgentController<TData>(options, {
      liveOptions: true,
      prewarmInStore: false,
    });
  }

  const controller = controllerRef.current;
  controller.refresh(options);

  const snapshot = useSyncExternalStore(
    controller.subscribe,
    controller.snapshot,
    controller.snapshot,
  );

  useEffect(() => {
    mountedRef.current = true;
    const timeout = setTimeout(() => controller.start(), 0);
    return () => {
      mountedRef.current = false;
      clearTimeout(timeout);
      queueMicrotask(() => {
        if (!mountedRef.current) controller.stop();
      });
    };
  }, [controller]);

  useEffect(() => {
    if (!shouldPrewarm) return;
    const timeout = setTimeout(() => void controller.commands.prewarm().catch(() => {}), 0);
    return () => clearTimeout(timeout);
  }, [prewarmResetGeneration, shouldPrewarm, controller]);

  useEffect(() => {
    if (!resumeOnMountRef.current) return;
    let active = true;
    const finish = () => {
      if (active) setAutoResumePending(false);
    };
    const timeout = setTimeout(() => {
      if (!controller.mountResumePending) {
        finish();
        return;
      }
      void controller.resumeOnMount().then(finish, finish);
    }, 0);
    return () => {
      active = false;
      clearTimeout(timeout);
    };
  }, [controller]);

  const commands = useMemo<EveAgentCommands>(
    () => ({
      ...controller.commands,
      newSession: () => {
        setAutoResumePending(false);
        controller.commands.newSession();
        setPrewarmResetGeneration((generation) => generation + 1);
      },
      replaceSession: (nextSnapshot, replaceOptions) => {
        const result = controller.commands.replaceSession(nextSnapshot, replaceOptions);
        if (!controller.mountResumePending) setAutoResumePending(false);
        return result;
      },
    }),
    [controller],
  );

  const visibleSnapshot =
    autoResumePending && snapshot.status === "idle"
      ? { ...snapshot, status: "resuming" as const }
      : snapshot;

  return useMemo(() => ({ ...visibleSnapshot, ...commands }), [commands, visibleSnapshot]);
}
