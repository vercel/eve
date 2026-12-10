import { buildAdapterContext } from "#channel/adapter-context.js";
import { callAdapterEventHandler, type ChannelAdapterContext } from "#channel/adapter.js";
import { createBackgroundWork } from "#channel/background-work.js";
import { type ContextContainer } from "#context/container.js";
import { runEffects, type RunEffectsInput } from "#definitions/cached-slot.js";
import { runHarnessObservers } from "#definitions/harness/stack.js";
import { PendingDataPublicationsKey } from "#context/keys.js";
import { setChannelContext } from "#execution/channel-context.js";
import { forwardSessionInput } from "#execution/forward-session-input.js";
import { announceWaiting } from "#harness/session-machine/waiting.js";
import { createLineCommitter } from "#harness/session-machine/lines.js";
import { copyView } from "#protocol/session-projection/fold.js";
import {
  currentView,
  nextLinePosition,
  recordPublishedLine,
} from "#harness/session-machine/current.js";
import { type SessionPublication } from "#harness/types.js";
import { withUsageInEffect } from "#harness/usage-sink.js";
import { eventsOfLine } from "#protocol/session-lines.js";
import { type SessionEvent, type SessionStreamEvent } from "#protocol/session-event.js";
import { type FactPosition } from "#protocol/session-events/envelope.js";
import { commitDataFact } from "#harness/session-machine/data.js";
import { SessionStreamWriteError } from "#harness/session-stream-write-error.js";
import { type SessionView } from "#protocol/session-projection/tables.js";
import { ChannelKey } from "#runtime/sessions/runtime-context-keys.js";

import { isDataEmittedLine, sameLine, type OrphanedLine } from "./orphaned-lines.js";

export type SessionEventOrigin = "own" | "relayed";

export interface SessionEventWriter {
  close(): Promise<void>;
  release(): void;
}

export interface WrittenEvent {
  readonly event: SessionStreamEvent;
  readonly position: FactPosition;
  readonly progress: boolean;
  readonly view: SessionView;
}

interface StreamWriter extends SessionEventWriter {
  write(bytes: Uint8Array): Promise<void>;
}

export interface SessionEventDispatcher {
  readonly adapterCtx: ChannelAdapterContext;
  react(
    written: readonly WrittenEvent[],
    options?: Omit<RunEffectsInput, "written">,
  ): Promise<void>;
}

interface EventDispatcher extends SessionEventDispatcher {
  deliver(written: readonly WrittenEvent[]): Promise<void>;
  settle(): Promise<void>;
  close(): void;
}

export interface SessionEventPublisher {
  readonly dispatcher: SessionEventDispatcher;
  readonly writer: Pick<SessionEventWriter, "close">;
  emit(
    publication: SessionPublication,
    options?: { readonly close?: boolean },
  ): Promise<readonly WrittenEvent[]>;
  publish(publication: SessionPublication): Promise<void>;
  drain(): Promise<void>;
  finish(options?: { readonly announce?: boolean }): Promise<void>;
  release(): Promise<void>;
}

