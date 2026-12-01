import { createPrompter } from "#setup/prompter.js";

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

  renderer.begin("Deployment access");
  try {
    return await renderer.withInheritedStdio(async () =>
      connection.authenticate(async (signal) => {
        const runAuthFlow =
          input.runAuthFlow ?? (await import("./remote-auth.js")).runRemoteAuthFlow;
        if (signal.aborted) return { kind: "cancelled", completedMutations: [] };
        return runAuthFlow({
          workspaceRoot: target.workspaceRoot,
          serverUrl: target.serverUrl,
          configureTrustedSources: true,
          prompter: createPrompter({ ...renderer.prompterStreams(), escapeCancels: true }),
          signal,
        });
      }, input.signal),
    );
  } finally {
    renderer.setStatus(undefined);
    renderer.end({ preserveDiagnostics: false });
  }
}
