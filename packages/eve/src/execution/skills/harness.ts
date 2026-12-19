import { defineState, type StateHandle } from "#definitions/authoring/state.js";
import {
  LISTED_SKILL_DESCRIPTION,
  SEARCHABLE_SKILL_DESCRIPTION,
} from "#execution/catalog/catalog-tools.js";
import type {
  DirectorySearchResult,
  SearchableSource,
} from "#execution/catalog/directory-harness.js";
import { rankCandidates } from "#execution/catalog/rank.js";
import {
  SEARCH_CANDIDATES,
  skillCandidate,
  type SearchCandidateCollector,
} from "#execution/catalog/search.js";
import { unknownSkillMessage } from "#execution/catalog/skills.js";
import { toAiSdkMessages } from "#execution/model-port/message-codec.js";
import {
  changedSkillAnnouncements,
  dynamicSkillAnnouncements,
  formatAvailableSkillsSection,
} from "#execution/skills/instructions.js";
import {
  readAuthoredSkills,
  recordSkillLoadProvenance,
  type AuthoredSkillsSnapshot,
} from "#execution/skills/runtime-access.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import { CALL_TOOL_NAME, SEARCH_TOOL_NAME, SKILL_TOOL_NAME } from "#protocol/catalog-tools.js";
import { skillTarget } from "#shared/action-request-name.js";
import { TOOL_BRAND } from "#shared/dynamic-sentinel.js";
import { defineHarness, EMPTY_TOOL_DIRECTORY, type Harness } from "#shared/harness-definition.js";
import { CATALOG_BOUND_TOOL, type CatalogSkill } from "#shared/step-catalog.js";
import { defineTool, type DynamicToolEntry, type ToolContext } from "#tools/definition.js";
import { defineJsonSchema } from "#tools/schema.js";

const FRAMEWORK_TOOL = /*#__PURE__*/ Symbol.for("eve.framework-tool");
const DEFAULT_STICKY_STATE_KEY = "eve/skills-offered";

export interface SkillsHarnessOptions {
  readonly formatChanged?: typeof changedSkillAnnouncements;
  readonly formatSection?: typeof formatAvailableSkillsSection;
  readonly skillRoot?: string;
  readonly skills?: ReadonlyMap<string, CatalogSkill> | readonly CatalogSkill[];
  readonly stickyStateKey?: string;
}

export interface SkillsSearchSourceOptions {
  readonly skills?: ReadonlyMap<string, CatalogSkill> | readonly CatalogSkill[];
}

interface OfferedSkillsState {
  readonly offered: boolean;
  readonly searchable: boolean;
}

const EMPTY_OFFERED: OfferedSkillsState = { offered: false, searchable: false };
const offeredStates = new Map<string, StateHandle<OfferedSkillsState>>();

function offeredStateFor(key: string): StateHandle<OfferedSkillsState> {
  let handle = offeredStates.get(key);
  if (handle === undefined) {
    handle = defineState<OfferedSkillsState>(key, () => ({ ...EMPTY_OFFERED }));
    offeredStates.set(key, handle);
  }
  return handle;
}

function readOfferedState(handle: StateHandle<OfferedSkillsState>): OfferedSkillsState {
  try {
    return handle.get();
  } catch {
    return EMPTY_OFFERED;
  }
}

function normalizeSkillMap(
  skills: ReadonlyMap<string, CatalogSkill> | readonly CatalogSkill[] | undefined,
): ReadonlyMap<string, CatalogSkill> | undefined {
  if (skills === undefined) return undefined;
  if (skills instanceof Map) return skills;
  return new Map((skills as readonly CatalogSkill[]).map((skill) => [skill.name, skill]));
}

function resolveSnapshot(
  overrideEntries: ReadonlyMap<string, CatalogSkill> | undefined,
  overrideSkillRoot: string | undefined,
): AuthoredSkillsSnapshot {
  if (overrideEntries !== undefined) {
    return {
      entries: overrideEntries,
      ...(overrideSkillRoot !== undefined && { skillRoot: overrideSkillRoot }),
    };
  }
  const authored = readAuthoredSkills();
  return overrideSkillRoot === undefined ? authored : { ...authored, skillRoot: overrideSkillRoot };
}

