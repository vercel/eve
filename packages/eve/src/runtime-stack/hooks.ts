import type { DeliverHookPayload, SessionAuthContext } from "#channel/types.js";
import { serializeFilePartsInMessage } from "#channel/send-input.js";
import type { buildCallbackContext } from "#context/build-callback-context.js";
import type { ContextContainer } from "#context/container.js";
import { createLogger } from "#context/logging.js";
import {
  HOOK_CONTINUE_KEYS,
  type HookContext,
  type HookContinueOptions,
  type HookContinueResult,
  type HookEventKey,
} from "#definitions/authoring/hook.js";
import {
  readDefinitionsState,
  writeDefinitionsState,
  type DefinitionsState,
  type PendingIntent,
} from "#definitions/definitions-state.js";
import { MEMOS_CAP, memoBytes } from "#definitions/memo-version.js";
import { continuationKey } from "#definitions/continuation.js";
import { sessionFrameOf } from "#definitions/frame.js";
import type { HarnessLayer } from "#definitions/harness/stack.js";
import { openMemos } from "#definitions/memos.js";
import { coalesceDeliveries } from "#execution/session/delivery-batches.js";
import { principalOf } from "#execution/session/principal.js";
import { normalizeMessage } from "#harness/messages.js";
import { currentProjection } from "#harness/session-machine/current.js";
import type { SessionStreamEvent, WrittenEvent } from "#protocol/session-event.js";
import { validateCustomDataPayload } from "#protocol/session-events/custom-data.js";
import type { JsonValue, Scope } from "#protocol/session-events/envelope.js";
import type { DataEmittedData, EmitDataOptions } from "#protocol/session-events/families/data.js";
import type { TurnSettledData } from "#protocol/session-events/families/turn.js";
import { activeTurnIdOf, latestTurnIdOf } from "#protocol/session-projection.js";
import { activeTurn } from "#protocol/session-projection/selectors.js";
import type { ResolvedHookDefinition } from "#compiler/types.js";
import { toErrorMessage } from "#shared/errors.js";
import { defineHarness, type HarnessDefinition } from "#shared/harness-definition.js";
import type { MessageContent } from "#shared/message-content.js";

const log = createLogger("hooks");
const neverAborted = new AbortController().signal;

export interface HookCommands {
  readonly cancelTurn: (reason?: string) => void;
  readonly continueTurn: (
    message: MessageContent,
    options?: HookContinueOptions,
  ) => HookContinueResult;
  readonly emitData: (kind: string, value: JsonValue, options?: EmitDataOptions) => void;
  readonly endSession: (reason?: string) => void;
}

export interface HookRuntimeInput {
  readonly agent: HookContext["agent"];
  readonly auth: SessionAuthContext | null | undefined;
  readonly base: ReturnType<typeof buildCallbackContext>;
  readonly cancelBeforeTurn?: (cancel: { readonly hook: string; readonly reason?: string }) => void;
  readonly channelKind: string;
  readonly channelName: string;
  readonly ctx: ContextContainer;
  readonly onEmitData: (
    entries: readonly { readonly data: DataEmittedData; readonly scope?: Scope }[],
  ) => void;
  readonly signal?: AbortSignal;
  readonly written: readonly WrittenEvent[];
}

type BoundHook = {
  readonly agent?: HookContext["agent"];
  readonly id: string;
  readonly label: string;
  readonly hook: ResolvedHookDefinition;
};
type Command =
  | { readonly reason?: string; readonly type: "cancel" }
  | { readonly hook: string; readonly reason?: string; readonly type: "end" }
  | { readonly delivery: DeliverHookPayload; readonly turnId: string; readonly type: "continue" };

const boundHooks = new WeakMap<HarnessDefinition, BoundHook>();

export function hookLayer(
  hook: ResolvedHookDefinition,
  agent?: HookContext["agent"],
): HarnessLayer {
  const id = `hook:${hook.slug}`;
  const label = hook.logicalPath;
  const on = Object.fromEntries(Object.entries(hook.events).filter(([, fn]) => fn !== undefined));
  const def = defineHarness({ on: on as NonNullable<HarnessDefinition["on"]> }).layers[0]!;
  boundHooks.set(def, { ...(agent && { agent }), hook, id, label });
  return { compiledHook: true, definition: def, id, label };
}

export const isCompiledHookLayer = (layer: HarnessLayer): boolean =>
  layer.definition !== undefined && boundHooks.has(layer.definition);

