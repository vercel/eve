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
  requestAndStartRun as requestAndStartRunFact,
  requestRun as requestRunFact,
  startRun as startRunFact,
} from "#harness/session-machine/runs.js";
import { activeTurnId } from "#harness/session-machine/view.js";
import type { ContextReader } from "#context/key.js";
import { ChannelKey, compiledBundleOf } from "#runtime/sessions/runtime-context-keys.js";
import { declared } from "#runtime/types.js";
import { nextRunId } from "#protocol/session-projection.js";
import {
  failBoundaryEvent,
  failModelSelection,
  failTurn,
  prepareModelCall,
  stepSourceOf,
  type SessionStore,
  type StepRuntime,
} from "#execution/step-session.js";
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
import type { RuntimeModelReference } from "#runtime/agent/bootstrap.js";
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
  readonly modelId: string;
  readonly profile: ModelProfile;
  readonly promptMessages: readonly HarnessModelMessage[];
  readonly requestEnvelopeTokens?: number;
  readonly result: HarnessStepResult;
}

export class RunBoundaryError extends Error {
  constructor(cause: unknown) {
    super("Failed to commit model run boundary event.", { cause });
    this.name = "RunBoundaryError";
  }
}

function observesModelRequested(ctx: ContextReader): boolean {
  const bundle = compiledBundleOf(ctx);
  if (bundle !== undefined) {
    for (const hook of declared(bundle.resolvedAgent, "hook")) {
      if (hook.events["model.requested"] !== undefined || hook.events["*"] !== undefined) {
        return true;
      }
    }
  }
  const adapter = ctx.get(ChannelKey);
  return adapter?.["model.requested"] !== undefined;
}

export async function runModelStep(
  runtime: StepRuntime,
  store: SessionStore,
  input: {
    readonly turn: TurnInput;
    readonly generation: GenerationSteering;
    readonly onResponse: (response: ModelResponse) => Promise<StepResult>;
  },
): Promise<StepResult> {
  const { generation } = input;
  const prepared = await previewPrompt(stepSourceOf(runtime, store), input.turn);
  const failed = await prepareModelCall(runtime, store, prepared);
  if (failed !== undefined) return failed;
  const committed = commitTurnInput(prepared);
  store.setSession(committed.session);
  const { prompt } = committed;
  const overBudget = await enforceBudget(runtime, store, prompt.messages);
  if (overBudget !== undefined) return overBudget;

  const resolved = await resolveModel(runtime, store);
  if ("failed" in resolved) return resolved.failed;
  const { reference } = resolved;
  const separateModelRequested = observesModelRequested(runtime.ctx);
  if (separateModelRequested) {
    const requested = await requestRun(runtime, store, prompt);
    if (requested !== undefined) return requested;
  }
  const projectedMessages = projectPrompt(prompt);
  const catalog = await stepCatalog(stepSourceOf(runtime, store));
  const { approvalMemory } = humanInputContext(store);
  const recordUsage = modelUsageRecorder(
    {
      position: () => store.position(),
      setAttributes: runtime.config.setAttributes,
      view: () => store.view(),
    },
    resolved.model,
  );
  let earlyUsageRecord: Promise<boolean> | undefined;
  const caller = new ModelCaller(runtime, store, prompt, {
    approvalMemory,
    catalog,
    ensureRunRequested: async () => await ensureRunRequested(store, prompt),
    generation,
    model: resolved.model,
    reference,
    renewCredential: resolved.renew,
    separateModelRequested,
    onBeforeInlineCalls: (pendingUsage) => {
      earlyUsageRecord = recordUsage({
        pendingUsage,
        tools: caller.catalog.advertised.size,
      }).then(
        () => true,
        () => false,
      );
    },
    startRun: async (attempt) => await startRun(store, prompt, attempt, reference.id),
    projectedMessages,
    turnMessages: input.turn.messages,
  });

  let result: HarnessStepResult | undefined;
  try {
    result = await caller.call();
  } catch (error) {
    throwIfSessionStreamDead(error);
    throwIfTurnAborted(runtime.config.abortSignal);
    if (error instanceof RunBoundaryError) return await failBoundaryEvent(runtime, store, error.cause);
    if (error instanceof DefinitionFailedError)
      return await failTurn(runtime, store, error, "REACTION_FAILED");
    const credentialError = credentialErrorIn(error);
    if (credentialError !== undefined) {
      if (generation.interrupted) return await caller.steered();
      if (credentialError instanceof ModelCredentialFailure)
        return await failModelCredential(
          runtime,
          store,
          credentialError.code,
          credentialError.cause,
          credentialError.scoped,
        );
      return await pauseForModelSignIn(runtime, store, credentialError, async () => {
        const messages = await caller.abandon();
        store.setSession(changeHistory(store.session(), { extend: messages }));
      });
    }
    const perUserModel = resolved.scoped !== undefined;
    const compactionFailed = await caller.failIfCompactionFailed(perUserModel);
    if (compactionFailed !== undefined) return compactionFailed;
    if (generation.interrupted) return await caller.steered();
    return await reportModelCallFailure(runtime, store, error, {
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
      endsTurnTools: endsTurnTools(caller.catalog, runtime.endsTurn),
      modelId: reference.id,
      profile: caller.profile,
      promptMessages: caller.request.history,
      requestEnvelopeTokens: caller.requestEnvelopeTokens,
      result,
    });
  } catch (error) {
    const promoted = result.promotedTasks ?? [];
    if (promoted.length > 0) {
      const persisted = new Set(
        suspendedSteps(store.session().state).flatMap((entry) =>
          entry.tasks.map((task) => task.callId),
        ),
      );
      await cancelPromotedTasks(promoted.filter((task) => !persisted.has(task.callId)));
    }
    throwIfSessionStreamDead(error);
    throwIfTurnAborted(runtime.config.abortSignal);
    if (generation.interrupted) return caller.steered();
    throw error;
  }
  runtime.ctx.set(HistoryStateKey, caller.request.historyState);
  return stepResult;
}

