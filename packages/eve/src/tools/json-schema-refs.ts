import { isObject } from "#shared/guards.js";
import { isJsonObjectValue, type JsonObject, type JsonValue } from "#shared/json.js";

export function* followRefsWithResource(
  root: JsonObject,
  schema: unknown,
  resource: JsonObject = root,
): Generator<{ readonly node: Record<string, unknown>; readonly resource: JsonObject }> {
  const seen = new Set<object>();
  let node = schema;
  let activeResource = resource;
  while (isObject(node) && !seen.has(node)) {
    seen.add(node);
    if (
      (typeof node.$id === "string" && node.$id.length > 0 && !node.$id.startsWith("#")) ||
      (typeof node.id === "string" && node.id.length > 0 && !node.id.startsWith("#"))
    ) {
      activeResource = node as JsonObject;
    }
    yield { node, resource: activeResource };
    const ref = typeof node.$ref === "string" ? node.$ref : undefined;
    if (ref === undefined) return;
    const resolved = resolveLocalRefWithResource(root, ref, activeResource);
    if (resolved === undefined) return;
    node = resolved.node;
    activeResource = resolved.resource;
  }
}

export function* followRefs(
  root: JsonObject,
  schema: unknown,
  resource: JsonObject = root,
): Generator<Record<string, unknown>> {
  for (const entry of followRefsWithResource(root, schema, resource)) {
    yield entry.node;
  }
}

function resolveUri(ref: string, baseUri?: string): string {
  if (baseUri === undefined || baseUri.length === 0) return ref;
  try {
    return new URL(ref, baseUri).href;
  } catch {
    return ref;
  }
}

function resourceBaseUri(resource: JsonObject, fallback?: string): string | undefined {
  const raw =
    typeof resource.$id === "string" && resource.$id.length > 0 && !resource.$id.startsWith("#")
      ? resource.$id
      : typeof resource.id === "string" && resource.id.length > 0 && !resource.id.startsWith("#")
        ? resource.id
        : undefined;
  return raw === undefined ? fallback : resolveUri(raw, fallback);
}

const DATA_KEYWORDS = new Set(["const", "default", "enum", "examples"]);

export interface ResolvedLocalRef {
  readonly node: unknown;
  readonly resource: JsonObject;
}

export function resolveLocalRefWithResource(
  root: JsonObject,
  ref: unknown,
  resource: JsonObject = root,
): ResolvedLocalRef | undefined {
  if (typeof ref !== "string" || ref.length === 0) return undefined;
  if (ref.startsWith("#")) {
    const node = resolveFragment(resource, ref);
    return node === undefined ? undefined : { node, resource };
  }
  const hashIndex = ref.indexOf("#");
  const base = hashIndex === -1 ? ref : ref.slice(0, hashIndex);
  const fragment = hashIndex === -1 ? "#" : ref.slice(hashIndex);
  const enclosingBase = resourceBaseUri(resource, resourceBaseUri(root));
  const targetId = resolveUri(base, enclosingBase);
  const target =
    findResourceById(root, targetId, new Set(), resourceBaseUri(root)) ??
    findResourceById(root, base, new Set(), resourceBaseUri(root));
  if (target === undefined) return undefined;
  const node = resolveFragment(target, fragment);
  return node === undefined ? undefined : { node, resource: target };
}

export function resolveDynamicRefWithResource(
  root: JsonObject,
  ref: unknown,
  resource: JsonObject = root,
  dynamicScope: readonly JsonObject[] = [root],
): ResolvedLocalRef | undefined {
  if (typeof ref !== "string" || ref.length === 0) return undefined;
  const lexical = resolveLocalRefWithResource(root, ref, resource);
  const hashIndex = ref.indexOf("#");
  const fragment = hashIndex === -1 ? "" : ref.slice(hashIndex);
  const anchor = fragment.length > 1 && !fragment.startsWith("#/") ? fragment.slice(1) : undefined;
  if (anchor !== undefined) {
    const lexicalHasDynamicAnchor =
      lexical !== undefined && isObject(lexical.node) && lexical.node.$dynamicAnchor === anchor;
    if (lexicalHasDynamicAnchor || lexical === undefined) {
      for (const scopeResource of dynamicScope) {
        const found = findDynamicAnchor(scopeResource, anchor, new Set(), scopeResource);
        if (found !== undefined) {
          return { node: found, resource: scopeResource };
        }
      }
    }
  }
  return lexical;
}

export function resolveLocalRef(
  root: JsonObject,
  ref: unknown,
  resource: JsonObject = root,
): unknown {
  return resolveLocalRefWithResource(root, ref, resource)?.node;
}

function resolveFragment(resource: JsonObject, ref: string): unknown {
  if (ref !== "#" && !ref.startsWith("#/")) {
    return findLocalAnchor(resource, ref.slice(1), new Set(), resource);
  }
  let node: unknown = resource;
  for (const segment of decodeJsonPointer(ref)) {
    if (typeof node !== "object" || node === null || !Object.hasOwn(node, segment)) {
      return undefined;
    }
    node = (node as Record<string, unknown>)[segment];
  }
  return node;
}

