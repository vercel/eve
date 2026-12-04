import { suspendedSteps } from "#harness/session-machine/view.js";
import { cancelPromotedTasks } from "#tools/task-handoff.js";

import { HistoryStateKey } from "#context/keys.js";
import { DefinitionFailedError } from "#definitions/kernel.js";
import type { StepCatalog } from "#execution/catalog/step-catalog.js";
import { stepCatalog } from "#definitions/step.js";
import type { GenerationSteering } from "#harness/generation-steering.js";
import { type HarnessModelMessage, validateHarnessModelMessages } from "#harness/messages.js";
import type { ModelProfile } from "#execution/model-port/model-profile.js";
import { enforceBudget, humanInputContext } from "#execution/hitl/intake.js";
import { failModelCredential, pauseForModelSignIn } from "./credential-failure.js";
import { isScopedAuthorizationRequiredError } from "#runtime/connections/scoped-authorization.js";
import { changeHistory } from "#harness/session-machine/history.js";
import {
  requestRun as requestRunFact,
  startRun as startRunFact,
} from "#harness/session-machine/runs.js";
import { activeTurnId } from "#harness/session-machine/view.js";
import { nextRunId } from "#protocol/session-projection.js";
import {
  failBoundaryEvent,
  failModelSelection,
  failTurn,
  prepareModelCall,
  type Step,
} from "#execution/step/context.js";
import type { TurnInput } from "#execution/step/intake.js";
import {
  commitTurnInput,
  previewPrompt,
  projectPrompt,
  type Prompt,
  withClientContext,
} from "#execution/step/prompt.js";
import type { HarnessStepResult } from "#execution/model-port/step-hooks.js";
import { throwIfTurnAborted } from "#harness/turn-cancellation.js";
import { throwIfSessionStreamDead } from "#harness/session-stream-write-error.js";
import type { StepResult } from "#harness/types.js";
import { stepReference } from "#execution/step/context.js";
import { ModelCaller } from "./call.js";
import { type CredentialedModel, credentialedModel } from "./credential.js";
import { credentialErrorIn, ModelCredentialFailure } from "./errors.js";
import { type EndsTurnTools, endsTurnTools } from "./tools.js";
import { reportModelCallFailure } from "./failure.js";
import { resolveEffectiveRuntimeModel } from "./model.js";
import { modelUsageRecorder } from "./usage.js";

export interface ModelResponse {
  readonly catalog: StepCatalog;
  readonly durableModelPromptMessageCount?: number;
  readonly endsTurnTools: EndsTurnTools;
  readonly profile: ModelProfile;
  readonly promptMessages: readonly HarnessModelMessage[];
  readonly requestEnvelopeTokens?: number;
  readonly result: HarnessStepResult;
}

