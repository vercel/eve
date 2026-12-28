import type { SessionStoreTransport } from "#client/session-store-transport.js";
import type { SessionStreamOptions } from "#client/types.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";

export interface SessionEventStreamOptions {
  readonly startIndex?: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly reconnect?: SessionStreamOptions["reconnect"];
  readonly onEvent: (event: SessionStreamEvent, historical: boolean) => void;
  readonly onError: (error: unknown) => void;
  readonly onPosition?: (position: number) => void;
  readonly onReconnectChange?: (reconnecting: boolean) => void;
}

export class SessionEventStream {
  readonly #controller = new AbortController();
  readonly #caughtUp = Promise.withResolvers<void>();
  readonly caughtUp = this.#caughtUp.promise;
  #ended = false;
  #headers: SessionEventStreamOptions["headers"];
  #reconnectPolicy: SessionStreamOptions["reconnect"];

  constructor(transport: SessionStoreTransport, options: SessionEventStreamOptions) {
    this.setOptions(options);
    void this.caughtUp.catch(() => {});
    void (async () => {
      let historical = true;
      try {
        const events = transport.openStream({
          onCaughtUp: () => {
            historical = false;
            this.#caughtUp.resolve();
          },
          onPosition: (position) => {
            if (!this.#controller.signal.aborted) options.onPosition?.(position);
          },
          onReconnectChange: (reconnecting) => {
            if (!this.#controller.signal.aborted) options.onReconnectChange?.(reconnecting);
          },
          resolveHeaders: () => this.#headers,
          resolveReconnectPolicy: () => this.#reconnectPolicy,
          signal: this.#controller.signal,
          startIndex: options.startIndex,
        });
        for await (const event of events) {
          if (this.#controller.signal.aborted) return;
          options.onEvent(event, historical);
          if (this.#controller.signal.aborted) return;
          if (event.type === "session.ended") break;
        }
        this.#caughtUp.resolve();
      } catch (error) {
        this.#ended = true;
        this.#caughtUp.reject(error);
        if (!this.#controller.signal.aborted) options.onError(error);
      } finally {
        this.#ended = true;
      }
    })();
  }

  get ended(): boolean {
    return this.#ended;
  }

  setOptions(options: Pick<SessionEventStreamOptions, "headers" | "reconnect">): void {
    if ("headers" in options) this.#headers = options.headers;
    if ("reconnect" in options) this.#reconnectPolicy = options.reconnect;
  }

  close(): void {
    this.#ended = true;
    const error = new DOMException("Session stream was detached.", "AbortError");
    this.#controller.abort(error);
    this.#caughtUp.reject(error);
  }
}
