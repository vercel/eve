import type { ActorActivation, Actors } from "#execution/actors/types.js";
import { createActorsInboxTransport } from "#execution/actors/actors-inbox-transport.js";
import {
  createActorsSessionHost,
  createActorsSessionWritable,
} from "#execution/actors/actors-session-host.js";
import { bootFromCheckpoint } from "#execution/session/checkpoint-boot.js";
import type {
  SessionAnchor,
  SessionBoot,
  SessionHost,
  SessionStart,
} from "#execution/session/program.js";
import {
  readSessionRecord,
  type HistoryChunkStore,
  type ReadSessionRecordResult,
  type SessionRecordHead,
} from "#execution/session/record.js";
import type { SessionTurnHost } from "#execution/session/turn.js";

export type StoreSessionRecovery = ReadSessionRecordResult["recovery"];

export interface StoreSessionWakeResult<TResult = void> {
  readonly sessionId: string;
  readonly generation: number;
  readonly recoveredFrom?: StoreSessionRecovery;
  readonly result: TResult;
}

export interface CreateStoreSessionDriverInput<TResult = void> {
  readonly actors: Actors;
  readonly chunks: HistoryChunkStore;
  readonly anchor: SessionAnchor;
  readonly deploymentId: string;
  readonly sessionTimeoutMs?: number | false;
  readonly turnHost: Pick<SessionTurnHost, "runTurnStep" | "dispatchRuns" | "applyRunMessages">;
  readonly runSession: (input: {
    readonly sessionId: string;
    readonly activation: ActorActivation<SessionRecordHead>;
    readonly host: SessionHost;
    readonly inbox: ReturnType<typeof createActorsInboxTransport>;
    readonly boot?: SessionBoot;
    readonly recoveredFrom?: StoreSessionRecovery;
  }) => Promise<TResult>;
}

export function createStoreSessionDriver<TResult = void>(
  input: CreateStoreSessionDriverInput<TResult>,
) {
  return {
    async wakeSession(sessionId: string): Promise<StoreSessionWakeResult<TResult>> {
      let wakeResult: StoreSessionWakeResult<TResult> | undefined;
      await input.actors.activate<SessionRecordHead>(sessionId, async (activation) => {
        const storedHead = activation.state;
        let observedSeq = activation.consumedThrough;
        let boot: SessionBoot | undefined;
        let recoveredFrom: StoreSessionRecovery;
        let admittedKeys: readonly string[] = [];

        if (storedHead !== undefined) {
          const loaded = await readSessionRecord({
            sessionId,
            head: storedHead,
            chunks: input.chunks,
          });
          recoveredFrom = loaded.recovery;
          admittedKeys = loaded.checkpoint.admittedDeliveryKeys;
          const start: SessionStart =
            loaded.open !== undefined ? { kind: "resume", from: loaded.open } : { kind: "parked" };
          boot = bootFromCheckpoint(loaded.checkpoint, {
            sessionId,
            serializedContext: loaded.checkpoint.serializedContext,
            anchor: input.anchor,
            deploymentId: input.deploymentId,
            start,
            sessionWritable: createActorsSessionWritable(activation),
          });
        }

        const inbox = createActorsInboxTransport(activation, (seq) => {
          if (seq > observedSeq) observedSeq = seq;
        });
        const host = createActorsSessionHost({
          sessionId,
          activation,
          chunks: input.chunks,
          turnHost: input.turnHost,
          getObservedSeq: () => observedSeq,
          sessionTimeoutMs: input.sessionTimeoutMs ?? false,
          admittedDeliveryKeys: () => admittedKeys,
        });

        const result = await input.runSession({
          sessionId,
          activation,
          host,
          inbox,
          ...(boot !== undefined && { boot }),
          ...(recoveredFrom !== undefined && { recoveredFrom }),
        });

        wakeResult = {
          sessionId,
          generation: activation.generation,
          ...(recoveredFrom !== undefined && { recoveredFrom }),
          result,
        };
      });
      return wakeResult!;
    },
  };
}
