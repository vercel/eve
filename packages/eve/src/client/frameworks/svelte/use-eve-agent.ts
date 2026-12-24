import type { SessionStreamEvent } from "#protocol/session-event.js";
import type { AppDataMap } from "#protocol/session-projection/public-view.js";
import { onMount } from "svelte";
import { createSubscriber } from "svelte/reactivity";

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
  createEveAgentController,
  type EveAgentController,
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
 * Immutable point-in-time view of an eve agent session: the conversation (`messages`,
 * `agents`, `view`), the last `error`, the raw `events` stream, the
 * `session` cursor, and `status`.
 * `useEveAgent` passes this snapshot to the `onFinish` callback.
 */
export type UseEveAgentSnapshot<TData extends AppDataMap = AppDataMap> = EveAgentSnapshot<TData>;

/**
 * Reactive return value from `useEveAgent`.
 *
 * The state properties are Svelte 5 rune-friendly getters. Read them from a
 * template, `$derived`, or `$effect` and Svelte will update when eve streams
 * new events.
 */
export interface UseEveAgentReturn<TData extends AppDataMap = AppDataMap> extends EveAgentCommands {
  /** Rendered messages, local answers, native lifecycle tables, and followed agents. */
  readonly messages: SessionStoreSnapshot<TData>["messages"];
  readonly agents: SessionStoreSnapshot["agents"];
  /** Last transport-level error, or `undefined` when healthy. */
  readonly error: Error | undefined;
  readonly view: SessionStoreSnapshot["view"];
  /** Raw server events received during this session (authoritative stream). */
  readonly events: readonly SessionStreamEvent[];
  /** Current session identity and stream cursor. */
  readonly session: ClientSessionState | undefined;
  /**
   * Outstanding work: `"idle"`, `"resuming"` (catching up on an attached session), or `"busy"`.
   * Read `activeTurn(view)` for turn openness. Failures are reported separately in `error`.
   */
  readonly status: UseEveAgentStatus;
}

/**
 * Configuration for a Svelte eve agent session.
 *
 * Read once when `useEveAgent` creates its store; create a new binding to
 * change base URL or session. To rotate credentials or headers without
 * recreating the binding, pass function values to `auth` or `headers`, which
 * the client resolves before each HTTP request.
 */
export interface UseEveAgentOptions<
  TData extends AppDataMap = AppDataMap,
> extends EveAgentBindingOptions<TData> {}

class SvelteEveAgent<TData extends AppDataMap = AppDataMap> implements UseEveAgentReturn<TData> {
  #snapshot: SessionStoreSnapshot<TData>;
  readonly #controller: EveAgentController<TData>;
  readonly #subscribe: () => void;

  constructor(controller: EveAgentController<TData>) {
    this.#controller = controller;
    this.#snapshot = controller.snapshot();
    this.#subscribe = createSubscriber((update) => {
      if (!("window" in globalThis)) return;

      const unsubscribe = controller.subscribe(() => {
        this.#snapshot = controller.snapshot();
        update();
      });

      return () => {
        unsubscribe();
      };
    });
  }

  get messages(): SessionStoreSnapshot<TData>["messages"] {
    this.#subscribe();
    return this.#snapshot.messages;
  }

  get agents(): SessionStoreSnapshot["agents"] {
    this.#subscribe();
    return this.#snapshot.agents;
  }

  get view(): SessionStoreSnapshot["view"] {
    this.#subscribe();
    return this.#snapshot.view;
  }

  get error(): Error | undefined {
    this.#subscribe();
    return this.#snapshot.error;
  }

  get events(): readonly SessionStreamEvent[] {
    this.#subscribe();
    return this.#snapshot.events;
  }

  get session(): ClientSessionState | undefined {
    this.#subscribe();
    return this.#snapshot.session;
  }

  get status(): UseEveAgentStatus {
    this.#subscribe();
    return this.#snapshot.status;
  }

  get cancel(): EveAgentCommands["cancel"] {
    return this.#controller.commands.cancel;
  }

  get follow(): EveAgentCommands["follow"] {
    return this.#controller.commands.follow;
  }

  get resume(): EveAgentCommands["resume"] {
    return this.#controller.commands.resume;
  }

  get prewarm(): EveAgentCommands["prewarm"] {
    return this.#controller.commands.prewarm;
  }

  get newSession(): EveAgentCommands["newSession"] {
    return this.#controller.commands.newSession;
  }

  get replaceSession(): EveAgentCommands["replaceSession"] {
    return this.#controller.commands.replaceSession;
  }

  get end(): EveAgentCommands["end"] {
    return this.#controller.commands.end;
  }

  get clear(): EveAgentCommands["clear"] {
    return this.#controller.commands.clear;
  }

  get compact(): EveAgentCommands["compact"] {
    return this.#controller.commands.compact;
  }

  get send(): EveAgentCommands["send"] {
    return this.#controller.commands.send;
  }

  get respond(): EveAgentCommands["respond"] {
    return this.#controller.commands.respond;
  }
}

/**
 * Svelte 5 binding that drives an eve session and projects its events into
 * rune-friendly reactive data.
 *
 * The conversation's `messages`, `agents`, and `view` are exposed
 * directly; derive anything else from `events`.
 * Configuration is read once; create a new binding to change base URL or session.
 */
export function useEveAgent<TData extends AppDataMap = AppDataMap>(
  options: UseEveAgentOptions<TData> = {},
): UseEveAgentReturn<TData> {
  const controller = createEveAgentController<TData>(options, { prewarmInStore: true });
  if ("window" in globalThis) {
    onMount(() => {
      controller.start();
      if (options.resume) void controller.resumeOnMount().catch(() => {});
      return () => controller.stop();
    });
  }

  return new SvelteEveAgent<TData>(controller);
}
