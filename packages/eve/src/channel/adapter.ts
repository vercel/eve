import type { JsonObject } from "#shared/json.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { contentPhase } from "#protocol/session-events/catalog.js";
import type { ContextAccessor } from "#context/key.js";
import type { StepInput } from "#harness/types.js";
import { attachClientContext, readClientContext } from "#shared/client-context.js";
import { attachInputText, readInputText } from "#shared/input-text.js";
import { createLogger, logError } from "#context/logging.js";
import type { FactPosition, Scope } from "#protocol/session-events/envelope.js";
import type { ChannelContext } from "#shared/channel-context.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import type { DeliverPayload } from "#channel/types.js";
import type { ChannelDelivery } from "#shared/channel-delivery.js";
import type { UploadPolicy } from "#channel/upload-policy.js";
import { createBackgroundWork } from "#channel/background-work.js";
import { markTurnFailureFollowedBySessionEnd } from "#channel/reply.js";
import type {
  FetchFileContext,
  FetchFileResult,
  FetchFileFunction,
} from "#shared/channel-definition.js";
import type { ChannelAudienceProjector } from "#channel/audience.js";
import type { ChannelSpaceProjector } from "#channel/space.js";
import {
  recordChannelDeliveryFailure,
  withChannelDeliverySpan,
} from "#instrumentation/tracing/eve/channel-delivery-span.js";
import { snapshotValue } from "#shared/value-delta.js";

const log = createLogger("channel.adapter");

export interface ChannelAdapterContext<TState = Record<string, unknown>> extends ChannelContext {
  state: TState;

  readonly ctx: ContextAccessor;

  /** @internal */
  readonly inputSource?: string;

  readonly position?: FactPosition;
  readonly scope?: Scope;
  readonly view?: SessionView;
  /** @internal */
  readonly waitUntil?: (task: Promise<unknown>) => void;
}

type StateOf<TCtx> = TCtx extends ChannelAdapterContext<infer S> ? S : Record<string, unknown>;

type EventHandler<
  T extends SessionEvent["type"],
  TCtx extends ChannelAdapterContext<any> = ChannelAdapterContext,
> = (event: Extract<SessionEvent, { type: T }>, ctx: TCtx) => void | Promise<void>;

export type ChannelEventHandlers<TCtx extends ChannelAdapterContext<any> = ChannelAdapterContext> =
  {
    [K in SessionEvent["type"]]?: EventHandler<K, TCtx>;
  } & {
    committed?: (line: CommittedLine, ctx: TCtx) => void | Promise<void>;
  };

/** A line the session committed: the facts its channel heard, in order, and its position. */
export interface CommittedLine {
  readonly facts: readonly SessionEvent[];
  readonly position: number;
}

export type { FetchFileContext, FetchFileResult };

export type ChannelInstrumentationMetadata = Readonly<Record<string, unknown>>;

export type ChannelInstrumentationMetadataProjector = (
  state: Record<string, unknown> | undefined,
) => ChannelInstrumentationMetadata;

export interface ChannelStatusKeepalive<
  TCtx extends ChannelAdapterContext<any> = ChannelAdapterContext,
> {
  readonly intervalMs: number;
  readonly maxRefreshes: number;
  readonly shouldRefresh?: (state: StateOf<TCtx>) => boolean;
  readonly firstRefreshMs?: (state: StateOf<TCtx>) => number | undefined;
  readonly refresh: (
    ctx: TCtx,
    turn?: { readonly turnId: string; readonly view: SessionView },
  ) => Promise<boolean> | boolean;
}

export type ChannelAdapter<TCtx extends ChannelAdapterContext<any> = ChannelAdapterContext> = {
  readonly kind: string;

  readonly state?: Record<string, unknown>;

  deliver?(payload: DeliverPayload, ctx: TCtx): StepInput | void | Promise<StepInput | void>;

  /** @internal */
  createAdapterContext?(base: ChannelAdapterContext<StateOf<TCtx>>): TCtx;

  settle?(state: StateOf<TCtx>): Promise<boolean>;

  close?(state: StateOf<TCtx>): void;

  statusKeepalive?: ChannelStatusKeepalive<TCtx>;

  readonly fetchFile?: FetchFileFunction;

  readonly preserveAuthAttributes?: readonly string[];

  readonly uploadPolicy?: UploadPolicy;

  readonly instrumentation?: {
    readonly metadata?: ChannelInstrumentationMetadataProjector;
    readonly audience?: ChannelAudienceProjector;
    readonly space?: ChannelSpaceProjector;
  };
} & ChannelEventHandlers<TCtx>;

