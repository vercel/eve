import { createMemo, createSignal, getOwner, onCleanup, onSettled, type Accessor } from "solid-js";

import { type SessionStoreSnapshot } from "#client/session-store.js";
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
 * The state fields are Solid accessors. Call them inside JSX, `createMemo`, or
 * `createEffect` and Solid tracks them as eve streams new events.
 */
export interface UseEveAgentReturn extends EveAgentCommands {
  /** Rendered messages, local answers, native lifecycle tables, and followed agents. */
  readonly messages: Accessor<SessionStoreSnapshot["messages"]>;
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
export function useEveAgent(options: UseEveAgentOptions = {}): UseEveAgentReturn {
  const binding = createSessionStoreBinding(options);
  if (getOwner() === null) {
    throw new Error(
      "useEveAgent() must run inside a component or createRoot(). To share one conversation, create it inside createRoot() or a context provider.",
    );
  }

  const [snapshot, setSnapshot] = createSignal(binding.snapshot(), { ownedWrite: true });
  const unsubscribe = binding.subscribe(setSnapshot);
  onCleanup(() => {
    unsubscribe();
    binding.detach();
  });
  onSettled(() => binding.mount());

  return {
    ...binding.commands,
    messages: createMemo(() => snapshot().messages),
    agents: createMemo(() => snapshot().agents),
    view: createMemo(() => snapshot().view),
    error: createMemo(() => snapshot().error),
    events: createMemo(() => snapshot().events),
    session: createMemo(() => snapshot().session),
    status: createMemo(() => snapshot().status),
  };
}
