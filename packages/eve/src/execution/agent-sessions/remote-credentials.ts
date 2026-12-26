import type { DynamicContext } from "#dynamic/definition.js";
import type { DynamicRemoteBinding } from "#definitions/remote.js";
import { restoreDynamicSlot } from "#definitions/restore-dynamic.js";
import { normalizeDynamicRemoteAgent } from "#subagents/dynamic-remote-agent-config.js";
import type { RemoteAgentCredentials } from "#subagents/dynamic-remote-agent-config.js";
import type { ResolvedDynamicSubagentResolver } from "#subagents/registry.js";

export async function remoteAgentCredentials(input: {
  readonly resolvers: readonly ResolvedDynamicSubagentResolver[];
  readonly nodeId: string;
  readonly binding: DynamicRemoteBinding | undefined;
  readonly destination: { readonly name: string; readonly url: string };
  readonly abortSignal?: AbortSignal;
}): Promise<RemoteAgentCredentials> {
  const resolver = input.resolvers.find(({ nodeId }) => nodeId === input.nodeId);
  const { binding } = input;
  if (resolver === undefined || binding === undefined) {
    throw new Error(
      `Remote agent "${input.destination.name}" carries credentials, but this deployment can't build them from what the session kept for its child.`,
    );
  }
  const value = await restoreDynamicSlot({
    abortSignal: input.abortSignal,
    binding,
    evaluate: (context: DynamicContext) =>
      (resolver.evaluate as (ctx: DynamicContext) => unknown)(context),
    label: resolver.logicalPath,
    purpose: "a remote agent's credentials",
    restoring:
      "a remote agent's credentials are built from the memos its child was opened with, and this memo isn't one of them. Key the memo on what the child was opened with",
    scope: `subagent:${input.nodeId}`,
  });
  if (value === null || value === undefined || (value as { kind?: unknown }).kind !== "remote") {
    throw destinationChanged(input.destination.name);
  }
  const built = await normalizeDynamicRemoteAgent({ name: resolver.name, value });
  if (resolver.name !== input.destination.name || built.config.url !== input.destination.url) {
    throw destinationChanged(input.destination.name);
  }
  return built.credentials ?? {};
}

function destinationChanged(name: string): Error {
  return new Error(
    `Remote agent "${name}" now resolves to another destination than the one its child was opened at, so eve doesn't send its credentials. Open a new child.`,
  );
}