export function defaultDeliverResult(
  payload: Pick<ChannelDelivery, "message" | "answers" | "context" | "outputSchema"> & {
    readonly metadata?: JsonObject;
  },
): StepInput | undefined {
  if (payload.message !== undefined) {
    return attachClientContext(
      attachInputText(
        {
          answers: payload.answers,
          message: payload.message,
          context: payload.context,
          ...(payload.metadata !== undefined && { metadata: payload.metadata }),
          outputSchema: payload.outputSchema,
        },
        readInputText(payload),
      ),
      readClientContext(payload),
    );
  }

  if (payload.answers !== undefined && payload.answers.length > 0) {
    return attachClientContext(
      {
        answers: payload.answers,
        context: payload.context,
        outputSchema: payload.outputSchema,
      },
      readClientContext(payload),
    );
  }

  if (
    (payload.context !== undefined && payload.context.length > 0) ||
    (readClientContext(payload)?.length ?? 0) > 0
  ) {
    return attachClientContext(
      { context: payload.context, outputSchema: payload.outputSchema },
      readClientContext(payload),
    );
  }

  if (payload.outputSchema !== undefined) {
    return { outputSchema: payload.outputSchema };
  }

  return undefined;
}

export function getAdapterKind(adapter: ChannelAdapter): string {
  return adapter.kind;
}

export function seedChannelState(
  seed: Record<string, unknown> | undefined,
  state: Record<string, unknown> | undefined,
): Record<string, unknown> {
  return { ...structuredClone(seed), ...snapshotValue(state) };
}

export async function callAdapterEventHandler(
  adapter: ChannelAdapter,
  event: SessionEvent | CommittedLine,
  ctx: ChannelAdapterContext,
): Promise<void> {
  const type = "facts" in event ? "committed" : event.type;
  const handler = adapter[type] as
    | ((event: SessionEvent | CommittedLine, ctx: ChannelAdapterContext) => void | Promise<void>)
    | undefined;
  if (handler === undefined) return;
  const adapterKind = getAdapterKind(adapter);
  const delivery = {
    adapterKind,
    eventType: type,
    reachesPerson: reachesPerson(event),
    turnId: ctx.scope?.turnId,
  };
  await withChannelDeliverySpan(delivery, async () => {
    try {
      await handler(event, ctx);
    } catch (error) {
      const errorId = logError(log, "adapter event handler threw — event swallowed", error, {
        adapterKind,
        eventType: type,
      });
      recordChannelDeliveryFailure("channel_handler_failed", errorId);
    }
  });
}

function reachesPerson(event: SessionEvent | CommittedLine): boolean {
  if ("facts" in event) return false;
  if (event.type === "interaction.opened") return true;
  return (
    event.type === "content.completed" &&
    event.data.kind === "text" &&
    contentPhase(event.data.phase) === "reply"
  );
}

export interface AdapterEventDispatchItem {
  readonly event: SessionEvent;
  readonly position: FactPosition;
  readonly progress: boolean;
  readonly view: SessionView;
}

export interface AdapterEventDispatcher {
  deliver(items: readonly AdapterEventDispatchItem[]): Promise<void>;
  settle(): Promise<boolean>;
  close(): void;
}

export function createAdapterEventDispatcher(input: {
  readonly adapter: ChannelAdapter;
  readonly beforeEvent?: (event: SessionEvent) => Promise<boolean> | boolean;
  readonly invoke: (
    event: SessionEvent | CommittedLine,
    meta: {
      readonly position: FactPosition;
      readonly scope: Scope | undefined;
      readonly view: SessionView;
      readonly waitUntil: (task: Promise<unknown>) => void;
    },
  ) => Promise<void>;
  readonly onAfterDeliver?: () => void;
  readonly onSettle?: () => Promise<boolean> | undefined;
  readonly onClose?: () => void;
}): AdapterEventDispatcher {
  const bg = createBackgroundWork({ adapterKind: input.adapter.kind });
  return {
    async deliver(items) {
      if (items.length === 0) return;
      let line: { facts: SessionEvent[]; position: FactPosition; view: SessionView } | undefined;
      const flushLine = async () => {
        if (line === undefined) return;
        const { facts, position, view } = line;
        line = undefined;
        await input.invoke(
          { facts, position: position.line },
          {
            position: { index: 0, line: position.line },
            scope: undefined,
            view,
            waitUntil: bg.waitUntilFor("committed"),
          },
        );
      };
      const failedSessionLines = new Set<number>();
      for (const item of items) {
        if (
          !item.progress &&
          item.event.type === "session.ended" &&
          item.event.data.outcome === "failed"
        ) {
          failedSessionLines.add(item.position.line);
        }
      }
      for (const { event, position, progress, view } of items) {
        if (line !== undefined && line.position.line !== position.line) await flushLine();
        if (input.beforeEvent !== undefined && (await input.beforeEvent(event))) continue;
        if (!progress) {
          if (line === undefined) line = { facts: [event], position, view };
          else {
            line.facts.push(event);
            line.view = view;
          }
        }
        if (event.type === "turn.settled" && failedSessionLines.has(position.line)) {
          markTurnFailureFollowedBySessionEnd(event.data);
        }
        await input.invoke(event, {
          position,
          scope: "scope" in event ? event.scope : undefined,
          view,
          waitUntil: bg.waitUntilFor(event.type),
        });
      }
      await flushLine();
      input.onAfterDeliver?.();
    },
    async settle() {
      const worked = await bg.settle();
      return (await input.onSettle?.()) === true || worked;
    },
    close() {
      bg.close();
      input.onClose?.();
    },
  };
}
