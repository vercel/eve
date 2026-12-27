import type { Announcement } from "#harness/announcements.js";
import { CALL_TOOL_NAME, SEARCH_TOOL_NAME, SKILL_TOOL_NAME } from "#protocol/catalog-tools.js";

import { compareCodeUnits } from "./rank.js";

const ANNOUNCEMENT_KEY = "catalog";
const MAX_LISTED_NAMESPACES = 20;
const MAX_LISTED_CONNECTIONS = 20;

type Kind = "tools" | "agents" | "skills";

export interface ListedConnection {
  readonly description: string;
  readonly name: string;
}

export interface CatalogListingInput {
  readonly callToolName?: string;
  readonly connections: readonly ListedConnection[];
  readonly deferredAgents: readonly string[];
  readonly deferredSkills: readonly string[];
  readonly deferredTools: readonly string[];
  readonly reachableNames: ReadonlySet<string>;
  readonly searchToolName?: string;
  readonly skills?: boolean;
}

interface Capped<T> {
  readonly items: readonly T[];
  readonly more: boolean;
}

interface CatalogListing {
  readonly connections: Capped<ListedConnection>;
  readonly hasUnnamespacedEntries?: true;
  readonly kinds: readonly Kind[];
  readonly namespaces: Capped<string>;
}

export function catalogAnnouncementsFromInput(
  input: CatalogListingInput,
): Readonly<Record<string, Announcement>> {
  const current = listCatalogInput(input);
  const names = {
    callToolName: input.callToolName ?? CALL_TOOL_NAME,
    searchToolName: input.searchToolName ?? SEARCH_TOOL_NAME,
  };
  return {
    [ANNOUNCEMENT_KEY]: {
      initial: EMPTY_LISTING,
      value: JSON.stringify(current),
      render: (previous) =>
        renderCatalogAnnouncement(parseListing(previous), current, input.reachableNames, names),
    },
  };
}

function listCatalogInput(input: CatalogListingInput): CatalogListing {
  const kinds: Kind[] = [];
  if (input.deferredTools.length > 0) kinds.push("tools");
  if (input.deferredAgents.length > 0) kinds.push("agents");
  if (input.deferredSkills.length > 0 || input.skills === true) kinds.push("skills");
  const allDeferred = [...input.deferredTools, ...input.deferredAgents, ...input.deferredSkills];
  const connectionNames = new Set(input.connections.map(({ name }) => name));
  const counts = new Map<string, number>();
  for (const name of allDeferred) {
    const namespace = namespaceOf(name);
    if (namespace !== "" && !connectionNames.has(namespace)) {
      counts.set(namespace, (counts.get(namespace) ?? 0) + 1);
    }
  }
  const namespaces = capped(
    [...counts]
      .sort(([a, aCount], [b, bCount]) => bCount - aCount || compareCodeUnits(a, b))
      .map(([namespace]) => namespace),
    MAX_LISTED_NAMESPACES,
  );
  const connections = [...input.connections].sort((a, b) => compareCodeUnits(a.name, b.name));
  return {
    connections: capped(connections, MAX_LISTED_CONNECTIONS),
    hasUnnamespacedEntries: allDeferred.some((name) => namespaceOf(name) === "") ? true : undefined,
    kinds,
    namespaces: { ...namespaces, items: [...namespaces.items].sort(compareCodeUnits) },
  };
}

const EMPTY_LISTING = JSON.stringify(
  listCatalogInput({
    connections: [],
    deferredAgents: [],
    deferredSkills: [],
    deferredTools: [],
    reachableNames: new Set(),
  }),
);

export function namespaceOf(name: string): string {
  return name.slice(0, Math.max(0, name.indexOf("__")));
}

function capped<T>(items: readonly T[], max: number): Capped<T> {
  return { items: items.slice(0, max), more: items.length > max };
}

function renderCatalogAnnouncement(
  previous: CatalogListing | undefined,
  current: CatalogListing,
  reachable: ReadonlySet<string>,
  names: { readonly callToolName: string; readonly searchToolName: string },
): string {
  if (isEmpty(current)) {
    return `The catalog changed. It is empty now: ${names.searchToolName} finds nothing.`;
  }
  if (previous === undefined || isEmpty(previous)) return renderListing(current, names);
  const gone = [
    ...previous.namespaces.items,
    ...previous.connections.items.map(({ name }) => name),
  ].filter((name) => !reachable.has(name));
  return [
    "The catalog changed.",
    renderListing(current, names),
    ...(gone.length > 0 ? [`No longer available: ${gone.join(", ")}`] : []),
  ].join("\n");
}

function renderListing(
  { connections, hasUnnamespacedEntries, kinds, namespaces }: CatalogListing,
  names: { readonly callToolName: string; readonly searchToolName: string },
): string {
  const subject =
    kinds.length === 0 ? "Your connections have more tools" : `You have more ${joinWords(kinds)}`;
  const call = !kinds.includes("skills")
    ? `Call them with ${names.callToolName}({ name, input }).`
    : kinds.length === 1 && connections.items.length === 0
      ? `Load them with ${SKILL_TOOL_NAME}({ name }).`
      : `Call tools with ${names.callToolName}({ name, input }) and load skills with ${SKILL_TOOL_NAME}({ name }).`;
  const search = ` Before saying you have no tool for a task, look for one with ${names.searchToolName}, which searches your own catalog, not the web.`;
  const lines = [`${subject} than are loaded here.${search} ${call}`];
  if (namespaces.items.length > 0) {
    const listed = [...namespaces.items, ...(namespaces.more ? ["and more"] : [])];
    lines.push(
      `Namespaces, whose entries are named <namespace>__<name>; search one with "<namespace>__": ${listed.join(", ")}`,
    );
  }
  if (hasUnnamespacedEntries) {
    lines.push(
      "Some entries have no namespace; search with words describing the capability you need.",
    );
  }
  if (connections.items.length > 0) {
    lines.push(
      'Connections, whose tools are named <connection>__<tool>; search one connection\'s tools with "<connection>__":',
      ...connections.items.map(formatConnection),
      ...(connections.more ? ["- and more"] : []),
    );
  }
  return lines.join("\n");
}

function joinWords(words: readonly string[]): string {
  return words.length <= 2
    ? words.join(" and ")
    : `${words.slice(0, -1).join(", ")}, and ${words.at(-1)}`;
}

function formatConnection(entry: ListedConnection): string {
  return entry.description.length === 0
    ? `- ${entry.name}`
    : `- ${entry.name}: ${entry.description}`;
}

function isEmpty(listing: CatalogListing): boolean {
  return listing.kinds.length === 0 && listing.connections.items.length === 0;
}

function parseListing(value: string | undefined): CatalogListing | undefined {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(value) as CatalogListing;
  } catch {
    return undefined;
  }
}
