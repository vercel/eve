import { isConnectionAuthorizationRequiredError } from "#connections/errors.js";
import type { ContextReader } from "#context/key.js";
import { ConnectionRegistryKey } from "#context/keys.js";
import { connectionToolName } from "#shared/connection-ownership.js";
import {
  CALL_TOOL_NAME,
  SEARCH_TOOL_NAME,
  SKILL_TOOL_NAME,
  SUBSCRIBE_TOOL,
} from "#protocol/catalog-tools.js";
import { eveNamespaceReservation } from "#protocol/runtime-tools.js";
import { readEventCatalog } from "#execution/subscriptions/event-definitions.js";
import type { ChannelEventDefinition } from "#shared/channel-subscriptions.js";
import type { ConnectionRegistry } from "#shared/connection-registry.js";
import type { ToolDirectory, ToolDirectoryEntry } from "#shared/harness-definition.js";
import type { ResolvedConnectionDefinition } from "#compiler/types.js";
import type { ConnectionToolMetadata } from "#shared/connection-types.js";
import { serializeInputSchema, toInputSchema } from "#tools/schema.js";
import { toErrorMessage } from "#shared/errors.js";
import { renderToolSignature } from "#tools/signature.js";

import {
  authorizationRequired,
  completeConnectionSignIn,
  listConnectionTools,
  listConnectionSkills,
  listingFailureMessage,
  ListingTimeoutError,
  withListingDeadline,
  type ConnectionSession,
} from "./connection-auth.js";
import { connectionSignInEntry } from "./connection-entry.js";
import { closestNames, isEmptyQuery, rankCandidates, type RankCandidate } from "./rank.js";
import { connectionToolSignature, entrySignature } from "./signatures.js";
import type { CatalogSkill } from "./skills.js";
import type { SubscriptionSources } from "./subscription-tools.js";

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;

export interface SearchReach {
  readonly callToolName?: string;
  readonly connections: boolean;
  readonly skills: boolean;
  readonly subscriptions: boolean;
  readonly tools: boolean;
}

export function searchDescription({
  callToolName = CALL_TOOL_NAME,
  connections,
  skills,
  subscriptions,
  tools,
}: SearchReach): string {
  return [
    "Search your own catalog for tools, agents, skills, and connected services that aren't in your tool list. Use it when nothing in your tool list fits the request; it doesn't search the web.",
    tools
      ? `A result with \`tool\` has the exact name, description, and TypeScript signature: call it with ${callToolName}({ name, input }).`
      : undefined,
    skills
      ? `A result with \`skill\` has the name and description: load it with ${SKILL_TOOL_NAME}({ name }).`
      : undefined,
    subscriptions
      ? `A result with \`event\` is an event you can subscribe to: it has the \`source\`, the exact event name, and the signature of the ${SUBSCRIBE_TOOL} call. Find them with the prefix "subscriptions__<source>__" or with words such as "github check suite".`
      : undefined,
    "`searched` counts the entries the query covered, and `remaining` counts the matches past `limit`: when `remaining` is 0, nothing else the query covered matched. `unavailable` reports partial or failed searches.",
    'When you already know a name or connection, from the catalog listing, an earlier result, or an error, search it directly: the exact name, or "<connection>__", which is faster and searches only that connection.',
    connections
      ? `A connection that needs sign-in appears as a tool named after the connection: calling it with ${callToolName}({ name, input: {} }) asks the user to sign in. \`searched\` counts its tools only after sign-in.`
      : undefined,
  ]
    .filter((sentence) => sentence !== undefined)
    .join(" ");
}

export const SEARCH_INPUT_SCHEMA = toInputSchema({
  type: "object",
  properties: {
    query: {
      type: "string",
      minLength: 1,
      description:
        "Words describing the capability, such as 'list open issues'; an exact name; or a namespace prefix such as 'linear__', which searches only that connection.",
    },
    limit: {
      type: "integer",
      minimum: 1,
      maximum: MAX_LIMIT,
      description: `Maximum results, best matches first. Defaults to ${DEFAULT_LIMIT}.`,
    },
  },
  required: ["query"],
  additionalProperties: false,
});

