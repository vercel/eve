import type { CommitLine } from "#protocol/session-events/envelope.js";
import type { SessionEnded } from "#protocol/session-events/families/session.js";

export interface SessionStreamTerminalState {
  readonly status: "failed" | "cancelled";
  readonly at?: string;
}

export interface SessionStreamTailInfo {
  readonly tailIndex: number;
  readonly streamVersion?: string;
  readonly terminalState?: SessionStreamTerminalState;
  readonly syntheticSessionEnded?: CommitLine<SessionEnded>;
}

export interface SessionLineStore {
  readable(sessionId: string, startIndex?: number): ReadableStream<Uint8Array>;
  tail(sessionId: string): Promise<number>;
  tailInfo?(sessionId: string): Promise<SessionStreamTailInfo>;
  terminalState?(sessionId: string): Promise<SessionStreamTerminalState | undefined>;
  assertReadable(sessionId: string): Promise<SessionStreamTerminalState | void>;
  streamVersion?(sessionId: string): Promise<string | undefined>;
}
