import type { Adapter, AdapterPostableMessage } from "#compiled/chat/index.js";
import { isNotImplemented } from "#channels/chat-sdk/notImplemented.js";

export interface ChatSdkStreamState {
  /** @internal Message id of the in-flight streamed assistant post (edit fallback). */
  anchorMessageId?: string | null;
  /** @internal Text streamed for the anchor so far, including deltas no throttled edit has shown yet. */
  streamText?: string | null;
  /** @internal Text the anchor showed after its last successful post or edit. */
  shownText?: string | null;
  /**
   * Whether `adapter.editMessage` works for this session. Set to `false` once
   * an edit throws {@link isNotImplemented}, which disables streaming edits for
   * the rest of the session.
   * @internal
   */
  editSupported?: boolean;
  /** @internal Epoch ms of the last streaming edit, used to throttle edits. */
  lastEditAtMs?: number | null;
  /** @internal Id of the content part streaming into the anchor. */
  streamPartId?: string | null;
}

export interface ChatSdkStreamThread {
  readonly adapter: {
    editMessage(
      threadId: string,
      messageId: string,
      message: AdapterPostableMessage,
    ): Promise<unknown>;
    readonly stream?: Adapter["stream"];
  };
  readonly id: string;
  post(
    message: { readonly markdown: string } | AsyncIterable<string>,
  ): Promise<{ readonly id: string }>;
}

export interface ChatSdkStreamChannel {
  readonly state: ChatSdkStreamState;
  readonly streaming: boolean;
  readonly streamingEditIntervalMs: number;
  readonly thread: ChatSdkStreamThread | null;
}

interface ActiveTextStream {
  readonly close: () => void;
  readonly done: Promise<{ readonly error: unknown } | undefined>;
  readonly partId: string;
  readonly push: (chunk: string) => void;
  text: string;
}

const activeTextStreams = new WeakMap<ChatSdkStreamState, ActiveTextStream>();

function createTextStreamQueue(initialChunk: string) {
  const chunks: string[] = [initialChunk];
  let closed = false;
  let waiting: ((result: IteratorResult<string>) => void) | null = null;

  const push = (chunk: string): void => {
    if (closed || !chunk) return;
    if (waiting !== null) {
      const resolve = waiting;
      waiting = null;
      resolve({ done: false, value: chunk });
      return;
    }
    chunks.push(chunk);
  };

  const close = (): void => {
    if (closed) return;
    closed = true;
    if (waiting !== null) {
      const resolve = waiting;
      waiting = null;
      resolve({ done: true, value: undefined });
    }
  };

  const iterable: AsyncIterable<string> = {
    [Symbol.asyncIterator](): AsyncIterator<string> {
      return {
        next(): Promise<IteratorResult<string>> {
          const chunk = chunks.shift();
          if (chunk !== undefined) return Promise.resolve({ done: false, value: chunk });
          if (closed) return Promise.resolve({ done: true, value: undefined });
          return new Promise((resolve) => {
            waiting = resolve;
          });
        },
        return(): Promise<IteratorResult<string>> {
          close();
          return Promise.resolve({ done: true, value: undefined });
        },
      };
    },
  };

  return { close, iterable, push };
}

function startThreadStream(
  thread: ChatSdkStreamThread,
  partId: string,
  initialChunk: string,
): ActiveTextStream {
  const queue = createTextStreamQueue(initialChunk);
  const done = (async () => {
    try {
      await thread.post(queue.iterable);
    } catch (error) {
      queue.close();
      return { error };
    }
  })();
  return { close: queue.close, done, partId, push: queue.push, text: initialChunk };
}

export async function closeActiveTextStream(state: ChatSdkStreamState): Promise<boolean> {
  const active = activeTextStreams.get(state);
  if (active === undefined) return false;
  activeTextStreams.delete(state);
  active.close();
  await active.done;
  return true;
}

export function canStreamEdits(streaming: boolean, state: ChatSdkStreamState): boolean {
  return streaming && state.editSupported !== false;
}

export function resetStream(state: ChatSdkStreamState): void {
  state.anchorMessageId = null;
  state.lastEditAtMs = null;
  state.streamPartId = null;
  state.streamText = null;
  state.shownText = null;
}

