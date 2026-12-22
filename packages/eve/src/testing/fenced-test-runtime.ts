import type { SessionRuntimeConfig } from "#execution/initial-entry.js";
import type { InitialWorkflowEntryInput } from "#execution/session/entry-input.js";
import type { SessionStorage } from "#hosts/fenced/storage.js";
import {
  createFencedChannelRuntime,
  getFencedChannelRuntimeTestHooks,
  type FencedChannelRuntime,
} from "#hosts/runtime/fenced-channel-runtime.js";

export interface FencedTestRuntimeOptions {
  readonly callbackBaseUrl?: string;
  readonly disposeGraceMs?: number;
  readonly now?: () => number;
  readonly storage?: SessionStorage;
}

export interface FencedTestRuntime extends FencedChannelRuntime {
  settled(sessionId: string): Promise<void>;
  holds(token: string): boolean;
  stepsRunning(sessionId: string): number;
  idle(): Promise<void>;
  startEntry(
    entry: Omit<InitialWorkflowEntryInput, "ownerDeploymentId">,
  ): Promise<{ readonly sessionId: string }>;
  workflowRunsStarted(): number;
}

export function createFencedTestRuntime(
  config: SessionRuntimeConfig,
  options: FencedTestRuntimeOptions = {},
): FencedTestRuntime {
  const runtime = createFencedChannelRuntime(config, {
    callbackBaseUrl: options.callbackBaseUrl,
    now: options.now,
    storage: options.storage,
  });
  const hooks = getFencedChannelRuntimeTestHooks(runtime)!;
  return Object.assign(runtime, {
    holds: hooks.holds,
    idle: hooks.idle,
    settled: hooks.settled,
    startEntry: hooks.startEntry,
    stepsRunning: () => 0,
    workflowRunsStarted: hooks.workflowRunsStarted,
  });
}
