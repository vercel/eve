import type { Approval } from "#approval/definition.js";
import {
  buildDirectoryHarness,
  type DirectoryHarnessOptions,
  type DirectorySearchResult,
  type SearchableSource,
} from "#execution/catalog/directory-harness.js";
import { buildStepCatalog } from "#execution/catalog/step-catalog.js";
import type { HarnessLayer, ToolTable } from "#definitions/harness/stack.js";
import type { CatalogChannel } from "#shared/step-catalog.js";

export {
  buildDirectoryHarness,
  type DirectoryHarnessOptions,
  type DirectorySearchResult,
  type SearchableSource,
};

export interface CatalogFloorOptions {
  readonly agentApproval?: Approval;
  readonly channels?: readonly CatalogChannel[];
  readonly defer?: boolean;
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
      const step = run.where.step;
      if (step === undefined) return table;
      const buildCatalog = (finalTable: ToolTable) =>
        buildStepCatalog({
          ctx: run.container,
          ...(options?.defer === false && { defer: false }),
          endsTurn: step.endsTurn,
          session: step.session,
          table: finalTable,
        });
      return { ...table, buildCatalog, catalog: undefined };
    },
  };
}

export const catalogFloorLayer: HarnessLayer = /*#__PURE__*/ catalogFloorLayerFor();