export async function ignoreNotImplemented(operation: () => Promise<unknown>): Promise<void> {
  try {
    await operation();
  } catch (error) {
    if (!isNotImplemented(error)) throw error;
  }
}

export async function editChatSdkMessage(input: {
  readonly message: AdapterPostableMessage;
  readonly messageId: string;
  readonly onError?: (error: unknown) => void;
  readonly rethrowNotImplemented?: boolean;
  readonly state: ChatSdkStreamState;
  readonly thread: Pick<ChatSdkStreamThread, "adapter" | "id">;
}): Promise<boolean> {
  if (input.state.editSupported === false) return false;
  try {
    await input.thread.adapter.editMessage(input.thread.id, input.messageId, input.message);
    return true;
  } catch (error) {
    if (isNotImplemented(error)) {
      input.state.editSupported = false;
      if (input.rethrowNotImplemented === true) throw error;
      return false;
    }
    if (input.onError !== undefined) {
      input.onError(error);
      return false;
    }
    throw error;
  }
}

export async function applyStreamDelta(
  channel: ChatSdkStreamChannel,
  data: { readonly delta: string; readonly kind?: string; readonly partId: string },
): Promise<void> {
  if (!channel.thread || !canStreamEdits(channel.streaming, channel.state)) return;
  const streaming = channel.state.streamPartId === data.partId;
  if (data.kind === undefined ? !streaming : data.kind !== "text") return;
  if (typeof channel.thread.adapter.stream === "function") {
    channel.state.streamPartId = data.partId;
    if (!data.delta) return;
    const active = activeTextStreams.get(channel.state);
    if (active?.partId === data.partId) {
      active.text += data.delta;
      active.push(data.delta);
      return;
    }
    if (active !== undefined) await closeActiveTextStream(channel.state);
    activeTextStreams.set(
      channel.state,
      startThreadStream(channel.thread, data.partId, data.delta),
    );
    return;
  }
  const currentText = streaming ? channel.state.streamText : null;
  const message = (currentText ?? "") + data.delta;
  if (!message) return;
  channel.state.streamText = message;
  const anchor = channel.state.anchorMessageId;
  if (!anchor || !streaming) {
    const sent = await channel.thread.post({ markdown: message });
    channel.state.shownText = message;
    channel.state.anchorMessageId = sent.id;
    channel.state.streamPartId = data.partId;
    channel.state.lastEditAtMs = Date.now();
    return;
  }
  const lastEdit = channel.state.lastEditAtMs ?? 0;
  if (Date.now() - lastEdit < channel.streamingEditIntervalMs) return;
  const edited = await editChatSdkMessage({
    message: { markdown: message },
    messageId: anchor,
    state: channel.state,
    thread: channel.thread,
  });
  if (edited) {
    channel.state.shownText = message;
    channel.state.lastEditAtMs = Date.now();
  }
}

export async function finalizeStream(
  channel: ChatSdkStreamChannel,
  partId: string,
  message: string,
  postWhenNoAnchor: boolean,
): Promise<void> {
  const active = activeTextStreams.get(channel.state);
  if (active?.partId === partId) {
    resetStream(channel.state);
    if (message.startsWith(active.text)) active.push(message.slice(active.text.length));
    activeTextStreams.delete(channel.state);
    active.close();
    const result = await active.done;
    if (result !== undefined) {
      if (isNotImplemented(result.error)) channel.state.editSupported = false;
      throw result.error;
    }
    return;
  }
  if (active !== undefined) await closeActiveTextStream(channel.state);
  const { anchorMessageId: anchor, shownText } = channel.state;
  resetStream(channel.state);
  const thread = channel.thread;
  if (!thread) return;
  if (!anchor) {
    if (postWhenNoAnchor) await thread.post({ markdown: message });
    return;
  }
  if (shownText === message) return;
  try {
    await thread.adapter.editMessage(thread.id, anchor, { markdown: message });
  } catch (error) {
    if (isNotImplemented(error)) channel.state.editSupported = false;
    throw error;
  }
}
