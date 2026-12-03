import type * as RunModule from "#compiled/run/index.js";

type WorkflowSandboxModule = Pick<
  typeof RunModule,
  "createRunner" | "createSignedContinuationCodec" | "getHostFunctionContext" | "RunError"
>;

let installedWorkflowSandboxModule: WorkflowSandboxModule | undefined;
let installedWorkflowSandboxLoader: (() => Promise<WorkflowSandboxModule>) | undefined;

export function installWorkflowSandboxModule(module: WorkflowSandboxModule): () => void {
  const previous = installedWorkflowSandboxModule;
  installedWorkflowSandboxModule = module;
  return () => {
    if (installedWorkflowSandboxModule === module) {
      installedWorkflowSandboxModule = previous;
    }
  };
}

export function installWorkflowSandboxLoader(
  loader: () => Promise<WorkflowSandboxModule>,
): () => void {
  const previousLoader = installedWorkflowSandboxLoader;
  const previousModule = installedWorkflowSandboxModule;
  installedWorkflowSandboxLoader = loader;
  return () => {
    if (installedWorkflowSandboxLoader === loader) {
      installedWorkflowSandboxLoader = previousLoader;
      installedWorkflowSandboxModule = previousModule;
    }
  };
}

export async function loadWorkflowSandboxModule(): Promise<WorkflowSandboxModule> {
  if (installedWorkflowSandboxModule !== undefined) {
    return installedWorkflowSandboxModule;
  }
  if (installedWorkflowSandboxLoader !== undefined) {
    installedWorkflowSandboxModule = await installedWorkflowSandboxLoader();
    return installedWorkflowSandboxModule;
  }
  throw new Error(
    "The workflow program runtime is not installed in this server. eve installs it only for agents whose manifest declares a generated-program tool; rebuild with `eve build` after adding one.",
  );
}