export interface SearchInput {
  readonly limit?: number;
  readonly query?: string;
}

export type SearchResult =
  | { readonly description: string; readonly signature: string; readonly tool: string }
  | { readonly description: string; readonly path?: string; readonly skill: string }
  | {
      readonly description: string;
      readonly event: string;
      readonly signature: string;
      readonly source: string;
    };

export interface UnavailableConnection {
  readonly connection: string;
  readonly error: string;
}

export interface SearchOutput {
  readonly results: readonly SearchResult[];
  readonly remaining: number;
  readonly searched: number;
  readonly unavailable?: readonly UnavailableConnection[];
}

export type SearchCandidate = RankCandidate & {
  readonly bypassScope?: boolean;
  readonly fullName: string;
  readonly kind?: string;
  readonly result: () => SearchResult;
};

export interface SearchCandidateBatch {
  readonly candidates: readonly SearchCandidate[];
  readonly closestEntries?: readonly { readonly description: string; readonly name: string }[];
  readonly closestLabel?: string;
  readonly emptyNamespace?: { readonly match: string; readonly message: string };
  readonly unavailable?: readonly UnavailableConnection[];
}

export interface SearchCandidateContext {
  readonly completeSignIn?: (
    registry: ConnectionRegistry,
    connection: ResolvedConnectionDefinition,
    ctx?: ContextReader,
  ) => Promise<ConnectionSession>;
  readonly ctx?: ContextReader;
  readonly directory: ToolDirectory;
  readonly inScope: (name: string) => boolean;
  readonly namespace: string | undefined;
  readonly query: string;
}

export type SearchCandidateCollector = (
  input: SearchCandidateContext,
) => Promise<SearchCandidateBatch> | SearchCandidateBatch;

export const SEARCH_LABEL = {
  start: (input: unknown) => `Search tools${labelQuery(input)}`,
  complete: (input: unknown, output: unknown) => {
    const { results, unavailable = [] } = output as SearchOutput;
    const searched = `Searched tools${labelQuery(input)}, found ${results.length === 0 ? "nothing" : String(results.length)}`;
    if (results.length > 0 || unavailable.length === 0) return searched;
    return `${searched}; ${String(unavailable.length)} ${unavailable.length === 1 ? "connection" : "connections"} unavailable`;
  },
};

function labelQuery(input: unknown): string {
  const query = (input as SearchInput).query?.trim();
  return query ? ` for “${query}”` : "";
}

