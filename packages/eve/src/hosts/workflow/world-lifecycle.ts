import { eveGlobal } from "#shared/eve-global.js";

interface WorkflowWorldLifecycleState {
  closer: (() => Promise<void>) | undefined;
  loadPromise: Promise<void> | undefined;
  loader: (() => Promise<unknown>) | undefined;
}

function lifecycleState(): WorkflowWorldLifecycleState {
  return eveGlobal("eve.workflow-world-lifecycle", () => ({
    closer: undefined,
    loadPromise: undefined,
    loader: undefined,
  }));
}

export function registerWorkflowWorldLoader(loader: () => Promise<unknown>): void {
  const state = lifecycleState();
  state.loader = loader;
  state.loadPromise = undefined;
  state.closer = undefined;
}

export async function ensureWorkflowWorldInstalled(): Promise<void> {
  const state = lifecycleState();
  const loader = state.loader;
  if (loader === undefined) return;
  state.loadPromise ??= Promise.resolve(loader()).then(
    () => undefined,
    (error) => {
      state.loadPromise = undefined;
      throw error;
    },
  );
  await state.loadPromise;
}

export function registerWorkflowWorldCloser(closer: () => Promise<void>): void {
  lifecycleState().closer = closer;
}

export async function closeInstalledWorkflowWorld(): Promise<void> {
  const state = lifecycleState();
  if (state.loadPromise !== undefined) {
    await state.loadPromise.catch(() => undefined);
    state.loadPromise = undefined;
  }
  const closer = state.closer;
  state.closer = undefined;
  if (closer !== undefined) {
    await closer();
  }
}