async function resolveModel(
  runtime: StepRuntime,
  store: SessionStore,
): Promise<
  | (CredentialedModel & { readonly reference: RuntimeModelReference })
  | { readonly failed: StepResult }
> {
  let resolved: Awaited<ReturnType<typeof resolveEffectiveRuntimeModel>>;
  try {
    resolved = await resolveEffectiveRuntimeModel(stepSourceOf(runtime, store));
  } catch (error) {
    return { failed: await failModelSelection(runtime, store, error) };
  }
  try {
    return { ...(await credentialedModel(resolved.model)), reference: resolved.choice.reference };
  } catch (error) {
    const credentialError = credentialErrorIn(error);
    if (credentialError === undefined) throw error;
    return { failed: await failOrAsk(runtime, store, credentialError) };
  }
}

async function requestRun(
  runtime: StepRuntime,
  store: SessionStore,
  prompt: Prompt,
): Promise<StepResult | undefined> {
  try {
    await store.apply(
      requestRunFact(
        { turnId: activeTurnId(store.position()) },
        nextRunId(store.view().projection),
      ),
      validateHarnessModelMessages(withClientContext(prompt)),
    );
  } catch (error) {
    return await failBoundaryEvent(runtime, store, error);
  }
  return undefined;
}

async function ensureRunRequested(store: SessionStore, prompt: Prompt): Promise<void> {
  if (store.position().runId !== undefined) return;
  try {
    await store.apply(
      requestRunFact(
        { turnId: activeTurnId(store.position()) },
        nextRunId(store.view().projection),
      ),
      validateHarnessModelMessages(withClientContext(prompt)),
    );
  } catch (error) {
    throwIfSessionStreamDead(error);
    throw new RunBoundaryError(error);
  }
}

async function startRun(
  store: SessionStore,
  prompt: Prompt,
  attempt: number,
  modelId: string,
): Promise<void> {
  const existingRunId = store.position().runId;
  try {
    if (existingRunId === undefined) {
      const runId = nextRunId(store.view().projection);
      await store.apply(
        requestAndStartRunFact(
          { turnId: activeTurnId(store.position()) },
          { attempt, modelId, runId },
        ),
        validateHarnessModelMessages(withClientContext(prompt)),
      );
      return;
    }
    await store.apply(startRunFact({ attempt, modelId, runId: existingRunId }));
  } catch (error) {
    throwIfSessionStreamDead(error);
    throw new RunBoundaryError(error);
  }
}

async function failOrAsk(
  runtime: StepRuntime,
  store: SessionStore,
  error: NonNullable<ReturnType<typeof credentialErrorIn>>,
): Promise<StepResult> {
  if (isScopedAuthorizationRequiredError(error))
    return await pauseForModelSignIn(runtime, store, error);
  return await failModelCredential(runtime, store, error.code, error.cause, error.scoped);
}