export async function searchDirectoryCatalog(input: {
  readonly ctx?: ContextReader;
  readonly directory: ToolDirectory;
  readonly exclude?: ReadonlySet<string>;
  readonly extraCollectors?: readonly SearchCandidateCollector[];
  readonly input: SearchInput;
  readonly searchToolName?: string;
}): Promise<SearchOutput> {
  const { ctx, directory, exclude, extraCollectors } = input;
  const searchToolName = input.searchToolName ?? SEARCH_TOOL_NAME;
  const query = input.input.query ?? "";
  if (isEmptyQuery(query)) {
    throw new Error(
      `${searchToolName} needs at least one word in query, such as a capability ("list open issues") or a name or connection prefix ("linear__").`,
    );
  }
  const { namespace, remainder, word } = parseNamespaceQuery(query);
  if (isReservedEveNamespace(namespace)) {
    throw new Error(reservedEveNamespaceMessage(word, remainder, searchToolName));
  }
  const inScope = (name: string) =>
    !exclude?.has(name) && (namespace === undefined || inNamespace(name, namespace));

  const hidden = directory.entries.filter(
    (entry) => entry.visibility === "deferred" && inScope(entry.name),
  );
  const connectionNamespaces = directory.namespaces.filter((ns) => ns.kind === "connection");
  const allowedConnections = new Set(connectionNamespaces.map((ns) => ns.name));
  const registry = ctx?.get(ConnectionRegistryKey);
  const visibleConnections =
    registry === undefined
      ? []
      : registry
          .getConnections()
          .filter(({ connectionName }) => allowedConnections.has(connectionName));

  const signInSessions = new Map<string, Promise<ConnectionSession>>();
  const completeSignIn = (
    targetRegistry: ConnectionRegistry,
    connection: ResolvedConnectionDefinition,
    targetCtx?: ContextReader,
  ): Promise<ConnectionSession> => {
    const existing = signInSessions.get(connection.connectionName);
    if (existing !== undefined) return existing;
    const pending = completeConnectionSignIn(targetRegistry, connection, targetCtx);
    signInSessions.set(connection.connectionName, pending);
    return pending;
  };

  const describePromise = Promise.all(
    hidden.map(async (entry) => (await directory.describe(entry.name)) ?? entry),
  );
  const collectorsPromise =
    extraCollectors !== undefined && extraCollectors.length > 0
      ? Promise.all(
          extraCollectors.map(
            async (collect) =>
              await collect({ completeSignIn, ctx, directory, inScope, namespace, query }),
          ),
        )
      : Promise.resolve<SearchCandidateBatch[]>([]);
  const connectionsPromise =
    registry !== undefined
      ? Promise.all(
          visibleConnections
            .filter(
              ({ connectionName }) =>
                namespace === undefined || mayOwnNamespace(connectionName, namespace),
            )
            .map((connection) =>
              searchConnection(
                registry,
                connection,
                directory.has(SKILL_TOOL_NAME),
                ctx,
                completeSignIn,
              ),
            ),
        ).then((found) => ({ found, kind: "registry" as const }))
      : connectionNamespaces.length > 0
        ? (async () => ({
            kind: "listed" as const,
            listed: await directory.list({
              ...(namespace !== undefined && { namespace }),
              visibility: "deferred",
            }),
          }))()
        : Promise.resolve<{ readonly kind: "none" }>({ kind: "none" });

  const [described, batches, connectionSearch] = await Promise.all([
    describePromise,
    collectorsPromise,
    connectionsPromise,
  ]);

  const candidateKey = (c: SearchCandidate) => `${c.kind ?? "tool"}:${c.fullName}`;
  const candidates = described.map(directoryEntryCandidate);
  const known = new Set(candidates.map(candidateKey));
  const unavailable: UnavailableConnection[] = [];
  const reportUnavailable = (entry: UnavailableConnection) => {
    if (!unavailable.some(({ connection }) => connection === entry.connection)) {
      unavailable.push(entry);
    }
  };
  const addCandidate = (candidate: SearchCandidate) => {
    const key = candidateKey(candidate);
    if (known.has(key)) return;
    if (!candidate.bypassScope && !inScope(candidate.fullName)) return;
    known.add(key);
    candidates.push(candidate);
  };

  for (const batch of batches) {
    for (const item of batch.unavailable ?? []) reportUnavailable(item);
    for (const candidate of batch.candidates) addCandidate(candidate);
  }

  if (connectionSearch.kind === "registry") {
    for (const connection of connectionSearch.found) {
      if (connection.unavailable) reportUnavailable(connection.unavailable);
      for (const candidate of connection.candidates) addCandidate(candidate);
    }
  } else if (connectionSearch.kind === "listed") {
    for (const entry of connectionSearch.listed) {
      addCandidate(directoryEntryCandidate(entry));
    }
  }

  if (namespace !== undefined && candidates.length === 0 && unavailable.length === 0) {
    throw new Error(
      unknownNamespaceMessage(
        namespace,
        visibleConnections.length > 0
          ? visibleConnections.map(({ connectionName, description, skills }) => ({
              description,
              name: connectionName,
              skills: skills && directory.has(SKILL_TOOL_NAME),
            }))
          : connectionNamespaces,
        batches,
        searchToolName,
      ),
    );
  }

  const limit = clampInteger(input.input.limit, 1, MAX_LIMIT, DEFAULT_LIMIT);
  const matches = rankCandidates(query, candidates);
  const results = matches.slice(0, limit).map((candidate) => candidate.result());
  const found = {
    results,
    remaining: matches.length - results.length,
    searched: candidates.length,
  };
  return unavailable.length > 0 ? { ...found, unavailable } : found;
}

