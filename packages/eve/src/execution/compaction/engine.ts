import type { ModelMessage } from "ai";

import { estimateTokens } from "#execution/model-port/token-estimate.js";
import type { CompactionConfig, CompactionState, PromptMeasurement } from "#harness/types.js";
import type { RuntimeModelReference } from "#shared/agent-definition.js";
import { definedFields } from "#shared/objects.js";
import { isUsageReading } from "#shared/token-usage-math.js";

const DEFAULT_ESTIMATE_RATIO = 1.6;

export function estimateRatio(config: CompactionState): number {
  return config.estimateRatio ?? DEFAULT_ESTIMATE_RATIO;
}

export function estimateScale(config: CompactionState): number {
  return config.estimateRatio !== undefined &&
    Number.isFinite(config.estimateRatio) &&
    config.estimateRatio > 1
    ? Math.min(DEFAULT_ESTIMATE_RATIO, config.estimateRatio)
    : 1;
}

export function getInputTokenCount(
  messages: readonly ModelMessage[],
  config: CompactionState,
  requestEnvelopeTokens = 0,
  previousEnvelopeTokens = 0,
): number {
  const prior = config.lastKnownInputTokens;
  const priorCount = config.lastKnownPromptMessageCount;
  const scale = estimateScale(config);

  if (
    prior === undefined ||
    priorCount === undefined ||
    !Number.isInteger(priorCount) ||
    priorCount < 0 ||
    priorCount > messages.length
  ) {
    return Math.ceil(estimateTokens(messages, scale) + requestEnvelopeTokens * scale);
  }

  const appended = messages.slice(priorCount);
  return (
    prior +
    (appended.length === 0 ? 0 : Math.ceil(estimateTokens(appended, scale))) +
    Math.max(0, requestEnvelopeTokens - previousEnvelopeTokens)
  );
}

import { withoutPromptMeasurement } from "#harness/session-machine/history.js";
export { withoutPromptMeasurement };

export function withPromptMeasurement(
  config: CompactionState,
  measured: {
    readonly promptMessages?: readonly ModelMessage[];
    readonly inputTokens?: number;
    readonly modelId: string;
    readonly promptMessageCount?: number;
    readonly requestEnvelopeTokens?: number;
  },
): CompactionState {
  const {
    recentRewrite,
    requestEnvelopeTokens: _envelope,
    ...next
  } = withoutPromptMeasurement(config);
  const { measurementsByModel } = config;
  const { inputTokens } = measured;
  if (!isUsageReading(inputTokens) || measured.promptMessageCount === undefined) {
    return measurementsByModel === undefined ? next : { ...next, measurementsByModel };
  }
  const estimatedTokens =
    measured.promptMessages === undefined
      ? undefined
      : estimateTokens(measured.promptMessages) + (measured.requestEnvelopeTokens ?? 0);
  const measurement: PromptMeasurement = definedFields({
    inputTokens,
    promptMessageCount: measured.promptMessageCount,
    requestEnvelopeTokens: measured.requestEnvelopeTokens,
  });
  return {
    ...next,
    ...definedFields({
      estimateRatio:
        estimatedTokens !== undefined && estimatedTokens > 0 && inputTokens > 0
          ? inputTokens / estimatedTokens
          : undefined,
      lastKnownInputTokens: measurement.inputTokens,
      lastKnownPromptMessageCount: measurement.promptMessageCount,
      measurementsByModel: { ...measurementsByModel, [measured.modelId]: measurement },
      recentRewrite:
        recentRewrite === true && config.lastKnownInputTokens === undefined ? true : undefined,
      requestEnvelopeTokens: measurement.requestEnvelopeTokens,
    }),
  };
}

export function withModelPromptMeasurement(
  config: CompactionState,
  modelId: string,
  prompt?: {
    readonly messages: readonly ModelMessage[];
    readonly requestEnvelopeTokens: number;
  },
): CompactionState {
  const own = config.measurementsByModel?.[modelId];
  if (own === undefined) return config;
  const { requestEnvelopeTokens: _envelope, ...rest } = config;
  const selected = {
    ...rest,
    ...definedFields({
      lastKnownInputTokens: own.inputTokens,
      lastKnownPromptMessageCount: own.promptMessageCount,
      requestEnvelopeTokens: own.requestEnvelopeTokens,
    }),
  };
  if (prompt !== undefined) {
    const ownTokens = getInputTokenCount(
      prompt.messages,
      selected,
      prompt.requestEnvelopeTokens,
      own.requestEnvelopeTokens,
    );
    const latestTokens = getInputTokenCount(
      prompt.messages,
      config,
      prompt.requestEnvelopeTokens,
      config.requestEnvelopeTokens,
    );
    if (latestTokens > ownTokens) return config;
  }
  return selected;
}

export function compactionConfig(
  compaction: CompactionState,
  reference: RuntimeModelReference,
  prompt?: {
    readonly messages: readonly ModelMessage[];
    readonly requestEnvelopeTokens: number;
  },
): CompactionConfig {
  const window = reference.contextWindowTokens;
  return {
    ...withModelPromptMeasurement(compaction, reference.id, prompt),
    ...(window !== undefined && { contextWindowTokens: window }),
  };
}
