import { type LanguageModel, type ModelMessage, streamText } from "ai";

import { CompactionOverLimitError } from "#harness/compaction/over-limit-error.js";
import { estimateTokens } from "#harness/token-estimate.js";
import { createLogger, logError } from "#internal/logging.js";
import { AuthKey, ModelMaxOutputTokensKey } from "#context/keys.js";
import { changeHistory } from "#harness/session-machine/history.js";
import { type CompactionConfig, type CompactionStage, type StepResult } from "#harness/types.js";
import {
  type HarnessModelMessage,
  isUserModelMessage,
  validateHarnessModelMessages,
} from "#harness/messages.js";
import { type Step, stepReference } from "#harness/step/context.js";
import { agentSettings } from "#execution/effective-agent-config.js";
import { againstWindow, compactionConfig } from "#harness/compaction/config.js";
import { activeTurnId } from "#harness/session-machine/view.js";
import {
  buildGatewayAttributionHeaders,
  nextMaxOutputTokensOverride,
  rememberModelMaxOutputTokens,
  resolveEffectiveRuntimeModel,
  resolveMaxOutputTokens,
  withGatewayTraceContext,
} from "#harness/model-call/model.js";
import { type CredentialedModel, credentialedModel } from "#harness/model-call/credential.js";
import type { RuntimeModelReference } from "#runtime/agent/bootstrap.js";
import {
  compactMessages,
  type CompactionSummarizer,
  estimateRatio,
  getInputTokenCount,
  shouldCompact,
} from "#harness/compaction/engine.js";
import { takeBlockingFailure } from "#definitions/kernel.js";
import { isDeepStrictEqual } from "node:util";
import type { Usage } from "#protocol/session-events/envelope.js";
import { nextChangeId, nextRunId } from "#protocol/session-projection.js";
import { normalizeModelStreamError, rejectsCredential } from "#harness/model-call/errors.js";
import { runModelCallWithRetries } from "#harness/model-call/retry.js";
import {
  extractGatewayCostUsd,
  extractTokenUsageDelta,
  gatewayModelId,
  type TokenUsageDelta,
} from "#harness/model-call/usage.js";
import { resolveModelProfile } from "#harness/model-profile.js";
import { markUsageReported, NO_USAGE } from "#harness/session-usage.js";
import { addTokenUsage } from "#shared/token-usage-math.js";
import { controlDeliveryFor } from "#harness/session-machine/transitions.js";
import { usageOf } from "#harness/facts.js";
import {
  completeCompaction,
  failChange,
  startChange,
  startSummaryRun,
} from "#harness/session-machine/context-changes.js";
import { admitControl, settleDelivery } from "#harness/session-machine/deliveries.js";
import { resolveCallProviderOptions } from "#harness/provider-safety.js";
import { throwIfSessionStreamDead } from "#harness/session-stream-write-error.js";

const log = createLogger("harness.tool-loop");

const COMPACTION_SUMMARY_MAX_OUTPUT_TOKENS = 8_192;
const COMPACTION_SUMMARY_TIMEOUT_MS = 10 * 60_000;

export function assertFixedPartFits(input: {
  readonly protectedTokens: number;
  readonly requestEnvelopeTokens: number;
  readonly threshold: number;
}): void {
  const fixed = input.requestEnvelopeTokens + input.protectedTokens;
  if (fixed >= input.threshold) {
    throw new CompactionOverLimitError(
      `The agent's system prompt, tools, memory and context take ~${Math.round(fixed)} tokens, over this model's ~${input.threshold}-token compaction limit. Shorten the instructions, remove tools or trim memory, or raise \`compaction.threshold\`.`,
    );
  }
}

