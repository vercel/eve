import {
  type ClientSession,
  followClientSession,
  sendFollowedClientSession,
} from "#client/session.js";
import type { SendTurnPayload, SessionStreamOptions } from "#client/types.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import type { Delivery } from "#shared/delivery.js";
import type { SessionCancelOptions, SessionHandle, SubagentReadable } from "#shared/session.js";
import { serializeOutputSchema, type ToolSchemaSource } from "#shared/schema-emission.js";

function isSubagentReadable(value: unknown): value is SubagentReadable {
  return (
    typeof value === "object" && value !== null && typeof Reflect.get(value, "agent") === "function"
  );
}

export interface SessionStoreStreamOpenOptions {
  readonly signal: AbortSignal;
  readonly startIndex?: number;
  readonly resolveHeaders: () => Readonly<Record<string, string>> | undefined;
  readonly resolveReconnectPolicy: () => SessionStreamOptions["reconnect"];
  readonly onCaughtUp: () => void;
  readonly onPosition?: (position: number) => void;
  readonly onReconnectChange?: (reconnecting: boolean) => void;
}

export interface SessionStoreControlOptions {
  readonly signal?: AbortSignal;
}

export interface SessionStoreTransport {
  readonly id: string;
  readonly subagents?: SubagentReadable;
  openStream(options: SessionStoreStreamOpenOptions): AsyncIterable<SessionStreamEvent>;
  sendTurn(input: SendTurnPayload): Promise<Delivery>;
  cancel(options?: SessionCancelOptions & SessionStoreControlOptions): Promise<Delivery>;
  clear(options?: SessionStoreControlOptions): Promise<Delivery>;
  compact(options?: SessionStoreControlOptions): Promise<Delivery>;
  end(options?: SessionStoreControlOptions): Promise<Delivery>;
  dispose?(): Promise<void>;
  prepare?(signal: AbortSignal): Promise<void>;
  readInbox?(): string | undefined;
}

export function createHttpSessionTransport(session: ClientSession): SessionStoreTransport {
  return {
    id: session.id,
    subagents: session,
    openStream(options) {
      return followClientSession(session, {
        onCaughtUp: options.onCaughtUp,
        onPosition: options.onPosition,
        onReconnectChange: options.onReconnectChange,
        resolveHeaders: options.resolveHeaders,
        resolveReconnectPolicy: options.resolveReconnectPolicy,
        signal: options.signal,
        startIndex: options.startIndex,
      });
    },
    sendTurn: (input) => sendFollowedClientSession(session, input),
    cancel: (options) => session.cancel(options),
    clear: (options) => session.clear(options),
    compact: (options) => session.compact(options),
    end: (options) => session.end(options),
    prepare: (signal) => session.prewarm({ signal }).then(() => undefined),
    readInbox: () => session.state.inbox,
  };
}

export function createHandleSessionTransport(handle: SessionHandle): SessionStoreTransport {
  let endedByCaller = false;
  return {
    id: handle.id,
    ...(isSubagentReadable(handle) && { subagents: handle }),
    async *openStream(options) {
      let nextIndex = options.startIndex ?? 0;
      let ended = false;
      for await (const event of handle.stream({
        follow: false,
        signal: options.signal,
        startIndex: options.startIndex,
      })) {
        if (options.signal.aborted) return;
        yield event;
        if (typeof event.meta?.next === "number") {
          nextIndex = event.meta.next;
        } else if (typeof event.meta?.position?.line === "number") {
          nextIndex = Math.max(nextIndex, event.meta.position.line + 1);
        }
        if (event.type === "session.ended") {
          ended = true;
          break;
        }
      }
      options.onCaughtUp();
      if (ended || options.signal.aborted) return;
      for await (const event of handle.stream({
        follow: true,
        signal: options.signal,
        startIndex: nextIndex,
      })) {
        if (options.signal.aborted) return;
        yield event;
        if (event.type === "session.ended") break;
      }
    },
    async sendTurn(input) {
      const outputSchema =
        input.outputSchema === undefined
          ? undefined
          : serializeOutputSchema(input.outputSchema as ToolSchemaSource);
      if (input.message !== undefined) {
        return await handle.send(input.message, {
          ...(input.metadata !== undefined && { metadata: input.metadata }),
          outputSchema,
          turnPolicy: input.turnPolicy,
        });
      }
      return await handle.respond(input.answers ?? [], {
        outputSchema,
      });
    },
    cancel: (options) =>
      handle.cancel(options === undefined ? undefined : { turnId: options.turnId }),
    clear: () => handle.clear(),
    compact: () => handle.compact(),
    end: () => {
      endedByCaller = true;
      return handle.end();
    },
    dispose: () => (endedByCaller ? Promise.resolve() : handle.end().then(() => undefined)),
  };
}
