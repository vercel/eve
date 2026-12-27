import {
  LISTED_SKILL_DESCRIPTION,
  SEARCHABLE_SKILL_DESCRIPTION,
} from "#execution/catalog/catalog-tools.js";
import { activeAlsContext, readActiveContextKey } from "#context/container.js";
import { ConnectionRegistryKey } from "#context/keys.js";
import { isConnectionAuthorizationRequiredError } from "#connections/errors.js";
import {
  completeConnectionSignIn,
  listConnectionSkills,
} from "#execution/catalog/connection-auth.js";
import { connectionToolName } from "#shared/connection-ownership.js";
import type { HarnessTool, ToolDirectoryNamespace } from "#shared/harness-definition.js";
import type { SearchableSource } from "#execution/catalog/directory-harness.js";
import {
  candidatesToDirectoryResults,
  mayOwnNamespace,
  parseNamespace,
  searchConnection,
  type ConnectionCollector,
  skillCandidate,
  type SearchCandidateCollector,
} from "#execution/catalog/search.js";
import {
  commitAfterTurnCall,
  createStickyState,
  toHarnessAnnouncement,
} from "#execution/catalog/sticky-state.js";
import {
  connectionSkillInput,
  type SkillInput,
  unknownSkillMessage,
} from "#execution/catalog/skills.js";
import { FRAMEWORK_TOOL } from "#execution/core/tool-registration.js";
import { toAiSdkMessages } from "#execution/model-port/message-codec.js";
import {
  changedSkillAnnouncements,
  dynamicSkillAnnouncements,
  formatAvailableSkillsSection,
} from "#execution/skills/instructions.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import { CALL_TOOL_NAME, SEARCH_TOOL_NAME, SKILL_TOOL_NAME } from "#protocol/catalog-tools.js";
import { skillTarget } from "#shared/action-request-name.js";
import { TOOL_BRAND } from "#shared/dynamic-sentinel.js";
import { defineHarness, EMPTY_TOOL_DIRECTORY, type Harness } from "#shared/harness-definition.js";
import type { CatalogSkill, SkillLoadProvenance } from "#shared/step-catalog.js";
import { defineTool, type DynamicToolEntry, type ToolContext } from "#tools/definition.js";

const DEFAULT_STICKY_STATE_KEY = "eve/skills-offered";

export interface AuthoredSkillsSnapshot {
  readonly entries: ReadonlyMap<string, CatalogSkill>;
  readonly skillRoot?: string;
}

const EMPTY_SKILLS_SNAPSHOT: AuthoredSkillsSnapshot = Object.freeze({ entries: new Map() });

export interface SkillsHarnessOptions {
  readonly formatChanged?: typeof changedSkillAnnouncements;
  readonly formatSection?: typeof formatAvailableSkillsSection;
  readonly readSkills?: () => AuthoredSkillsSnapshot;
  readonly skillRoot?: string;
  readonly skills?: ReadonlyMap<string, CatalogSkill> | readonly CatalogSkill[];
  readonly stickyStateKey?: string;
}

export interface SkillsSearchSourceOptions {
  readonly readSkills?: () => AuthoredSkillsSnapshot;
  readonly skills?: ReadonlyMap<string, CatalogSkill> | readonly CatalogSkill[];
}

const normalizeSkillMap = (
  skills: ReadonlyMap<string, CatalogSkill> | readonly CatalogSkill[] | undefined,
): ReadonlyMap<string, CatalogSkill> | undefined =>
  skills === undefined || skills instanceof Map
    ? skills
    : new Map((skills as readonly CatalogSkill[]).map((skill) => [skill.name, skill]));

const hasDeferredSkill = (entries: ReadonlyMap<string, CatalogSkill>): boolean => {
  for (const skill of entries.values()) if (skill.deferred) return true;
  return false;
};

const skillLabel = (prefix: string) => (input: unknown) => {
  const skill = skillTarget(input);
  return skill === undefined ? prefix : `${prefix} ${skill}`;
};

function skillConnections(
  namespaces: readonly ToolDirectoryNamespace[],
  tools?: Readonly<Record<string, HarnessTool>>,
) {
  const registry = readActiveContextKey(ConnectionRegistryKey);
  return (
    registry
      ?.getConnections()
      .filter(
        (connection) =>
          connection.skills &&
          (tools?.[connection.connectionName]?.source ===
            `connection:${connection.connectionName}` ||
            namespaces.some(
              (ns) => ns.kind === "connection" && ns.name === connection.connectionName,
            )),
      ) ?? []
  );
}

