import type { SessionStreamEvent } from "#protocol/session-event.js";
import type { AppDataMap } from "#protocol/session-projection/public-view.js";
import { createMemo, createSignal, getOwner, onCleanup, onSettled, type Accessor } from "solid-js";

import type { SessionStoreSnapshot } from "#client/session-store.js";
import type { ClientSessionState } from "#client/types.js";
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
  assertResumePrecondition,
  createEveAgentController,
} from "#client/frameworks/shared/controller.js";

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
 * Point-in-time projected state for an eve agent session: the conversation (`messages`,
 * `agents`, `view`), `error`, `events`, `session`, and `status`.
 *
 * `useEveAgent` passes this shape to callbacks such as `onFinish`, but exposes
 * the same fields as individual Solid accessors on its return value.
 */
export type UseEveAgentSnapshot<TData extends AppDataMap = AppDataMap> = EveAgentSnapshot<TData>;

/**
 * Reactive return value from `useEveAgent`.
 *
 * The state fields are Solid accessors. Call them inside JSX, `createMemo`, or
 * `createEffect` and Solid tracks them as eve streams new events.
 */
export interface UseEveAgentReturn<TData extends AppDataMap = AppDataMap> extends EveAgentCommands {
  /** Rendered messages, local answers, native lifecycle tables, and followed agents. */
  readonly messages: Accessor<SessionStoreSnapshot<TData>["messages"]>;
  readonly agents: Accessor<SessionStoreSnapshot["agents"]>;
  /** Last transport-level error, or `undefined` when healthy. */
  readonly error: Accessor<Error | undefined>;
  readonly view: Accessor<SessionStoreSnapshot["view"]>;
  /** Raw server events from this session (authoritative stream). */
  readonly events: Accessor<readonly SessionStreamEvent[]>;
  /** Current session identity and stream cursor. */
  readonly session: Accessor<ClientSessionState | undefined>;
  /**
   * Outstanding work: `"idle"`, `"resuming"` (catching up on an attached session), or `"busy"`.
   * Read `activeTurn(view())` for turn openness. Failures are reported separately in `error`.
   */
  readonly status: Accessor<UseEveAgentStatus>;
}

/**
 * Configuration for a Solid eve agent session.
 *
 * Read once when `useEveAgent` creates its store; remount the component to
 * change the base URL or session. To rotate credentials or headers without
 * remounting, pass function values to `auth` or `headers`, which the client
 * resolves before each HTTP request.
 */
export interface UseEveAgentOptions<
  TData extends AppDataMap = AppDataMap,
> extends EveAgentBindingOptions<TData> {}

/**
 * Solid 2 primitive that drives one eve session and projects its event stream
 * into Solid accessors.
 *
 * Returns accessors for the conversation (`messages`, `agents`, `view`) and for `error`,
 * `events`, `session`, and `status`, plus `prewarm`, `send`, `respond`, `resume`, `cancel`,
 * `newSession`, and `end`. Call it inside a component or `createRoot()`; it throws without a
 * reactive owner. Configuration is read once; remount to change it. In the browser, the binding
 * connects once the component settles and disconnects when its owner is disposed. During server
 * rendering the accessors return the initial state and nothing connects.
 */
export function useEveAgent<TData extends AppDataMap = AppDataMap>(
  options: UseEveAgentOptions<TData> = {},
): UseEveAgentReturn<TData> {
  assertResumePrecondition(options);
  if (getOwner() === null) {
    throw new Error(
      "useEveAgent() must run inside a component or createRoot(). To share one conversation, create it inside createRoot() or a context provider.",
    );
  }
  const controller = createEveAgentController<TData>(options, { prewarmInStore: true });
  const [snapshot, setSnapshot] = createSignal(controller.snapshot(), { ownedWrite: true });
  const unsubscribe = controller.subscribe(() => setSnapshot(controller.snapshot()));

  onCleanup(() => {
    controller.cancelMountResume();
    unsubscribe();
    controller.stop();
  });
  onSettled(() => {
    controller.start();
    if (options.resume) void controller.resumeOnMount().catch(() => {});
  });

  return {
    ...controller.commands,
    messages: createMemo(() => snapshot().messages),
    agents: createMemo(() => snapshot().agents),
    view: createMemo(() => snapshot().view),
    error: createMemo(() => snapshot().error),
    events: createMemo(() => snapshot().events),
    session: createMemo(() => snapshot().session),
    status: createMemo(() => snapshot().status),
  };
}
