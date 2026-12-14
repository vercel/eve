import type { ModelCredentialsPort } from "#context/core-host.js";
import { stopForSignIn } from "#execution/hitl/intake.js";
import {
  failModelSelection,
  failTurn,
  stepSourceOf,
  type SessionStore,
  type StepRuntime,
} from "#execution/core/step-session.js";
import type { StepResult } from "#harness/types.js";
import type { RuntimeModelReference } from "#runtime/agent/bootstrap.js";
import type { ScopedAuthorizationRequiredError } from "#shared/authorization-errors.js";

import type { CredentialedModel } from "./credential.js";
import { credentialErrorIn, ModelCredentialFailure } from "./errors.js";
import { resolveEffectiveRuntimeModel } from "./model.js";

export async function credentialedModelOf(
  resolved: unknown,
  creds: ModelCredentialsPort | undefined,
): Promise<CredentialedModel> {
  return creds !== undefined
    ? await creds.credentialedModel(resolved)
    : { model: resolved as CredentialedModel["model"] };
}

export async function resolveModel(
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
  const creds = runtime.hostPorts.modelCredentials;
  try {
    const loaded = await credentialedModelOf(resolved.model, creds);
    return { ...loaded, reference: resolved.choice.reference };
  } catch (error) {
    const credentialError = credentialErrorIn(error);
    if (credentialError === undefined) throw error;
    if (creds === undefined) throw credentialError;
    return { failed: await handleModelCredentialError(runtime, store, creds, credentialError) };
  }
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
  return await stopForSignIn(runtime, store, signIn);
}
