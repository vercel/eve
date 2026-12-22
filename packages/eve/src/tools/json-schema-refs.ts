import { isObject } from "#shared/guards.js";
import { isJsonObjectValue, type JsonObject, type JsonValue } from "#shared/json.js";

const isRes = (id: unknown): id is string =>
  typeof id === "string" && id.length > 0 && id[0] !== "#";

export const resourceIdOf = (node: Record<string, unknown>): string | undefined =>
  isRes(node.$id) ? node.$id : isRes(node.id) ? node.id : undefined;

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
    if (resourceIdOf(node)) activeResource = node as JsonObject;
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
  if (!baseUri) return ref;
  try {
    return new URL(ref, baseUri).href;
  } catch {
    return ref;
  }
}

function resourceBaseUri(resource: JsonObject, fallback?: string): string | undefined {
  const raw = resourceIdOf(resource);
  return raw ? resolveUri(raw, fallback) : fallback;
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
  if (typeof ref !== "string" || !ref) return undefined;
  const resolveAt = (target: JsonObject, fragment: string): ResolvedLocalRef | undefined => {
    const node = resolveFragment(target, fragment);
    return node === undefined ? undefined : { node, resource: target };
  };
  if (ref.startsWith("#")) return resolveAt(resource, ref);
  const hashIndex = ref.indexOf("#");
  const base = hashIndex === -1 ? ref : ref.slice(0, hashIndex);
  const rootBase = resourceBaseUri(root);
  const targetId = resolveUri(base, resourceBaseUri(resource, rootBase));
  const target =
    findResourceById(root, targetId, rootBase) ?? findResourceById(root, base, rootBase);
  return target === undefined
    ? undefined
    : resolveAt(target, hashIndex === -1 ? "#" : ref.slice(hashIndex));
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
    return findLocalAnchor(resource, ref.slice(1), resource);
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
  ctx: C,
  visit: (obj: Record<string, unknown>, ctx: C) => readonly [0, C] | readonly [1, T] | readonly [2],
  seen = new Set<object>(),
): T | undefined {
  if (!isObject(node) || seen.has(node)) return undefined;
  seen.add(node);
  const res = visit(node, ctx);
  if (res[0] === 2) return undefined;
  if (res[0] === 1) return res[1];
  for (const [key, value] of Object.entries(node)) {
    if (DATA_KEYWORDS.has(key)) continue;
    for (const item of Array.isArray(value) ? value : [value]) {
      const found = walkSchema(item, res[1], visit, seen);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

function findResourceById(node: unknown, id: string, baseUri?: string): JsonObject | undefined {
  return walkSchema<JsonObject, string | undefined>(node, baseUri, (obj, base) => {
    const raw = resourceIdOf(obj);
    const trimmed = raw?.endsWith("#") ? raw.slice(0, -1) : raw;
    const resolved = trimmed ? resolveUri(trimmed, base) : undefined;
    return resolved === id || trimmed === id ? [1, obj as JsonObject] : [0, resolved ?? base];
  });
}

function findLocalAnchor(node: unknown, anchor: string, origin: JsonObject): unknown {
  return walkSchema<unknown, undefined>(node, undefined, (obj) => {
    if (obj !== origin && resourceIdOf(obj)) return [2];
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
