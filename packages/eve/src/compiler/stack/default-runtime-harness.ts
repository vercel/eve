import { sandboxAttachmentsHarness } from "#execution/attachments/harness.js";
import { buildDirectoryHarness } from "#execution/catalog/directory-harness.js";
import { defaultCoreHarness } from "#execution/core/default-harness.js";
import { skillsHarness, skillsSearchSource } from "#execution/skills/harness.js";
import {
  subscriptionsHarness,
  subscriptionsSearchSource,
} from "#execution/subscriptions/harness.js";
import { createBackgroundTasksHarness } from "#execution/tasks/harness.js";
import { defineHarness, type Harness } from "#shared/harness-definition.js";
import { workspaceHarness } from "./instructions.js";

export interface DefaultRuntimeHarnessOptions {
  readonly hasDynamicSubagents?: boolean;
  readonly trackDynamicTools?: boolean;
}

export function createRuntimeDirectoryHarness(
  options?: Pick<DefaultRuntimeHarnessOptions, "trackDynamicTools">,
): Harness {
  return buildDirectoryHarness({
    sources: [skillsSearchSource, subscriptionsSearchSource],
    ...(options?.trackDynamicTools !== undefined && {
      trackDynamicTools: options.trackDynamicTools,
    }),
  });
}

export function createRuntimeCapabilityHarness(
  options?: Pick<DefaultRuntimeHarnessOptions, "hasDynamicSubagents">,
): Harness {
  return defineHarness({
    use: [
      skillsHarness,
      subscriptionsHarness,
      createBackgroundTasksHarness({
        ...(options?.hasDynamicSubagents !== undefined && {
          hasDynamicSubagents: options.hasDynamicSubagents,
        }),
      }),
      sandboxAttachmentsHarness,
      workspaceHarness,
    ],
  });
}

export function createRuntimePolicyHarness(options?: DefaultRuntimeHarnessOptions): Harness {
  return defineHarness({
    use: [createRuntimeDirectoryHarness(options), createRuntimeCapabilityHarness(options)],
  });
}

export function createDefaultRuntimeHarness(options?: DefaultRuntimeHarnessOptions): Harness {
  return defineHarness({
    use: [createRuntimePolicyHarness(options), defaultCoreHarness],
  });
}

export const defaultRuntimeHarness: Harness = /*#__PURE__*/ createDefaultRuntimeHarness();
