import type { SystemModelMessage, ToolSet } from "ai";

import type { HarnessModelMessage } from "#harness/messages.js";
import { nativeCompactionFor } from "#execution/model-port/model-profile.js";
import { estimateTokens } from "#execution/model-port/token-estimate.js";
import {
  type CompactionCallRequest,
  type CompactionCallResult,
  withCompactionInternals,
} from "#shared/compaction-strategy.js";
import type {
  HarnessCompactContext,
  HarnessContext,
  HarnessModelSnapshot,
} from "#shared/harness-definition.js";
import type { StoredHistoryMessage } from "#shared/history-message.js";

export type RequestInstructions = string | SystemModelMessage | SystemModelMessage[] | undefined;

export interface RequestPrefix {
  readonly instructions: RequestInstructions;
  readonly tools?: ToolSet;
}

export interface StrategyRun extends Pick<
  HarnessCompactContext,
  "abortSignal" | "fixedTokens" | "overflow" | "requested"
> {
  readonly base: () => Promise<HarnessContext>;
  readonly estimateRatio: number;
  readonly summaryRatio: number;
  readonly model: Pick<
    HarnessModelSnapshot,
    "contextWindowTokens" | "maxOutputTokens" | "reasoning"
  >;
  readonly recompacting: boolean;
  call(request: CompactionCallRequest): Promise<CompactionCallResult>;
  identity(): Promise<{
    readonly allowNative?: boolean;
    readonly isNativeEnabled?: () => Promise<boolean>;
    readonly modelId: string;
    readonly provider: string;
  }>;
}

export async function compactionContext(
  run: StrategyRun,
  input: { readonly history: readonly HarnessModelMessage[]; readonly tokens: number },
): Promise<HarnessCompactContext> {
  if (run.requested && run.overflow) {
    throw new Error("A compaction is either requested or an overflow retry, never both.");
  }
  const { allowNative, isNativeEnabled, modelId, provider } = await run.identity();
  const base = await run.base();
  const baseNative = allowNative === false ? undefined : nativeCompactionFor({ modelId, provider });
  const nativeCompaction =
    baseNative === undefined || isNativeEnabled === undefined
      ? baseNative
      : { ...baseNative, isEnabled: isNativeEnabled };
  let history: StoredHistoryMessage[] | undefined;
  return withCompactionInternals<HarnessCompactContext>(
    {
      ...base,
      abortSignal: run.abortSignal,
      call: (request) => run.call(request),
      estimate: (messages: readonly StoredHistoryMessage[]) =>
        estimateTokens(messages as HarnessModelMessage[]) * run.estimateRatio,
      fixedTokens: run.fixedTokens * run.estimateRatio,
      get history() {
        return (history ??= cloneValue(input.history) as StoredHistoryMessage[]);
      },
      model: {
        ...run.model,
        id: modelId,
        provider,
      },
      overflow: run.overflow,
      requested: run.requested,
      tokens: input.tokens,
    },
    {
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
  if (value instanceof Uint8Array) return Uint8Array.prototype.slice.call(value) as T;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return structuredClone(value);
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, cloneValue(item)]),
  ) as T;
}
