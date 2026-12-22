import type { DynamicContext, SessionFrame } from "#dynamic/definition.js";
import { streamSessionLines } from "#execution/session-event-stream.js";
import { emptySessionView, foldLine } from "#protocol/session-projection/fold.js";
import { snapshotOf } from "#protocol/session-projection/session-view.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import { openMemos } from "#definitions/memos.js";
import type { DynamicRemoteBinding } from "#definitions/remote.js";
import { latestTurn } from "#definitions/turn.js";
import { normalizeDynamicRemoteAgent } from "#runtime/subagents/dynamic-remote-agent-config.js";
import type { RemoteAgentCredentials } from "#runtime/subagents/dynamic-remote-agent-config.js";
import type { ResolvedDynamicSubagentResolver } from "#runtime/subagents/registry.js";

export async function evaluateBoundDynamicSubagent(input: {
  readonly abortSignal?: AbortSignal;
  readonly binding: DynamicRemoteBinding;
  readonly purpose: string;
  readonly resolver: ResolvedDynamicSubagentResolver;
}): Promise<unknown> {
  const { binding, purpose, resolver } = input;
  const label = resolver.logicalPath;
  const view = await foldSessionViewTo(binding.session.id, binding.position, input.abortSignal);
  const memos = openMemos({
    abortSignal: input.abortSignal ?? new AbortController().signal,
    kept: binding.memos,
    label,
    restoring: `${purpose} are built from the memos its child was opened with, and this memo isn't one of them. Key the memo on what the child was opened with`,
    scope: `subagent:${resolver.nodeId}`,
    sessionId: binding.session.id,
  });
  const markerIdx = binding.session.id.lastIndexOf("::sub::");
  const parentSessionId =
    binding.session.parent?.sessionId ??
    (markerIdx > 0 ? binding.session.id.slice(0, markerIdx) : undefined);
  const frame: SessionFrame = {
    channel: binding.channel,
    ...(binding.conversation !== undefined && { conversation: binding.conversation }),
    now: new Date(binding.at),
    ...(parentSessionId !== undefined && { parentSessionId }),
    session: binding.session,
    turn: latestTurn(view, binding.outputSchema),
    view: snapshotOf(view),
  };
  const context: DynamicContext = {
    ...frame,
    memo: memos.memo,
    messages: async () => {
      if (binding.messages !== undefined) return binding.messages;
      throw new Error(
        `"${label}" read ctx.messages() while eve rebuilt ${purpose} for its child, where the conversation as it was isn't available. Decide from the conversation inside a memo, so the child keeps the decision.`,
      );
    },
    getSandbox: () => {
      throw new Error(
        `"${label}" called ctx.getSandbox() while eve rebuilt ${purpose} for its child, where the parent's sandbox isn't available. Read the sandbox inside a memo, so the child keeps what it read.`,
      );
    },
    model: { id: binding.model ?? "" },
  };
  try {
    return await (resolver.evaluate as (ctx: DynamicContext) => unknown)(context);
  } finally {
    memos.close();
  }
}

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
  const value = await evaluateBoundDynamicSubagent({
    abortSignal: input.abortSignal,
    binding,
    purpose: "a remote agent's credentials",
    resolver,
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

async function foldSessionViewTo(
  sessionId: string,
  position: number,
  signal?: AbortSignal,
): Promise<SessionView> {
  const view = emptySessionView();
  for await (const { line, position: at } of streamSessionLines(sessionId, {
    follow: false,
    signal,
  })) {
    if (at > position) break;
    if (line !== undefined) foldLine(view, line, at);
  }
  return view;
}
