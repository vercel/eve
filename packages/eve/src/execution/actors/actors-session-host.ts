import type { ActorActivation } from "#execution/actors/types.js";
import { SESSION_CHECKPOINT_VERSION } from "#execution/session/checkpoint.js";
import type { SessionHost } from "#execution/session/program.js";
import {
  deleteObsoleteHistoryChunks,
  writeSessionRecord,
  type HistoryChunkStore,
  type SessionRecordHead,
} from "#execution/session/record.js";
import type { SessionTurnHost } from "#execution/session/turn.js";
import type { SessionCheckpoint } from "#execution/session/checkpoint.js";
import { delay } from "#runtime-env/delay.js";

export interface ActorsSessionHostInput {
  readonly sessionId: string;
  readonly activation: ActorActivation<SessionRecordHead>;
  readonly chunks: HistoryChunkStore;
  readonly getObservedSeq: () => number;
  readonly capabilities?: SessionCheckpoint["capabilities"];
  readonly sessionTimeoutMs: number | false;
  readonly admittedDeliveryKeys: () => readonly string[];
  readonly turnHost: Pick<SessionTurnHost, "runTurnStep" | "dispatchRuns" | "applyRunMessages">;
  readonly now?: () => number;
}

export function createActorsSessionWritable(
  activation: ActorActivation<SessionRecordHead>,
): WritableStream<Uint8Array> {
  return new WritableStream<Uint8Array>({
    write(chunk) {
      activation.flushLines([chunk]).catch(() => undefined);
    },
  });
}

export function createActorsSessionHost(input: ActorsSessionHostInput): SessionHost {
  const now = input.now ?? (() => Date.now());
  let latestHead: SessionRecordHead | undefined = input.activation.state;

  return {
    runTurnStep: (stepInput) => input.turnHost.runTurnStep(stepInput),
    dispatchRuns: (dispatchInput) => input.turnHost.dispatchRuns(dispatchInput),
    applyRunMessages: (applyInput) => input.turnHost.applyRunMessages(applyInput),
    async until(at) {
      if (latestHead !== undefined) {
        await input.activation.checkpoint({
          state: latestHead,
          consumedThrough: input.getObservedSeq(),
          alarm: { at },
        });
      }
      const remaining = Math.max(0, at - now());
      if (remaining > 0) await delay(remaining);
    },
    async record(write) {
      const observedSeq = input.getObservedSeq();
      const written = await writeSessionRecord({
        sessionId: input.sessionId,
        generation: input.activation.generation,
        throughSeq: observedSeq,
        open: write.open,
        handedOn: write.handedOn,
        previous: latestHead,
        chunks: input.chunks,
        checkpoint: {
          version: SESSION_CHECKPOINT_VERSION,
          ...(input.capabilities !== undefined && { capabilities: input.capabilities }),
          admittedDeliveryKeys: [...input.admittedDeliveryKeys()],
          history: write.values.history,
          serializedContext: write.values.serializedContext,
          sessionState: write.values.sessionState,
          sessionTimeoutMs: input.sessionTimeoutMs,
        },
      });
      await input.activation.checkpoint({
        state: written.head,
        consumedThrough: observedSeq,
      });
      latestHead = written.head;
      if (written.obsoleteChunkIds.length > 0) {
        await deleteObsoleteHistoryChunks(input.sessionId, written.obsoleteChunkIds, input.chunks);
      }
    },
  };
}
