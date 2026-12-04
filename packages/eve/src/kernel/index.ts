export { advance, EMPTY_SNAPSHOT, initialKernelState, isTerminalEffect } from "#kernel/advance.js";
export {
  composeHandlers,
  runKernel,
  type KernelRunObserver,
  type RunKernelResult,
  type WorkEffectHandlers,
} from "#kernel/run.js";
export type {
  AdvanceResult,
  KernelEffect,
  KernelEvent,
  KernelMode,
  KernelPhase,
  KernelSnapshot,
  KernelState,
  TerminalEffect,
  WorkEffect,
} from "#kernel/types.js";