const SKILL_LOAD_LABEL = {
  start: (input: unknown) => `Load skill${skillName(input)}`,
  complete: (input: unknown) => `Loaded skill${skillName(input)}`,
};

function skillName(input: unknown): string {
  const skill = skillTarget(input);
  return skill === undefined ? "" : ` ${skill}`;
}

const SKILL_INPUT_SCHEMA = defineJsonSchema<{ readonly name: string }>({
  type: "object",
  properties: {
    name: {
      type: "string",
      description: "The skill's name, from your listed skills.",
    },
  },
  required: ["name"],
  additionalProperties: false,
});

function createSkillTool(resolveSkills: () => AuthoredSkillsSnapshot): DynamicToolEntry {
  const tool = defineTool({
    description: LISTED_SKILL_DESCRIPTION,
    execute: ({ name }: { readonly name: string }, ctx: ToolContext) => {
      const { entries } = resolveSkills();
      const skill = entries.get(name);
      if (skill === undefined) {
        const directory = ctx.toolDirectory ?? EMPTY_TOOL_DIRECTORY;
        const connections = directory.namespaces
          .filter((ns) => ns.kind === "connection")
          .map((ns) => ns.name);
        const directTool = directory.entries.find(
          (entry) => entry.name === name && entry.visibility === "direct",
        );
        if (directTool !== undefined) {
          throw new Error(`"${name}" is a tool in your tool list, not a skill; call it directly.`);
        }
        const hiddenTool = directory.entries.find(
          (entry) => entry.name === name && entry.visibility === "hidden",
        );
        if (hiddenTool !== undefined && !connections.includes(name)) {
          throw new Error(
            `"${name}" is a tool, not a skill; call it with ${CALL_TOOL_NAME}({ name: "${name}" }).`,
          );
        }
        const searchable =
          [...entries.values()].some((entry) => entry.deferred) && directory.has(SEARCH_TOOL_NAME);
        throw new Error(unknownSkillMessage(name, entries, connections, searchable));
      }
      if (skill.source === undefined && skill.provenance !== undefined) {
        recordSkillLoadProvenance(ctx.callId, skill.provenance);
      }
      return skill.markdown;
    },
    inputSchema: SKILL_INPUT_SCHEMA,
    label: SKILL_LOAD_LABEL,
  });
  return Object.assign(tool, {
    agentApprovalIncluded: true,
    [CATALOG_BOUND_TOOL]: true,
    [FRAMEWORK_TOOL]: true,
    [TOOL_BRAND]: true,
  });
}

