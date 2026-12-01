import { createPrompter } from "#setup/prompter.js";
import { WizardCancelledError } from "#setup/step.js";

import type { RemoteAuthFlow } from "./remote-auth.js";
import type { RemoteAuthCompletion, RemoteConnectionController } from "./remote-connection.js";
import type { SetupFlowRenderer } from "./setup-flow.js";

export async function prepareRemoteTuiAccess(input: {
  connection: RemoteConnectionController;
  renderer: SetupFlowRenderer;
  signal?: AbortSignal;
  runAuthFlow?: RemoteAuthFlow;
}): Promise<RemoteAuthCompletion | undefined> {
  const { connection, renderer } = input;
  const { connection: state, target } = connection.current();
  if (
    state.state !== "auth-required" ||
    state.challenge.kind !== "vercel-deployment-protection" ||
    input.signal?.aborted
  ) {
    return;
  }

  const controller = new AbortController();
  const signal = input.signal
    ? AbortSignal.any([input.signal, controller.signal])
    : controller.signal;
  renderer.begin("Deployment access");
  const interrupt = renderer.waitForInterrupt();
  try {
    return await renderer.withInheritedStdio(async () => {
      const execution = connection.authenticate(async (runSignal) => {
        const runAuthFlow =
          input.runAuthFlow ?? (await import("./remote-auth.js")).runRemoteAuthFlow;
        if (runSignal.aborted) return { kind: "cancelled", completedMutations: [] };
        return runAuthFlow({
          workspaceRoot: target.workspaceRoot,
          serverUrl: target.serverUrl,
          configureTrustedSources: true,
          prompter: createPrompter({ ...renderer.prompterStreams(), escapeCancels: true }),
          signal: runSignal,
        });
      }, signal);
      const outcome = await Promise.race([
        execution.then((result) => ({ kind: "settled" as const, result })),
        interrupt.promise.then(() => ({ kind: "interrupted" as const })),
      ]);
      if (outcome.kind === "settled") return outcome.result;
      controller.abort(new WizardCancelledError());
      return await execution;
    });
  } finally {
    interrupt.dispose();
    renderer.setStatus(undefined);
    renderer.end({ preserveDiagnostics: false });
  }
}
