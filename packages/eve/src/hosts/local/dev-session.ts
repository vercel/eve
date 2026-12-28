import { randomUUID } from "node:crypto";

import { createChannelAddress } from "#channel/channel-address.js";
import type { SessionAuthContext } from "#channel/types.js";
import type { SessionStorage } from "#hosts/fenced/storage.js";
import {
  createLocalRuntime,
  type LocalAgentRevision,
  type LocalRuntime,
} from "#hosts/local/runtime.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import {
  emptySessionView,
  foldEvents,
  openInteractions,
} from "#protocol/session-projection/public-view.js";
import type { Interaction } from "#protocol/session-projection/ui-selectors.js";
import type { SessionAgent } from "#execution/session/session-agent.js";
import type { Delivery } from "#shared/delivery.js";
import { parseAnswers } from "#shared/input.js";
import type {
  ChildSessionReader,
  SessionHandle,
  SessionStreamOptions,
  SubagentReadable,
} from "#shared/session.js";

export interface EmbeddedSessionOptions {
  readonly agentSource?: () => LocalAgentRevision;
  readonly identity?: SessionAuthContext | null;
  readonly runtime?: LocalRuntime;
  readonly storage?: SessionStorage;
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
  const ownsRuntime = options.runtime === undefined;
  const runtime =
    options.runtime ??
    createLocalRuntime(
      { agent },
      {
        ...(options.agentSource !== undefined && { agentSource: options.agentSource }),
        storage: options.storage,
      },
    );
  let disposePromise: Promise<void> | undefined;
  const disposeOwned = (): Promise<void> => {
    if (!ownsRuntime) return Promise.resolve();
    disposePromise ??= runtime.dispose();
    return disposePromise;
  };
  try {
    const address = createChannelAddress({
      adapter: { kind: "http" },
      channelName: CHANNEL_NAME,
      continuationToken: `embedded-${randomUUID()}`,
      runtime,
    });
    const { session } = await address.create({ auth });
    const { id } = session;
    const childReader = (
      target: { readonly data: { readonly sessionId: string } } | string,
    ): ChildSessionReader => {
      const childId = typeof target === "string" ? target : target.data.sessionId;
      return {
        id: childId,
        agent: childReader,
        async *stream(streamOptions: SessionStreamOptions = {}): AsyncIterable<SessionStreamEvent> {
          yield* await runtime.getEventStream(childId, {
            follow: streamOptions.follow,
            signal: streamOptions.signal,
            startIndex: streamOptions.startIndex,
          });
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
        const events: SessionStreamEvent[] = [];
        for await (const event of await runtime.getEventStream(id, { follow: false }))
          events.push(event);
        return openInteractions(foldEvents(emptySessionView(), events));
      },
    };
  } catch (error) {
    await disposeOwned().catch(() => {});
    throw error;
  }
}
