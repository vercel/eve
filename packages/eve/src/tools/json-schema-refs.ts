import { isObject } from "#shared/guards.js";
import { isJsonObjectValue, type JsonObject, type JsonValue } from "#shared/json.js";

export function* followRefs(root: JsonObject, schema: unknown): Generator<Record<string, unknown>> {
  const seen = new Set<object>();
  let node = schema;
  while (isObject(node) && !seen.has(node)) {
    seen.add(node);
    yield node;
    node = resolveLocalRef(root, node.$ref);
  }
}

export function resolveLocalRef(
  root: JsonObject,
  ref: unknown,
  resource: JsonObject = root,
): unknown {
  if (typeof ref !== "string" || ref.length === 0) return undefined;
  if (ref.startsWith("#")) return resolveFragment(resource, ref);
  const hashIndex = ref.indexOf("#");
  const base = hashIndex === -1 ? ref : ref.slice(0, hashIndex);
  const fragment = hashIndex === -1 ? "#" : ref.slice(hashIndex);
  const target = findResourceById(root, base, new Set());
  if (target === undefined) return undefined;
  return resolveFragment(target, fragment);
}

function resolveFragment(resource: JsonObject, ref: string): unknown {
  if (ref !== "#" && !ref.startsWith("#/")) {
    return findLocalAnchor(resource, ref.slice(1), new Set());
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

function findResourceById(node: unknown, id: string, seen: Set<object>): JsonObject | undefined {
  if (!isObject(node) || seen.has(node)) return undefined;
  seen.add(node);
  const nodeId =
    typeof node.$id === "string" ? node.$id : typeof node.id === "string" ? node.id : "";
  if (nodeId === id || (nodeId.endsWith("#") && nodeId.slice(0, -1) === id)) {
    return node as JsonObject;
  }
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const item of value) {
        const found = findResourceById(item, id, seen);
        if (found !== undefined) return found;
      }
    } else {
      const found = findResourceById(value, id, seen);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

function findLocalAnchor(node: unknown, anchor: string, seen: Set<object>): unknown {
  if (!isObject(node) || seen.has(node)) return undefined;
  seen.add(node);
  if (node.$anchor === anchor || node.$id === `#${anchor}` || node.id === `#${anchor}`) {
    return node;
  }
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const item of value) {
        const found = findLocalAnchor(item, anchor, seen);
        if (found !== undefined) return found;
      }
    } else {
      const found = findLocalAnchor(value, anchor, seen);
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
