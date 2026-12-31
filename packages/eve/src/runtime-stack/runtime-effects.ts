import type { ModelMessage } from "ai";

import { getAdapterKind } from "#channel/deserialize-adapter.js";
import { buildCallbackContext } from "#context/build-callback-context.js";
import { hasNativeAsyncContext, type ContextContainer } from "#context/container.js";
import * as K from "#context/keys.js";
import { createLogger } from "#context/logging.js";
import { sessionHarness } from "#definitions/agent.js";
import { forgetSessionLive } from "#definitions/cached-slot.js";
import {
  readDefinitionsState,
  withDefinitionsStateBatch,
  writeDefinitionsState,
} from "#definitions/definitions-state.js";
import {
  chooseModel,
  harnessStepDraft,
  invalidateHarnessCaches,
  type HarnessStack,
  type StepWhere,
} from "#definitions/harness/stack.js";
import { digestOf } from "#definitions/memo-version.js";
import { staticUserInstructions } from "#execution/instructions/layer.js";
import { ChannelKey } from "#execution/session/channel-key.js";
import { SessionAgentKey } from "#execution/session/session-agent-key.js";
import { announcementDigest } from "#harness/announcements.js";
import { withUsageInEffect } from "#harness/usage-sink.js";
import type { WrittenEvent } from "#protocol/session-event.js";
import {
  bindOpeningCancel,
  isCompiledHookLayer,
  runHookLayer,
  settleHookCommands,
} from "#runtime-stack/hooks.js";
import { isNonEmptyString } from "#shared/guards.js";

const log = /*#__PURE__*/ createLogger("definitions");

export type RunEffectsInput = {
  readonly abortSignal?: AbortSignal;
  readonly cancelBeforeTurn?: (cancel: { readonly hook: string; readonly reason?: string }) => void;
  readonly cancelTurn?: (cancel: { readonly hook: string; readonly reason?: string }) => void;
  readonly conversation?: readonly ModelMessage[];
  readonly written: readonly WrittenEvent[];
};

export async function runEffects(
  ctx: ContextContainer,
  input: RunEffectsInput,
  resolvedStack?: HarnessStack,
): Promise<void> {
  if (!input.written.length) return;
  const stack = resolvedStack ?? (await sessionHarness(ctx));
  const cur = readDefinitionsState(ctx);
  const latest = { ...cur.latest };
  let at = cur.at;
  for (const { event, position, progress } of input.written) {
    latest[event.type] = position.line;
    if (progress) continue;
    latest["*"] = position.line;
    at = event.meta?.at ?? at;
    if (event.type === "context.started" || event.type === "context.settled") {
      const kind = (event.data as { readonly kind?: string }).kind ?? "";
      if (
        event.type === "context.started" ||
        (event.data as { readonly outcome?: string }).outcome === "completed"
      ) {
        latest[`${event.type}:${kind}`] = position.line;
      }
    }
  }
  writeDefinitionsState(
    ctx,
    bindOpeningCancel({ ...cur, ...(at !== undefined && { at }), latest }, input.written),
  );
  let cancelBeforeTurn: (() => void) | undefined;
  const ordered = [...stack.layers].reverse();
  const hookLayers = ordered.filter(isCompiledHookLayer);
  if (hookLayers.length > 0) {
    const identity = ctx.get(K.AgentIdentityKey);
    const ch = ctx.get(K.ChannelDeliveryKey);
    const resolveKind = () => {
      const adapter = ctx.get(ChannelKey);
      return (
        ctx.get(K.ChannelInstrumentationKey)?.kind ??
        ch?.channelKind ??
        (adapter ? getAdapterKind(adapter) : undefined) ??
        "api"
      );
    };
    const boundAgent = ctx.get(SessionAgentKey);
    const rtInput = {
      agent: {
        id: identity?.id ?? boundAgent?.id ?? "",
        name: identity?.name ?? boundAgent?.name ?? "",
      },
      auth: ctx.get(K.AuthKey),
      base: buildCallbackContext(),
      ...(input.cancelBeforeTurn && {
        cancelBeforeTurn: (c: { readonly hook: string; readonly reason?: string }) =>
          (cancelBeforeTurn ??= () => input.cancelBeforeTurn!(c)),
      }),
      get channelKind() {
        return resolveKind();
      },
      get channelName() {
        return ch?.channelName ?? resolveKind();
      },
      ctx,
      onEmitData: (entries: readonly { readonly data: any; readonly scope?: any }[]) => {
        const pending = ctx.get(K.PendingDataPublicationsKey) ?? [];
        pending.push(...entries);
        ctx.setVirtualContext(K.PendingDataPublicationsKey, pending);
      },
      signal: input.abortSignal,
      written: input.written,
    };
    for (const layer of hookLayers) await withUsageInEffect(() => runHookLayer(layer, rtInput));
  }
  settleHookCommands(ctx, ordered, input);
  cancelBeforeTurn?.();
}

