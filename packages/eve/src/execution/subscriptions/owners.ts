import type { RuntimeCompiledArtifactsSource } from "#compiler/resolve/compiled-artifacts-source.js";
import type { CompiledBundle } from "#execution/session/runtime-context-keys.js";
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
    target: SubscriptionRuntimeTarget | CompiledBundle,
    signal?: AbortSignal,
  ): Promise<OpenedSubscription | undefined>;
  retire(bindingId: string): Promise<boolean>;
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