export async function runHookLayer(layer: HarnessLayer, input: HookRuntimeInput): Promise<void> {
  const bound = layer.definition ? boundHooks.get(layer.definition) : undefined;
  if (!bound) return;
  for (const { event: written, position, progress, view } of input.written) {
    const { meta, ...event } = written;
    if (event.type === "data.emitted") continue;
    for (const key of progress ? [event.type] : [event.type, "*"]) {
      const handler = bound.hook.events[key];
      if (!handler) continue;
      await runHandler(bound, input, {
        at: meta?.at,
        event,
        handler: handler as (e: unknown, c: HookContext) => unknown,
        key,
        occurrence: `${position.line}.${position.index}`,
        position,
        view,
      });
    }
  }
}

async function runHandler(
  bound: BoundHook,
  input: HookRuntimeInput,
  call: {
    readonly at: string | undefined;
    readonly event: Omit<SessionStreamEvent, "meta">;
    readonly handler: (event: unknown, ctx: HookContext) => unknown;
    readonly key: string;
    readonly occurrence: string;
    readonly position: HookContext["position"];
    readonly view: WrittenEvent["view"];
  },
): Promise<void> {
  const { base, ctx } = input;
  const { hook, id, label } = bound;
  const abortSignal = input.signal ?? neverAborted;
  const frame = sessionFrameOf(ctx, { at: call.at, view: call.view });
  const sessionId = base.session.id;
  const idempotencyKey = `${sessionId}:${id}:${call.occurrence}:${call.key}`;
  const memoScope = `${id}#${call.key}`;
  let settled = false;
  const memos = openMemos({
    abortSignal,
    afterDeployment: false,
    kept: readDefinitionsState(ctx).memos?.[memoScope],
    label,
    scope: memoScope,
    sessionId,
  });
  const requested: Command[] = [];
  const emittedData: { readonly data: DataEmittedData; readonly scope?: Scope }[] = [];
  const assertOpen = (method: string) => {
    if (settled)
      throw new Error(
        `Hook "${label}" called ctx.${method}() after its handler settled. Await the work that calls it before the handler returns.`,
      );
  };
  const commands: HookCommands = {
    cancelTurn: (reason) => (
      assertOpen("cancel"),
      void requested.push({ ...(reason !== undefined && { reason }), type: "cancel" })
    ),
    continueTurn: (message, options = {}) => {
      assertOpen("continue");
      if (normalizeMessage(message) === undefined)
        throw new TypeError(`Hook "${label}" called ctx.continue() without a message.`);
      if (call.event.type !== "turn.settled") return { queued: false, reason: "not-settled" };
      const { outcome, turnId } = call.event.data as TurnSettledData;
      const state = readDefinitionsState(ctx);
      if (
        outcome !== "completed" &&
        !(outcome === "cancelled" && state.cancelledTurnId === turnId && state.cancelledBy === id)
      )
        return { queued: false, reason: "not-completed" };
      const queued = [
        ...requested.flatMap((c) =>
          c.type === "continue" && c.turnId === turnId ? [c.delivery] : [],
        ),
        ...(state.continuation?.turnId === turnId ? [state.continuation.delivery] : []),
      ];
      if (
        queued.some(({ deliveryMetadata }) => deliveryMetadata?.some((e) => e.hook === hook.slug))
      )
        return { queued: false, reason: "already-queued" };
      const actsFor = (auth: DeliverHookPayload["auth"]) =>
        principalOf(auth === undefined ? input.auth : auth);
      if (queued.length > 0 && actsFor(queued[0]!.auth) !== actsFor(options.auth))
        return { queued: false, reason: "auth-conflict" };
      requested.push({
        delivery: {
          ...(options.auth !== undefined && { auth: options.auth }),
          deliveryMetadata: [
            {
              channelKind: input.channelKind,
              channelName: input.channelName,
              deliveryId: crypto.randomUUID(),
              hook: hook.slug,
              payloadIndex: 0,
            },
          ],
          idempotencyKey: continuationKey(sessionId, turnId),
          kind: "deliver",
          payloads: [
            {
              ...(options.context !== undefined && { context: options.context }),
              message: serializeFilePartsInMessage(message),
            },
          ],
          turnPolicy: "queue",
        },
        turnId,
        type: "continue",
      });
      return { queued: true };
    },
    emitData: (kind, value, options) => {
      assertOpen("emitData");
      if (call.event.type === "session.ended") return;
      const data = validateCustomDataPayload(kind, value, options);
      const isSession =
        call.event.type.startsWith("delivery.") || call.event.type.startsWith("session.");
      let scope: Scope | undefined;
      if (options?.scope !== "session" && (!isSession || options?.scope === "turn")) {
        const evScope = "scope" in call.event ? call.event.scope : undefined;
        const dataTurn =
          "turnId" in call.event.data && typeof call.event.data.turnId === "string"
            ? call.event.data.turnId
            : undefined;
        const turnId =
          evScope?.turnId ??
          dataTurn ??
          (call.event.type === "delivery.settled" ? undefined : activeTurn(call.view)?.turnId);
        scope = turnId !== undefined ? { ...evScope, turnId } : evScope;
        if (options?.scope === "turn" && !scope?.turnId)
          throw new Error(
            `Hook "${label}" called ctx.emitData() with { scope: "turn" } while no turn is active. Omit scope or pass { scope: "session" }.`,
          );
      }
      emittedData.push({ data, scope });
    },
    endSession: (reason) => {
      assertOpen("end");
      if (call.event.type !== "session.ended")
        requested.push({ hook: hook.slug, ...(reason !== undefined && { reason }), type: "end" });
    },
  };
  const saveMemos = (merge: boolean) => {
    const used = memos.used();
    const cur = readDefinitionsState(ctx);
    const hasUsed = Object.keys(used).length > 0;
    if (!merge) {
      if (!hasUsed) {
        if (!cur.memos || !(memoScope in cur.memos)) return;
        const nextMemos = { ...cur.memos };
        delete nextMemos[memoScope];
        const { memos: _m, ...rest } = cur;
        writeDefinitionsState(
          ctx,
          Object.keys(nextMemos).length > 0 ? { ...rest, memos: nextMemos } : rest,
        );
        return;
      }
      writeDefinitionsState(ctx, { ...cur, memos: { ...cur.memos, [memoScope]: used } });
      return;
    }
    if (!hasUsed) return;
    const merged: Record<string, JsonValue> = { ...cur.memos?.[memoScope], ...used };
    if (memoBytes(merged) <= MEMOS_CAP) {
      writeDefinitionsState(ctx, { ...cur, memos: { ...cur.memos, [memoScope]: merged } });
    }
  };
  try {
    await call.handler(call.event, {
      ...base,
      ...frame,
      agent: bound.agent ?? input.agent,
      cancel: commands.cancelTurn,
      emitData: commands.emitData,
      end: commands.endSession,
      memo: memos.memo,
      occurrence: { abortSignal, idempotencyKey },
      position: call.position,
      session: { ...base.session, ...frame.session },
      ...(HOOK_CONTINUE_KEYS[call.key as HookEventKey] && { continue: commands.continueTurn }),
    });
    saveMemos(false);
    settled = true;
    if (emittedData.length) input.onEmitData(emittedData);
    const beforeTurn =
      (call.event.type === "delivery.admitted" || call.event.type === "session.started") &&
      activeTurnIdOf(currentProjection(ctx)) === undefined
        ? input.cancelBeforeTurn
        : undefined;
    if (!beforeTurn) {
      applyCommands(ctx, id, idempotencyKey, requested);
    } else {
      const endCmd = requested.find(
        (c): c is Extract<Command, { readonly type: "end" }> => c.type === "end",
      );
      if (endCmd) {
        applyCommands(ctx, id, idempotencyKey, [endCmd]);
        beforeTurn({ hook: label, ...(endCmd.reason !== undefined && { reason: endCmd.reason }) });
      } else if (call.event.type === "delivery.admitted") {
        const deliveryIds = input.written.flatMap(({ event }) =>
          event.type === "delivery.admitted" ? [event.data.deliveryId] : [],
        );
        for (const cmd of requested) {
          if (cmd.type !== "cancel") continue;
          writeDefinitionsState(ctx, {
            ...readDefinitionsState(ctx),
            cancelledOpening: { by: id, deliveryIds },
          });
          beforeTurn({ hook: label, ...(cmd.reason !== undefined && { reason: cmd.reason }) });
        }
      }
    }
  } catch (error) {
    saveMemos(true);
    reportEffectFailure(ctx, bound, error, idempotencyKey);
  } finally {
    settled = true;
    memos.close();
  }
}