function directoryEntryCandidate(entry: ToolDirectoryEntry): SearchCandidate {
  const { inputSchema, outputSchema } = entry;
  return {
    description: entry.description,
    fullName: entry.name,
    ...(inputSchema !== undefined && { inputSchema }),
    kind: "tool",
    name: entry.name,
    result: () => ({
      description: entry.description,
      signature: renderToolSignature({
        ...(inputSchema !== undefined && { inputSchema }),
        name: entry.name,
        ...(outputSchema !== undefined && { outputSchema }),
      }),
      tool: entry.name,
    }),
  };
}

function unknownNamespaceMessage(
  namespace: string,
  connections: readonly {
    readonly description: string;
    readonly name: string;
    readonly skills?: boolean | undefined;
  }[],
  batches: readonly SearchCandidateBatch[],
  searchToolName: string,
): string {
  const connection = connections.find(({ name }) => name === namespace);
  if (connection) {
    return `Connection "${namespace}" has no ${connection.skills ? "tools or skills" : "tools"}.`;
  }
  for (const batch of batches) {
    if (batch.emptyNamespace?.match === namespace) return batch.emptyNamespace.message;
  }
  const closestConnections = closestNames(namespace, connections);
  const closest: string[] = [];
  if (closestConnections.length > 0) {
    closest.push(`Closest connections: ${closestConnections.join(", ")}.`);
  }
  for (const batch of batches) {
    if (batch.closestEntries === undefined || batch.closestLabel === undefined) continue;
    const names = closestNames(namespace, batch.closestEntries);
    if (names.length > 0) closest.push(`Closest ${batch.closestLabel}: ${names.join(", ")}.`);
  }
  const hint =
    closest.length > 0
      ? closest.join(" ")
      : `Find names in the catalog listing or your tool list, or call ${searchToolName} with plain words.`;
  return `No entries are named "${namespace}__…". ${hint}`;
}

function isReservedEveNamespace(namespace: string | undefined): boolean {
  return namespace !== undefined && eveNamespaceReservation(namespace) !== undefined;
}

function reservedEveNamespaceMessage(word: string, remainder: string, searchToolName: string) {
  const target = word.endsWith("__") ? "them directly if they are" : `"${word}" directly if it is`;
  const quoted = JSON.stringify(remainder);
  const retry = isReservedEveNamespace(parseNamespaceQuery(remainder).namespace)
    ? `call ${searchToolName} with plain words`
    : `call ${searchToolName}({ query: ${quoted} })`;
  const details = isEmptyQuery(remainder)
    ? ` Call ${target} in your tool list, or call ${searchToolName} with plain words.`
    : ` Your other terms (${quoted}) were not searched. Call ${target} in your tool list, or ${retry}.`;
  return `"eve__…" names are built-in framework tools, not searchable catalog entries.${details}`;
}

function isWordChar(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 45 ||
    code === 95
  );
}

function parseNamespaceQuery(query: string) {
  const [first = "", ...rest] = query.trim().split(/\s+/u);
  let start = 0;
  let end = first.length;
  while (start < end && !isWordChar(first.charCodeAt(start))) start++;
  while (end > start && !isWordChar(first.charCodeAt(end - 1))) end--;
  const word = first.slice(start, end);
  let namespaceEnd = Math.max(0, word.lastIndexOf("__"));
  while (namespaceEnd > 0 && word.charCodeAt(namespaceEnd - 1) === 95) namespaceEnd--;
  const namespace = word.slice(0, namespaceEnd);
  return { namespace: namespace === "" ? undefined : namespace, remainder: rest.join(" "), word };
}