function findResourceById(
  node: unknown,
  id: string,
  seen: Set<object>,
  baseUri?: string,
): JsonObject | undefined {
  if (!isObject(node) || seen.has(node)) return undefined;
  seen.add(node);
  const rawId =
    typeof node.$id === "string" ? node.$id : typeof node.id === "string" ? node.id : "";
  const trimmed = rawId.endsWith("#") ? rawId.slice(0, -1) : rawId;
  const resolvedId =
    trimmed.length > 0 && !trimmed.startsWith("#") ? resolveUri(trimmed, baseUri) : trimmed;
  const nextBase = resolvedId.length > 0 && !resolvedId.startsWith("#") ? resolvedId : baseUri;
  if (resolvedId === id || trimmed === id) {
    return node as JsonObject;
  }
  for (const [key, value] of Object.entries(node)) {
    if (DATA_KEYWORDS.has(key)) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        const found = findResourceById(item, id, seen, nextBase);
        if (found !== undefined) return found;
      }
    } else {
      const found = findResourceById(value, id, seen, nextBase);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

function findLocalAnchor(
  node: unknown,
  anchor: string,
  seen: Set<object>,
  origin: JsonObject,
): unknown {
  if (!isObject(node) || seen.has(node)) return undefined;
  seen.add(node);
  if (node !== origin) {
    const nestedId =
      typeof node.$id === "string" ? node.$id : typeof node.id === "string" ? node.id : "";
    if (nestedId.length > 0 && !nestedId.startsWith("#")) return undefined;
  }
  if (
    node.$anchor === anchor ||
    node.$dynamicAnchor === anchor ||
    node.$id === `#${anchor}` ||
    node.id === `#${anchor}`
  ) {
    return node;
  }
  for (const [key, value] of Object.entries(node)) {
    if (DATA_KEYWORDS.has(key)) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        const found = findLocalAnchor(item, anchor, seen, origin);
        if (found !== undefined) return found;
      }
    } else {
      const found = findLocalAnchor(value, anchor, seen, origin);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

function findDynamicAnchor(
  node: unknown,
  anchor: string,
  seen: Set<object>,
  origin: JsonObject,
): unknown {
  if (!isObject(node) || seen.has(node)) return undefined;
  seen.add(node);
  if (node !== origin) {
    const nestedId =
      typeof node.$id === "string" ? node.$id : typeof node.id === "string" ? node.id : "";
    if (nestedId.length > 0 && !nestedId.startsWith("#")) return undefined;
  }
  if (node.$dynamicAnchor === anchor) return node;
  for (const [key, value] of Object.entries(node)) {
    if (DATA_KEYWORDS.has(key)) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        const found = findDynamicAnchor(item, anchor, seen, origin);
        if (found !== undefined) return found;
      }
    } else {
      const found = findDynamicAnchor(value, anchor, seen, origin);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

export const SUBSCHEMA_KEYWORDS = [
  "additionalItems",
  "additionalProperties",
  "contains",
  "else",
  "if",
  "not",
  "propertyNames",
  "then",
  "unevaluatedItems",
  "unevaluatedProperties",
] as const;
export const SUBSCHEMA_LIST_KEYWORDS = ["allOf", "anyOf", "oneOf", "prefixItems"] as const;
export const SUBSCHEMA_MAP_KEYWORDS = [
  "$defs",
  "definitions",
  "dependencies",
  "dependentSchemas",
  "patternProperties",
  "properties",
] as const;

export function rebaseLocalJsonSchemaRefs(schema: JsonObject, prefix: string): JsonObject {
  if (typeof schema.$id === "string" && schema.$id !== "" && !schema.$id.startsWith("#"))
    return schema;

  const node = { ...schema };
  const { $ref } = node;
  if (typeof $ref === "string" && ($ref === "#" || $ref.startsWith("#/"))) {
    node.$ref = prefix + $ref.slice(1);
  }

  const rebase = (value: JsonValue): JsonValue =>
    isJsonObjectValue(value) ? rebaseLocalJsonSchemaRefs(value, prefix) : value;
  for (const keyword of ["items", ...SUBSCHEMA_KEYWORDS, ...SUBSCHEMA_LIST_KEYWORDS]) {
    const value = node[keyword];
    if (value !== undefined)
      node[keyword] = Array.isArray(value) ? value.map(rebase) : rebase(value);
  }
  for (const keyword of SUBSCHEMA_MAP_KEYWORDS) {
    const value = node[keyword];
    if (isJsonObjectValue(value)) {
      node[keyword] = Object.fromEntries(
        Object.entries(value).map(([key, subschema]) => [key, rebase(subschema)]),
      );
    }
  }
  return node;
}

export function decodeJsonPointer(location: string): string[] {
  return location
    .split("/")
    .slice(1)
    .map((segment) => {
      let decoded = segment;
      try {
        decoded = decodeURIComponent(segment);
      } catch {}
      return decoded.replaceAll("~1", "/").replaceAll("~0", "~");
    });
}
