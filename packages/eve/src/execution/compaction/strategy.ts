import type { ModelMessage, SystemModelMessage, ToolSet } from "ai";

import type { NativeCompactionPort } from "#context/core-host.js";
import { assertThreshold } from "#execution/compaction/strategies/budget.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import { fromAiSdkMessages, toAiSdkMessages } from "#execution/model-port/message-codec.js";
import { estimateTokens } from "#execution/model-port/token-estimate.js";
import {
  copyCompactionInternals,
  DEFAULT_COMPACTION_THRESHOLD,
  getSandboxOf,
  nativeCompactionOf,
  type CompactionContext,
  type CompactionStrategy,
  withCompactionInternals,
} from "#shared/compaction-strategy.js";
import type { EveModelMessage } from "#shared/eve-message.js";
import type {
  HarnessCompactContext,
  HarnessCompactionCallRequest,
  HarnessCompactionCallResult,
  HarnessCompactionStrategy,
  HarnessContext,
  HarnessModelSnapshot,
  HarnessNativeCompaction,
} from "#shared/harness-definition.js";
import type { StoredHistoryMessage } from "#shared/history-message.js";
import type { JsonObject } from "#shared/json.js";
import { definedFields } from "#shared/objects.js";

export interface CompactionCallOptions {
  readonly promptCache?: "turn" | "none";
}

export type RequestInstructions = string | SystemModelMessage | SystemModelMessage[] | undefined;

export interface RequestPrefix {
  readonly instructions: RequestInstructions;
  readonly tools?: ToolSet;
}

export interface StrategyRun
  extends
    Pick<HarnessCompactContext, "abortSignal" | "fixedTokens" | "overflow" | "requested">,
    Pick<CompactionContext, "getSandbox"> {
  readonly base: () => Promise<HarnessContext>;
  readonly defaultThreshold?: number;
  readonly estimateRatio: number;
  readonly summaryRatio: number;
  readonly model: Pick<
    HarnessModelSnapshot,
    "contextWindowTokens" | "maxOutputTokens" | "reasoning"
  >;
  readonly nativeCompaction?: NativeCompactionPort;
  readonly recompacting: boolean;
  call(
    request: HarnessCompactionCallRequest,
    options?: CompactionCallOptions,
  ): Promise<HarnessCompactionCallResult>;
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
  const baseNative =
    allowNative === false ? undefined : run.nativeCompaction?.nativeFor({ modelId, provider });
  const nativeCompaction =
    baseNative === undefined || isNativeEnabled === undefined
      ? baseNative
      : { ...baseNative, isEnabled: isNativeEnabled };
  let history: EveModelMessage[] | undefined;
  const call: StrategyRun["call"] = (request, options) => run.call(request, options);
  const native: HarnessNativeCompaction | undefined = nativeCompaction && {
    compact: async (options) => {
      const fraction = options?.threshold ?? DEFAULT_COMPACTION_THRESHOLD;
      assertThreshold(fraction);
      const res = await nativeCompaction.compact(toCompactionContext(ctx), fraction);
      return res && fromAiSdkMessages(res as readonly ModelMessage[]);
    },
    isEnabled: async () => (nativeCompaction.isEnabled ? await nativeCompaction.isEnabled() : true),
    preserveNativeRecords: async (summarize) => {
      const res = await nativeCompaction.keepRecord(async (sub) => {
        const subCtx: HarnessCompactContext = copyCompactionInternals(ctx, {
          ...ctx,
          fixedTokens: sub.fixedTokens,
          history: fromAiSdkMessages(sub.history as readonly ModelMessage[]),
          tokens: sub.tokens,
        });
        const out = await summarize(subCtx);
        return out && (toAiSdkMessages(out) as StoredHistoryMessage[]);
      })(toCompactionContext(ctx));
      return res && fromAiSdkMessages(res as readonly ModelMessage[]);
    },
  };
  const ctx = withCompactionInternals<HarnessCompactContext>(
    {
      ...base,
      abortSignal: run.abortSignal,
      call,
      estimate: (messages: readonly EveModelMessage[]) =>
        estimateTokens(toAiSdkMessages(messages) as HarnessModelMessage[], run.estimateRatio),
      fixedTokens: run.fixedTokens,
      get history() {
        return (history ??= cloneValue(fromAiSdkMessages(input.history)));
      },
      model: {
        ...run.model,
        id: modelId,
        provider,
      },
      ...(native !== undefined && { native }),
      overflow: run.overflow,
      requested: run.requested,
      ...(run.defaultThreshold !== undefined && { threshold: run.defaultThreshold }),
      tokens: input.tokens,
      tuning: {
        estimateRatio: run.estimateRatio,
        recompacting: run.recompacting,
        summaryRatio: run.summaryRatio,
      },
    },
    definedFields({
      estimateRatio: run.estimateRatio,
      getSandbox: run.getSandbox,
      nativeCompaction,
      recompacting: run.recompacting,
      summaryRatio: run.summaryRatio,
    }),
  );
  return ctx;
}