export async function compactHistory(step: Step): Promise<StepResult> {
  const delivery = controlDeliveryFor(step.view(), step.config.controlDelivery);
  const { deliveryId } = delivery;
  if (step.session.history.length === 0) {
    await step.apply(admitControl(delivery, "compact", { applied: true }));
    return { next: null, session: step.session };
  }
  const messages = validateHarnessModelMessages(step.session.history);
  await step.apply(admitControl(delivery, "compact"), messages);
  const change = startCompactionChange(step, {
    prompt: messages,
    started: { cause: { deliveryId }, kind: "compaction" },
  });
  let outcome: "applied" | "failed" = "applied";
  try {
    const resolvedModel = await resolveEffectiveRuntimeModel(step, {
      abortSignal: step.config.abortSignal,
      conversation: messages,
    });
    step.model = resolvedModel.choice;
    const compaction = compactionConfig(step);
    await summarizeHistory(step, {
      betweenTurns: true,
      change,
      compact: true,
      compaction,
      messages,
      promptMessages: messages,
      requestEnvelopeTokens: compaction.requestEnvelopeTokens,
      turnModel: () => credentialedModel(resolvedModel.model),
    });
  } catch (error) {
    outcome = "failed";
    logError(log, "manual session compaction failed", error, {
      sessionId: step.session.sessionId,
    });
  }
  await step.apply(
    settleDelivery(deliveryId, outcome, outcome === "failed" ? "compaction-failed" : undefined),
  );
  return { next: null, session: step.session };
}

interface HistoryBeforeCallInput {
  readonly force?: boolean;
  readonly messages: readonly HarnessModelMessage[];
  readonly promptMessages: readonly HarnessModelMessage[];
  readonly model: LanguageModel;
  readonly renew?: (rejection: unknown) => Promise<void>;
  readonly requestEnvelopeTokens: number;
}

export async function historyBeforeCall(
  step: Step,
  input: HistoryBeforeCallInput,
): Promise<HarnessModelMessage[] | undefined> {
  const prompt = validateHarnessModelMessages(input.promptMessages);
  const config = compactionConfig(step, {
    messages: prompt,
    requestEnvelopeTokens: input.requestEnvelopeTokens,
  });
  const compact = async (against: CompactionConfig) => {
    const previousEnvelope = against.requestEnvelopeTokens;
    if (
      !input.force &&
      !shouldCompact(prompt, against, input.requestEnvelopeTokens, previousEnvelope)
    )
      return undefined;
    const tokens = getInputTokenCount(
      prompt,
      against,
      input.requestEnvelopeTokens,
      previousEnvelope,
    );
    const force = input.force === true;
    return await summarizeHistory(step, {
      change: startCompactionChange(step, {
        prompt,
        started: {
          kind: "compaction",
          trigger: { inputTokens: tokens },
          turnId: step.position().turnId,
        },
      }),
      ...(force && { compact: true as const, reactive: true as const }),
      compaction: force
        ? {
            ...against,
            target: Math.max(1, Math.min(against.target, Math.floor(tokens * 0.5))),
          }
        : against,
      messages: input.messages,
      promptMessages: prompt,
      requestEnvelopeTokens: input.requestEnvelopeTokens,
      telemetryTurnId: activeTurnId(step.position()),
      turnModel: async () => ({ model: input.model, renew: input.renew }),
    });
  };
  const window = config.contextWindowTokens;
  const fallback =
    window !== undefined && window > config.threshold ? againstWindow(config, window) : undefined;
  const tooSmall = () =>
    new CompactionOverLimitError(
      `The agent's system prompt, tools, memory and context leave no room for the conversation in this model's ~${window}-token context window. Shorten the instructions, remove tools or trim memory.`,
    );
  try {
    return await compact(config);
  } catch (error) {
    if (!(error instanceof CompactionOverLimitError)) throw error;
    const scope = { sessionId: step.session.sessionId, turnId: step.position().turnId };
    if (window === undefined) {
      log.warn(
        `${error.message} eve doesn't know this model's context window, so it sends the request as it is. Set \`modelContextWindowTokens\` in \`agent.ts\` to compact against it.`,
        scope,
      );
      return undefined;
    }
    if (fallback === undefined) throw tooSmall();
    log.warn(
      `${error.message} eve compacts against the model's ~${window}-token context window instead.`,
      scope,
    );
    try {
      return await compact(fallback);
    } catch (overWindow) {
      if (!(overWindow instanceof CompactionOverLimitError)) throw overWindow;
    }
    throw tooSmall();
  }
}

type LazyChange = {
  readonly changeId: string;
  readonly runId: string;
  opened: boolean;
  open(): Promise<void>;
};

function startCompactionChange(
  step: Step,
  input: {
    readonly prompt: readonly HarnessModelMessage[];
    readonly started: Omit<Parameters<typeof startChange>[0], "changeId">;
  },
): LazyChange {
  const { projection } = step.view();
  const change: LazyChange = {
    changeId: nextChangeId(projection),
    opened: false,
    runId: nextRunId(projection),
    async open() {
      if (change.opened) return;
      change.opened = true;
      await step.publish(
        startChange({ changeId: change.changeId, ...input.started }),
        input.prompt,
      );
      const failure = takeBlockingFailure(step.ctx);
      if (failure !== undefined) throw failure;
    },
  };
  return change;
}

