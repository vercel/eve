import { sandboxAttachmentsHarness } from "#execution/attachments/harness.js";
import {
  buildDirectoryHarness,
  createDirectoryPruneHarness,
} from "#execution/catalog/directory-harness.js";
import {
  createSkillsHarness,
  createSkillsSearchSource,
  type AuthoredSkillsSnapshot,
} from "#execution/skills/harness.js";
import {
  createSubscriptionsHarness,
  createSubscriptionsSearchSource,
  type SubscriptionAccessOverrides,
  type SubscriptionAccessSnapshot,
} from "#execution/subscriptions/harness.js";
import { createBackgroundTasksHarness } from "#execution/tasks/harness.js";
import type { CompiledBundle } from "#execution/session/session-agent-key.js";
import { defineHarness, type Harness } from "#shared/harness-definition.js";
import { createWorkspaceHarness } from "#execution/instructions/layer.js";

export interface DefaultRuntimeHarnessOptions {
  readonly hasDynamicSubagents?: boolean;
  readonly readSkills?: () => AuthoredSkillsSnapshot;
  readonly readSubscriptions?: (
    overrides?: SubscriptionAccessOverrides,
  ) => SubscriptionAccessSnapshot;
  readonly resolveHostCwd?: () => Promise<string | undefined>;
  readonly sandboxProvider?: string;
  readonly skipTaskTools?: boolean;
  readonly trackDynamicTools?: boolean;
  readonly workspaceSpec?: CompiledBundle["turnAgent"]["workspaceSpec"];
}

export function createRuntimeDirectoryHarness(
  options?: Pick<
    DefaultRuntimeHarnessOptions,
    "readSkills" | "readSubscriptions" | "trackDynamicTools"
  >,
): Harness {
  return buildDirectoryHarness({
    prune: false,
    sources: [
      createSkillsSearchSource(
        options?.readSkills !== undefined ? { readSkills: options.readSkills } : undefined,
      ),
      createSubscriptionsSearchSource(
        options?.readSubscriptions !== undefined
          ? { access: options.readSubscriptions }
          : undefined,
      ),
    ],
    ...(options?.trackDynamicTools !== undefined && {
      trackDynamicTools: options.trackDynamicTools,
    }),
  });
}

export function createRuntimeDirectoryPruneHarness(
  options?: Pick<
    DefaultRuntimeHarnessOptions,
    "readSkills" | "readSubscriptions" | "trackDynamicTools"
  >,
): Harness {
  return createDirectoryPruneHarness({
    sources: [
      createSkillsSearchSource(
        options?.readSkills !== undefined ? { readSkills: options.readSkills } : undefined,
      ),
      createSubscriptionsSearchSource(
        options?.readSubscriptions !== undefined
          ? { access: options.readSubscriptions }
          : undefined,
      ),
    ],
    ...(options?.trackDynamicTools !== undefined && {
      trackDynamicTools: options.trackDynamicTools,
    }),
  });
}

export function createRuntimeCapabilityHarness(
  options?: Pick<
    DefaultRuntimeHarnessOptions,
    | "hasDynamicSubagents"
    | "readSkills"
    | "readSubscriptions"
    | "resolveHostCwd"
    | "sandboxProvider"
    | "skipTaskTools"
    | "workspaceSpec"
  >,
): Harness {
  return defineHarness({
    use: [
      createSkillsHarness(
        options?.readSkills !== undefined ? { readSkills: options.readSkills } : undefined,
      ),
      createSubscriptionsHarness(
        options?.readSubscriptions !== undefined
          ? { access: options.readSubscriptions }
          : undefined,
      ),
      createBackgroundTasksHarness({
        ...(options?.hasDynamicSubagents !== undefined && {
          hasDynamicSubagents: options.hasDynamicSubagents,
        }),
        ...(options?.skipTaskTools === true && { skipTaskTools: true }),
      }),
      sandboxAttachmentsHarness,
      createWorkspaceHarness({
        ...(options?.resolveHostCwd !== undefined && { resolveHostCwd: options.resolveHostCwd }),
        ...(options?.sandboxProvider !== undefined && { sandboxProvider: options.sandboxProvider }),
        ...(options?.workspaceSpec !== undefined && { workspaceSpec: options.workspaceSpec }),
      }),
    ],
  });
}
