import type { DynamicContext, SessionFrame } from "#dynamic/definition.js";
import { openMemos } from "#definitions/memos.js";
import type { DynamicRemoteBinding } from "#definitions/remote.js";
import { latestTurn } from "#definitions/turn.js";
import { createMaxStepsHarness } from "#execution/core/max-steps-harness.js";
import { streamSessionLines } from "#execution/session-event-stream.js";
import { emptySessionView, foldLine } from "#protocol/session-projection/fold.js";
import { snapshotOf } from "#protocol/session-projection/session-view.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import type { CompiledBundle } from "#runtime/sessions/runtime-context-keys.js";
import { extractDynamicSubagentHarness } from "#runtime/subagents/dynamic-agent-config.js";
import type { ResolvedDynamicSubagentResolver } from "#runtime/subagents/registry.js";
import type { DynamicSubagentHarnessConfig } from "#shared/dynamic-agent-config.js";
import type { HarnessMount } from "#shared/harness-definition.js";

export async function resolveDynamicSubagentHarness(input: {
  readonly bundle: CompiledBundle;
  readonly harness: DynamicSubagentHarnessConfig;
}): Promise<HarnessMount> {
  const { bundle, harness } = input;
  if (harness === false) return false;
  if ("replace" in harness) {
    return {
      replace: createMaxStepsHarness(harness.replace.limit, {
        ...(harness.replace.onExceed !== undefined && { onExceed: harness.replace.onExceed }),
      }),
    };
  }
  if (harness.kind === "max-steps") {
    return createMaxStepsHarness(harness.limit, {
      ...(harness.onExceed !== undefined && { onExceed: harness.onExceed }),
    });
  }
  const resolver = findDynamicSubagentResolver(bundle);
  const binding = harness.binding as DynamicRemoteBinding | undefined;
  if (resolver === undefined || binding === undefined) {
    throw new Error(
      `Dynamic subagent "${bundle.turnAgent.id}" selected a custom experimental.harness, but this deployment cannot rebuild it from what the parent session kept for its child.`,
    );
  }
  const label = resolver.logicalPath;
  const view = await foldSessionViewTo(binding.session.id, binding.position);
  const memos = openMemos({
    abortSignal: new AbortController().signal,
    kept: binding.memos,
    label,
    restoring:
      "a dynamic subagent's custom harness is rebuilt from the memos its child was opened with, and this memo isn't one of them. Key the memo on what the child was opened with",
    scope: `subagent:${resolver.nodeId}`,
    sessionId: binding.session.id,
  });
  const frame: SessionFrame = {
    channel: binding.channel,
    ...(binding.conversation !== undefined && { conversation: binding.conversation }),
    now: new Date(binding.at),
    session: binding.session,
    turn: latestTurn(view),
    view: snapshotOf(view),
  };
  const context: DynamicContext = {
    ...frame,
    memo: memos.memo,
    messages: async () => {
      throw new Error(
        `"${label}" read ctx.messages() while eve rebuilt a dynamic subagent's experimental.harness for its child, where the parent conversation isn't available. Decide from the conversation inside a memo, so the child keeps the decision.`,
      );
    },
    getSandbox: () => {
      throw new Error(
        `"${label}" called ctx.getSandbox() while eve rebuilt a dynamic subagent's experimental.harness for its child, where the parent's sandbox isn't available. Read the sandbox inside a memo, so the child keeps what it read.`,
      );
    },
    model: { id: binding.model ?? "" },
  };
  let value: unknown;
  try {
    value = await (resolver.evaluate as (ctx: DynamicContext) => unknown)(context);
  } finally {
    memos.close();
  }
  const resolvedHarness = extractDynamicSubagentHarness({ name: resolver.name, value });
  if (resolvedHarness === undefined) {
    throw new Error(
      `Dynamic subagent "${resolver.name}" no longer resolves an experimental.harness for its child session.`,
    );
  }
  return resolvedHarness;
}

function findDynamicSubagentResolver(
  bundle: CompiledBundle,
): ResolvedDynamicSubagentResolver | undefined {
  if (bundle.nodeId === undefined) return undefined;
  for (const node of bundle.graph.nodesByNodeId.values()) {
    const match = node.subagentRegistry.dynamicResolvers.find(
      (resolver) => resolver.nodeId === bundle.nodeId,
    );
    if (match !== undefined) return match;
  }
  return undefined;
}

async function foldSessionViewTo(sessionId: string, position: number): Promise<SessionView> {
  const view = emptySessionView();
  for await (const { line, position: at } of streamSessionLines(sessionId, { follow: false })) {
    if (at > position) break;
    if (line !== undefined) foldLine(view, line, at);
  }
  return view;
}
