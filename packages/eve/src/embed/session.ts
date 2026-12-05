import { randomUUID } from "node:crypto";

import { createChannelAddress } from "#channel/channel-address.js";
import type { Runtime, SessionAuthContext } from "#channel/types.js";
import { agentPlatformRuntime } from "#embed/load-agent.js";
import { createInProcessRuntime, type InProcessRuntime } from "#execution/in-process/runtime.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import {
  emptySessionView,
  foldEvents,
  openInteractions,
} from "#protocol/session-projection/public-view.js";
import type { Interaction } from "#protocol/session-projection/reader.js";
import type { SessionAgent } from "#runtime/sessions/session-agent.js";
import type { Delivery } from "#shared/delivery.js";
import { parseAnswers } from "#shared/input.js";
import type {
  ChildSessionReader,
  SessionHandle,
  SessionStreamOptions,
  SubagentReadable,
} from "#shared/session.js";

export interface EmbeddedSessionOptions {
  readonly identity?: SessionAuthContext | null;
  readonly key?: string;
  readonly runtime?: InProcessRuntime;
}

export interface EmbeddedSession extends SessionHandle, SubagentReadable {
  pending(): Promise<readonly Interaction[]>;
}

const CHANNEL_NAME = "embedded";

export async function createSession(
  agent: SessionAgent,
  options: EmbeddedSessionOptions = {},
): Promise<EmbeddedSession> {
  const auth = options.identity ?? null;
  const platformRuntime = options.runtime === undefined ? agentPlatformRuntime(agent) : undefined;
  const ownsRuntime = options.runtime === undefined && platformRuntime === undefined;
  let ownedInProcess: InProcessRuntime | undefined;
  let runtime: Runtime;
  if (options.runtime !== undefined) {
    runtime = options.runtime;
  } else if (platformRuntime !== undefined) {
    runtime = platformRuntime;
  } else {
    ownedInProcess = createInProcessRuntime({ agent });
    runtime = ownedInProcess;
  }
  let disposePromise: Promise<void> | undefined;
  const disposeOwned = (): Promise<void> => {
    if (!ownsRuntime || ownedInProcess === undefined) return Promise.resolve();
    disposePromise ??= ownedInProcess.dispose();
    return disposePromise;
  };
  try {
    const address = createChannelAddress({
      adapter: { kind: "http" },
      channelName: CHANNEL_NAME,
      continuationToken: options.key ?? `embedded-${randomUUID()}`,
      runtime,
    });
    const session =
      (options.key !== undefined ? await address.resolveSession() : undefined) ??
      (await address.create({ auth })).session;
    const { id } = session;
    const childReader = (
      target: { readonly data: { readonly sessionId: string } } | string,
    ): ChildSessionReader => {
      const childId = typeof target === "string" ? target : target.data.sessionId;
      return {
        id: childId,
        agent: childReader,
        async *stream(streamOptions: SessionStreamOptions = {}): AsyncIterable<SessionStreamEvent> {
          const readable = await runtime.getEventStream(childId, {
            follow: streamOptions.follow,
            signal: streamOptions.signal,
            startIndex: streamOptions.startIndex,
          });
          const reader = readable.getReader();
          try {
            for (let next = await reader.read(); !next.done; next = await reader.read()) {
              yield next.value;
            }
          } finally {
            reader.releaseLock();
          }
        },
      };
    };
    return {
      id,
      agent: childReader,
      send: async (message, sendOptions = {}) =>
        await session.send(message, { ...sendOptions, auth }),
      respond: async (answers, respondOptions = {}) =>
        await session.respond(parseAnswers(answers), { ...respondOptions, auth }),
      cancel: async (cancelOptions = {}) => await session.cancel({ ...cancelOptions, auth }),
      clear: async () => await session.clear({ auth }),
      compact: async () => await session.compact({ auth }),
      async end(): Promise<Delivery> {
        let delivery: Delivery;
        try {
          delivery = await session.end({ auth });
        } catch (error) {
          await disposeOwned().catch(() => {});
          throw error;
        }
        const settled = delivery.result().finally(() => disposeOwned());
        void settled.catch(() => {});
        return {
          ...delivery,
          result: () => settled,
        };
      },
      stream: (streamOptions) => session.stream(streamOptions),
      async pending() {
        const reader = (await runtime.getEventStream(id, { follow: false })).getReader();
        const events: SessionStreamEvent[] = [];
        for (let next = await reader.read(); !next.done; next = await reader.read())
          events.push(next.value);
        return openInteractions(foldEvents(emptySessionView(), events));
      },
    };
  } catch (error) {
    await disposeOwned().catch(() => {});
    throw error;
  }
}
