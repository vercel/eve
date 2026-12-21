import { isObject } from "#shared/guards.js";
import type { JsonObject } from "#shared/json.js";
import type { StandardSchemaV1 } from "#shared/standard-schema.js";
import { createJsonSchemaValidator } from "#tools/json-schema-validator.js";

export interface StubValidator {
  validate(value: unknown): { readonly valid: boolean };
}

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
  { failClosed: true },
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

const UNRECOGNIZED_KEY_RE = /^Unrecognized key: ("(?:[^"\\]|\\.)*")$/;

function formatConstraintIssue(issue: StandardSchemaV1.Issue): {
  readonly detail: string;
  readonly location: string;
} {
  const segments = issuePathSegments(issue);
  const match = UNRECOGNIZED_KEY_RE.exec(issue.message);
  if (match !== null) {
    const key = JSON.parse(match[1]!) as string;
    return {
      detail: "Unsupported JSON Schema keyword.",
      location: formatPointer([...segments, key]),
    };
  }
  return { detail: issue.message, location: formatPointer(segments) };
}

function findInvalidRegexPattern(
  node: unknown,
  path: readonly string[],
): { readonly location: string; readonly message: string } | undefined {
  if (!isObject(node)) return undefined;
  if (typeof node.pattern === "string") {
    try {
      new RegExp(node.pattern, "u");
    } catch (error) {
      return {
        location: formatPointer([...path, "pattern"]),
        message: `Invalid regex pattern: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
  for (const key of [
    "items",
    "contains",
    "propertyNames",
    "additionalProperties",
    "not",
    "if",
    "then",
    "else",
  ]) {
    if (key in node) {
      const hit = findInvalidRegexPattern(node[key], [...path, key]);
      if (hit !== undefined) return hit;
    }
  }
  for (const key of ["prefixItems", "allOf", "anyOf", "oneOf"]) {
    const list = node[key];
    if (Array.isArray(list)) {
      for (let i = 0; i < list.length; i += 1) {
        const hit = findInvalidRegexPattern(list[i], [...path, key, String(i)]);
        if (hit !== undefined) return hit;
      }
    }
  }
  if (isObject(node.properties)) {
    for (const [propKey, sub] of Object.entries(node.properties)) {
      const hit = findInvalidRegexPattern(sub, [...path, "properties", propKey]);
      if (hit !== undefined) return hit;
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
  const regexIssue = findInvalidRegexPattern(value, []);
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
    failClosed: true,
  });
  return {
    validate: (candidate) => ({ valid: validate(candidate).issues === undefined }),
  };
}
