import { advanceToolRun } from "#execution/portable-tools/advance.js";
import type {
  PortableStepOptions,
  PortableToolContext,
  PortableToolJournal,
  PortableWait,
} from "#execution/portable-tools/types.js";

export class UnsteppedSideEffectError extends Error {
  readonly operation: string;

  constructor(operation: string) {
    super(
      `Tool suspended after calling "${operation}" outside ctx.step(). Wrap side effects in ctx.step(name, fn) before calling ctx.sleep(), ctx.hook(), ctx.ask(), or ctx.agent() so they are not repeated on wake.`,
    );
    this.name = "UnsteppedSideEffectError";
    this.operation = operation;
  }
}

export type InlineOrPromoteResult<TOutput> =
  | { readonly kind: "inline"; readonly output: TOutput }
  | {
      readonly kind: "promoted";
      readonly wait: PortableWait;
      readonly journal: PortableToolJournal;
    }
  | {
      readonly kind: "continue-as-new";
      readonly nextInput: unknown;
      readonly journal: PortableToolJournal;
    };

export interface PromoteGuardHost {
  readonly recordSideEffect: (operation: string) => void;
}

export async function runToolInlineOrPromote<TInput, TOutput>(options: {
  readonly input: TInput;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly execute: (
    input: TInput,
    ctx: PortableToolContext & { readonly trackSideEffect: (operation: string) => void },
  ) => Promise<TOutput>;
}): Promise<InlineOrPromoteResult<TOutput>> {
  let stepDepth = 0;
  let unsteppedOperation: string | undefined;

  const result = await advanceToolRun<TInput, TOutput>({
    input: options.input,
    signal: options.signal,
    now: options.now,
    handler: async (input, baseCtx) => {
      const wrappedCtx: PortableToolContext & {
        readonly trackSideEffect: (operation: string) => void;
      } = {
        ...baseCtx,
        trackSideEffect(operation: string) {
          if (stepDepth === 0 && unsteppedOperation === undefined) {
            unsteppedOperation = operation;
          }
        },
        async step<T>(name: string, fn: () => Promise<T> | T, stepOptions?: PortableStepOptions) {
          return await baseCtx.step(
            name,
            async () => {
              stepDepth += 1;
              try {
                return await fn();
              } finally {
                stepDepth -= 1;
              }
            },
            stepOptions,
          );
        },
      };
      return await options.execute(input, wrappedCtx);
    },
  });

  if (result.kind === "done") {
    return { kind: "inline", output: result.output };
  }
  if (result.kind === "failed") {
    throw result.error;
  }
  if (unsteppedOperation !== undefined) {
    throw new UnsteppedSideEffectError(unsteppedOperation);
  }
  if (result.kind === "continue-as-new") {
    return {
      kind: "continue-as-new",
      nextInput: result.nextInput,
      journal: result.journal,
    };
  }
  return {
    kind: "promoted",
    wait: result.wait,
    journal: result.journal,
  };
}