interface SummarizeInput {
  readonly betweenTurns?: true;
  readonly change: LazyChange;
  readonly compact?: true;
  readonly compaction: CompactionConfig;
  readonly messages: readonly HarnessModelMessage[];
  readonly reactive?: true;
  readonly turnModel: () => Promise<CredentialedModel>;
  readonly promptMessages: readonly HarnessModelMessage[];
  readonly requestEnvelopeTokens: number | undefined;
  readonly telemetryTurnId?: string;
}

async function summarizeHistory(
  step: Step,
  input: SummarizeInput,
): Promise<HarnessModelMessage[] | undefined> {
  const { change, compaction } = input;
  const before = validateHarnessModelMessages(input.messages);
  const summaryUsage: (TokenUsageDelta | undefined)[] = [];
  let execution: SummaryExecution | undefined;
  let maxOutputTokensOverride: number | null | undefined;
  let runOpen = false;
  const summarize: CompactionSummarizer = async (prompt) => {
    await change.open();
    if (execution === undefined) {
      execution = await beginSummary(step, input);
      maxOutputTokensOverride = step.ctx.get(ModelMaxOutputTokensKey)?.[execution.reference.id];
    }
    if (!runOpen) {
      runOpen = true;
      await step.publish(
        startSummaryRun({
          changeId: change.changeId,
          modelId: execution.modelId,
          runId: change.runId,
        }),
      );
    }
    let summary: { finishReason: string; text: string; usage: TokenUsageDelta | undefined };
    for (;;) {
      const maxOutputTokens = resolveMaxOutputTokens(
        execution.reference.contextWindowTokens,
        estimateTokens(prompt.system) + estimateTokens(prompt.messages),
        maxOutputTokensOverride,
        COMPACTION_SUMMARY_MAX_OUTPUT_TOKENS,
      );
      try {
        const call = execution;
        summary = await runModelCallWithRetries(
          async () => {
            const result = streamText({
              ...call.call,
              ...prompt,
              onError: () => {},
              timeout: {
                chunkMs: COMPACTION_SUMMARY_TIMEOUT_MS,
                firstChunkMs: COMPACTION_SUMMARY_TIMEOUT_MS,
              },
              ...(maxOutputTokens !== undefined && { maxOutputTokens }),
            });
            for await (const part of result.fullStream) {
              if (part.type === "error") throw normalizeModelStreamError(part.error);
            }
            const [text, finishReason, usage, providerMetadata] = await Promise.all([
              result.text,
              result.finishReason,
              result.usage,
              result.providerMetadata,
            ]);
            return {
              finishReason,
              text,
              usage: extractTokenUsageDelta({
                costUsd: extractGatewayCostUsd(providerMetadata),
                usage,
              }),
            };
          },
          call.retryScope,
          step.config.abortSignal,
        );
        break;
      } catch (error) {
        if (execution.renew !== undefined && rejectsCredential(error)) {
          await execution.renew(error);
          continue;
        }
        const adjustment = nextMaxOutputTokensOverride(
          error,
          maxOutputTokensOverride,
          maxOutputTokens,
        );
        if (adjustment === undefined) throw error;
        log.warn("compaction model rejected maxOutputTokens; retrying with adjusted cap", {
          ...execution.retryScope,
          maxAllowed: adjustment.next,
        });
        maxOutputTokensOverride = adjustment.next;
        rememberModelMaxOutputTokens(step, execution.reference.id, adjustment.next);
      }
    }
    summaryUsage.push(summary.usage);
    if (summary.text.trim().length === 0) {
      throw new Error(
        `The compaction model returned an empty summary. Finish reason: ${summary.finishReason}.`,
      );
    }
    return summary.text;
  };
  const spentUsage = (): Usage | undefined => {
    const spent = summaryUsage.filter((delta) => delta !== undefined);
    if (spent.length === 0) return undefined;
    const usage = spent.reduce<Usage>(
      (total, delta) => addTokenUsage(total, usageOf(delta)),
      NO_USAGE,
    );
    if (input.betweenTurns === true) step.session = markUsageReported(step.session, usage);
    return usage;
  };

  const requestEnvelopeTokens = input.requestEnvelopeTokens ?? 0;
  const protectedTokens = Math.max(
    0,
    estimateTokens(input.promptMessages) - estimateTokens(input.messages),
  );
  assertFixedPartFits({ protectedTokens, requestEnvelopeTokens, threshold: compaction.threshold });
  const fixedTokens = requestEnvelopeTokens + protectedTokens;
  const historyCompaction: CompactionConfig = {
    ...compaction,
    target: Math.max(1, Math.floor(compaction.target - fixedTokens * estimateRatio(compaction))),
    threshold: Math.max(1, compaction.threshold - fixedTokens),
  };
  const transcriptBudgetTokens =
    input.reactive === true
      ? Math.max(
          1,
          Math.min(historyCompaction.threshold, Math.floor(estimateTokens(before) * 0.75)),
        )
      : undefined;

  let messages: HarnessModelMessage[];
  let stage: CompactionStage;
  try {
    const compacted = await compactMessages(
      before,
      historyCompaction,
      summarize,
      input.compact === true,
      input.betweenTurns !== true,
      transcriptBudgetTokens,
    );
    messages = compacted.messages as HarnessModelMessage[];
    stage = compacted.stage;
  } catch (error) {
    throwIfSessionStreamDead(error);
    const usage = spentUsage();
    if (change.opened) {
      await step.publish(
        failChange(step.view().projection.view, {
          changeId: change.changeId,
          error,
          ...(usage !== undefined && { spent: { runId: change.runId, usage } }),
        }),
      );
    }
    throw error;
  }
  const unchanged = isDeepStrictEqual(messages, before);
  if (change.opened) {
    await step.publish(
      completeCompaction({
        changeId: change.changeId,
        runId: change.runId,
        runOpen,
        summarized: summaryUsage.length > 0,
        usage: spentUsage(),
      }),
      unchanged ? before : messages,
    );
  }
  if (unchanged) return undefined;
  const rewritten = changeHistory(step.session, { rewrite: messages });
  step.session = { ...rewritten, compaction: { ...rewritten.compaction, lastStage: stage } };
  return messages;
}

