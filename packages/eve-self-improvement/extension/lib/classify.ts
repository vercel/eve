import { createHmac } from "node:crypto";
import { declaredFailure } from "./failure.js";
import { hmacSecret, type Config } from "./config.js";
import type {
  Observation,
  ObservationAttributes,
  ToolCallClassification,
  ToolCallFacts,
} from "./types.js";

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

export function errorIdentity(
  error: { name?: unknown; code?: unknown },
  output?: unknown,
): {
  name?: string;
  code: string;
} {
  const valid = (value: unknown): value is string =>
    typeof value === "string" && errorIdentifier.test(value);
  const serialized = typeof output === "string" ? diagnosticText(output) : undefined;
  const result = record(output) ?? decodedOutput(serialized);
  const truncated = serialized?.startsWith("{") && serialized.length === MAX_ERROR_TEXT;
  const alias = (value: string) =>
    (truncated || result?.code === value || record(result?.error)?.code === value) &&
    !codeCategories.has(value) &&
    !genericCodes.has(value) &&
    value !== "TOOL_EXECUTION_DENIED";
  return {
    ...(valid(error.name) && !alias(error.name) && { name: error.name }),
    code: valid(error.code) && !alias(error.code) ? error.code : "unrecognized",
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

export const statusCategories: ReadonlyMap<number, string> = new Map([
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

type FailureInput = {
  name: string;
  error?: { name?: string; code?: string; message?: string; status?: number; statusCode?: number };
  output?: unknown;
};

function errorText(facts: FailureInput): string | undefined {
  const output = record(facts.output);
  for (const value of [
    facts.error?.message,
    facts.output,
    output?.stderr,
    output?.error,
    output?.message,
  ]) {
    const text = diagnosticText(value);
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

const codeCategories = new Map([
  ["SandboxLeaseTimeoutError", "lease_timeout"],
  ["GitHubCommandInputError", "invalid_request"],
  ["TimeoutError", "timeout"],
  ["ETIMEDOUT", "timeout"],
  ["UND_ERR_CONNECT_TIMEOUT", "timeout"],
  ["ECONNRESET", "network"],
  ["ECONNREFUSED", "network"],
  ["ENOTFOUND", "network"],
  ["EAI_AGAIN", "network"],
  ["ENOENT", "not_found"],
  ["EACCES", "permission"],
  ["EPERM", "permission"],
  ["ACCESS_DENIED", "permission"],
  ["missing_scope", "permission"],
  ["invalid_auth", "auth"],
  ["invalid_action_token", "permission_expired"],
  ["ratelimited", "rate_limit"],
]);

const genericCodes = new Set(["CALL_FAILED", "ACTION_RESULT_FAILED", "unrecognized"]);

export function hasCause(category: unknown, code?: string): boolean {
  return (
    (typeof category === "string" && category !== "other" && category !== "") ||
    (!!code && !genericCodes.has(code))
  );
}

function diagnosticText(value: unknown): string | undefined {
  return typeof value === "string" ? value.slice(0, MAX_ERROR_TEXT).trim() || undefined : undefined;
}

function textStatus(text?: string): number | undefined {
  const match = text && httpStatusPattern.exec(text);
  if (!match) return undefined;
  const parsed = Number(match[1] ?? match[2] ?? match[3]);
  return parsed >= 300 && parsed <= 599 ? parsed : undefined;
}

function fallback(text?: string, status?: number): string | undefined {
  return (
    statusCategories.get(status ?? 0) ??
    (text && errorCategories.find(([, pattern]) => pattern.test(text))?.[0])
  );
}

function toolDiagnostic(
  name: string,
  program: unknown,
  stderr?: string,
  text?: string,
): string | undefined {
  if (name === "workflow" && text) {
    if (text.startsWith("ReferenceError: ")) return "reference_error";
    if (text.startsWith("SyntaxError: ")) return "syntax_error";
    if (text.startsWith("TypeError: ")) return "type_error";
    if (/^EXECUTE_(?:CPU|TIME)_LIMIT_REACHED:/u.test(text)) return "timeout";
    if (/^EXECUTE_(?:CONTINUATION_LIMIT_REACHED|VALUE_TOO_LARGE):/u.test(text))
      return "resource_limit";
    if (text.startsWith("EXECUTE_RUNTIME_BUSY:")) return "unavailable";
  }
  if (!stderr || !(program === "gh" || name === "gh" || name.endsWith("__gh"))) return undefined;
  if (/^(?:gh: )?too many API requests needed to fetch logs;/iu.test(stderr))
    return "actions_log_fanout";
  if (/^(?:gh: )?failed to parse jq expression\b/iu.test(stderr)) return "jq_parse";
  if (/^(?:gh: )?(?:variable not defined: \$|function not defined: )/iu.test(stderr))
    return "jq_compile";
  if (
    /^(?:gh: )?(?:cannot iterate over:|expected an (?:array|object) but got:|expected a (?:string for object key|number for indexing (?:an array|a string)) but got:)/iu.test(
      stderr,
    )
  )
    return "jq_runtime";
  return undefined;
}

function decodedOutput(text?: string): Record<string, unknown> | undefined {
  if (!text?.startsWith("{") && !text?.startsWith("[")) return undefined;
  try {
    return record(JSON.parse(text)) ?? {};
  } catch {
    return text.startsWith("{") || text.length === MAX_ERROR_TEXT ? {} : undefined;
  }
}

function httpError(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 400 && value <= 599;
}

function diagnosis(facts: FailureInput, attributes: ObservationAttributes, original?: string) {
  const envelope = decodedOutput(original);
  const output = record(facts.output) ?? envelope;
  const error = record(output?.error);
  const stderr = diagnosticText(output?.stderr);
  const reason = diagnosticText(error?.reason) ?? diagnosticText(output?.reason);
  const text =
    stderr ??
    diagnosticText(output?.error) ??
    diagnosticText(error?.message) ??
    diagnosticText(output?.message) ??
    (envelope ? undefined : original) ??
    reason;
  const outer = [output?.httpStatus, output?.statusCode, output?.status].filter(httpError);
  const inner = [error?.httpStatus, error?.statusCode, error?.status].filter(httpError);
  const status =
    [attributes.httpStatus, facts.error?.status, facts.error?.statusCode].find(httpError) ??
    outer[0] ??
    inner[0];
  const diagnostic = toolDiagnostic(facts.name, attributes.program, stderr, text);
  const httpStatus = status ?? (diagnostic ? undefined : (textStatus(text) ?? textStatus(reason)));
  const code = [
    facts.error?.name,
    facts.error?.code,
    error?.code,
    error?.name,
    output?.code,
    output?.error,
    reason,
  ].find((v): v is string => typeof v === "string" && v.length <= 80 && codeCategories.has(v));
  const category =
    statusCategories.get(status ?? 0) ??
    (code && codeCategories.get(code)) ??
    diagnostic ??
    fallback(text, httpStatus) ??
    reasonCategory(reason);
  const source = declaredFailure(facts.error);
  const field = typeof error?.code === "string" ? ("error.code" as const) : ("code" as const);
  const value = field === "error.code" ? error?.code : output?.code;
  const reported = field === "error.code" ? inner : outer;
  const mixed =
    error?.code !== undefined && output?.code !== undefined && output.code !== error.code;
  const machine =
    output &&
    output !== envelope &&
    typeof value === "string" &&
    errorIdentifier.test(value) &&
    !genericCodes.has(value) &&
    !/^(?:error|other|unknown|failed|failure)$/iu.test(value)
      ? {
          field,
          value,
          status: reported[0],
          conflicting: mixed || [...outer, ...inner].some((item) => item !== reported[0]),
        }
      : undefined;
  return {
    category: source ? (source.kind === "outcome_unknown" ? undefined : source.kind) : category,
    httpStatus,
    text,
    machine,
    source,
  };
}

function reasonCategory(reason?: string): string | undefined {
  if (!reason) return undefined;
  if (/\bpermission(?: for this message)? (?:has )?expired\b/iu.test(reason))
    return "permission_expired";
  if (/\b(?:no|missing) (?:\w+ ){0,2}permission\b/iu.test(reason)) return "permission";
  return fallback(reason);
}

function exitCategory(code: unknown) {
  return typeof code === "number" ? exitCategories.get(code) : undefined;
}

/**
 * Classify a known failure before a tool adapter replaces its diagnostic. Returns only a built-in
 * category, or undefined if the cause is unknown. Does not run host callbacks or record telemetry.
 */
export function toolFailureCategory(facts: FailureInput): string | undefined {
  return (
    exitCategory(record(facts.output)?.exitCode) ?? diagnosis(facts, {}, errorText(facts)).category
  );
}

function compareCategories(
  previous: string | undefined,
  current: string | undefined,
  code?: string,
): Observation["classification"] {
  if (!hasCause(current, code)) return hasCause(previous, code) ? "lost" : "unresolved";
  if (!hasCause(previous, code)) return "resolved";
  return previous && previous !== current ? "changed" : "unchanged";
}

export function failureAttributes(
  facts: ToolCallFacts,
  attributes: ObservationAttributes,
  secret: string,
) {
  const added: ObservationAttributes = {};
  const original = errorText(facts);
  const hostStatus = typeof attributes.httpStatus === "number" ? attributes.httpStatus : undefined;
  const preferred =
    typeof attributes.errorCategory === "string" &&
    attributes.errorCategory !== "other" &&
    attributes.errorCategory
      ? attributes.errorCategory
      : exitCategory(attributes.exitCode);
  const previous = preferred ?? fallback(original, hostStatus ?? textStatus(original));
  const diagnostic = diagnosis(facts, attributes, original);
  const category = preferred ?? diagnostic.category;
  if (diagnostic.source && (!preferred || preferred === diagnostic.source.kind)) {
    added.stage = diagnostic.source.stage;
    added.recovery = diagnostic.source.recovery;
  }
  const comparison = compareCategories(
    previous,
    category,
    facts.error && errorIdentity(facts.error, facts.output).code,
  );
  if (diagnostic.httpStatus !== undefined && hostStatus === undefined)
    added.httpStatus = diagnostic.httpStatus;
  if (category !== undefined && attributes.errorCategory !== category)
    added.errorCategory = category;
  if (category === undefined && attributes.errorShape === undefined) {
    if (diagnostic.text === undefined) added.errorTextMissing = true;
    else
      added.errorShape = createHmac("sha256", secret)
        .update(`error-shape:${errorTemplate(diagnostic.text)}`)
        .digest("hex")
        .slice(0, 12);
  }
  const signature =
    attributes.failure === undefined
      ? commandSignature(failureCommand(facts.name, attributes), category ?? "other")
      : refineFailureSignature(facts.name, attributes, category);
  if (signature !== undefined) added.failure = signature;
  const machine = diagnostic.machine;
  const signal = machine && {
    field: machine.field,
    key: createHmac("sha256", secret)
      .update(JSON.stringify(["failure-code", facts.name, machine.field, machine.value]))
      .digest("hex")
      .slice(0, 32),
    ...(machine.status !== undefined && { status: machine.status }),
    ...(machine.conflicting && { conflicting: true as const }),
  };
  return {
    attributes: added,
    comparison,
    signal,
    blocked: diagnostic.source?.kind === "repeat_blocked",
  };
}

export function classifyCall(
  c: Config,
  facts: ToolCallFacts,
): ToolCallClassification & {
  classification?: Observation["classification"];
  diagnostic?: Observation["diagnostic"];
  repeatBlocked?: true;
  failed: boolean;
} {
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
  const result =
    degraded === true || facts.error || facts.outcome === "failed"
      ? failureAttributes(facts, merged, hmacSecret(c))
      : undefined;
  const added = result?.attributes;
  const attributes = sanitizeAttributes(
    added
      ? {
          errorCategory: merged.errorCategory,
          failure: merged.failure,
          ...added,
          ...merged,
          ...added,
        }
      : merged,
  );
  return {
    ...(attributes && { attributes }),
    ...(result && { classification: result.comparison }),
    ...(result?.signal && { diagnostic: result.signal }),
    ...(result?.blocked && { repeatBlocked: true }),
    ...(degraded !== undefined && { degraded }),
    failed,
  };
}
