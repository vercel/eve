import { isObject } from "#shared/guards.js";
import { isJsonObjectValue, type JsonObject, type JsonValue } from "#shared/json.js";

export function rawSchemaId(node: Record<string, unknown>): string {
  return typeof node.$id === "string" ? node.$id : typeof node.id === "string" ? node.id : "";
}

export const isResourceId = (id: string): boolean => id.length > 0 && !id.startsWith("#");

export function* followRefs(
  root: JsonObject,
  schema: unknown,
  resource: JsonObject = root,
): Generator<Record<string, unknown>> {
  const seen = new Set<object>();
  let node = schema;
  let activeResource = resource;
  while (isObject(node) && !seen.has(node)) {
    seen.add(node);
    if (isResourceId(rawSchemaId(node))) activeResource = node as JsonObject;
    yield node;
    const ref = typeof node.$ref === "string" ? node.$ref : undefined;
    if (ref === undefined) return;
    const resolved = resolveLocalRefWithResource(root, ref, activeResource);
    if (resolved === undefined) return;
    node = resolved.node;
    activeResource = resolved.resource;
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
  const raw = rawSchemaId(resource);
  return isResourceId(raw) ? resolveUri(raw, fallback) : fallback;
}

const DATA_KEYWORDS = /*#__PURE__*/ new Set(["const", "default", "enum", "examples"]);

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
  const rootBase = resourceBaseUri(root);
  const targetId = resolveUri(base, resourceBaseUri(resource, rootBase));
  const target =
    findResourceById(root, targetId, new Set(), rootBase) ??
    findResourceById(root, base, new Set(), rootBase);
  if (target === undefined) return undefined;
  const node = resolveFragment(target, fragment);
  return node === undefined ? undefined : { node, resource: target };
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

function walkSchema<T, C>(
  node: unknown,
  seen: Set<object>,
  ctx: C,
  visit: (obj: Record<string, unknown>, ctx: C) => readonly [0, C] | readonly [1, T] | readonly [2],
): T | undefined {
  if (!isObject(node) || seen.has(node)) return undefined;
  seen.add(node);
  const res = visit(node, ctx);
  if (res[0] === 2) return undefined;
  if (res[0] === 1) return res[1];
  for (const [key, value] of Object.entries(node)) {
    if (DATA_KEYWORDS.has(key)) continue;
    for (const item of Array.isArray(value) ? value : [value]) {
      const found = walkSchema(item, seen, res[1], visit);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

function findResourceById(
  node: unknown,
  id: string,
  seen: Set<object>,
  baseUri?: string,
): JsonObject | undefined {
  return walkSchema<JsonObject, string | undefined>(node, seen, baseUri, (obj, base) => {
    const rawId = rawSchemaId(obj);
    const trimmed = rawId.endsWith("#") ? rawId.slice(0, -1) : rawId;
    const resolvedId = isResourceId(trimmed) ? resolveUri(trimmed, base) : trimmed;
    return resolvedId === id || trimmed === id
      ? [1, obj as JsonObject]
      : [0, isResourceId(resolvedId) ? resolvedId : base];
  });
}

function findLocalAnchor(
  node: unknown,
  anchor: string,
  seen: Set<object>,
  origin: JsonObject,
): unknown {
  return walkSchema<unknown, undefined>(node, seen, undefined, (obj) => {
    if (obj !== origin && isResourceId(rawSchemaId(obj))) return [2];
    return obj.$anchor === anchor || obj.$id === `#${anchor}` || obj.id === `#${anchor}`
      ? [1, obj]
      : [0, undefined];
  });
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
