import { StreamDelivery } from "#client/delivery.js";
import { deliveryEvents } from "#client/delivery-events.js";
import { SessionNotActiveError } from "#shared/session-not-active-error.js";
import { emitSessionData } from "#channel/session.js";
import { controlCommand, type SessionControlOptions } from "#channel/types.js";
import { activeServerSessionRuntime } from "#execution/default-session-runtime.js";
import type { PrewarmSessionResult } from "#protocol/prewarm-session.js";
import type { JsonValue } from "#protocol/session-events/envelope.js";
import type { EmitDataOptions } from "#protocol/session-events/families/data.js";
import type { Delivery } from "#shared/delivery.js";
import type {
  ActiveTurnSnapshot,
  ActiveTurnTaskSummary,
  ActiveTurnWaitKind,
  SessionReader,
} from "#shared/session.js";

export type { ActiveTurnSnapshot, ActiveTurnTaskSummary, ActiveTurnWaitKind };

/** Options for emitting session-scoped custom data with `sessions.emitData()`. */
export type SessionEmitDataOptions = Pick<EmitDataOptions, "id">;

export type { PrewarmSessionResult };

/** Options for retiring an active or stranded session with `sessions.end()`. */
export interface SessionEndOptions extends SessionControlOptions {
  /** Optional explanation for ending the session. */
  readonly reason?: string;
}

/**
 * In-process session access for code running inside the eve server, such as
 * hooks, tools, schedules, and channel routes.
 *
 * Available only in code running inside the eve server, where the session
 * store is configured. It operates on any session ID without channel auth, so
 * check that the caller may read, end, or prewarm a session before passing an
 * ID from a request.
 */
export const sessions = {
  /**
   * Returns a read-only handle for reading a session's recorded event stream in
   * process, without calling the deployment's own HTTP stream route.
   */
  attach(sessionId: string): SessionReader {
    return {
      id: sessionId,
      async *stream(options) {
        const runtime = await activeServerSessionRuntime();
        const readable = await runtime.getEventStream(sessionId, options);
        const reader = readable.getReader();
        const onAbort = () => void reader.cancel(options?.signal?.reason).catch(() => {});
        options?.signal?.addEventListener("abort", onAbort, { once: true });
        try {
          while (!options?.signal?.aborted) {
            const next = await reader.read();
            if (next.done) return;
            yield next.value;
          }
        } finally {
          options?.signal?.removeEventListener("abort", onAbort);
          await reader.cancel().catch(() => {});
          reader.releaseLock();
        }
      },
    };
  },

  /**
   * Retires an active or stranded session by ID without creating a replacement.
   * Throws `SessionNotActiveError` when the session is not active. Runs without
   * channel auth, so check that the caller may end the session before passing
   * an ID from a request.
   */
  async end(sessionId: string, options?: SessionEndOptions): Promise<Delivery> {
    const runtime = await activeServerSessionRuntime();
    const command = controlCommand({ kind: "reset", reason: options?.reason }, options);
    const result = await runtime.dispatchSession({ command, sessionId });
    if (result.status !== "reset") {
      throw new SessionNotActiveError();
    }
    const endedSessionId = result.previousSessionId;
    return new StreamDelivery({
      sessionId: endedSessionId,
      deliveryId: command.deliveryId,
      createStream: async function* (read) {
        const history = await runtime.getEventStream(endedSessionId, {
          follow: false,
          signal: read?.signal,
        });
        yield* deliveryEvents(history, command.deliveryId, read?.signal);
      },
    });
  },

  /**
   * Prepares an idle session to move onto the deployment running this code,
   * without starting a model turn. Runs without channel auth, so check that the
   * caller may prewarm the session before passing an ID from a request.
   */
  async prewarm(sessionId: string): Promise<PrewarmSessionResult> {
    const runtime = await activeServerSessionRuntime();
    if (runtime.prewarmSession !== undefined) {
      return await runtime.prewarmSession(sessionId);
    }
    return await runtime.dispatchSession({
      command: { kind: "prewarm" },
      sessionId,
    });
  },

  /**
   * Appends a session-scoped app-defined custom data event to an active session's stream by ID.
   * Throws `SessionNotActiveError` when the session is not active. Runs without
   * channel auth, so check that the caller may write to the session before passing
   * an ID from a request.
   */
  async emitData(
    sessionId: string,
    kind: string,
    value: JsonValue,
    options?: SessionEmitDataOptions,
  ): Promise<void> {
    const runtime = await activeServerSessionRuntime();
    await emitSessionData(runtime, sessionId, kind, value, options);
  },
};
