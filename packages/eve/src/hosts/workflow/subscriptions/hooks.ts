import { HookNotFoundError } from "#compiled/@workflow/errors/index.js";
import { getHookByToken, resumeHook } from "#hosts/workflow/runtime/runtime.js";
import {
  subscriptionHookToken,
  subscriptionKeyHookToken,
  type SubscriptionKeyMessage,
  type SubscriptionOwnerMessage,
  type SubscriptionKeySource,
} from "#execution/subscriptions/state.js";

export async function findOwnerHook(bindingId: string) {
  try {
    return await getHookByToken(subscriptionHookToken(bindingId));
  } catch (error) {
    if (HookNotFoundError.is(error)) return undefined;
    throw error;
  }
}

export async function resumeOwner(
  bindingId: string,
  message: SubscriptionOwnerMessage,
): Promise<boolean> {
  try {
    await resumeHook(subscriptionHookToken(bindingId), message);
    return true;
  } catch (error) {
    if (HookNotFoundError.is(error)) return false;
    throw error;
  }
}

export async function resumeKey(
  source: SubscriptionKeySource,
  key: string,
  message: SubscriptionKeyMessage | (() => Promise<SubscriptionKeyMessage>),
): Promise<string | undefined> {
  try {
    const hook = await getHookByToken(subscriptionKeyHookToken(source, key));
    if (hook === undefined) return undefined;
    await resumeHook(hook, typeof message === "function" ? await message() : message);
    return hook.runId;
  } catch (error) {
    if (HookNotFoundError.is(error)) return undefined;
    throw error;
  }
}
