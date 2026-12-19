import type { Approval } from "#approval/definition.js";
import { ConnectionRegistryKey } from "#context/keys.js";
import {
  buildDirectoryHarness,
  type DirectoryHarnessOptions,
  type DirectorySearchResult,
  type SearchableSource,
} from "#execution/catalog/directory-harness.js";
import { buildStepCatalog } from "#execution/catalog/step-catalog.js";
import {
  createSkillsHarness,
  createSkillsSearchSource,
  skillsHarness,
  skillsSearchSource,
  type SkillsHarnessOptions,
  type SkillsSearchSourceOptions,
} from "#execution/skills/harness.js";
import {
  createSubscriptionsHarness,
  createSubscriptionsSearchSource,
  subscriptionsHarness,
  subscriptionsSearchSource,
  type SubscriptionsHarnessOptions,
  type SubscriptionsSearchSourceOptions,
} from "#execution/subscriptions/harness.js";
import { writeSubscriptionAccess } from "#execution/subscriptions/runtime-access.js";
import {
  resolveLayerTools,
  stackOf,
  type HarnessLayer,
  type ToolTable,
} from "#definitions/harness/stack.js";
import { compiledBundleOf, type CompiledBundle } from "#runtime/sessions/session-agent-key.js";
import type { ResolvedChannelDefinition } from "#runtime/types.js";
import { defineHarness, type Harness } from "#shared/harness-definition.js";
import type { CatalogChannel } from "#shared/step-catalog.js";
import { writeWorkspaceRuntime } from "./instructions.js";
import { owningSandboxProviderOf } from "./skills.js";

export {
  buildDirectoryHarness,
  createSkillsHarness,
  createSkillsSearchSource,
  createSubscriptionsHarness,
  createSubscriptionsSearchSource,
  skillsHarness,
  skillsSearchSource,
  subscriptionsHarness,
  subscriptionsSearchSource,
  type DirectoryHarnessOptions,
  type DirectorySearchResult,
  type SearchableSource,
  type SkillsHarnessOptions,
  type SkillsSearchSourceOptions,
  type SubscriptionsHarnessOptions,
  type SubscriptionsSearchSourceOptions,
};

export interface CatalogFloorOptions {
  readonly agentApproval?: Approval;
  readonly channels?: readonly CatalogChannel[];
  readonly defer?: boolean;
  readonly sandboxProvider?: string;
  readonly workspaceSpec?: CompiledBundle["turnAgent"]["workspaceSpec"];
}

function withCatalogMeta(
  table: ToolTable,
  options?: Pick<CatalogFloorOptions, "agentApproval" | "channels">,
): ToolTable {
  const addApproval = options?.agentApproval !== undefined && table.agentApproval === undefined;
  const addChannels = options?.channels !== undefined && table.channels === undefined;
  if (!addApproval && !addChannels) return table;
  return {
    ...table,
    ...(addApproval && { agentApproval: options.agentApproval }),
    ...(addChannels && { channels: options.channels }),
  };
}

