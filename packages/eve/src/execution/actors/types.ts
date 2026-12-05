export class TakenOverError extends Error {
  readonly actorId: string;
  readonly expectedGeneration: number;
  readonly actualGeneration: number;

  constructor(actorId: string, expectedGeneration: number, actualGeneration: number) {
    super(
      `Actor "${actorId}" was taken over by a newer writer (expected generation ${expectedGeneration}, found ${actualGeneration}).`,
    );
    this.name = "TakenOverError";
    this.actorId = actorId;
    this.expectedGeneration = expectedGeneration;
    this.actualGeneration = actualGeneration;
  }
}

export interface ActorEnvelope {
  readonly seq: number;
  readonly kind: string;
  readonly payload: unknown;
  readonly deliveredAt: number;
}

export interface ActorAlarm {
  readonly at: number;
  readonly token?: string;
}

export interface ActorLease {
  readonly token: string;
  readonly now: number;
  readonly until: number;
}

export type ActorStatus = "active" | "completed";

export interface ActorSnapshot<TState> {
  readonly state: TState;
  readonly consumedThrough: number;
  readonly generation: number;
  readonly status: ActorStatus;
  readonly alarm?: ActorAlarm;
}

export interface ActorCheckpointInput<TState> {
  readonly state: TState;
  readonly consumedThrough: number;
  readonly alarm?: ActorAlarm | null;
}

export interface ActorActivation<TState> {
  readonly actorId: string;
  readonly generation: number;
  readonly state: TState | undefined;
  readonly consumedThrough: number;
  readonly status: ActorStatus;
  readInbox(afterSeq: number): Promise<readonly ActorEnvelope[]>;
  watchInbox(afterSeq: number, signal: AbortSignal): AsyncIterable<ActorEnvelope>;
  flushLines(lines: readonly Uint8Array[]): Promise<void>;
  renewLease(at: number): Promise<void>;
  checkpoint(
    input: ActorCheckpointInput<TState> & { readonly releaseLease?: boolean },
  ): Promise<void>;
  complete(input: { readonly state: TState; readonly consumedThrough: number }): Promise<void>;
}

export interface Actors {
  deliver(
    actorId: string,
    envelope: { readonly kind: string; readonly payload: unknown; readonly deliveredAt?: number },
  ): Promise<{ readonly seq: number }>;
  activate<TState>(
    actorId: string,
    fn: (activation: ActorActivation<TState>) => Promise<void>,
    options?: { readonly lease?: ActorLease },
  ): Promise<boolean>;
  readState<TState>(actorId: string): Promise<ActorSnapshot<TState> | undefined>;
  readStream(actorId: string, afterIndex?: number): Promise<readonly Uint8Array[]>;
  tail(
    actorId: string,
    options?: { readonly afterIndex?: number; readonly signal?: AbortSignal },
  ): AsyncIterable<Uint8Array>;
  dueAlarms?(asOf: number): Promise<readonly string[]>;
}
