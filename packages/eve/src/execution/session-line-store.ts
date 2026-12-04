export interface SessionStreamTailInfo {
  readonly tailIndex: number;
  readonly streamVersion?: string;
}

export interface SessionLineStore {
  readable(sessionId: string, startIndex?: number): ReadableStream<Uint8Array>;
  tail(sessionId: string): Promise<number>;
  tailInfo?(sessionId: string): Promise<SessionStreamTailInfo>;
  assertReadable(sessionId: string): Promise<{ readonly terminal?: boolean } | void>;
  streamVersion?(sessionId: string): Promise<string | undefined>;
}