export function catalogFloorLayerFor(options?: CatalogFloorOptions): HarnessLayer {
  return {
    id: "eve.tools.runtime",
    label: "eve's tool runtime",
    resolveTools: async (run, below) => {
      const table = withCatalogMeta(await below(), options);
      const sandboxProvider = options?.sandboxProvider ?? owningSandboxProviderOf(run.container);
      const workspaceSpec =
        options?.workspaceSpec ?? compiledBundleOf(run.container)?.turnAgent?.workspaceSpec;
      if (sandboxProvider !== undefined || workspaceSpec !== undefined) {
        writeWorkspaceRuntime(run.container, {
          ...(sandboxProvider !== undefined && { sandboxProvider }),
          ...(workspaceSpec !== undefined && { workspaceSpec }),
        });
      }
      const step = run.where.step;
      if (step === undefined) return table;
      const registry = run.container.get(ConnectionRegistryKey);
      const subagent = step.session.rootSessionId !== undefined;
      const channels = (table.channels as readonly ResolvedChannelDefinition[] | undefined) ?? [];
      writeSubscriptionAccess(run.container, {
        ...(table.agentApproval !== undefined && { agentApproval: table.agentApproval }),
        channels,
        connections: table.connections,
        ...(registry !== undefined && { registry }),
        subagent,
      });
      const buildCatalog = (finalTable: ToolTable) => {
        const finalChannels =
          (finalTable.channels as readonly ResolvedChannelDefinition[] | undefined) ?? [];
        writeSubscriptionAccess(run.container, {
          ...(finalTable.agentApproval !== undefined && {
            agentApproval: finalTable.agentApproval,
          }),
          channels: finalChannels,
          connections: finalTable.connections,
          ...(registry !== undefined && { registry }),
          subagent,
        });
        return buildStepCatalog({
          ctx: run.container,
          ...(options?.defer === false && { defer: false }),
          endsTurn: step.endsTurn,
          session: step.session,
          table: finalTable,
        });
      };
      return { ...table, buildCatalog, catalog: undefined };
    },
  };
}

export const catalogFloorLayer: HarnessLayer = /*#__PURE__*/ catalogFloorLayerFor();

export function standaloneCatalogLayerFor(
  options?: Pick<CatalogFloorOptions, "agentApproval" | "channels">,
): HarnessLayer {
  return catalogFloorLayerFor({ ...options, defer: false });
}

export const standaloneCatalogLayer: HarnessLayer = /*#__PURE__*/ standaloneCatalogLayerFor();

export function toolCatalogHarness(
  options?: Pick<DirectoryHarnessOptions, "sources" | "trackDynamicTools">,
): Harness {
  return buildDirectoryHarness(options);
}

export function defaultRuntimeDiscoveryHarness(
  options?: Pick<DirectoryHarnessOptions, "trackDynamicTools">,
): Harness {
  return defineHarness({
    use: [
      buildDirectoryHarness({
        sources: [skillsSearchSource, subscriptionsSearchSource],
        ...(options?.trackDynamicTools !== undefined && {
          trackDynamicTools: options.trackDynamicTools,
        }),
      }),
      skillsHarness,
      subscriptionsHarness,
    ],
  });
}

export function defaultDirectoryLayers(
  options?: Pick<DirectoryHarnessOptions, "trackDynamicTools">,
): readonly HarnessLayer[] {
  return stackOf([
    {
      harness: buildDirectoryHarness({
        sources: [skillsSearchSource, subscriptionsSearchSource],
        ...(options?.trackDynamicTools !== undefined && {
          trackDynamicTools: options.trackDynamicTools,
        }),
      }),
      label: "eve.directory",
    },
  ]).layers;
}

export function defaultCapabilityLayers(): readonly HarnessLayer[] {
  return stackOf([
    {
      harness: defineHarness({ use: [skillsHarness, subscriptionsHarness] }),
      label: "eve.capabilities",
    },
  ]).layers;
}

export function defaultRuntimeDiscoveryLayers(
  options?: Pick<DirectoryHarnessOptions, "trackDynamicTools">,
): readonly HarnessLayer[] {
  return [...defaultDirectoryLayers(options), ...defaultCapabilityLayers()];
}

const baseDirectoryLayer = /*#__PURE__*/ stackOf([
  {
    harness: buildDirectoryHarness({
      sources: [skillsSearchSource, subscriptionsSearchSource],
    }),
    label: "eve.discovery",
  },
]).layers[0]!;

export const catalogLayer: HarnessLayer = {
  ...baseDirectoryLayer,
  resolveTools: async (run, below) => {
    const resolved = await resolveLayerTools(baseDirectoryLayer, run, below);
    return catalogFloorLayer.resolveTools!(run, async () => resolved);
  },
};