function inNamespace(name: string, namespace: string): boolean {
  return name === namespace || name.startsWith(`${namespace}__`);
}

export function mayOwnNamespace(connectionName: string, namespace: string): boolean {
  return inNamespace(connectionName, namespace) || namespace.startsWith(`${connectionName}__`);
}

async function searchConnection(
  registry: ConnectionRegistry,
  connection: ResolvedConnectionDefinition,
  includeSkills: boolean,
  ctx?: ContextReader,
  completeSignIn: typeof completeConnectionSignIn = completeConnectionSignIn,
): Promise<{ candidates: SearchCandidate[]; unavailable?: UnavailableConnection }> {
  const name = connection.connectionName;
  const candidates: SearchCandidate[] = [];
  try {
    const session = await completeSignIn(registry, connection, ctx);
    const [listing, remote] = await Promise.all([
      listConnectionTools(connection, session),
      includeSkills ? listConnectionSkills(connection, session) : { skills: [] },
    ]);
    if ("tools" in listing) {
      for (const tool of listing.tools) candidates.push(toolCandidate(connection, tool));
    }
    if ("skills" in remote) {
      for (const skill of remote.skills) {
        const fullName = connectionToolName(name, skill.name);
        candidates.push({
          connection: { name, description: connection.description },
          description: skill.description,
          fullName,
          kind: "skill",
          name: skill.name,
          result: () => ({ description: skill.description, skill: fullName }),
        });
      }
    }
    if ("authorization" in listing || "authorization" in remote)
      candidates.push(signInCandidate(registry, connection));
    const failures = [listing, remote].flatMap((part) => ("failure" in part ? [part.failure] : []));
    return failures.length === 0
      ? { candidates }
      : { candidates, unavailable: { connection: name, error: failures.join(" ") } };
  } catch (error) {
    return {
      candidates,
      unavailable: { connection: name, error: listingFailureMessage(name, error) },
    };
  }
}

export async function searchChannelEvents({
  channelName,
  catalog,
}: SubscriptionSources["channels"][number]): Promise<
  | { readonly candidates: readonly SearchCandidate[] }
  | { readonly unavailable: UnavailableConnection }
> {
  try {
    return {
      candidates: (
        await withListingDeadline(channelName, "events", () => readEventCatalog(catalog))
      ).map((event) => subscriptionCandidate(channelName, "channel", event)),
    };
  } catch (error) {
    return {
      unavailable: {
        connection: channelName,
        error:
          error instanceof ListingTimeoutError
            ? error.message
            : `Failed to list the events of channel "${channelName}": ${toErrorMessage(error)}`,
      },
    };
  }
}

export async function searchConnectionEvents(
  registry: ConnectionRegistry,
  connection: ResolvedConnectionDefinition,
  ctx?: ContextReader,
  completeSignIn: typeof completeConnectionSignIn = completeConnectionSignIn,
): Promise<
  | { readonly candidates: readonly SearchCandidate[]; readonly signIn?: SearchCandidate }
  | { readonly unavailable: UnavailableConnection }
> {
  const name = connection.connectionName;
  let session: ConnectionSession | undefined;
  try {
    session = await completeSignIn(registry, connection, ctx);
    const eventActions = registry.getClient(name).eventActions;
    const events =
      eventActions === undefined
        ? []
        : await withListingDeadline(
            name,
            "events",
            () => eventActions.getEvents(),
            connection.listingTimeoutMs,
          );
    return {
      candidates: events.map((event) => subscriptionCandidate(name, "connection", event)),
    };
  } catch (error) {
    if (session !== undefined && isConnectionAuthorizationRequiredError(error)) {
      const required = authorizationRequired(name, session, error);
      if ("failure" in required)
        return { unavailable: { connection: name, error: required.failure } };
      const signIn = signInCandidate(registry, connection);
      return { candidates: [signIn], signIn };
    }
    return { unavailable: { connection: name, error: listingFailureMessage(name, error) } };
  }
}

