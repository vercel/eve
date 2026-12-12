let workflowWorldLoader: (() => Promise<unknown>) | undefined;
let workflowWorldLoadPromise: Promise<void> | undefined;
let workflowWorldCloser: (() => Promise<void>) | undefined;

export function registerWorkflowWorldLoader(loader: () => Promise<unknown>): void {
  workflowWorldLoader = loader;
  workflowWorldLoadPromise = undefined;
}

export async function ensureWorkflowWorldInstalled(): Promise<void> {
  const loader = workflowWorldLoader;
  if (loader === undefined) return;
  workflowWorldLoadPromise ??= Promise.resolve(loader()).then(
    () => undefined,
    (error) => {
      workflowWorldLoadPromise = undefined;
      throw error;
    },
  );
  await workflowWorldLoadPromise;
}

export function registerWorkflowWorldCloser(closer: () => Promise<void>): void {
  workflowWorldCloser = closer;
}

export async function closeInstalledWorkflowWorld(): Promise<void> {
  const closer = workflowWorldCloser;
  workflowWorldCloser = undefined;
  if (closer !== undefined) {
    await closer();
  }
}

export function resetWorkflowWorldLifecycleForTesting(): void {
  workflowWorldLoader = undefined;
  workflowWorldLoadPromise = undefined;
  workflowWorldCloser = undefined;
}