function createSkillTool(resolveSkills: () => AuthoredSkillsSnapshot): DynamicToolEntry {
  return Object.assign(
    defineTool({
      description: LISTED_SKILL_DESCRIPTION,
      execute: async ({ name, path }: SkillInput, ctx: ToolContext) => {
        const { entries } = resolveSkills();
        const skill = entries.get(name);
        if (skill === undefined) {
          const directory = ctx.toolDirectory ?? EMPTY_TOOL_DIRECTORY;
          const registry = readActiveContextKey(ConnectionRegistryKey);
          const connection = skillConnections(directory.namespaces).find((item) =>
            name.startsWith(`${item.connectionName}__`),
          );
          if (registry && connection) {
            const { client, auth, scoped } = await completeConnectionSignIn(
              registry,
              connection,
              activeAlsContext(),
            );
            if (!client.readSkill) throw new Error("This connection does not support skills.");
            try {
              return await client.readSkill(
                name.slice(connection.connectionName.length + 2),
                path,
                ctx.abortSignal,
              );
            } catch (error) {
              if (isConnectionAuthorizationRequiredError(error))
                return await auth.handleError(error, scoped);
              throw error;
            }
          }
          const connections = directory.namespaces
            .filter((ns) => ns.kind === "connection")
            .map((ns) => ns.name);
          const toolEntry = directory.entries.find((entry) => entry.name === name);
          if (toolEntry?.visibility === "direct") {
            throw new Error(
              `"${name}" is a tool in your tool list, not a skill; call it directly.`,
            );
          }
          if (toolEntry?.visibility === "deferred" && !connections.includes(name)) {
            throw new Error(
              `"${name}" is a tool, not a skill; call it with ${CALL_TOOL_NAME}({ name: "${name}", input: {} }).`,
            );
          }
          throw new Error(
            unknownSkillMessage(
              name,
              entries,
              connections,
              (hasDeferredSkill(entries) || skillConnections(directory.namespaces).length > 0) &&
                directory.has(SEARCH_TOOL_NAME),
            ),
          );
        }
        if (path !== undefined) throw new Error("Only connection skills support path.");
        return skill.markdown;
      },
      inputSchema: connectionSkillInput,
      label: { start: skillLabel("Load skill"), complete: skillLabel("Loaded skill") },
    }),
    {
      [FRAMEWORK_TOOL]: true,
      [TOOL_BRAND]: true,
      skillLoad: (input: unknown): SkillLoadProvenance | undefined => {
        const name = skillTarget(input);
        if (name === undefined) return undefined;
        const skill = resolveSkills().entries.get(name);
        return skill?.source === undefined ? skill?.provenance : undefined;
      },
    },
  );
}