function applyCommands(
  ctx: ContextContainer,
  id: string,
  occurrence: string,
  commands: readonly Command[],
): void {
  if (!commands.length) return;
  const state = readDefinitionsState(ctx);
  const intents = [...(state.intents ?? [])];
  let { continuation, sessionEnd } = state;
  const turnId = activeTurnIdOf(currentProjection(ctx));
  let changed = false;
  const addCancel = (reason?: string) => {
    if (
      turnId === undefined ||
      state.cancelledTurnId === turnId ||
      intents.some((q) => q.type === "cancel" && q.turnId === turnId)
    )
      return;
    intents.push({ occurrence, reactionId: id, ...(reason && { reason }), turnId, type: "cancel" });
    changed = true;
  };
  for (const cmd of commands) {
    if (cmd.type === "end") {
      if (!sessionEnd) {
        sessionEnd = { hook: cmd.hook };
        changed = true;
      }
      if (continuation) {
        continuation = undefined;
        changed = true;
      }
      addCancel(cmd.reason);
    } else if (cmd.type === "continue" && !sessionEnd) {
      const prev = continuation?.turnId === cmd.turnId ? continuation : undefined;
      continuation = {
        delivery: prev ? coalesceDeliveries([prev.delivery, cmd.delivery]) : cmd.delivery,
        turnId: cmd.turnId,
      };
      changed = true;
    } else if (cmd.type === "cancel") addCancel(cmd.reason);
  }
  if (!changed) return;
  const { continuation: _c, ...rest } = state;
  writeDefinitionsState(ctx, {
    ...rest,
    intents,
    ...(continuation && { continuation }),
    ...(sessionEnd && { sessionEnd }),
  });
}