export async function restoreStack(
  ctx: ContextContainer,
  input: {
    readonly abortSignal?: AbortSignal;
    readonly conversation?: readonly ModelMessage[];
    readonly harness?: HarnessStack;
    readonly restoreLive?: boolean;
    readonly revision?: string;
  } = {},
): Promise<void> {
  const stack = input.harness ?? (await sessionHarness(ctx));
  const history = ctx.get(K.HistoryStateKey) ?? {};
  const unannounced = staticUserInstructions(ctx, stack).filter(
    ({ key }) => history.announcements?.[key] === undefined,
  );
  if (unannounced.length > 0) {
    const said = new Set(
      (input.conversation ?? []).flatMap((m) =>
        m.role !== "user"
          ? []
          : typeof m.content === "string"
            ? [m.content]
            : Array.isArray(m.content)
              ? m.content.flatMap((p) => (p.type === "text" ? [p.text] : []))
              : [],
      ),
    );
    const announcements = { ...history.announcements };
    const messages = { ...history.messages };
    let changed = false;
    for (const { content, key } of unannounced) {
      if (said.has(content)) {
        announcements[key] = digestOf(content);
        messages[key] = announcementDigest("context.instruction", content);
        changed = true;
      }
    }
    if (changed) ctx.set(K.HistoryStateKey, { ...history, announcements, messages });
  }
  await withDefinitionsStateBatch(ctx, async () => {
    let cur = readDefinitionsState(ctx);
    const invalidated = invalidateHarnessCaches(ctx, stack, input.revision ?? cur.revision);
    const movedRevision = input.revision !== undefined && input.revision !== cur.revision;
    if (movedRevision) {
      const { memos: prevMemos, ...rest } = cur;
      const moved = cur.revision !== undefined && prevMemos && Object.keys(prevMemos).length > 0;
      if (cur.revision !== undefined)
        log.info("The session moved to another deployment; its memos run again.");
      cur = {
        ...(moved ? rest : cur),
        ...(moved && { discarded: Object.keys(prevMemos) }),
        revision: input.revision,
      };
      writeDefinitionsState(ctx, cur);
    }
    const env = (
      globalThis as { readonly process?: { readonly env?: Record<string, string | undefined> } }
    ).process?.env;
    const cold = env?.NODE_ENV !== "production" && env?.EVE_DEFINITIONS_COLD === "1";
    const sessionId = ctx.get(K.SessionIdKey);
    if ((invalidated || movedRevision || cold) && isNonEmptyString(sessionId))
      forgetSessionLive(sessionId);
    const activeIds = new Set(stack.layers.flatMap((l) => (l.id ? [l.id] : [])));
    if (cur.slots) {
      const slots = Object.fromEntries(
        Object.entries(cur.slots).filter(([id]) => activeIds.has(id)),
      );
      if (Object.keys(slots).length !== Object.keys(cur.slots).length)
        writeDefinitionsState(ctx, { ...cur, slots });
    }
    if (input.restoreLive === false) return;
    const failController = new AbortController();
    const restoreSignal =
      input.abortSignal !== undefined
        ? AbortSignal.any([input.abortSignal, failController.signal])
        : failController.signal;
    const where: StepWhere = { history: input.conversation, signal: restoreSignal };
    await chooseModel(stack, ctx, { container: ctx, mode: "read", where });
    const draft = harnessStepDraft(stack, { container: ctx, mode: "read", where });
    if (hasNativeAsyncContext) {
      try {
        await Promise.all([draft.tools(), draft.system(), draft.announcements()]);
      } catch (error) {
        failController.abort(error);
        throw error;
      }
    } else {
      await draft.tools();
      await draft.system();
      await draft.announcements();
    }
  });
}

export async function installStack(ctx: ContextContainer, stack?: HarnessStack): Promise<void> {
  const installs = [
    ...new Set(
      [...(stack ?? (await sessionHarness(ctx))).layers]
        .reverse()
        .flatMap((l) => (l.install !== undefined ? [l.install] : [])),
    ),
  ];
  if (hasNativeAsyncContext && installs.length > 1) {
    const settled = await Promise.allSettled(installs.map(async (install) => await install(ctx)));
    for (const outcome of settled) {
      if (outcome.status === "rejected") throw outcome.reason;
    }
    return;
  }
  for (const install of installs) await install(ctx);
}
