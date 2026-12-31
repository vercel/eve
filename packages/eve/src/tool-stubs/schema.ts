import { isObject } from "#shared/guards.js";
import type { JsonObject } from "#shared/json.js";
import type { StandardSchemaV1 } from "#shared/standard-schema.js";
import {
  compileBoundedRegex,
  MAX_COMPILED_PATTERNS,
  type RegexCompileBudget,
} from "#tools/json-schema-regex.js";
import { createJsonSchemaValidator } from "#tools/json-schema-validator.js";

export interface StubValidator {
  validate(value: unknown): { readonly valid: boolean };
}

const MAX_CONSTRAINT_DEPTH = 64;
const MAX_CONSTRAINT_NODES = 20_000;
const UNRECOGNIZED_KEY_PREFIX = "Unrecognized key: ";

const SINGLE_SUBSCHEMA_KEYS = [
  "items",
  "contains",
  "propertyNames",
  "additionalProperties",
  "not",
  "if",
  "then",
  "else",
] as const;

const LIST_SUBSCHEMA_KEYS = ["prefixItems", "allOf", "anyOf", "oneOf"] as const;

const schema: JsonObject = { $ref: "#" };
const schemaList: JsonObject = { type: "array", minItems: 1, items: schema };
const propertyName: JsonObject = {
  type: "string",
  not: { enum: Object.getOwnPropertyNames(Object.prototype) },
};
const schemaMap: JsonObject = {
  type: "object",
  propertyNames: propertyName,
  additionalProperties: schema,
};
const strings: JsonObject = { type: "array", uniqueItems: true, items: propertyName };
const nonnegativeInteger: JsonObject = { type: "integer", minimum: 0 };
const jsonType: JsonObject = {
  enum: ["array", "boolean", "integer", "null", "number", "object", "string"],
};

const constraintValidator = createJsonSchemaValidator(
  {
    anyOf: [
      {
        type: "object",
        additionalProperties: false,
        properties: {
          type: {
            anyOf: [jsonType, { type: "array", minItems: 1, uniqueItems: true, items: jsonType }],
          },
          const: { type: ["string", "number", "boolean", "null"] },
          enum: {
            type: "array",
            minItems: 1,
            uniqueItems: true,
            items: { type: ["string", "number", "boolean", "null"] },
          },
          title: { type: "string" },
          description: { type: "string" },
          default: true,
          minimum: { type: "number" },
          maximum: { type: "number" },
          exclusiveMinimum: { type: "number" },
          exclusiveMaximum: { type: "number" },
          minLength: nonnegativeInteger,
          maxLength: nonnegativeInteger,
          pattern: { type: "string" },
          minItems: nonnegativeInteger,
          maxItems: nonnegativeInteger,
          items: schema,
          prefixItems: schemaList,
          contains: schema,
          minProperties: nonnegativeInteger,
          maxProperties: nonnegativeInteger,
          properties: schemaMap,
          propertyNames: schema,
          required: strings,
          additionalProperties: schema,
          allOf: schemaList,
          anyOf: schemaList,
          oneOf: schemaList,
          not: schema,
          if: schema,
          // oxlint-disable-next-line unicorn/no-thenable
          then: schema,
          else: schema,
        },
      },
      { type: "boolean" },
    ],
  },
  undefined,
  { applyDefaults: false, failClosed: true },
);

function escapePointerSegment(segment: string): string {
  return segment.replaceAll("~", "~0").replaceAll("/", "~1");
}

function formatPointer(segments: readonly string[]): string {
  return segments.length === 0 ? "#" : `#/${segments.map(escapePointerSegment).join("/")}`;
}

function issuePathSegments(issue: StandardSchemaV1.Issue): string[] {
  if (!issue.path) return [];
  return issue.path.map((segment) =>
    String(typeof segment === "object" && segment !== null ? segment.key : segment),
  );
}

