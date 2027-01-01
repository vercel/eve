import type { CredentialedModel, ModelCredentialsPort } from "#context/core-host.js";
import type { ModelChoice } from "#definitions/harness/stack.js";
import { HitlHandlersRequiredError, resolveHitlHandlers } from "#execution/core/hitl-handlers.js";
import {
  failModelSelection,
  failTurn,
  stepSourceOf,
  type SessionStore,
  type StepRuntime,
} from "#execution/core/step-session.js";
import type { StepResult } from "#harness/types.js";
import type { RuntimeModel, RuntimeModelReference } from "#shared/agent-definition.js";
import type { ScopedAuthorizationRequiredError } from "#shared/authorization-errors.js";

import { credentialErrorIn, ModelCredentialFailure } from "./errors.js";
import { resolveEffectiveRuntimeModel } from "./model.js";

type ResolvedRuntimeModel = CredentialedModel & {
  readonly reference: RuntimeModelReference;
  readonly sourceModel?: RuntimeModel;
};

export type ResolvedRuntimeModelResult = ResolvedRuntimeModel | { readonly failed: StepResult };

export type PendingResolvedModel =
  | { readonly ok: true; readonly value: ResolvedRuntimeModel }
  | { readonly error: unknown; readonly kind: "credential" | "selection"; readonly ok: false };

export async function credentialedModelOf(
  resolved: unknown,
  creds: ModelCredentialsPort | undefined,
): Promise<CredentialedModel> {
  return creds !== undefined
    ? await creds.credentialedModel(resolved)
    : { model: resolved as CredentialedModel["model"] };
}

async function loadCredentialedModel(
  runtime: StepRuntime,
  select: () => Promise<{ readonly choice: ModelChoice; readonly model: RuntimeModel }>,
): Promise<PendingResolvedModel> {
  let selected: { readonly choice: ModelChoice; readonly model: RuntimeModel };
  try {
    selected = await select();
  } catch (error) {
    return { error, kind: "selection", ok: false };
  }
  try {
    const loaded = await credentialedModelOf(
      selected.model,
      runtime.hostPorts.auth?.modelCredentials,
    );
    return {
      ok: true,
      value: {
        ...loaded,
        reference: selected.choice.reference,
        ...(selected.choice.model !== undefined && { sourceModel: selected.choice.model }),
      },
    };
  } catch (error) {
    return { error, kind: "credential", ok: false };
  }
}

export function prefetchModel(
  runtime: StepRuntime,
  choice: ModelChoice | undefined,
  abortSignal?: AbortSignal,
): Promise<PendingResolvedModel> {
  const checkAborted = () => {
    if (abortSignal?.aborted) throw abortSignal.reason ?? new Error("Model prefetch aborted.");
  };
  return loadCredentialedModel(runtime, async () => {
    checkAborted();
    if (choice === undefined) {
      throw new Error(
        "The dynamic model returned no model, so there's none to call. Return a model from its render or record.",
      );
    }
    const model = choice.model ?? (await runtime.config.resolveModel(choice.reference));
    checkAborted();
    return { choice, model };
  });
}

export async function settlePrefetchedModel(
  runtime: StepRuntime,
  store: SessionStore,
  pending: Promise<PendingResolvedModel>,
): Promise<ResolvedRuntimeModelResult> {
  const outcome = await pending;
  if (outcome.ok) return outcome.value;
  if (outcome.kind === "selection") {
    return { failed: await failModelSelection(runtime, store, outcome.error) };
  }
  const credentialError = credentialErrorIn(outcome.error);
  if (credentialError === undefined) throw outcome.error;
  const creds = runtime.hostPorts.auth?.modelCredentials;
  if (creds === undefined) throw credentialError;
  return { failed: await handleModelCredentialError(runtime, store, creds, credentialError) };
}

export function resolveModel(
  runtime: StepRuntime,
  store: SessionStore,
): Promise<ResolvedRuntimeModelResult> {
  return settlePrefetchedModel(
    runtime,
    store,
    loadCredentialedModel(runtime, () =>
      resolveEffectiveRuntimeModel(stepSourceOf(runtime, store)),
    ),
  );
}

export async function handleModelCredentialError(
  runtime: StepRuntime,
  store: SessionStore,
  credentials: ModelCredentialsPort,
  error: ModelCredentialFailure | ScopedAuthorizationRequiredError,
  beforePark?: () => Promise<void>,
): Promise<StepResult> {
  const fail = (failure: ModelCredentialFailure) =>
    failTurn(
      runtime,
      store,
      failure.cause,
      failure.code,
      credentials.credentialFailureMessage(failure, store.view().projection.view),
    );
  if (error instanceof ModelCredentialFailure) return await fail(error);

  let signIn: Awaited<ReturnType<ModelCredentialsPort["prepareModelSignIn"]>>;
  try {
    signIn = await credentials.prepareModelSignIn(error);
  } catch (cause) {
    if (!(cause instanceof ModelCredentialFailure)) throw cause;
    return await fail(cause);
  }
  await beforePark?.();
  const hitl = resolveHitlHandlers(runtime.config);
  if (hitl === undefined) {
    throw new HitlHandlersRequiredError("model authorization sign-in");
  }
  return await hitl.stopForSignIn(runtime, store, signIn);
}
