import type { ActorAlarm, ActorEnvelope, ActorStatus } from "#execution/actors/types.js";

export interface ActorHead<TState = unknown> {
  readonly generation: number;
  readonly consumedThrough: number;
  readonly streamEnd: number;
  readonly status: ActorStatus;
  readonly state?: TState;
  readonly alarm?: ActorAlarm;
  readonly leaseUntil?: number;
}

export interface VersionedHead<TState = unknown> {
  readonly head: ActorHead<TState>;
  readonly version: unknown;
}

export interface ActorWatch {
  readonly wait: () => Promise<void>;
  readonly cancel: () => void;
}

export interface ActorWatchTarget {
  readonly inboxAfter?: number;
  readonly streamAfter?: number;
  readonly head?: boolean;
}

export interface ActorStore {
  readHead<TState>(actorId: string): Promise<VersionedHead<TState> | undefined>;
  writeHead<TState>(
    actorId: string,
    expected: VersionedHead<TState> | undefined,
    next: ActorHead<TState>,
  ): Promise<VersionedHead<TState> | undefined>;
  appendInbox(actorId: string, item: Omit<ActorEnvelope, "seq">): Promise<number>;
  readInbox(actorId: string, afterSeq: number): Promise<readonly ActorEnvelope[]>;
  appendStream(actorId: string, afterIndex: number, lines: readonly Uint8Array[]): Promise<boolean>;
  readStream(actorId: string, afterIndex: number, knownEnd: number): Promise<readonly Uint8Array[]>;
  watch(actorId: string, target: ActorWatchTarget, signal?: AbortSignal): ActorWatch;
  markDue?(actorId: string, at: number): Promise<void>;
  dueAlarms?(asOf: number): Promise<readonly string[]>;
}
