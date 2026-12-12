import { createHmac } from "node:crypto";
import { hmacSecret, type Config } from "./config.js";
import type { ObservationAttributes, ToolCallClassification, ToolCallFacts } from "./types.js";

const MAX_ATTRIBUTES = 16;
const MAX_VALUE_LENGTH = 100;
const attributeKey = /^[A-Za-z][A-Za-z0-9_.-]{0,39}$/;
const statusValue = /^[A-Za-z][A-Za-z0-9_.-]{0,39}$/;
export const errorIdentifier = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/;

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function printable(text: string): string {
  let result = "";
  for (const character of text) {
    const code = character.charCodeAt(0);
    result += code < 32 || code === 127 ? " " : character;
  }
  return result;
}

export function errorIdentity(error: { name?: unknown; code?: unknown }): {
  name?: string;
  code: string;
} {
  const valid = (value: unknown): value is string =>
    typeof value === "string" && errorIdentifier.test(value);
  return {
    ...(valid(error.name) && { name: error.name }),
    code: valid(error.code) ? error.code : "unrecognized",
  };
}

export function defaultClassification(facts: ToolCallFacts): ToolCallClassification {
  const output = record(facts.output);
  const attributes: ObservationAttributes = {};
  let degraded: boolean | undefined;
  if (typeof output?.exitCode === "number" && Number.isInteger(output.exitCode)) {
    attributes.exitCode = output.exitCode;
    degraded = output.exitCode !== 0;
  }
  if (typeof output?.status === "string" && statusValue.test(output.status))
    attributes.status = output.status;
  return { attributes, ...(degraded !== undefined && { degraded }) };
}

export function sanitizeAttributes(value: unknown): ObservationAttributes | undefined {
  const source = record(value);
  if (!source) return undefined;
  const result: ObservationAttributes = {};
  let kept = 0;
  for (const [key, raw] of Object.entries(source)) {
    if (kept >= MAX_ATTRIBUTES) break;
    if (!attributeKey.test(key)) continue;
    if (typeof raw === "boolean") result[key] = raw;
    else if (typeof raw === "number" && Number.isFinite(raw)) result[key] = raw;
    else if (typeof raw === "string") {
      const text = printable(raw).trim();
      if (!text) continue;
      result[key] = text.slice(0, MAX_VALUE_LENGTH);
    } else continue;
    kept++;
  }
  return kept ? result : undefined;
}

const errorCategories: readonly (readonly [string, RegExp])[] = [
  ["rate_limit", /rate[ _-]?limit|ratelimited|too many requests|submitted too quickly/iu],
  [
    "network",
    /econnreset|econnrefused|enotfound|eai_again|socket hang up|network is unreachable|could not resolve host|name or service not known|temporary failure in name resolution/iu,
  ],
  [
    "auth",
    /unauthori[sz]ed|authentication (?:required|failed)|bad credentials|invalid[_ ](?:auth|token|credentials|api[ _-]?key|access token)|not[_ ]authed|token[_ ](?:expired|revoked)|saml/iu,
  ],
  [
    "permission",
    /forbidden|permission denied|access denied|not authorized|missing[_ ]scope|not[_ ]allowed|resource not accessible/iu,
  ],
  [
    "not_found",
    /not[ _]found|no such file|does not exist|could not resolve|unknown revision|did not match any|not a git repository/iu,
  ],
  [
    "conflict",
    /conflict|non-fast-forward|already exists|updates were rejected|not mergeable|was modified|would be overwritten/iu,
  ],
  [
    "invalid_request",
    /invalid|bad request|validation|unprocessable|usage:|unknown (?:flag|option|command|shorthand)/iu,
  ],
  ["timeout", /timed? ?out|deadline exceeded|etimedout/iu],
  ["unavailable", /service unavailable|bad gateway|internal server error|upstream error/iu],
  ["resource_limit", /out of memory|enomem|no space left|disk quota exceeded/iu],
];

const exitCategories: ReadonlyMap<number, string> = new Map([
  [124, "timeout"],
  [126, "not_executable"],
  [127, "command_not_found"],
  [130, "interrupted"],
  [137, "killed"],
]);

const statusCategories: ReadonlyMap<number, string> = new Map([
  [400, "invalid_request"],
  [401, "auth"],
  [403, "permission"],
  [404, "not_found"],
  [408, "timeout"],
  [409, "conflict"],
  [412, "conflict"],
  [422, "invalid_request"],
  [429, "rate_limit"],
  [500, "unavailable"],
  [502, "unavailable"],
  [503, "unavailable"],
  [504, "unavailable"],
]);

const httpStatusPattern =
  /\bHTTP\/?[\d.]*\s+(\d{3})\b|\bstatus(?: code)?[:= ]+(\d{3})\b|\bfailed with (\d{3})\b/iu;

const MAX_ERROR_TEXT = 4096;

