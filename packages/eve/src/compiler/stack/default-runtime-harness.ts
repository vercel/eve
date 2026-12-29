import { sandboxAttachmentsHarness } from "#execution/attachments/harness.js";
import {
  buildDirectoryHarness,
  createDirectoryPruneHarness,
  type SearchableSource,
} from "#execution/catalog/directory-harness.js";
import { createWorkspaceHarness } from "#execution/instructions/layer.js";
import {
  createSkillsHarness,
  createSkillsSearchSource,
  type AuthoredSkillsSnapshot,
} from "#execution/skills/harness.js";
import { createBackgroundTasksHarness } from "#execution/tasks/harness.js";
import type { RuntimeTurnAgent } from "#models/bootstrap.js";
import { defineHarness, type Harness } from "#shared/harness-definition.js";

export interface DefaultRuntimeHarnessOptions {
  readonly extraCapabilityHarnesses?: readonly Harness[];
  readonly extraSearchSources?: readonly SearchableSource[];
  readonly hasDynamicSkills?: boolean;
  readonly hasDynamicSubagents?: boolean;
  readonly readSkills?: () => AuthoredSkillsSnapshot;
  readonly resolveHostCwd?: () => Promise<string | undefined>;
  readonly sandboxProvider?: string;
  readonly skipTaskTools?: boolean;
  readonly trackDynamicTools?: boolean;
  readonly workspaceSpec?: RuntimeTurnAgent["workspaceSpec"];
}

export function createRuntimeDirectoryHarness(
  options?: Pick<
    DefaultRuntimeHarnessOptions,
    "extraSearchSources" | "readSkills" | "trackDynamicTools"
  >,
): Harness {
  return buildDirectoryHarness({
    prune: false,
    sources: [
      createSkillsSearchSource(
        options?.readSkills !== undefined ? { readSkills: options.readSkills } : undefined,
      ),
      ...(options?.extraSearchSources ?? []),
    ],
    ...(options?.trackDynamicTools !== undefined && {
      trackDynamicTools: options.trackDynamicTools,
    }),
  });
}

export function createRuntimeDirectoryPruneHarness(
  options?: Pick<
    DefaultRuntimeHarnessOptions,
    "extraSearchSources" | "readSkills" | "trackDynamicTools"
  >,
): Harness {
  return createDirectoryPruneHarness({
    sources: [
      createSkillsSearchSource(
        options?.readSkills !== undefined ? { readSkills: options.readSkills } : undefined,
      ),
      ...(options?.extraSearchSources ?? []),
    ],
    ...(options?.trackDynamicTools !== undefined && {
      trackDynamicTools: options.trackDynamicTools,
    }),
  });
}

export function createRuntimeCapabilityHarness(
  options?: Pick<
    DefaultRuntimeHarnessOptions,
    | "extraCapabilityHarnesses"
    | "hasDynamicSkills"
    | "hasDynamicSubagents"
    | "readSkills"
    | "resolveHostCwd"
    | "sandboxProvider"
    | "skipTaskTools"
    | "workspaceSpec"
  >,
): Harness {
  return defineHarness([
    createSkillsHarness(
      options?.readSkills !== undefined || options?.hasDynamicSkills !== undefined
        ? {
            ...(options.hasDynamicSkills !== undefined && {
              hasDynamicSkills: options.hasDynamicSkills,
            }),
            ...(options.readSkills !== undefined && { readSkills: options.readSkills }),
          }
        : undefined,
    ),
    ...(options?.extraCapabilityHarnesses ?? []),
    createBackgroundTasksHarness({
      ...(options?.hasDynamicSubagents !== undefined && {
        hasDynamicSubagents: options.hasDynamicSubagents,
      }),
      ...(options?.skipTaskTools !== undefined && {
        skipTaskTools: options.skipTaskTools,
      }),
    }),
    sandboxAttachmentsHarness,
    createWorkspaceHarness({
      ...(options?.resolveHostCwd !== undefined && {
        resolveHostCwd: options.resolveHostCwd,
      }),
      ...(options?.sandboxProvider !== undefined && {
        sandboxProvider: options.sandboxProvider,
      }),
      ...(options?.workspaceSpec !== undefined && {
        workspaceSpec: options.workspaceSpec,
      }),
    }),
  ]);
}
