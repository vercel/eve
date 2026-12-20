import { isObject } from "#shared/guards.js";
import { isJsonObjectValue, type JsonObject, type JsonValue } from "#shared/json.js";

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
    if (
      (typeof node.$id === "string" && node.$id.length > 0 && !node.$id.startsWith("#")) ||
      (typeof node.id === "string" && node.id.length > 0 && !node.id.startsWith("#"))
    ) {
      activeResource = node as JsonObject;
    }
    yield node;
    const ref = typeof node.$ref === "string" ? node.$ref : undefined;
    if (ref === undefined) return;
    const resolved = resolveLocalRefWithResource(root, ref, activeResource);
    if (resolved === undefined) return;
    node = resolved.node;
    activeResource = resolved.resource;
  }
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
  const target = findResourceById(root, base, new Set());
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

function walkSchema<T>(
  node: unknown,
  visit: (obj: Record<string, unknown>) => T | undefined,
  seen: Set<object>,
  stopAtNestedId?: JsonObject,
): T | undefined {
  if (!isObject(node) || seen.has(node)) return undefined;
  seen.add(node);
  if (stopAtNestedId !== undefined && node !== stopAtNestedId) {
    const nid =
      typeof node.$id === "string" ? node.$id : typeof node.id === "string" ? node.id : "";
    if (nid.length > 0 && !nid.startsWith("#")) return undefined;
  }
  const hit = visit(node);
  if (hit !== undefined) return hit;
  for (const [k, v] of Object.entries(node)) {
    if (DATA_KEYWORDS.has(k)) continue;
    if (Array.isArray(v)) {
      for (const item of v) {
        const r = walkSchema(item, visit, seen, stopAtNestedId);
        if (r !== undefined) return r;
      }
    } else {
      const r = walkSchema(v, visit, seen, stopAtNestedId);
      if (r !== undefined) return r;
    }
  }
  return undefined;
}

function findResourceById(node: unknown, id: string, seen: Set<object>): JsonObject | undefined {
  return walkSchema(
    node,
    (obj) => {
      const nid =
        typeof obj.$id === "string" ? obj.$id : typeof obj.id === "string" ? obj.id : "";
      return nid === id || (nid.endsWith("#") && nid.slice(0, -1) === id)
        ? (obj as JsonObject)
        : undefined;
    },
    seen,
  );
}

function findLocalAnchor(
  node: unknown,
  anchor: string,
  seen: Set<object>,
  origin: JsonObject,
): unknown {
  return walkSchema(
    node,
    (obj) =>
      obj.$anchor === anchor || obj.$id === `#${anchor}` || obj.id === `#${anchor}`
        ? obj
        : undefined,
    seen,
    origin,
  );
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
