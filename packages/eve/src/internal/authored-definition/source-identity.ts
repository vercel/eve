import { eveGlobal } from "#shared/eve-global.js";

type DefinitionSourceKind = "connection" | "tool";

type DefinitionSourceEntry = {
  readonly kind: DefinitionSourceKind;
  readonly logicalPath?: string;
  readonly name: string;
};

type DefinitionSource = {
  readonly kind: DefinitionSourceKind;
  readonly staticNames: Set<string>;
  readonly dynamicNames: Set<string>;
};

type DynamicNameClaim =
  | { readonly firstEntry: DefinitionSourceEntry; readonly owner: WeakRef<object> }
  | { readonly ambiguous: true; readonly conflict: string; warned: boolean };

type FallbackDefinitionSource =
  | {
      readonly kind: DefinitionSourceKind;
      readonly names: Set<string>;
      readonly definitions: WeakSet<object>;
      readonly firstEntry: DefinitionSourceEntry;
    }
  | { readonly kind: "ambiguous"; readonly conflict: string; warned: boolean };

export type MatchedDefinitionSource =
  | { readonly kind: "tool" }
  | { readonly kind: "connection"; readonly connectionToolName: string };

const CONNECTION_TOOL_SEPARATOR = "__";
const DEFINITION_KEY = Symbol.for("eve.definition-source-key");
const resolvedSources = eveGlobal(
  "eve.resolved-definition-sources",
  () => new WeakMap<object, DefinitionSource>(),
);
const dynamicNameClaims = eveGlobal(
  "eve.dynamic-definition-name-claims",
  () => new Map<string, DynamicNameClaim>(),
);
const fallbackSources = eveGlobal(
  "eve.fallback-definition-sources",
  () => new Map<string, FallbackDefinitionSource>(),
);

export function resetAuthoredDefinitionSources(): void {
  dynamicNameClaims.clear();
}

export function stampDefinitionKey(definition: object, key: string): void {
  Object.defineProperty(definition, DEFINITION_KEY, { configurable: true, value: key });
}

export function connectionDefinitionKey(url: string, description: string): string {
  return `connection:${JSON.stringify([url, description])}`;
}

export function registerDefinitionSource(
  definition: object,
  entry: DefinitionSourceEntry,
  fallbackKey?: string,
): void {
  addResolvedName(definition, entry.kind, entry.name, "static");
  if (fallbackKey !== undefined) {
    registerFallbackSource(fallbackKey, definition, entry);
  }
}

export function registerDynamicDefinitionSource(
  definition: object,
  entry: DefinitionSourceEntry,
): void {
  addResolvedName(definition, entry.kind, entry.name, "dynamic");
  claimDynamicName(definition, entry);
}

export function matchDefinitionSource(
  definition: object,
  toolName: string,
): MatchedDefinitionSource | undefined {
  const resolved = resolvedSources.get(definition);
  if (resolved !== undefined) {
    return matchResolvedSource(resolved, toolName);
  }
  const key = readDefinitionKey(definition);
  if (key === undefined) return undefined;
  const fallback = fallbackSources.get(key);
  if (fallback === undefined) return undefined;
  if (fallback.kind === "ambiguous") {
    warnAmbiguousFallback(key, fallback);
    return undefined;
  }
  return matchRegisteredNames(fallback.kind, fallback.names, toolName)?.result;
}

function addResolvedName(
  definition: object,
  kind: DefinitionSourceKind,
  name: string,
  mode: "static" | "dynamic",
): void {
  let resolved = resolvedSources.get(definition);
  if (resolved === undefined || resolved.kind !== kind) {
    resolved = { dynamicNames: new Set(), kind, staticNames: new Set() };
    resolvedSources.set(definition, resolved);
  }
  if (mode === "static") resolved.staticNames.add(name);
  else resolved.dynamicNames.add(name);
}

function claimDynamicName(definition: object, entry: DefinitionSourceEntry): void {
  const key = dynamicClaimKey(entry.kind, entry.name);
  const existing = dynamicNameClaims.get(key);
  if (existing === undefined) {
    dynamicNameClaims.set(key, { firstEntry: entry, owner: new WeakRef(definition) });
    return;
  }
  if ("ambiguous" in existing) return;
  if (existing.owner.deref() === definition) return;
  dynamicNameClaims.set(key, {
    ambiguous: true,
    conflict: formatDynamicConflict(existing.firstEntry, entry),
    warned: false,
  });
}

