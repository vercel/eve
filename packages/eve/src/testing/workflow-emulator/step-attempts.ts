export interface StepAttempt {
  readonly name: string;
  readonly sessionId: string;
  readonly attempt: number;
  readonly signal?: AbortSignal;
}

export interface StepAttempts {
  current(): number | undefined;
  enter<T>(attempt: number, step: () => Promise<T>): Promise<T>;
  run<I, T>(
    step: Omit<StepAttempt, "attempt">,
    prepare: (attempt: StepAttempt) => Promise<I>,
    enter: (input: I) => Promise<T>,
  ): Promise<T>;
  writable(step: StepAttempt, stream: WritableStream<Uint8Array>): WritableStream<Uint8Array>;
}

export function createStepAttempts(): StepAttempts {
  let entering: number | undefined;
  const enter: StepAttempts["enter"] = (attempt, step) => {
    entering = attempt;
    try {
      return step();
    } finally {
      entering = undefined;
    }
  };
  return {
    current: () => entering,
    enter,
    async run(step, prepare, body) {
      const input = await prepare({ ...step, attempt: 1 });
      return await enter(1, () => body(input));
    },
    writable: (_step, stream) => stream,
  };
}
