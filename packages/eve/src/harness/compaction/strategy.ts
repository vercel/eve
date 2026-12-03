import type { SystemModelMessage, ToolSet } from "ai";

import type { HarnessModelMessage } from "#harness/messages.js";
import { appendCompactionCheckpointFor, nativeCompactionFor } from "#harness/model-profile.js";
import { estimateTokens } from "#harness/token-estimate.js";
import type {
  CompactionCallRequest,
  CompactionCallResult,
  CompactionContext,
} from "#shared/compaction-strategy.js";
import { withCompactionInternals } from "#shared/compaction-strategy.js";
import type { StoredHistoryMessage } from "#shared/history-message.js";

export type RequestInstructions = string | SystemModelMessage | SystemModelMessage[] | undefined;

export interface RequestPrefix {
  readonly instructions: RequestInstructions;
  readonly tools?: ToolSet;
}

export interface StrategyRun extends Pick<
  CompactionContext,
  "abortSignal" | "fixedTokens" | "overflow" | "requested"
> {
  readonly estimateRatio: number;
  readonly summaryRatio: number;
  readonly model: Pick<CompactionContext["model"], "contextWindowTokens" | "maxOutputTokens">;
  readonly recompacting: boolean;
  readonly sessionId: string;
  call(request: CompactionCallRequest): Promise<CompactionCallResult>;
  identity(): Promise<Pick<CompactionContext["model"], "provider" | "modelId">>;
  reader(): Promise<Pick<CompactionContext["model"], "provider" | "modelId"> | undefined>;
}

export async function compactionContext(
  run: StrategyRun,
  input: { readonly history: readonly HarnessModelMessage[]; readonly tokens: number },
): Promise<CompactionContext> {
  if (run.requested && run.overflow) {
    throw new Error("A compaction is either requested or an overflow retry, never both.");
  }
  const identity = await run.identity();
  const nativeCompaction = nativeCompactionFor(identity);
  const reader = await run.reader();
  const appendCheckpoint = reader !== undefined && appendCompactionCheckpointFor(reader);
  return withCompactionInternals(
    {
      abortSignal: run.abortSignal,
      call: (request) => run.call(request),
      estimate: (messages: readonly StoredHistoryMessage[]) =>
        estimateTokens(messages as HarnessModelMessage[]) * run.estimateRatio,
      fixedTokens: run.fixedTokens * run.estimateRatio,
      history: cloneValue(input.history) as StoredHistoryMessage[],
      model: { ...run.model, ...identity },
      overflow: run.overflow,
      requested: run.requested,
      session: { id: run.sessionId },
      tokens: input.tokens,
    },
    {
      appendCheckpoint,
      estimateRatio: run.estimateRatio,
      ...(nativeCompaction !== undefined && { nativeCompaction }),
      recompacting: run.recompacting,
      summaryRatio: run.summaryRatio,
    },
  );
}

function cloneValue<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(cloneValue) as T;
  if (value instanceof URL) return new URL(value.href) as T;
  if (Buffer.isBuffer(value)) return Buffer.from(value) as T;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return structuredClone(value);
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, cloneValue(item)]),
  ) as T;
}
