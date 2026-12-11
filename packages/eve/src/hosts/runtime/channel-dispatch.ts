import {
  callAdapterEventHandler,
  seedChannelState,
  type ChannelAdapter,
  type ChannelAdapterContext,
} from "#channel/adapter.js";
import { buildAdapterContext } from "#channel/adapter-context.js";
import { createBackgroundWork, type BackgroundWork } from "#channel/background-work.js";
import { isCompiledChannel, type CompiledChannel } from "#channel/compiled-channel.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { AuthKey, ContinuationTokenKey, SessionIdKey, SessionKey } from "#context/keys.js";
import { defineChannel, type ChannelDefinition } from "#definitions/authoring/channel.js";
import type { ActorChannelHost, ChannelBatchItem } from "#hosts/fenced/actor-channel.js";
import type { ChannelBindingRecord, ChannelDeliveryMeta } from "#hosts/fenced/session-record.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { createEventReader } from "#protocol/session-lines.js";
import { emptySessionView, foldReceivedEvent } from "#protocol/session-projection/fold.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import { checkJsonBounds } from "#shared/json-bounds.js";
import type { JsonObject } from "#shared/json.js";
import type { SessionAuthContext } from "#shared/session-types.js";

import type { RuntimeChannelInput } from "./types.js";

export interface RuntimeChannelRegistry {
  require(key: string, sessionId?: string): CompiledChannel<any, any, any>;
}

export const MAX_CHANNEL_META_BYTES = 64 * 1024;
const utf8 = new TextEncoder();

