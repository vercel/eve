import type { InstrumentationChannel } from "#shared/instrumentation-channel.js";
import type { SessionAuth, SessionParent, SessionPredecessor } from "#context/keys.js";
import type { SessionSchedule } from "#context/session-schedule.js";
import type { UserPart } from "#protocol/session-events/envelope.js";
import type { SessionView } from "#protocol/session-projection/session-view.js";
import type { ConversationContext } from "#context/conversation-context.js";
import type { JsonObject } from "#shared/json.js";

/**
 * The session's latest turn, running or not. Its `id` keys a memo that runs once per turn: it
 * stays the same through the turn's tool calls, pauses, and steering, until the next turn starts.
 */
export interface DynamicTurn {
  readonly id: string;
  readonly status: "running" | "paused" | "settled";
  /** The parts of the messages the turn opened with. Messages that steer it later don't count. */
  readonly input: readonly UserPart[];
  /** Durable per-turn metadata passed when opening the turn. */
  readonly metadata?: JsonObject;
  readonly outputSchema?: JsonObject;
}

/** The session as of its latest commit: what every dynamic value and hook handler reads. */
export interface SessionFrame {
  readonly session: {
    readonly id: string;
    readonly auth: SessionAuth;
    /** Present only for scheduled work. */
    readonly schedule?: SessionSchedule;
    /**
     * Present when eve started this session in place of a stranded session, one that another eve
     * version built. It names the earlier session, whose recorded stream
     * `sessions.attach(predecessor.sessionId)` from `eve/server` reads.
     */
    readonly predecessor?: SessionPredecessor;
    /**
     * Present only in a delegated session. `sessionId`, `callId`, and `turn` name the immediate
     * parent and the call that opened this session; `rootSessionId` names the top-level session.
     */
    readonly parent?: SessionParent;
    /** Serializable metadata passed when this child session was opened via `ctx.sessions.open()`. */
    readonly childMetadata?: JsonObject;
  };
  /** Channel metadata for the request that triggered this resolve. */
  readonly channel: InstrumentationChannel;
  /**
   * Immutable classification and execution context for the active conversation.
   * Absent on sessions persisted before this context key existed.
   */
  readonly conversation?: ConversationContext;
  /** The session's tables, as a client folds them from the stream. */
  readonly view: SessionView;
  /** The session's latest turn, or `null` before its first. */
  readonly turn: DynamicTurn | null;
  /** Parent session ID when this session is a child subagent session. */
  readonly parentSessionId?: string;
  /** The time of the session's latest commit, so it reads the same in every process. */
  readonly now: Date;
}
