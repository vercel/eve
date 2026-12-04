import { advance, isTerminalEffect } from "#kernel/advance.js";
import type {
  KernelEffect,
  KernelEvent,
  KernelSnapshot,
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

export async function runKernel(
  initialState: KernelState,
  handlers: WorkEffectHandlers,
  readSnapshot: () => KernelSnapshot = () => initialState.snapshot,
  observer?: KernelRunObserver,
): Promise<RunKernelResult> {
  let current = initialState;
  let event: KernelEvent = { type: "step_entered" };
  let snapshot = current.snapshot;

  for (;;) {
    const step = advance(current, event, snapshot);
    observer?.onTransition?.(current, event, step.state, step.effect);
    current = step.state;
    if (isTerminalEffect(step.effect)) {
      return { state: current, terminal: step.effect };
    }
    const handler = handlers[step.effect.kind] as (effect: WorkEffect) => Promise<KernelEvent>;
    event = await handler(step.effect);
    snapshot = readSnapshot();
  }
}
