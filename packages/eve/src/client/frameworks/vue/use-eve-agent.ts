import type { SessionStreamEvent } from "#protocol/session-event.js";
import type { AppDataMap } from "#protocol/session-projection/public-view.js";
import type { MessageContent } from "#shared/message-content.js";
import { shallowRef, computed, onScopeDispose, type ComputedRef } from "vue";

import type { ClientSession } from "#client/session.js";
import type { SessionStoreSnapshot } from "#client/session-store.js";
import type { ClientSessionState, RespondTurnOptions, SendTurnOptions } from "#client/types.js";
import type {
  EveAgentBindingOptions,
  EveAgentCommands,
  EveAgentSnapshot,
  EveAgentStatus,
  PrepareSend,
  ReplaceSessionOptions,
  SessionSnapshot,
} from "#client/frameworks/shared/options.js";
import { createEveAgentController } from "#client/frameworks/shared/controller.js";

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
 * the same fields as individual reactive refs on its return value.
 */
export type UseEveAgentSnapshot<TData extends AppDataMap = AppDataMap> = EveAgentSnapshot<TData>;

/**
 * Reactive return value from `useEveAgent`.
 */
export interface UseEveAgentReturn<TData extends AppDataMap = AppDataMap> extends EveAgentCommands {
  /** Rendered messages, local answers, native lifecycle tables, and followed agents. */
  readonly messages: ComputedRef<SessionStoreSnapshot<TData>["messages"]>;
  readonly agents: ComputedRef<SessionStoreSnapshot["agents"]>;
  /** Last transport-level error, or `undefined` when healthy. */
  readonly error: ComputedRef<Error | undefined>;
  readonly view: ComputedRef<SessionStoreSnapshot["view"]>;
  /** Raw server events from this session (authoritative stream). */
  readonly events: ComputedRef<readonly SessionStreamEvent[]>;
  /** Current session identity and stream cursor. */
  readonly session: ComputedRef<ClientSessionState | undefined>;
  /**
   * Outstanding work: `"idle"`, `"resuming"` (catching up on an attached session), or `"busy"`.
   * Read `activeTurn(view)` for turn openness. Failures are reported separately in `error`.
   */
  readonly status: ComputedRef<UseEveAgentStatus>;
}

/**
 * Configuration for creating or binding a Vue eve agent session.
 *
 * Session configuration and lifecycle callbacks are read once when the
 * composable creates its internal store; remount the component to change them.
 * For credentials or headers that must change without remounting, pass function
 * values to `auth` or `headers`; the client resolves those before each request.
 */
export interface UseEveAgentOptions<
  TData extends AppDataMap = AppDataMap,
> extends EveAgentBindingOptions<TData> {}

/**
 * Vue composable that drives one eve session and projects its event stream into
 * reactive UI state.
 *
 * Returns reactive refs for the conversation (`messages`, `agents`, `view`) and for `error`,
 * `events`, `session`, and `status`, plus `prewarm`, `send`, `respond`, `resume`, `cancel`,
 * `newSession`, and `end`. Configuration is read once on store creation;
 * remount to change it. On scope dispose, the in-flight request is detached and
 * the store unsubscribed.
 */
export function useEveAgent<TData extends AppDataMap = AppDataMap>(
  options: UseEveAgentOptions<TData> = {},
): UseEveAgentReturn<TData> {
  const controller = createEveAgentController<TData>(options, { prewarmInStore: true });
  const snapshot = shallowRef<SessionStoreSnapshot<TData>>(controller.snapshot());
  const deferredResume = shallowRef("window" in globalThis && options.resume === true);

  if ("window" in globalThis) {
    let disposed = false;
    const unsubscribe = controller.subscribe(() => {
      snapshot.value = controller.snapshot();
    });
    queueMicrotask(() => {
      if (disposed) return;
      controller.start();
      if (options.resume) void controller.resumeOnMount().catch(() => {});
      deferredResume.value = false;
    });

    onScopeDispose(() => {
      disposed = true;
      deferredResume.value = false;
      controller.cancelMountResume();
      unsubscribe();
      controller.stop();
    });
  }

  return {
    ...controller.commands,
    newSession: () => {
      deferredResume.value = false;
      controller.commands.newSession();
    },
    replaceSession: (nextSnapshot, replaceOptions) => {
      const result = controller.commands.replaceSession(nextSnapshot, replaceOptions);
      if (!controller.mountResumePending) deferredResume.value = false;
      return result;
    },
    send: <TOutput = unknown>(message: MessageContent, sendOptions?: SendTurnOptions<TOutput>) =>
      deferredResume.value
        ? Promise.reject(new Error("eve session is resuming."))
        : controller.commands.send(message, sendOptions),
    respond: <TOutput = unknown>(
      answers: Parameters<ClientSession["respond"]>[0],
      respondOptions?: RespondTurnOptions<TOutput>,
    ) =>
      deferredResume.value
        ? Promise.reject(new Error("eve session is resuming."))
        : controller.commands.respond(answers, respondOptions),
    messages: computed(() => snapshot.value.messages),
    agents: computed(() => snapshot.value.agents),
    view: computed(() => snapshot.value.view),
    error: computed(() => snapshot.value.error),
    events: computed(() => snapshot.value.events),
    session: computed(() => snapshot.value.session),
    status: computed(() => (deferredResume.value ? "resuming" : snapshot.value.status)),
  };
}