export async function runModelStep(
  step: Step,
  input: {
    readonly turn: TurnInput;
    readonly generation: GenerationSteering;
    readonly onResponse: (response: ModelResponse) => Promise<StepResult>;
  },
): Promise<StepResult> {
  const { generation } = input;
  const prepared = await previewPrompt(step, input.turn);
  const failed = await prepareModelCall(step, prepared);
  if (failed !== undefined) return failed;
  const prompt = commitTurnInput(step, prepared);
  const overBudget = await enforceBudget(step, prompt.messages);
  if (overBudget !== undefined) return overBudget;

  const resolved = await resolveModel(step);
  if ("failed" in resolved) return resolved.failed;
  const requested = await requestRun(step, prompt);
  if (requested !== undefined) return requested;
  const projectedMessages = projectPrompt(prompt);
  const catalog = await stepCatalog(step);
  const { approvalMemory } = humanInputContext(step);
  const recordUsage = modelUsageRecorder(step, resolved.model);
  let earlyUsageRecord: Promise<boolean> | undefined;
  const caller = new ModelCaller(step, prompt, {
    approvalMemory,
    catalog,
    generation,
    model: resolved.model,
    renewCredential: resolved.renew,
    newRun: async () => {
      const next = await requestRun(step, prompt);
      if (next !== undefined) throw new Error("eve couldn't request the replacement model run.");
    },
    onBeforeInlineCalls: (pendingUsage) => {
      earlyUsageRecord = recordUsage({
        pendingUsage,
        tools: caller.catalog.advertised.size,
      }).then(
        () => true,
        () => false,
      );
    },
    startRun: async (attempt) => await startRun(step, attempt),
    projectedMessages,
    turnMessages: input.turn.messages,
  });

  let result: HarnessStepResult | undefined;
  try {
    result = await caller.call();
  } catch (error) {
    throwIfSessionStreamDead(error);
    throwIfTurnAborted(step.config.abortSignal);
    if (error instanceof DefinitionFailedError)
      return await failTurn(step, error, "REACTION_FAILED");
    const credentialError = credentialErrorIn(error);
    if (credentialError !== undefined) {
      if (generation.interrupted) return await caller.steered();
      if (credentialError instanceof ModelCredentialFailure)
        return await failModelCredential(
          step,
          credentialError.code,
          credentialError.cause,
          credentialError.scoped,
        );
      return await pauseForModelSignIn(step, credentialError, async () => {
        const messages = await caller.abandon();
        step.session = changeHistory(step.session, { extend: messages });
      });
    }
    const perUserModel = resolved.scoped !== undefined;
    const compactionFailed = await caller.failIfCompactionFailed(perUserModel);
    if (compactionFailed !== undefined) return compactionFailed;
    if (generation.interrupted) return await caller.steered();
    return await reportModelCallFailure(step, error, {
      perUserModel,
      usage: caller.takeUnkeptUsage(),
    });
  } finally {
    const earlyRecorded = await earlyUsageRecord;
    if (result === undefined && !earlyRecorded) {
      await recordUsage({
        ifChanged: true,
        tools: caller.catalog.advertised.size,
      }).catch(() => {});
    }
  }

  let stepResult: StepResult;
  try {
    await recordUsage({ tools: caller.catalog.advertised.size });
    generation.check();
    stepResult = await input.onResponse({
      catalog: caller.catalog,
      durableModelPromptMessageCount:
        prompt.clientContext === undefined || prompt.clientContext.messages.length === 0
          ? caller.request.history.length
          : undefined,
      endsTurnTools: endsTurnTools(caller.catalog, step.endsTurn),
      profile: caller.profile,
      promptMessages: caller.request.history,
      requestEnvelopeTokens: caller.requestEnvelopeTokens,
      result,
    });
  } catch (error) {
    const promoted = result.promotedTasks ?? [];
    if (promoted.length > 0) {
      const persisted = new Set(
        suspendedSteps(step.session.state).flatMap((entry) =>
          entry.tasks.map((task) => task.callId),
        ),
      );
      await cancelPromotedTasks(promoted.filter((task) => !persisted.has(task.callId)));
    }
    throwIfSessionStreamDead(error);
    throwIfTurnAborted(step.config.abortSignal);
    if (generation.interrupted) return caller.steered();
    throw error;
  }
  step.ctx.set(HistoryStateKey, caller.request.historyState);
  return stepResult;
}

async function resolveModel(
  step: Step,
): Promise<CredentialedModel | { readonly failed: StepResult }> {
  let resolved: Awaited<ReturnType<typeof resolveEffectiveRuntimeModel>>;
  try {
    resolved = await resolveEffectiveRuntimeModel(step);
  } catch (error) {
    return { failed: await failModelSelection(step, error) };
  }
  step.model = resolved.choice;
  try {
    return await credentialedModel(resolved.model);
  } catch (error) {
    const credentialError = credentialErrorIn(error);
    if (credentialError === undefined) throw error;
    return { failed: await failOrAsk(step, credentialError) };
  }
}

async function requestRun(step: Step, prompt: Prompt): Promise<StepResult | undefined> {
  try {
    await step.apply(
      requestRunFact({ turnId: activeTurnId(step.position()) }, nextRunId(step.view().projection)),
      validateHarnessModelMessages(withClientContext(prompt)),
    );
  } catch (error) {
    return await failBoundaryEvent(step, error);
  }
  return undefined;
}

async function startRun(step: Step, attempt: number): Promise<void> {
  const runId = step.position().runId;
  if (runId === undefined) return;
  const modelId = stepReference(step).id;
  await step.apply(startRunFact({ attempt, modelId, runId }));
}

async function failOrAsk(
  step: Step,
  error: NonNullable<ReturnType<typeof credentialErrorIn>>,
): Promise<StepResult> {
  if (isScopedAuthorizationRequiredError(error)) return await pauseForModelSignIn(step, error);
  return await failModelCredential(step, error.code, error.cause, error.scoped);
}
