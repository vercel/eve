import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import {
  createSessionStoreBinding,
  type EveAgentCommands,
  type SessionStoreBinding,
  type UseEveAgentOptions,
  type UseEveAgentSnapshot,
} from "#ui/session-store-binding.js";

export type {
  PrepareSend,
  UseEveAgentOptions,
  UseEveAgentSnapshot,
  UseEveAgentStatus,
} from "#ui/session-store-binding.js";

/**
 * Snapshot plus commands returned by `useEveAgent`.
 */
export interface UseEveAgentReturn extends UseEveAgentSnapshot, EveAgentCommands {}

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
 * when the store is created; remount to change them. `prewarm` and lifecycle
 * callbacks (`onError`, `onEvent`, `onFinish`, `onSessionChange`, `prepareSend`)
 * and `followWhile` refresh on every render.
 */
export function useEveAgent(options: UseEveAgentOptions = {}): UseEveAgentReturn {
  const [prewarmGeneration, setPrewarmGeneration] = useState(0);
  const bindingRef = useRef<SessionStoreBinding | undefined>(undefined);
  if (bindingRef.current === undefined) {
    bindingRef.current = createSessionStoreBinding(options, {
      autoPrewarm: false,
      onNewSession: () => setPrewarmGeneration((generation) => generation + 1),
    });
  }
  const binding = bindingRef.current;
  binding.sync(options);

  const snapshot = useSyncExternalStore(binding.subscribe, binding.snapshot, binding.snapshot);
  useEffect(() => binding.mount({ defer: true }), [binding]);
  useEffect(
    () => binding.prewarmOnMount({ defer: true }),
    [binding, prewarmGeneration, options.prewarm],
  );

  return useMemo(() => ({ ...snapshot, ...binding.commands }), [binding, snapshot]);
}