function parseUnrecognizedKey(message: string): string | undefined {
  if (!message.startsWith(UNRECOGNIZED_KEY_PREFIX)) return undefined;
  try {
    const parsed: unknown = JSON.parse(message.slice(UNRECOGNIZED_KEY_PREFIX.length));
    return typeof parsed === "string" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function formatConstraintIssue(issue: StandardSchemaV1.Issue): {
  readonly detail: string;
  readonly location: string;
} {
  const segments = issuePathSegments(issue);
  const key = parseUnrecognizedKey(issue.message);
  if (key !== undefined) {
    return {
      detail: "Unsupported JSON Schema keyword.",
      location: formatPointer([...segments, key]),
    };
  }
  return { detail: issue.message, location: formatPointer(segments) };
}

function findInvalidRegexPattern(
  root: unknown,
): { readonly location: string; readonly message: string } | undefined {
  const seen = new Set<object>();
  const compiledPatterns = new Set<string>();
  const compileBudget: RegexCompileBudget = [0, 0];
  let visited = 0;
  const stack: Array<{
    readonly depth: number;
    readonly node: unknown;
    readonly path: readonly string[];
  }> = [{ depth: 0, node: root, path: [] }];

  while (stack.length > 0) {
    const { depth, node, path } = stack.pop()!;
    if (!isObject(node) || seen.has(node)) continue;
    if (depth > MAX_CONSTRAINT_DEPTH) {
      return { location: formatPointer(path), message: "Matcher exceeds maximum nesting depth." };
    }
    visited += 1;
    if (visited > MAX_CONSTRAINT_NODES) {
      return { location: formatPointer(path), message: "Matcher exceeds maximum size limit." };
    }
    seen.add(node);

    if (Object.hasOwn(node, "pattern") && typeof node.pattern === "string") {
      if (!compiledPatterns.has(node.pattern)) {
        const compiled =
          compiledPatterns.size >= MAX_COMPILED_PATTERNS
            ? "schema-limit"
            : compileBoundedRegex(node.pattern, compileBudget);
        if (typeof compiled === "string") {
          return {
            location: formatPointer([...path, "pattern"]),
            message:
              compiled === "invalid"
                ? "Invalid regex pattern."
                : compiled === "limit" || compiled === "schema-limit"
                  ? "Regex pattern exceeds complexity limit."
                  : "Unsupported regex pattern.",
          };
        }
        compiledPatterns.add(node.pattern);
      }
    }

    if (Object.hasOwn(node, "properties") && isObject(node.properties)) {
      for (const [propKey, sub] of Object.entries(node.properties)) {
        stack.push({ depth: depth + 1, node: sub, path: [...path, "properties", propKey] });
      }
    }
    for (const key of LIST_SUBSCHEMA_KEYS) {
      if (!Object.hasOwn(node, key)) continue;
      const list = node[key];
      if (Array.isArray(list)) {
        for (let i = list.length - 1; i >= 0; i -= 1) {
          stack.push({ depth: depth + 1, node: list[i], path: [...path, key, String(i)] });
        }
      }
    }
    for (const key of SINGLE_SUBSCHEMA_KEYS) {
      if (Object.hasOwn(node, key)) {
        stack.push({ depth: depth + 1, node: node[key], path: [...path, key] });
      }
    }
  }
  return undefined;
}

export function validateStubConstraint(value: unknown, ruleId: string, property: string): void {
  const result = constraintValidator(value);
  if (result.issues !== undefined) {
    const { detail, location } = formatConstraintIssue(result.issues.at(-1)!);
    throw new Error(
      `Invalid matcher "${property}" in tool stub "${ruleId}" at ${location}: ${detail}`,
    );
  }
  const regexIssue = findInvalidRegexPattern(value);
  if (regexIssue !== undefined) {
    throw new Error(
      `Invalid matcher "${property}" in tool stub "${ruleId}" at ${regexIssue.location}: ${regexIssue.message}`,
    );
  }
}

export function createStubValidator(value: JsonObject | boolean): StubValidator {
  if (typeof value === "boolean") {
    return { validate: () => ({ valid: value }) };
  }
  const validate = createJsonSchemaValidator(structuredClone(value), undefined, {
    applyDefaults: false,
    failClosed: true,
    throwOnLimit: true,
  });
  return {
    validate: (candidate) => ({ valid: validate(candidate).issues === undefined }),
  };
}