export function openSessionEventPublisher(input: {
  readonly cancelTurn?: () => void;
  readonly ctx: ContextContainer;
  readonly origin: SessionEventOrigin;
  readonly sessionWritable: WritableStream<Uint8Array>;
  readonly inputSource?: string;
  readonly orphaned?: readonly OrphanedLine[];
}): SessionEventPublisher {
  const { ctx } = input;
  const orphaned = [...(input.orphaned ?? [])];
  const committing = createLineCommitter();
  let before: SessionView | undefined;
  let emit: (
    publication: SessionPublication,
    options?: { readonly close?: boolean },
  ) => Promise<readonly WrittenEvent[]>;
  const dispatcher = createSessionEventDispatcher({
    ...input,
    flushPendingData: async () => {
      const pendingData = ctx.get(PendingDataPublicationsKey);
      if (pendingData === undefined || pendingData.length === 0) return;
      const queued = pendingData.splice(0);
      if (currentView(ctx).session.status === "ended") return;
      for (const { data, scope } of queued) {
        await emit(commitDataFact(data, scope));
      }
    },
  });
  const writer = openSessionEventWriter(input.sessionWritable);
  const emitOne = async (
    publication: SessionPublication,
    options?: { readonly close?: boolean },
  ): Promise<readonly WrittenEvent[]> => {
    const committer = await committing;
    if (before === undefined) before = copyView(currentView(ctx));
    const at = new Date().toISOString();
    const written: WrittenEvent[] = [];
    const lines = committer.commit(currentView(ctx), publication, nextLinePosition(ctx), at);
    for (const { line, bytes } of lines) {
      const position = nextLinePosition(ctx);
      const earlier = orphaned[0];
      if (earlier !== undefined) {
        if (earlier.position !== position || !sameLine(earlier.line, line)) {
          throw new Error("A retried step published differently from its interrupted attempt.");
        }
        orphaned.shift();
        const lineAt = "facts" in earlier.line ? earlier.line.at : at;
        recordPublishedLine(
          ctx,
          earlier.line,
          position,
          eventsOfLine(earlier.line, position, lineAt),
        );
        if (!isDataEmittedLine(earlier.line)) {
          while (
            orphaned[0] !== undefined &&
            orphaned[0].position === nextLinePosition(ctx) &&
            isDataEmittedLine(orphaned[0].line)
          ) {
            const trailing = orphaned.shift()!;
            const trailingAt = "facts" in trailing.line ? trailing.line.at : at;
            recordPublishedLine(
              ctx,
              trailing.line,
              trailing.position,
              eventsOfLine(trailing.line, trailing.position, trailingAt),
            );
          }
        }
        continue;
      }
      await writer.write(bytes).catch((error: unknown) => {
        committer.reset();
        throw error;
      });
      const lineEvents = eventsOfLine(line, position, at);
      recordPublishedLine(ctx, line, position, lineEvents);
      const progress = "progress" in line;
      const view = currentView(ctx);
      lineEvents.forEach((event) =>
        written.push({ event, position: event.meta.position, progress, view }),
      );
    }
    if (options?.close === true) await writer.close();
    await dispatcher.deliver(written);
    return written;
  };
  const drain = async (): Promise<void> => {
    await publicationTail;
    await dispatcher.settle();
    await publicationTail;
  };
  let publicationTail: Promise<unknown> = Promise.resolve();
  emit = (
    publication: SessionPublication,
    options?: { readonly close?: boolean },
  ): Promise<readonly WrittenEvent[]> => {
    const next = publicationTail.then(() => emitOne(publication, options));
    publicationTail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };
  const publish = async (publication: SessionPublication): Promise<void> => {
    const cancelTurn = input.cancelTurn;
    await dispatcher.react(
      await emit(publication),
      cancelTurn === undefined ? undefined : { cancelTurn: () => cancelTurn() },
    );
  };
  return {
    dispatcher,
    writer,
    emit,
    publish,
    drain,
    async finish(options) {
      if (before === undefined) return;
      const announced =
        options?.announce === false ? undefined : announceWaiting(before, currentView(ctx));
      before = undefined;
      if (announced !== undefined && announced.length > 0) await publish(announced);
    },
    async release() {
      try {
        await drain();
      } finally {
        dispatcher.close();
        writer.release();
      }
    },
  };
}

function createSessionEventDispatcher(input: {
  readonly ctx: ContextContainer;
  readonly flushPendingData: () => Promise<void>;
  readonly inputSource?: string;
}): EventDispatcher {
  const { ctx, flushPendingData, inputSource } = input;
  const adapter = ctx.require(ChannelKey);
  const adapterCtx = buildAdapterContext(adapter, ctx);
  const deliveryCtx = inputSource === undefined ? adapterCtx : { ...adapterCtx, inputSource };
  let reacting: Promise<void> = Promise.resolve();
  const background = createBackgroundWork({ adapterKind: adapter.kind });
  const waitUntilFor = background.waitUntilFor;
  const saveChannelState = () =>
    setChannelContext(ctx, { ...adapter, state: { ...adapterCtx.state } });

  return {
    adapterCtx,
    async deliver(written) {
      if (written.length === 0) return;
      let line: { facts: SessionEvent[]; position: FactPosition; view: SessionView } | undefined;
      const committed = async () => {
        if (line === undefined) return;
        const { facts, position, view } = line;
        line = undefined;
        await callAdapterEventHandler(
          adapter,
          { facts, position: position.line },
          {
            ...deliveryCtx,
            position,
            scope: undefined,
            view,
            waitUntil: waitUntilFor("committed"),
          },
        );
      };
      for (const { event, position, progress, view } of written) {
        if (line !== undefined && line.position.line !== position.line) await committed();
        if (await forwardSessionInput(ctx, event, inputSource)) continue;
        if (!progress) (line ??= { facts: [], position, view }).facts.push(event);
        const scope = "scope" in event ? event.scope : undefined;
        const waitUntil = waitUntilFor(event.type);
        await callAdapterEventHandler(adapter, event, {
          ...deliveryCtx,
          position,
          scope,
          view,
          waitUntil,
        });
      }
      await committed();
      saveChannelState();
    },
    async settle() {
      await reacting;
      if (await background.settle()) saveChannelState();
    },
    close: background.close,
    react(written, options) {
      if (written.length === 0) return Promise.resolve();
      const reacted = reacting.then(async () => {
        await runEffects(ctx, { ...options, written });
        await withUsageInEffect(() =>
          runHarnessObservers(
            ctx,
            written.map(({ event }) => event),
            options?.conversation,
          ),
        );
        await flushPendingData();
      });
      reacting = reacted.catch(() => undefined);
      return reacted;
    },
  };
}

export function openSessionEventWriter(sessionWritable: WritableStream<Uint8Array>): StreamWriter {
  const streamWriter = sessionWritable.getWriter();

  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    streamWriter.releaseLock();
  };
  return {
    async write(bytes) {
      await streamWriter.write(bytes).catch((error: unknown) => {
        throw new SessionStreamWriteError(error);
      });
    },
    close: async () => {
      try {
        await streamWriter.close();
      } finally {
        release();
      }
    },
    release,
  };
}
