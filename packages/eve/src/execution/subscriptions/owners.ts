import type { RuntimeCompiledArtifactsSource } from "#execution/session/runtime-artifacts-source.js";
import type { SubscriptionRuntimeTarget } from "#execution/subscriptions/runtime-target.js";
import type {
  OpenedSubscription,
  SubscriptionBinding,
  SubscriptionOccurrence,
  SubscriptionSourceRef,
} from "#execution/subscriptions/state.js";

export interface SubscriptionOwners {
  find(
    bindingId: string,
  ): Promise<{ binding: SubscriptionBinding; opened: OpenedSubscription | undefined } | undefined>;
  start(
    binding: SubscriptionBinding,
    target: SubscriptionRuntimeTarget,
    signal?: AbortSignal,
  ): Promise<OpenedSubscription | undefined>;
  retire(bindingId: string): Promise<boolean>;
  retireSession?(sessionId: string): Promise<void>;
  emit(
    channelName: string,
    keys: readonly string[],
    occurrence: SubscriptionOccurrence,
    source?: RuntimeCompiledArtifactsSource,
  ): Promise<boolean>;
  deliver(
    bindingId: string,
    from: SubscriptionSourceRef,
    occurrence: SubscriptionOccurrence,
    source?: RuntimeCompiledArtifactsSource,
  ): Promise<boolean>;
}
