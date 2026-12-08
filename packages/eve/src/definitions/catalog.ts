import type { OfferedCatalogTools } from "#context/keys.js";
import { catalogReach, catalogTools } from "#execution/catalog/catalog-tools.js";
import { dynamicToolAnnouncements } from "#execution/catalog/dynamic-tools.js";
import { catalogAnnouncements } from "#execution/catalog/listing.js";
import { type Callable, callableOf } from "#execution/catalog/step-catalog.js";
import {
  changedSkillAnnouncements,
  dynamicSkillAnnouncements,
} from "#execution/skills/instructions.js";
import { type Definition, type DefinitionContext, once, type ToolTable } from "./definition.js";
import { modelSkillRootOf } from "./skills.js";

export function catalogDefinition(options?: { readonly trackDynamicTools?: boolean }): Definition {
  const trackDynamicTools = options?.trackDynamicTools !== false;
  return {
    contribute: (ctx) => {
      const { step } = ctx;
      if (step === undefined) return {};
      return {
        arrange: (draft) => {
          const reached = once(async () => {
            const table = await draft.tools();
            const callable = callableOf({
              ctx: ctx.container,
              endsTurn: step.endsTurn,
              session: step.session,
              table,
            });
            return { callable, offered: await offered(ctx, callable), table };
          });
          const dynamicTools = once(async () => {
            if (!trackDynamicTools) return {};
            const { callable, table } = await reached();
            return dynamicToolAnnouncements(
              dynamicDeferredNames(callable, table),
              ctx.call?.historyState.announcements,
            );
          });
          return {
            announcements: async () => {
              const existing = await draft.announcements();
              if (!trackDynamicTools) return existing;
              const { offered } = await reached();
              if (offered.tools || offered.searchableSkills || offered.subscriptions) {
                return existing;
              }
              return { ...existing, ...(await dynamicTools()) };
            },
            tools: async () => {
              const { callable, offered, table } = await reached();
              const added = [
                ...catalogTools(callable, offered, {
                  catalog: {
                    ...catalogAnnouncements(callable),
                    ...(await dynamicTools()),
                  },
                  skills: {
                    ...dynamicSkillAnnouncements(
                      [...callable.skills.values()].filter(({ source }) => source !== undefined),
                      { skillRoot: modelSkillRootOf(ctx.container) },
                    ),
                    ...(ctx.call?.skillCatalog === undefined
                      ? {}
                      : changedSkillAnnouncements(ctx.call.skillCatalog, ctx.call.record)),
                  },
                }),
              ].filter(([name]) => !table.entries.has(name));
              return { ...table, entries: new Map([...table.entries, ...added]) };
            },
          };
        },
      };
    },
    id: "eve.catalog",
    label: "eve's catalog tools",
  };
}

function dynamicDeferredNames(callable: Callable, table: ToolTable): readonly string[] {
  return [...callable.deferred.keys()].filter((name) => {
    const source = table.entries.get(name)?.source;
    return source !== undefined && (source.startsWith("tool:") || source.startsWith("subagent:"));
  });
}

async function offered(ctx: DefinitionContext, callable: Callable): Promise<OfferedCatalogTools> {
  const reach = catalogReach(callable);
  const kept = await ctx.keep((_evaluation, previous) => {
    const offered = union(reach, previous as OfferedCatalogTools | null | undefined);
    return Object.values(offered).includes(true) ? { value: { ...offered } } : null;
  });
  return union(reach, kept?.value as OfferedCatalogTools | null | undefined);
}

function union(
  reach: OfferedCatalogTools,
  before: OfferedCatalogTools | null | undefined,
): OfferedCatalogTools {
  return {
    connections: reach.connections || before?.connections === true,
    searchableSkills: reach.searchableSkills || before?.searchableSkills === true,
    skills: reach.skills || before?.skills === true,
    subscriptions: reach.subscriptions || before?.subscriptions === true,
    tools: reach.tools || before?.tools === true,
  };
}