function errorText(facts: ToolCallFacts): string | undefined {
  const output = record(facts.output);
  for (const value of [
    facts.error?.message,
    facts.output,
    output?.stderr,
    output?.error,
    output?.message,
  ]) {
    if (typeof value !== "string") continue;
    const text = value.slice(0, MAX_ERROR_TEXT).trim();
    if (facts.error?.code === "CALL_FAILED" && text === "The call failed.") continue;
    if (facts.error?.code === "ACTION_RESULT_FAILED" && text === "Action failed.") continue;
    if (text) return text;
  }
  return undefined;
}

function errorTemplate(text: string): string {
  const line =
    text
      .split("\n")
      .map((part) => part.trim())
      .find((part) => part.length > 0) ?? "";
  return line
    .toLowerCase()
    .replace(/https?:\/\/\S+/gu, "<url>")
    .replace(/(["'`]).*?\1/gu, "<value>")
    .replace(/(?:[\w.-]*\/)+[\w.-]*/gu, "<path>")
    .replace(/\b[0-9a-f]{7,}\b/gu, "<id>")
    .replace(/\d+/gu, "<n>")
    .replace(/\s+/gu, " ")
    .slice(0, 200);
}

function failureCommand(name: string, attributes: ObservationAttributes): string {
  const named = (key: string) =>
    typeof attributes[key] === "string" ? attributes[key] : undefined;
  const service = named("service"),
    program = named("program"),
    subcommand = named("subcommand");
  if (service !== undefined) return [service, named("capability")].filter(Boolean).join(".");
  if (program !== undefined) return [program, subcommand].filter(Boolean).join(" ");
  return subcommand ?? name;
}

function commandSignature(command: string, category: string): string {
  const suffix = `:${category}`.slice(0, MAX_VALUE_LENGTH);
  return command.slice(0, MAX_VALUE_LENGTH - suffix.length) + suffix;
}

export function refineFailureSignature(
  name: string,
  attributes: ObservationAttributes,
  category = attributes.errorCategory,
): string | undefined {
  const { failure, flags } = attributes;
  if (
    typeof category !== "string" ||
    category === "other" ||
    typeof failure !== "string" ||
    !failure.endsWith(":other")
  )
    return undefined;
  const command = failureCommand(name, attributes);
  const prefix = failure.slice(0, -":other".length);
  if (prefix !== command && (typeof flags !== "string" || prefix !== `${command} ${flags}`))
    return undefined;
  return commandSignature(prefix, category);
}

export function failureAttributes(
  facts: ToolCallFacts,
  attributes: ObservationAttributes,
  secret: string,
): ObservationAttributes {
  const added: ObservationAttributes = {};
  const text = errorText(facts);
  let status = typeof attributes.httpStatus === "number" ? attributes.httpStatus : undefined;
  if (status === undefined && text !== undefined) {
    const match = httpStatusPattern.exec(text);
    const parsed = Number(match?.[1] ?? match?.[2] ?? match?.[3]);
    if (parsed >= 300 && parsed <= 599) added.httpStatus = status = parsed;
  }
  let category =
    typeof attributes.errorCategory === "string" && attributes.errorCategory !== "other"
      ? attributes.errorCategory
      : undefined;
  if (category === undefined && typeof attributes.exitCode === "number")
    category = exitCategories.get(attributes.exitCode);
  if (category === undefined && status !== undefined) category = statusCategories.get(status);
  if (category === undefined && text !== undefined)
    category = errorCategories.find(([, pattern]) => pattern.test(text))?.[0];
  if (category !== undefined && attributes.errorCategory !== category)
    added.errorCategory = category;
  if (category === undefined && attributes.errorShape === undefined) {
    if (text === undefined) added.errorTextMissing = true;
    else
      added.errorShape = createHmac("sha256", secret)
        .update(`error-shape:${errorTemplate(text)}`)
        .digest("hex")
        .slice(0, 12);
  }
  const signature =
    attributes.failure === undefined
      ? commandSignature(failureCommand(facts.name, attributes), category ?? "other")
      : refineFailureSignature(facts.name, attributes, category);
  if (signature !== undefined) added.failure = signature;
  return added;
}

export function classifyCall(
  c: Config,
  facts: ToolCallFacts,
): { attributes?: ObservationAttributes; degraded?: boolean; failed: boolean } {
  const base = defaultClassification(facts);
  let host: ToolCallClassification | undefined;
  let failed = false;
  if (c.telemetry.classify) {
    try {
      host = c.telemetry.classify(facts);
    } catch {
      failed = true;
    }
  }
  const merged = { ...base.attributes, ...host?.attributes };
  const degraded = typeof host?.degraded === "boolean" ? host.degraded : base.degraded;
  const added =
    degraded === true || facts.error || facts.outcome === "failed"
      ? failureAttributes(facts, merged, hmacSecret(c))
      : undefined;
  const attributes = sanitizeAttributes(added ? { ...added, ...merged, ...added } : merged);
  return {
    ...(attributes && { attributes }),
    ...(degraded !== undefined && { degraded }),
    failed,
  };
}