export function assertChannelMetaBounds(
  value: ChannelDeliveryMeta | ChannelBindingRecord,
  label = "channel metadata",
): void {
  if (checkJsonBounds(value, { maxDepth: 32, maxNodes: 8192 })) {
    throw new Error(`Invalid ${label}: expected bounded JSON without prototype keys.`);
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch (error) {
    throw new Error(`Invalid ${label}: must be JSON-serializable.`, { cause: error });
  }
  const bytes = utf8.encode(serialized).byteLength;
  if (bytes > MAX_CHANNEL_META_BYTES) {
    throw new Error(
      `Channel ${label} exceeds the ${MAX_CHANNEL_META_BYTES}-byte limit (got ${bytes} bytes).`,
    );
  }
}

export function createRuntimeChannelRegistry(
  channels: Readonly<Record<string, RuntimeChannelInput>>,
): RuntimeChannelRegistry {
  const compiled = new Map<string, CompiledChannel<any, any, any>>();
  for (const [key, input] of Object.entries(channels)) {
    if (key.length === 0) {
      throw new Error("createRuntime({ channels }) keys must be non-empty strings.");
    }
    const channel: CompiledChannel<any, any, any> = isCompiledChannel(input)
      ? input
      : (defineChannel(input as ChannelDefinition<any, any, any, any>) as CompiledChannel<
          any,
          any,
          any
        >);
    compiled.set(key, channel);
  }
  return {
    require(key, sessionId) {
      const channel = compiled.get(key);
      if (channel === undefined) {
        const where = sessionId !== undefined ? ` for session "${sessionId}"` : "";
        throw new Error(
          `Channel "${key}" is not registered on this EveRuntime${where}. Register it via createRuntime({ channels: { ${JSON.stringify(key)}: channel } }).`,
        );
      }
      return channel;
    },
  };
}

function cloneJsonObject(state: Record<string, unknown>): JsonObject {
  return JSON.parse(JSON.stringify(state)) as JsonObject;
}

function turnIdOfEvent(event: SessionEvent): string | undefined {
  if ("scope" in event && event.scope?.turnId !== undefined) return event.scope.turnId;
  if (
    event.type === "turn.started" ||
    event.type === "turn.settled" ||
    event.type === "turn.paused" ||
    event.type === "delivery.consumed"
  ) {
    return event.data.turnId;
  }
  return undefined;
}

export function buildChannelAdapterCtx(input: {
  readonly adapter: ChannelAdapter;
  readonly auth: SessionAuthContext | null;
  readonly continuationToken?: string;
  readonly position?: ChannelAdapterContext["position"];
  readonly scope?: ChannelAdapterContext["scope"];
  readonly sessionId: string;
  readonly state: Record<string, unknown>;
  readonly turnId?: string;
  readonly view?: SessionView;
  readonly waitUntil?: (task: Promise<unknown>) => void;
}): { readonly container: ContextContainer; readonly ctx: ChannelAdapterContext } {
  const container = new ContextContainer();
  container.set(SessionIdKey, input.sessionId);
  if (input.continuationToken !== undefined) {
    container.set(ContinuationTokenKey, input.continuationToken);
  }
  container.set(AuthKey, input.auth);
  const activeTurnId =
    input.turnId ?? input.scope?.turnId ?? input.view?.session.latestTurnId ?? "";
  const turnCount = input.view ? Object.keys(input.view.turns).length : 0;
  container.setVirtualContext(SessionKey, {
    auth: { current: input.auth, initiator: input.auth },
    sessionId: input.sessionId,
    turn: { id: activeTurnId, sequence: turnCount },
  });
  const scopedAdapter: ChannelAdapter = { ...input.adapter, state: input.state };
  const built = buildAdapterContext(scopedAdapter, container);
  const ctx: ChannelAdapterContext = {
    ...built,
    ...(input.position !== undefined && { position: input.position }),
    ...(input.scope !== undefined && { scope: input.scope }),
    ...(input.view !== undefined && { view: input.view }),
    ...(input.waitUntil !== undefined && { waitUntil: input.waitUntil }),
    state: input.state,
  };
  return { container, ctx };
}

interface LiveSliceState {
  readonly bg: BackgroundWork;
  expectedDispatchedSeq: number;
  state: Record<string, unknown>;
  turnId: string | undefined;
}

export function createActorChannelHost(registry: RuntimeChannelRegistry): ActorChannelHost {
  const liveSlices = new WeakMap<object, LiveSliceState>();

  const ensureLiveSlice = (
    drive: object,
    adapter: ChannelAdapter,
    binding: ChannelBindingRecord,
  ): LiveSliceState => {
    const existing = liveSlices.get(drive);
    if (
      existing !== undefined &&
      existing.expectedDispatchedSeq === binding.dispatchedSeq &&
      existing.turnId === binding.turnId
    ) {
      return existing;
    }
    existing?.bg.close();
    const live: LiveSliceState = {
      bg: createBackgroundWork({ adapterKind: adapter.kind }),
      expectedDispatchedSeq: binding.dispatchedSeq,
      state: seedChannelState(adapter.state, binding.state),
      turnId: binding.turnId,
    };
    liveSlices.set(drive, live);
    return live;
  };

  const invokeAdapterEvent = async (input: {
    readonly adapter: ChannelAdapter;
    readonly binding: ChannelBindingRecord;
    readonly event:
      | SessionEvent
      | { readonly facts: readonly SessionEvent[]; readonly position: number };
    readonly live: LiveSliceState;
    readonly position: NonNullable<ChannelAdapterContext["position"]>;
    readonly sessionId: string;
    readonly turnId?: string;
    readonly view: SessionView;
  }): Promise<void> => {
    const eventType = "facts" in input.event ? "committed" : input.event.type;
    const { container, ctx } = buildChannelAdapterCtx({
      adapter: input.adapter,
      auth: input.binding.auth,
      continuationToken: input.binding.continuationToken,
      position: input.position,
      scope:
        "scope" in input.event && input.event.scope !== undefined
          ? input.event.scope
          : input.turnId !== undefined
            ? { turnId: input.turnId }
            : undefined,
      sessionId: input.sessionId,
      state: input.live.state,
      turnId: input.turnId,
      view: input.view,
      waitUntil: input.live.bg.waitUntilFor(eventType),
    });
    await contextStorage.run(container, async () => {
      await callAdapterEventHandler(input.adapter, input.event, ctx);
    });
    input.live.state = ctx.state;
  };

  return {
    async recover({ binding, drive, ended, nextLineSeq, readLines, sessionId, filteredSkips }) {
      const beforeView = emptySessionView();
      const reader = createEventReader();
      const items: ChannelBatchItem[] = [];
      let expected = 0;
      for await (const { line, seq } of readLines) {
        if (seq >= nextLineSeq) break;
        if (!filteredSkips && seq !== expected) throw new Error("Missing channel line");
        expected = seq + 1;
        if (!("facts" in line)) continue;
        if (seq > binding.dispatchedSeq) items.push({ kind: "line", line, seq });
        else for (const event of reader.read(line, seq)) foldReceivedEvent(beforeView, event);
      }
      if (!filteredSkips && expected < nextLineSeq) throw new Error("Incomplete channel stream");
      return this.dispatchCommitted({
        binding,
        drive,
        ended,
        beforeView,
        items,
        sessionId,
        sliceEnd: true,
        throughSeq: nextLineSeq - 1,
      });
    },
    async dispatchProgress({ binding, drive, event, nextLineSeq, sessionId, view }) {
      const adapter = registry.require(binding.channelKey, sessionId).adapter;
      const live = ensureLiveSlice(drive, adapter, binding);
      const eventTurnId = turnIdOfEvent(event) ?? binding.turnId ?? view.session.latestTurnId;
      await invokeAdapterEvent({
        adapter,
        binding,
        event,
        live,
        position: { index: 0, line: nextLineSeq },
        sessionId,
        turnId: eventTurnId,
        view,
      });
    },

    async dispatchCommitted({
      beforeView,
      binding,
      drive,
      ended,
      items,
      sessionId,
      sliceEnd,
      throughSeq,
    }) {
      const adapter = registry.require(binding.channelKey, sessionId).adapter;
      const live = ensureLiveSlice(drive, adapter, binding);
      const view = structuredClone(beforeView);
      const reader = createEventReader();
      let sawEnded = ended;

      for (const item of items) {
        if (item.kind === "progress") {
          await this.dispatchProgress({ ...item, binding, drive, sessionId, view });
          continue;
        }
        const { line, seq } = item;
        if (!("facts" in line) || seq <= binding.dispatchedSeq) continue;
        let factTurnId: string | undefined;
        const lineFacts: SessionEvent[] = [];
        for (const streamEvent of reader.read(line, seq)) {
          const { meta, ...rawEvent } = streamEvent;
          if (rawEvent.type === "content.delta" || rawEvent.type === "call.progress") continue;
          lineFacts.push(rawEvent);
          foldReceivedEvent(view, streamEvent);
          if (rawEvent.type === "session.ended") sawEnded = true;
          const eventTurnId =
            turnIdOfEvent(rawEvent) ?? binding.turnId ?? view.session.latestTurnId;
          if (eventTurnId !== undefined) factTurnId = eventTurnId;
          await invokeAdapterEvent({
            adapter,
            binding,
            event: rawEvent,
            live,
            position: meta.position,
            sessionId,
            turnId: eventTurnId,
            view,
          });
        }
        const resolvedTurnId = factTurnId ?? binding.turnId ?? view.session.latestTurnId;
        await invokeAdapterEvent({
          adapter,
          binding,
          event: { facts: lineFacts, position: seq },
          live,
          position: { index: 0, line: seq },
          sessionId,
          turnId: resolvedTurnId,
          view,
        });
      }

      const nextDispatchedSeq = Math.max(binding.dispatchedSeq, throughSeq);
      live.expectedDispatchedSeq = nextDispatchedSeq;

      if (sliceEnd) {
        try {
          await live.bg.settle();
        } finally {
          live.bg.close();
          liveSlices.delete(drive);
        }
      }

      const nextBinding: ChannelBindingRecord = {
        ...binding,
        dispatchedSeq: nextDispatchedSeq,
        ...(sawEnded && { retired: true as const }),
        state: cloneJsonObject(live.state),
      };
      assertChannelMetaBounds(nextBinding, "saved channel state");
      return nextBinding;
    },
  };
}
