import { forgetSessionLive } from "#definitions/cached-slot.js";
import {
  createStepAttempts,
  type StepAttempt,
  type StepAttempts,
} from "#testing/workflow-emulator/step-attempts.js";
import { NonRetryableError } from "#shared/run-errors.js";
import { sessionStreamDrainOf, withSessionStreamDrain } from "#execution/session-stream-drain.js";

const DEFAULT_MAX_RETRIES = 3;

export interface StepFaults {
  loseCompletion?(step: StepAttempt): boolean;
  failWrite?(step: StepAttempt, chunk: Uint8Array): boolean;
  retrying?(step: StepAttempt): Promise<void>;
  readonly maxRetries?: number;
}

export function createFaultedStepAttempts(faults: StepFaults): StepAttempts {
  const { current, enter } = createStepAttempts();
  const maxRetries = faults.maxRetries ?? DEFAULT_MAX_RETRIES;
  const retries = `${maxRetries} ${maxRetries === 1 ? "retry" : "retries"}`;
  const withWriter = async (
    stream: WritableStream<Uint8Array>,
    use: (writer: WritableStreamDefaultWriter<Uint8Array>) => Promise<void>,
  ) => {
    const writer = stream.getWriter();
    try {
      await use(writer);
    } finally {
      writer.releaseLock();
    }
  };
  return {
    current,
    enter,
    async run(step, prepare, body) {
      for (let attempt = 1; ; attempt++) {
        if (attempt > maxRetries + 1)
          throw new NonRetryableError(`Step "${step.name}" exceeded max retries (${retries})`);
        const attempted = { ...step, attempt };
        let result: Awaited<ReturnType<typeof body>>;
        try {
          const input = await prepare(attempted);
          result = await enter(attempt, () => body(input));
        } catch (error) {
          const fatal =
            error instanceof Error &&
            error.name === "FatalError" &&
            (error as { readonly fatal?: unknown }).fatal === true;
          if (fatal) throw error;
          if (attempt > maxRetries) {
            const msg = error instanceof Error ? error.message : String(error);
            throw new NonRetryableError(`Step "${step.name}" failed after ${retries}: ${msg}`, {
              cause: error,
            });
          }
          forgetSessionLive(step.sessionId);
          await faults.retrying?.({ ...attempted, attempt: attempt + 1 });
          continue;
        }
        if (faults.loseCompletion?.(attempted) !== true) return result;
        forgetSessionLive(step.sessionId);
      }
    },
    writable(step, stream) {
      if (step.attempt === 1 && faults.failWrite === undefined) return stream;
      const wrapped = new WritableStream<Uint8Array>({
        write: async (chunk) => {
          if (faults.failWrite?.(step, chunk) === true)
            throw new Error("The session stream is unavailable");
          await withWriter(stream, (w) => w.write(chunk));
        },
        close: () => withWriter(stream, (w) => w.close()),
      });
      const drain = sessionStreamDrainOf(stream);
      return drain === undefined ? wrapped : withSessionStreamDrain(wrapped, drain);
    },
  };
}