export function createSkillsHarness(options: SkillsHarnessOptions = {}): Harness {
  const formatSection = options.formatSection ?? formatAvailableSkillsSection;
  const formatChanged = options.formatChanged ?? changedSkillAnnouncements;
  const overrideEntries = normalizeSkillMap(options.skills);
  const offeredState = offeredStateFor(options.stickyStateKey ?? DEFAULT_STICKY_STATE_KEY);
  const resolveSkills = () => resolveSnapshot(overrideEntries, options.skillRoot);
  const skillTool = createSkillTool(resolveSkills);

  return defineHarness({
    async call(ctx, below) {
      if (ctx.purpose !== "turn" || !Object.hasOwn(ctx.request.tools, SKILL_TOOL_NAME)) {
        return await below();
      }
      const prev = readOfferedState(offeredState);
      const searchable =
        ctx.request.tools[SKILL_TOOL_NAME]?.description === SEARCHABLE_SKILL_DESCRIPTION;
      if (prev.offered && (prev.searchable || !searchable)) {
        return await below();
      }
      let succeeded = false;
      try {
        const result = await below();
        succeeded = true;
        return result;
      } finally {
        if (succeeded || ctx.hasEmittedOutput) {
          try {
            offeredState.update((cur) => ({
              offered: true,
              searchable: cur.searchable || searchable,
            }));
          } catch {
            void 0;
          }
        }
      }
    },
    async instructions(_ctx, below) {
      const blocks = await below();
      const { entries, skillRoot } = resolveSkills();
      const staticSkills = [...entries.values()]
        .filter((skill) => !skill.deferred && skill.source === undefined)
        .map(({ description, name }) => ({ description, name }));
      const listed = formatSection(staticSkills, {
        ...(skillRoot !== undefined && { skillRoot }),
      });
      return listed === null ? blocks : [...blocks, { cacheControl: true, text: listed }];
    },
    provideTools: { [SKILL_TOOL_NAME]: skillTool },
    async request(ctx, below) {
      if (ctx.purpose === "turn" && ctx.toolDirectory.has(SKILL_TOOL_NAME)) {
        const { entries, record, skillRoot } = resolveSkills();
        const dynamic = [...entries.values()].filter((skill) => skill.source !== undefined);
        for (const [key, entry] of Object.entries(
          dynamicSkillAnnouncements(dynamic, {
            ...(skillRoot !== undefined && { skillRoot }),
          }),
        )) {
          const { metadata, ...rest } = entry;
          ctx.announce({
            ...rest,
            key,
            ...(metadata !== undefined && {
              metadata: metadata as Readonly<Record<string, never>>,
            }),
          });
        }
        if (entries.size > 0) {
          const history =
            record ?? (toAiSdkMessages(ctx.history) as readonly HarnessModelMessage[]);
          for (const [key, entry] of Object.entries(formatChanged(entries, history))) {
            const { metadata, ...rest } = entry;
            ctx.announce({
              ...rest,
              key,
              ...(metadata !== undefined && {
                metadata: metadata as Readonly<Record<string, never>>,
              }),
            });
          }
        }
      }
      return await below();
    },
    async tools(_ctx, below) {
      const lower = { ...(await below()) };
      const { entries } = resolveSkills();
      const prev = readOfferedState(offeredState);
      const hasSkills = entries.size > 0;
      if (!hasSkills && !prev.offered) {
        delete lower[SKILL_TOOL_NAME];
        return lower;
      }
      const searchable = [...entries.values()].some((skill) => skill.deferred) || prev.searchable;
      if (lower[SKILL_TOOL_NAME] !== undefined) {
        lower[SKILL_TOOL_NAME] = {
          ...lower[SKILL_TOOL_NAME],
          description: searchable ? SEARCHABLE_SKILL_DESCRIPTION : LISTED_SKILL_DESCRIPTION,
        };
      }
      return lower;
    },
  });
}

export const skillsHarness: Harness = /*#__PURE__*/ createSkillsHarness();

export function createSkillsSearchSource(
  options: SkillsSearchSourceOptions = {},
): SearchableSource {
  const overrideEntries = normalizeSkillMap(options.skills);
  const deferredSkills = (): readonly CatalogSkill[] => {
    const entries = overrideEntries ?? readAuthoredSkills().entries;
    return [...entries.values()].filter((skill) => skill.deferred);
  };
  const collectCandidates: SearchCandidateCollector = ({ inScope }) => ({
    candidates: deferredSkills()
      .filter((skill) => inScope(skill.name))
      .map(skillCandidate),
  });
  const source: SearchableSource = {
    hasEntries: () => deferredSkills().length > 0,
    kind: "skill",
    listedNames: () => deferredSkills().map((skill) => skill.name),
    ownerTool: SKILL_TOOL_NAME,
    search: (query, { limit }) => {
      const candidates = deferredSkills().map(skillCandidate);
      const matches = rankCandidates(query, candidates);
      const sliced = limit === undefined ? matches : matches.slice(0, limit);
      return sliced.map((candidate): DirectorySearchResult => {
        const result = candidate.result();
        const path = "path" in result ? result.path : undefined;
        return {
          description: candidate.description,
          ...(path !== undefined && { details: { path } }),
          kind: "skill",
          name: candidate.fullName,
        };
      });
    },
  };
  Object.defineProperty(source, SEARCH_CANDIDATES, { value: collectCandidates });
  return source;
}

export const skillsSearchSource: SearchableSource = /*#__PURE__*/ createSkillsSearchSource();