export function createSkillsHarness(options: SkillsHarnessOptions = {}): Harness {
  const formatSection = options.formatSection ?? formatAvailableSkillsSection;
  const formatChanged = options.formatChanged ?? changedSkillAnnouncements;
  const overrideEntries = normalizeSkillMap(options.skills);
  const offered = createStickyState(options.stickyStateKey ?? DEFAULT_STICKY_STATE_KEY, () => ({
    offered: false,
    searchable: false,
  }));
  const resolveSkills = (): AuthoredSkillsSnapshot => {
    if (overrideEntries !== undefined) {
      return {
        entries: overrideEntries,
        ...(options.skillRoot !== undefined && { skillRoot: options.skillRoot }),
      };
    }
    const authored = options.readSkills?.() ?? EMPTY_SKILLS_SNAPSHOT;
    return options.skillRoot === undefined
      ? authored
      : { ...authored, skillRoot: options.skillRoot };
  };

  return defineHarness({
    call: (ctx, below) =>
      commitAfterTurnCall(ctx, below, () => {
        if (!Object.hasOwn(ctx.request.tools, SKILL_TOOL_NAME)) return;
        const searchable =
          hasDeferredSkill(resolveSkills().entries) ||
          skillConnections([], ctx.request.tools).length > 0;
        const prev = offered.read();
        if (!prev.offered || (searchable && !prev.searchable)) {
          offered.update((cur) => ({ offered: true, searchable: cur.searchable || searchable }));
        }
      }),
    async instructions(_ctx, below) {
      const blocks = await below();
      const { entries, skillRoot } = resolveSkills();
      const listed = formatSection(
        [...entries.values()]
          .filter((s) => !s.deferred && s.source === undefined)
          .map(({ description, name }) => ({ description, name })),
        { ...(skillRoot !== undefined && { skillRoot }) },
      );
      return listed === null ? blocks : [...blocks, { cacheControl: true, text: listed }];
    },
    tools: { [SKILL_TOOL_NAME]: createSkillTool(resolveSkills) },
    async request(ctx, below) {
      if (ctx.purpose === "turn" && ctx.toolDirectory.has(SKILL_TOOL_NAME)) {
        const { entries, skillRoot } = resolveSkills();
        const dynamic = [...entries.values()].filter((s) => s.source !== undefined);
        const announcements = {
          ...dynamicSkillAnnouncements(dynamic, { ...(skillRoot !== undefined && { skillRoot }) }),
          ...(entries.size > 0 &&
            formatChanged(entries, toAiSdkMessages(ctx.history) as readonly HarnessModelMessage[])),
        };
        for (const [key, entry] of Object.entries(announcements)) {
          ctx.announce(toHarnessAnnouncement(key, entry));
        }
      }
      return await below();
    },
    async selectTools(ctx, below) {
      const lower = { ...(await below()) };
      const { entries } = resolveSkills();
      const prev = offered.read();
      const remote = skillConnections(ctx.namespaces, lower).length > 0;
      if (entries.size === 0 && !remote && !prev.offered) {
        delete lower[SKILL_TOOL_NAME];
        return lower;
      }
      if (lower[SKILL_TOOL_NAME] !== undefined) {
        const searchable = remote || hasDeferredSkill(entries) || prev.searchable;
        lower[SKILL_TOOL_NAME] = {
          ...lower[SKILL_TOOL_NAME],
          description: searchable ? SEARCHABLE_SKILL_DESCRIPTION : LISTED_SKILL_DESCRIPTION,
        };
      }
      return lower;
    },
  });
}

const connectionSkills: ConnectionCollector = async (connection, session) => {
  const listing = await listConnectionSkills(connection, session);
  if (!("skills" in listing)) return listing;
  return {
    candidates: listing.skills.map(({ name, description }) => {
      const fullName = connectionToolName(connection.connectionName, name);
      return {
        connection: { name: connection.connectionName, description: connection.description },
        name,
        description,
        fullName,
        kind: "skill",
        result: () => ({ skill: fullName, description }),
      };
    }),
  };
};

export function createSkillsSearchSource(
  options: SkillsSearchSourceOptions = {},
): SearchableSource & Required<Pick<SearchableSource, "search">> {
  const overrideEntries = normalizeSkillMap(options.skills);
  const deferredSkills = (): readonly CatalogSkill[] =>
    [
      ...(overrideEntries ?? (options.readSkills?.() ?? EMPTY_SKILLS_SNAPSHOT).entries).values(),
    ].filter((s) => s.deferred);
  const candidates: SearchCandidateCollector = ({ inScope }) => ({
    connectionCandidates: connectionSkills,
    candidates: deferredSkills()
      .filter((skill) => inScope(skill.name))
      .map(skillCandidate),
  });
  return {
    candidates,
    hasEntries: (ctx) =>
      deferredSkills().length > 0 ||
      skillConnections(ctx?.directory?.namespaces ?? [], ctx?.tools).length > 0,
    kind: "skill",
    listedNames: () => deferredSkills().map((skill) => skill.name),
    ownerTool: SKILL_TOOL_NAME,
    search: async (query, { directory, limit }) => {
      const found = deferredSkills().map(skillCandidate);
      const ctx = activeAlsContext();
      const registry = ctx?.get(ConnectionRegistryKey);
      if (registry) {
        const namespace = parseNamespace(query);
        const listings = await Promise.all(
          skillConnections(directory.namespaces)
            .filter((c) => namespace === undefined || mayOwnNamespace(c.connectionName, namespace))
            .map((c) => searchConnection(registry, c, [connectionSkills], ctx)),
        );
        for (const listing of listings)
          found.push(...listing.candidates.filter((c) => c.kind === "skill"));
      }
      return candidatesToDirectoryResults("skill", query, found, limit);
    },
  };
}
