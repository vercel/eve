import { onMount } from "svelte";
import { createSubscriber } from "svelte/reactivity";

import type { SessionStoreSnapshot } from "#client/session-store.js";
import type { ClientSessionState } from "#client/types.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import {
  createSessionStoreBinding,
  type EveAgentCommands,
  type UseEveAgentOptions,
  type UseEveAgentStatus,
} from "#ui/session-store-binding.js";

export type {
  PrepareSend,
  UseEveAgentOptions,
  UseEveAgentSnapshot,
  UseEveAgentStatus,
} from "#ui/session-store-binding.js";

/**
 * Reactive return value from `useEveAgent`.
 *
 * The state properties are Svelte 5 rune-friendly getters. Read them from a
 * template, `$derived`, or `$effect` and Svelte will update when eve streams
 * new events.
 */
export interface UseEveAgentReturn extends EveAgentCommands {
  /** Rendered messages, local answers, native lifecycle tables, and followed agents. */
  readonly messages: SessionStoreSnapshot["messages"];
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
 * Svelte 5 binding that drives an eve session and projects its events into
 * rune-friendly reactive data.
 *
 * The conversation's `messages`, `agents`, and `view` are exposed
 * directly; derive anything else from `events`.
 * Configuration is read once; create a new binding to change base URL or session.
 */
export function useEveAgent(options: UseEveAgentOptions = {}): UseEveAgentReturn {
  const binding = createSessionStoreBinding(options);
  const subscribe = createSubscriber((update) => {
    if (!("window" in globalThis)) return;
    return binding.subscribe(() => update());
  });
  if ("window" in globalThis) onMount(() => binding.mount());
  const state = () => {
    subscribe();
    return binding.snapshot();
  };

  return {
    ...binding.commands,
    get messages() {
      return state().messages;
    },
    get agents() {
      return state().agents;
    },
    get view() {
      return state().view;
    },
    get error() {
      return state().error;
    },
    get events() {
      return state().events;
    },
    get session() {
      return state().session;
    },
    get status() {
      return state().status;
    },
  };
}
