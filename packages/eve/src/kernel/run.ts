import { advance, isTerminalEffect } from "#kernel/advance.js";
import type {
  KernelEffect,
  KernelEvent,
  KernelState,
  TerminalEffect,
  WorkEffect,
} from "#kernel/types.js";

export type WorkEffectHandlers = {
  readonly [K in WorkEffect["kind"]]: (
    effect: Extract<WorkEffect, { readonly kind: K }>,
  ) => Promise<KernelEvent>;
};

export interface KernelRunObserver {
  onTransition?(
    previous: KernelState,
    event: KernelEvent,
    next: KernelState,
    effect: KernelEffect,
  ): void;
}

export interface RunKernelResult {
  readonly state: KernelState;
  readonly terminal: TerminalEffect;
}

export function composeHandlers(
  base: WorkEffectHandlers,
  overrides: Partial<WorkEffectHandlers>,
): WorkEffectHandlers {
  return { ...base, ...overrides };
}

export async function runKernel(
  initialState: KernelState,
  handlers: WorkEffectHandlers,
  observer?: KernelRunObserver,
): Promise<RunKernelResult> {
  let current = initialState;
  let event: KernelEvent = { type: "step_entered" };

  for (;;) {
    const step = advance(current, event);
    observer?.onTransition?.(current, event, step.state, step.effect);
    current = step.state;
    if (isTerminalEffect(step.effect)) {
      return { state: current, terminal: step.effect as TerminalEffect };
    }
    const work = step.effect as WorkEffect;
    const handler = handlers[work.kind] as (effect: WorkEffect) => Promise<KernelEvent>;
    event = await handler(work);
  }
}