export function compactedTurnInput<Message extends ModelMessage>(
  messages: readonly Message[],
): Message | undefined {
  return messages.findLast((message) => isUserModelMessage(message) && message.kind === "user");
}

type SummaryCall = Pick<
  Parameters<typeof streamText>[0],
  "abortSignal" | "headers" | "model" | "onLanguageModelCallEnd" | "providerOptions" | "telemetry"
>;

interface SummaryExecution {
  readonly call: SummaryCall;
  readonly modelId: string;
  readonly reference: RuntimeModelReference;
  readonly renew?: (rejection: unknown) => Promise<void>;
  readonly retryScope: { readonly sessionId: string; readonly turnId: string };
}

async function beginSummary(
  step: Step,
  input: Pick<SummarizeInput, "change" | "telemetryTurnId" | "turnModel">,
): Promise<SummaryExecution> {
  const { config, session } = step;
  const turnReference = stepReference(step);
  const reference = agentSettings(step).compactionModel ?? turnReference;
  const { model, renew } =
    reference === turnReference
      ? await input.turnModel()
      : await credentialedModel(await step.config.resolveModel(reference));
  const profile = resolveModelProfile(model);
  const attempt = step.instrumentation?.prepareAttempt({
    attempt: 0,
    runId: input.change.runId,
    runtimeContext: { "eve.compaction.request": "summary" },
    ...(input.telemetryTurnId !== undefined && { turnId: input.telemetryTurnId }),
  });
  return {
    call: {
      abortSignal: config.abortSignal,
      headers: buildGatewayAttributionHeaders(profile, config.runtimeIdentity),
      model: withGatewayTraceContext(
        model,
        profile,
        step.instrumentation?.gatewayTraceContextHeaders,
      ),
      onLanguageModelCallEnd: attempt?.onLanguageModelCallEnd,
      providerOptions: resolveCallProviderOptions({
        auth: step.ctx.get(AuthKey) ?? null,
        profile,
        promptCache: "none",
        providerOptions: reference.providerOptions,
        session,
      }) as Parameters<typeof streamText>[0]["providerOptions"],
      telemetry: attempt?.telemetry,
    },
    modelId: gatewayModelId(model) ?? "unknown",
    reference,
    ...(renew !== undefined && { renew }),
    retryScope: { sessionId: session.sessionId, turnId: step.position().turnId },
  };
}
