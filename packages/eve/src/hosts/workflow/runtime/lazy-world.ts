import { eveGlobal } from "#shared/eve-global.js";

interface LazyWorkflowWorldState {
  initialized: boolean;
  initializer: (() => Promise<unknown>) | undefined;
  pending: Promise<unknown> | undefined;
}

function lazyWorldState(): LazyWorkflowWorldState {
  return eveGlobal("eve.lazy-workflow-world", () => ({
    initialized: false,
    initializer: undefined,
    pending: undefined,
  }));
}

export function registerLazyWorkflowWorld(initializer: () => Promise<unknown>): void {
  const state = lazyWorldState();
  state.initializer = initializer;
  state.pending = undefined;
  state.initialized = false;
}

export async function ensureLazyWorkflowWorldInstalled(): Promise<void> {
  const state = lazyWorldState();
  if (state.initialized || state.initializer === undefined) return;
  state.pending ??= state.initializer().then(
    () => {
      state.initialized = true;
    },
    (error) => {
      state.pending = undefined;
      throw error;
    },
  );
  await state.pending;
}

export function isLazyWorkflowWorldInstalled(): boolean {
  const state = lazyWorldState();
  return state.initialized || state.initializer === undefined;
}