export const SUBSCRIPTION_PREFIX = "subscriptions__";

export function subscriptionName(source: string): string {
  return `${SUBSCRIPTION_PREFIX}${source}`;
}

export function subscriptionCandidate(
  source: string,
  kind: "channel" | "connection",
  event: ChannelEventDefinition,
): SearchCandidate {
  const description =
    event.description === "" ? `A ${kind} event of ${source}.` : event.description;
  const inputSchema = serializeInputSchema(event.inputSchema);
  return {
    connection: { description: `Events from the ${source} ${kind}.`, name: source },
    description,
    fullName: `${subscriptionName(source)}__${event.name}`,
    inputSchema,
    kind: "event",
    name: event.name,
    result: () => ({
      description,
      event: event.name,
      signature: renderToolSignature({
        name: SUBSCRIBE_TOOL,
        inputSchema: {
          type: "object",
          additionalProperties: false,
          required: ["source", "event", "input", "ttlMs"],
          properties: {
            source: { const: source },
            event: { const: event.name },
            input: inputSchema,
            ttlMs: { type: ["integer", "null"] },
          },
        },
      }),
      source,
    }),
  };
}

export function skillCandidate({
  description,
  name,
  path,
}: Pick<CatalogSkill, "name" | "description" | "path">): SearchCandidate {
  return {
    description,
    fullName: name,
    kind: "skill",
    name,
    result: () => ({ description, path, skill: name }),
  };
}

function toolCandidate(
  connection: ResolvedConnectionDefinition,
  tool: ConnectionToolMetadata,
): SearchCandidate {
  const name = connectionToolName(connection.connectionName, tool.name);
  return {
    connection: { description: connection.description, name: connection.connectionName },
    description: tool.description,
    fullName: name,
    inputSchema: tool.inputSchema,
    kind: "tool",
    name: tool.name,
    result: () => ({
      description: tool.description,
      signature: connectionToolSignature(connection, tool),
      tool: name,
    }),
  };
}

function signInCandidate(
  registry: ConnectionRegistry,
  connection: ResolvedConnectionDefinition,
): SearchCandidate {
  const entry = connectionSignInEntry(registry, connection);
  return {
    description: connection.description,
    fullName: entry.name,
    kind: "tool",
    name: connection.connectionName,
    result: () => ({
      description: entry.description,
      signature: entrySignature(entry),
      tool: entry.name,
    }),
  };
}

export function rankSearchCandidates(
  query: string,
  candidates: readonly SearchCandidate[],
  limit?: number,
): readonly SearchCandidate[] {
  const matches = rankCandidates(query, candidates);
  return limit === undefined ? matches : matches.slice(0, limit);
}

export function candidatesToDirectoryResults(
  kind: string,
  query: string,
  candidates: readonly SearchCandidate[],
  limit?: number,
): readonly {
  readonly description: string;
  readonly details?: import("#shared/json.js").JsonValue;
  readonly kind: string;
  readonly name: string;
}[] {
  return rankSearchCandidates(query, candidates, limit).map((candidate) => {
    const res = candidate.result();
    const details: import("#shared/json.js").JsonValue | undefined =
      "event" in res
        ? { event: res.event, signature: res.signature, source: res.source }
        : "tool" in res
          ? { signature: res.signature, tool: res.tool }
          : "path" in res && res.path !== undefined
            ? { path: res.path }
            : undefined;
    return {
      description: candidate.description,
      ...(details !== undefined && { details }),
      kind,
      name: candidate.fullName,
    };
  });
}

function clampInteger(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}