export function toCompactionContext(ctx: HarnessCompactContext): CompactionContext {
  let history: StoredHistoryMessage[] | undefined;
  const call: StrategyRun["call"] = ctx.call.bind(ctx);
  const getSandbox = getSandboxOf(ctx);
  const adapted: CompactionContext = {
    abortSignal: ctx.abortSignal,
    call: async (request) => {
      const { promptCache, providerOptions, system, ...rest } = request;
      const bridged: HarnessCompactionCallRequest = definedFields({
        ...rest,
        instructions: system !== undefined ? (system === "" ? [] : system) : undefined,
        messages: fromAiSdkMessages(request.messages as readonly ModelMessage[]),
        providerOptions: providerOptions as Readonly<Record<string, JsonObject>> | undefined,
      });
      const result = await call(bridged, { promptCache: promptCache ?? "none" });
      return {
        finishReason: result.finishReason,
        messages: toAiSdkMessages(result.messages) as StoredHistoryMessage[],
        text: result.text,
      };
    },
    estimate: (messages) => ctx.estimate(fromAiSdkMessages(messages as readonly ModelMessage[])),
    fixedTokens: ctx.fixedTokens,
    ...(getSandbox !== undefined && { getSandbox }),
    get history() {
      return (history ??= toAiSdkMessages(ctx.history) as StoredHistoryMessage[]);
    },
    model: definedFields({
      contextWindowTokens: ctx.model.contextWindowTokens,
      maxOutputTokens: ctx.model.maxOutputTokens,
      modelId: ctx.model.id,
      provider: ctx.model.provider ?? "unknown",
    }),
    overflow: ctx.overflow,
    requested: ctx.requested,
    session: { id: ctx.session.id },
    tokens: ctx.tokens,
  };
  if (ctx.tuning !== undefined) {
    return withCompactionInternals(
      adapted,
      definedFields({
        estimateRatio: ctx.tuning.estimateRatio,
        getSandbox,
        nativeCompaction: nativeCompactionOf(ctx),
        recompacting: ctx.tuning.recompacting,
        summaryRatio: ctx.tuning.summaryRatio,
      }),
    );
  }
  return copyCompactionInternals(ctx, adapted);
}

export function adaptCompactionStrategy(strategy: CompactionStrategy): HarnessCompactionStrategy {
  return async (ctx, below) => {
    let lowerPromise: Promise<readonly StoredHistoryMessage[] | undefined> | undefined;
    const adaptedBelow = () =>
      (lowerPromise ??= below().then((lower) =>
        lower === undefined ? undefined : (toAiSdkMessages(lower) as StoredHistoryMessage[]),
      ));
    const result = await strategy(toCompactionContext(ctx), adaptedBelow);
    return result === undefined ? undefined : fromAiSdkMessages(result as readonly ModelMessage[]);
  };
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
