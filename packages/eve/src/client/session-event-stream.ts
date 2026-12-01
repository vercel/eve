import type { SessionStreamEvent } from "#protocol/session-event.js";
import { ClientSession, followClientSession } from "#client/session.js";
import type { SessionStreamOptions } from "#client/types.js";
import type { SessionHandle } from "#shared/session.js";

export interface SessionEventStreamOptions {
  readonly startIndex?: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly reconnect?: SessionStreamOptions["reconnect"];
  readonly onEvent: (event: SessionStreamEvent, historical: boolean) => void;
  readonly onError: (error: unknown) => void;
}

export class SessionEventStream {
  readonly #controller = new AbortController();
  readonly #caughtUp = Promise.withResolvers<void>();
  readonly caughtUp = this.#caughtUp.promise;
  #ended = false;
  #headers: SessionEventStreamOptions["headers"];
  #reconnectPolicy: SessionStreamOptions["reconnect"];

  constructor(session: SessionHandle, options: SessionEventStreamOptions) {
    this.setOptions(options);
    void this.caughtUp.catch(() => {});
    void (async () => {
      let historical = true;
      try {
        if (session instanceof ClientSession) {
          const events = followClientSession(session, {
            signal: this.#controller.signal,
            resolveHeaders: () => this.#headers,
            resolveReconnectPolicy: () => this.#reconnectPolicy,
            startIndex: options.startIndex,
            onCaughtUp: () => {
              historical = false;
              this.#caughtUp.resolve();
            },
          });
          for await (const event of events) {
            if (this.#controller.signal.aborted) return;
            options.onEvent(event, historical);
            if (event.type === "session.ended") break;
          }
          this.#caughtUp.resolve();
        } else {
          let nextIndex = options.startIndex ?? 0;
          let ended = false;
          for await (const event of session.stream({
            follow: false,
            signal: this.#controller.signal,
            startIndex: options.startIndex,
          })) {
            if (this.#controller.signal.aborted) return;
            options.onEvent(event, true);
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
          historical = false;
          this.#caughtUp.resolve();
          if (!ended) {
            for await (const event of session.stream({
              follow: true,
              signal: this.#controller.signal,
              startIndex: nextIndex,
            })) {
              if (this.#controller.signal.aborted) return;
              options.onEvent(event, false);
              if (event.type === "session.ended") break;
            }
          }
        }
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