const popIntents = (
  ctx: ContextContainer,
  match: (i: PendingIntent) => boolean,
): readonly PendingIntent[] => {
  const s = readDefinitionsState(ctx);
  const hit = (s.intents ?? []).filter(match);
  if (hit.length)
    writeDefinitionsState(ctx, { ...s, intents: (s.intents ?? []).filter((i) => !match(i)) });
  return hit;
};

export function reportEffectFailure(
  ctx: ContextContainer,
  definition: { readonly id: string; readonly label: string },
  error: unknown,
  occurrence?: string,
): void {
  const turnId = activeTurnIdOf(currentProjection(ctx));
  const msg = toErrorMessage(error);
  const subject = `${definition.id.startsWith("memory:") ? "Memory" : "Hook"} "${definition.label}"`;
  log.error(`${subject} failed.`, { error: msg, occurrence, turnId });
  if (turnId === undefined) return;
  const state = readDefinitionsState(ctx);
  if ((state.intents ?? []).some((i) => i.type === "fail" && i.turnId === turnId)) return;
  writeDefinitionsState(ctx, {
    ...state,
    intents: [
      ...(state.intents ?? []),
      {
        occurrence: occurrence ?? `fail:${turnId}`,
        reactionId: definition.id,
        reason: `${subject} failed: ${msg}`,
        turnId,
        type: "fail",
      },
    ],
  });
}

export const takeTurnFailure = (ctx: ContextContainer): string | undefined => {
  const turnId = activeTurnIdOf(currentProjection(ctx));
  return turnId === undefined
    ? undefined
    : popIntents(ctx, (i) => i.type === "fail" && i.turnId === turnId)[0]?.reason;
};

export function settleHookCommands(
  ctx: ContextContainer,
  layers: readonly Pick<HarnessLayer, "id" | "label">[],
  input: {
    readonly written: readonly WrittenEvent[];
    readonly cancelTurn?: (c: { readonly hook: string; readonly reason?: string }) => void;
  },
): void {
  const turnId = activeTurnIdOf(currentProjection(ctx));
  popIntents(ctx, (i) => (i.type === "cancel" || i.type === "fail") && i.turnId !== turnId);
  const [first] = (readDefinitionsState(ctx).intents ?? []).filter((i) => i.type === "cancel");
  if (first && input.cancelTurn) {
    popIntents(ctx, (i) => i.type === "cancel");
    writeDefinitionsState(ctx, {
      ...readDefinitionsState(ctx),
      cancelledBy: first.reactionId,
      cancelledTurnId: first.turnId,
    });
    input.cancelTurn({
      hook: layers.find(({ id }) => id === first.reactionId)?.label ?? first.reactionId,
      ...(first.reason !== undefined && { reason: first.reason }),
    });
  }
  const { continuation, ...state } = readDefinitionsState(ctx);
  if (!continuation) return;
  const stopped = input.written.some(({ event }) =>
    event.type === "context.settled"
      ? event.data.kind === "clear" && event.data.outcome === "completed"
      : event.type === "delivery.admitted" &&
        event.data.source &&
        "control" in event.data.source &&
        (event.data.source.control === "cancel" || event.data.source.control === "reset"),
  );
  if (state.sessionEnd || continuation.turnId !== latestTurnIdOf(currentProjection(ctx)) || stopped)
    writeDefinitionsState(ctx, state);
}

export function bindOpeningCancel(
  state: DefinitionsState,
  written: readonly WrittenEvent[],
): DefinitionsState {
  const { cancelledOpening, ...rest } = state;
  const started = cancelledOpening
    ? written.find(({ event }) => event.type === "turn.started")?.event
    : undefined;
  if (!cancelledOpening || started?.type !== "turn.started") return state;
  const { cause, turnId } = started.data;
  return "deliveryId" in cause && cancelledOpening.deliveryIds.includes(cause.deliveryId)
    ? { ...rest, cancelledBy: cancelledOpening.by, cancelledTurnId: turnId }
    : rest;
}