function matchResolvedSource(
  source: DefinitionSource,
  toolName: string,
): MatchedDefinitionSource | undefined {
  const staticMatch = matchRegisteredNames(source.kind, source.staticNames, toolName);
  if (staticMatch !== undefined) return staticMatch.result;

  const dynamicMatch = matchRegisteredNames(source.kind, source.dynamicNames, toolName);
  if (dynamicMatch === undefined) return undefined;

  const claim = dynamicNameClaims.get(dynamicClaimKey(source.kind, dynamicMatch.registeredName));
  if (claim !== undefined && "ambiguous" in claim) {
    warnAmbiguousDynamicName(source.kind, dynamicMatch.registeredName, claim);
    return undefined;
  }
  return dynamicMatch.result;
}

function matchRegisteredNames(
  kind: DefinitionSourceKind,
  names: ReadonlySet<string>,
  toolName: string,
): { readonly registeredName: string; readonly result: MatchedDefinitionSource } | undefined {
  if (kind === "tool") {
    return names.has(toolName) ? { registeredName: toolName, result: { kind: "tool" } } : undefined;
  }
  for (const name of names) {
    const prefix = name + CONNECTION_TOOL_SEPARATOR;
    if (!toolName.startsWith(prefix)) continue;
    return {
      registeredName: name,
      result: {
        connectionToolName: toolName.slice(prefix.length),
        kind: "connection",
      },
    };
  }
  return undefined;
}

function registerFallbackSource(
  key: string,
  definition: object,
  entry: DefinitionSourceEntry,
): void {
  const existing = fallbackSources.get(key);
  if (existing === undefined) {
    fallbackSources.set(key, {
      definitions: new WeakSet([definition]),
      firstEntry: entry,
      kind: entry.kind,
      names: new Set([entry.name]),
    });
    return;
  }
  if (existing.kind === "ambiguous") return;
  if (
    existing.kind === entry.kind &&
    (existing.definitions.has(definition) || existing.names.has(entry.name))
  ) {
    existing.definitions.add(definition);
    existing.names.add(entry.name);
    return;
  }
  fallbackSources.set(key, {
    conflict: `${formatDefinitionSourceForWarning(existing.firstEntry)} and ${formatDefinitionSourceForWarning(entry)}`,
    kind: "ambiguous",
    warned: false,
  });
}

function warnAmbiguousFallback(
  key: string,
  fallback: Extract<FallbackDefinitionSource, { readonly kind: "ambiguous" }>,
): void {
  if (fallback.warned) return;
  fallback.warned = true;
  console.warn(
    [
      `eve could not assign a unique toolResultFrom identity for ${JSON.stringify(key)}.`,
      `Conflicting definitions: ${fallback.conflict}.`,
      "Multiple authored definitions share that fallback identity, so toolResultFrom will not match through it.",
      "Use the original definition object loaded by eve so source-derived identity can be used instead.",
    ].join(" "),
  );
}

function warnAmbiguousDynamicName(
  kind: DefinitionSourceKind,
  name: string,
  claim: Extract<DynamicNameClaim, { readonly ambiguous: true }>,
): void {
  if (claim.warned) return;
  claim.warned = true;
  console.warn(
    [
      `eve could not assign a unique toolResultFrom identity for dynamic ${kind} "${name}".`,
      claim.conflict,
      "Use distinct names for different dynamic definitions, or match on the call's name directly.",
    ].join(" "),
  );
}

function dynamicClaimKey(kind: DefinitionSourceKind, name: string): string {
  return `${kind}:${name}`;
}

function formatDynamicConflict(
  first: DefinitionSourceEntry,
  second: DefinitionSourceEntry,
): string {
  if (first.logicalPath === second.logicalPath) {
    return first.logicalPath === undefined
      ? `Multiple dynamic ${first.kind} definitions claimed "${first.name}".`
      : `Multiple dynamic ${first.kind} definitions from "${first.logicalPath}" claimed "${first.name}".`;
  }
  return `Conflicting definitions: ${formatDefinitionSourceForWarning(first)} and ${formatDefinitionSourceForWarning(second)}.`;
}

function readDefinitionKey(definition: object): string | undefined {
  if (DEFINITION_KEY in definition) {
    return (definition as Record<symbol, string>)[DEFINITION_KEY];
  }
  return undefined;
}

function formatDefinitionSourceForWarning(entry: DefinitionSourceEntry): string {
  if (entry.logicalPath === undefined) {
    return `${entry.kind} "${entry.name}"`;
  }
  return `${entry.kind} "${entry.name}" from "${entry.logicalPath}"`;
}
