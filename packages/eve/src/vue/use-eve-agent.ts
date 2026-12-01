import { computed, onScopeDispose, shallowRef, type ComputedRef } from "vue";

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
 */
export interface UseEveAgentReturn extends EveAgentCommands {
  /** Rendered messages, local answers, native lifecycle tables, and followed agents. */
  readonly messages: ComputedRef<SessionStoreSnapshot["messages"]>;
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
 * Vue composable that drives one eve session and projects its event stream into
 * reactive UI state.
 *
 * Returns reactive refs for the conversation (`messages`, `agents`, `view`) and for `error`,
 * `events`, `session`, and `status`, plus `prewarm`, `send`, `respond`, `resume`, `cancel`,
 * `newSession`, and `end`. Configuration is read once on store creation;
 * remount to change it. On scope dispose, the in-flight request is detached and
 * the store unsubscribed.
 */
export function useEveAgent(options: UseEveAgentOptions = {}): UseEveAgentReturn {
  const binding = createSessionStoreBinding(options);
  const snapshot = shallowRef<SessionStoreSnapshot>(binding.snapshot());

  if ("window" in globalThis) {
    const unsubscribe = binding.subscribe((next) => {
      snapshot.value = next;
    });
    const release = binding.mount();
    onScopeDispose(() => {
      unsubscribe();
      release();
    });
  }

  return {
    ...binding.commands,
    messages: computed(() => snapshot.value.messages),
    agents: computed(() => snapshot.value.agents),
    view: computed(() => snapshot.value.view),
    error: computed(() => snapshot.value.error),
    events: computed(() => snapshot.value.events),
    session: computed(() => snapshot.value.session),
    status: computed(() => snapshot.value.status),
  };
}
