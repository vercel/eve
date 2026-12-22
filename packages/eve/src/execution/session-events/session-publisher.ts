import { buildAdapterContext } from "#channel/adapter-context.js";
import {
  callAdapterEventHandler,
  createAdapterEventDispatcher,
  type ChannelAdapterContext,
} from "#channel/adapter.js";
import { type ContextContainer } from "#context/container.js";
import { runEffects, type RunEffectsInput } from "#definitions/cached-slot.js";
import { sessionHarness } from "#definitions/agent.js";
import { runHarnessObservers } from "#definitions/harness/stack.js";
import { PendingDataPublicationsKey, PendingSandboxStoppedKey } from "#context/keys.js";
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
import { type WrittenEvent } from "#protocol/session-event.js";
import { commitDataFact } from "#harness/session-machine/data.js";
import { commitSandboxStoppedFact } from "#harness/session-machine/sandbox.js";
import { SessionStreamWriteError } from "#harness/session-stream-write-error.js";
import { type SessionView } from "#protocol/session-projection/tables.js";
import { ChannelKey } from "#runtime/sessions/runtime-context-keys.js";

import { isTrailingInformationalLine, sameLine, type OrphanedLine } from "./orphaned-lines.js";

export type SessionEventOrigin = "own" | "relayed";

export interface SessionEventWriter {
  close(): Promise<void>;
  release(): void;
}

interface StreamWriter extends SessionEventWriter {
  write(bytes: Uint8Array): Promise<void>;
}

export interface SessionEventDispatcher {
  readonly adapterCtx: ChannelAdapterContext;
  saveChannelState(): void;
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
      for (let round = 0; round < 16; round += 1) {
        const pendingData = ctx.get(PendingDataPublicationsKey);
        const hasData = pendingData !== undefined && pendingData.length > 0;
        const pendingSandbox = ctx.get(PendingSandboxStoppedKey);
        const hasSandbox = pendingSandbox !== undefined && pendingSandbox.length > 0;
        if (!hasData && !hasSandbox) return;
        if (hasData) {
          const queued = pendingData.splice(0);
          if (currentView(ctx).session.status !== "ended") {
            for (const { data, scope } of queued) {
              await emit(commitDataFact(data, scope));
            }
          }
        }
        if (hasSandbox) {
          const queued = pendingSandbox.splice(0);
          if (currentView(ctx).session.status === "open") {
            for (const data of queued) {
              const written = await emit(commitSandboxStoppedFact(data));
              if (written.length > 0) {
                await runEffects(ctx, { written });
                const events = written.map(({ event }) => event);
                await withUsageInEffect(async () =>
                  runHarnessObservers(ctx, await sessionHarness(ctx), events),
                );
              }
            }
          }
        }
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
        if (!isTrailingInformationalLine(earlier.line)) {
          while (
            orphaned[0] !== undefined &&
            orphaned[0].position === nextLinePosition(ctx) &&
            isTrailingInformationalLine(orphaned[0].line)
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
  const saveChannelState = () =>
    setChannelContext(ctx, { ...adapter, state: { ...adapterCtx.state } });
  const adapterDispatcher = createAdapterEventDispatcher({
    adapter,
    beforeEvent: (event) => forwardSessionInput(ctx, event, inputSource),
    invoke: (event, meta) => callAdapterEventHandler(adapter, event, { ...deliveryCtx, ...meta }),
    onAfterDeliver: saveChannelState,
    onSettle: () => adapter.settle?.(adapterCtx.state),
    onClose: () => adapter.close?.(adapterCtx.state),
  });

  return {
    adapterCtx,
    saveChannelState,
    deliver: adapterDispatcher.deliver,
    async settle() {
      await reacting;
      if (await adapterDispatcher.settle()) saveChannelState();
    },
    close: adapterDispatcher.close,
    react(written, options) {
      if (written.length === 0) return Promise.resolve();
      const reacted = reacting.then(async () => {
        await runEffects(ctx, { ...options, written });
        const events = written.map(({ event }) => event);
        await withUsageInEffect(async () =>
          runHarnessObservers(ctx, await sessionHarness(ctx), events, options?.conversation),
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
