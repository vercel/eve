import type { CommitLine } from "#protocol/session-events/envelope.js";
import type { SessionEnded } from "#protocol/session-events/families/session.js";

export interface SessionStreamTailInfo {
  readonly tailIndex: number;
  readonly streamVersion?: string;
  readonly syntheticSessionEnded?: CommitLine<SessionEnded>;
}

export interface SessionLineStore {
  readable(sessionId: string, startIndex?: number): ReadableStream<Uint8Array>;
  tail(sessionId: string): Promise<number>;
  tailInfo?(sessionId: string): Promise<SessionStreamTailInfo>;
  failedTail?(sessionId: string): Promise<SessionStreamTailInfo | undefined>;
  assertReadable(sessionId: string): Promise<SessionStreamTailInfo | void>;
  streamVersion?(sessionId: string): Promise<string | undefined>;
}
