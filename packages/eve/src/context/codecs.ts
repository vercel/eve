import { CALL_TOOL_NAME, SEARCH_TOOL_NAME, SKILL_TOOL_NAME } from "#protocol/catalog-tools.js";
import type {
  AgentPromptCacheDefinition,
  AgentSessionRuntimeOverrides,
  AgentToolExposure,
  RuntimeModelReference,
} from "#shared/agent-definition.js";
import type { AuthorizationCallback } from "#shared/connection-types.js";
import type { DynamicSubagentAgentConfig } from "#shared/dynamic-agent-config.js";
import { isNonEmptyString, isPlainRecord } from "#shared/guards.js";
import { parseJsonObject, parseJsonValue, type JsonObject, type JsonValue } from "#shared/json.js";
import { EXPLICIT_REASONING_LEVELS, type AgentReasoningDefinition } from "#shared/reasoning.js";
import type { SessionAuthContext, SessionCallback } from "#shared/session-types.js";
import type { ModuleSourceRef } from "#shared/source-ref.js";
import type { StubScope, ToolStub, ToolStubOutcome } from "#shared/tool-stubs.js";
import type { AuthorizationCallbackInput } from "#harness/types.js";

const FORBIDDEN_KEYS = /*#__PURE__*/ new Set(["__proto__", "constructor", "prototype"]);
const FORBIDDEN_STUB_TOOLS = /*#__PURE__*/ new Set([
  CALL_TOOL_NAME,
  SEARCH_TOOL_NAME,
  SKILL_TOOL_NAME,
]);
const REASONING_LEVELS = /*#__PURE__*/ new Set<string>([
  "provider-default",
  ...EXPLICIT_REASONING_LEVELS,
]);
const CALLBACK_TOKEN_PREFIX = "/eve/v1/callback/";
const MAX_STUB_RULES = 100;
const MAX_JSON_DEPTH = 32;
const MAX_JSON_NODES = 20_000;

function fail(keyName: string): never {
  throw new Error(`Invalid serialized context value for "${keyName}".`);
}

function asRecord(
  value: unknown,
  keyName: string,
  allowed?: readonly string[],
): Record<string, unknown> {
  if (!isPlainRecord(value)) fail(keyName);
  const allowedSet = allowed === undefined ? undefined : new Set(allowed);
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key) || (allowedSet !== undefined && !allowedSet.has(key))) {
      fail(keyName);
    }
  }
  return value;
}

function reqStr(value: unknown, keyName: string, allowEmpty = false): string {
  if (typeof value !== "string" || (!allowEmpty && value.length === 0)) fail(keyName);
  return value;
}

function optStr(value: unknown, keyName: string, allowEmpty = false): string | undefined {
  return value === undefined ? undefined : reqStr(value, keyName, allowEmpty);
}

function optPosNum(value: unknown, keyName: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) fail(keyName);
  return value;
}

function optBool(value: unknown, keyName: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") fail(keyName);
  return value;
}

function optTrue(value: unknown, keyName: string): true | undefined {
  if (value === undefined) return undefined;
  if (value !== true) fail(keyName);
  return true;
}

function parseBoundedJson(value: unknown, keyName: string, objectOnly: true): JsonObject;
function parseBoundedJson(value: unknown, keyName: string, objectOnly?: false): JsonValue;
function parseBoundedJson(value: unknown, keyName: string, objectOnly = false): JsonValue {
  const stack: Array<{ readonly depth: number; readonly node: unknown }> = [
    { depth: 0, node: value },
  ];
  let nodes = 1;
  while (stack.length > 0) {
    const { depth, node } = stack.pop()!;
    if (depth > MAX_JSON_DEPTH) fail(keyName);
    if (Array.isArray(node)) {
      if ((nodes += node.length) > MAX_JSON_NODES) fail(keyName);
      for (const item of node) stack.push({ depth: depth + 1, node: item });
    } else if (node !== null && typeof node === "object") {
      for (const [key, child] of Object.entries(node as Record<string, unknown>)) {
        if (FORBIDDEN_KEYS.has(key) || ++nodes > MAX_JSON_NODES) fail(keyName);
        stack.push({ depth: depth + 1, node: child });
      }
    }
  }
  try {
    return objectOnly ? parseJsonObject(value) : parseJsonValue(value);
  } catch {
    fail(keyName);
  }
}

function parseStubOutcome(value: unknown, keyName: string): ToolStubOutcome {
  const rec = asRecord(value, keyName, ["response", "throw"]);
  const hasResponse = Object.hasOwn(rec, "response") && rec.response !== undefined;
  const hasThrow = Object.hasOwn(rec, "throw") && rec.throw !== undefined;
  if (hasResponse === hasThrow) fail(keyName);
  if (hasResponse) return { response: parseBoundedJson(rec.response, keyName) };
  const thrown = asRecord(rec.throw, keyName, ["message", "name"]);
  const message = reqStr(thrown.message, keyName, true);
  const name = optStr(thrown.name, keyName);
  return { throw: { message, ...(name !== undefined && { name }) } };
}

function parseStub(value: unknown, keyName: string): ToolStub {
  const rec = asRecord(value, keyName, ["id", "match", "outcome", "outcomes", "tool"]);
  const id = reqStr(rec.id, keyName);
  const tool = reqStr(rec.tool, keyName);
  const baseTool = tool.split("/").at(-1);
  if (baseTool === undefined || FORBIDDEN_STUB_TOOLS.has(baseTool)) fail(keyName);
  let match: Record<string, JsonObject | boolean> | undefined;
  if (rec.match !== undefined) {
    match = {};
    for (const [prop, constraint] of Object.entries(asRecord(rec.match, keyName))) {
      if (!isNonEmptyString(prop)) fail(keyName);
      match[prop] =
        typeof constraint === "boolean" ? constraint : parseBoundedJson(constraint, keyName, true);
    }
  }
  const hasOutcome = rec.outcome !== undefined;
  const hasOutcomes = rec.outcomes !== undefined;
  if (hasOutcome === hasOutcomes) fail(keyName);
  if (hasOutcome) {
    return {
      id,
      ...(match !== undefined && { match }),
      outcome: parseStubOutcome(rec.outcome, keyName),
      tool,
    };
  }
  if (!Array.isArray(rec.outcomes) || rec.outcomes.length === 0) fail(keyName);
  const outcomes = rec.outcomes.map((item) => parseStubOutcome(item, keyName));
  return {
    id,
    ...(match !== undefined && { match }),
    outcomes: [outcomes[0]!, ...outcomes.slice(1)],
    tool,
  };
}

export function parseStubScope(data: unknown): StubScope {
  const keyName = "eve.toolStubs";
  const rec = asRecord(data, keyName, ["agentPath", "rootSessionId", "rules", "token"]);
  const token = reqStr(rec.token, keyName);
  if (!Array.isArray(rec.rules) || rec.rules.length > MAX_STUB_RULES) fail(keyName);
  const rootSessionId = optStr(rec.rootSessionId, keyName);
  const agentPath = optStr(rec.agentPath, keyName);
  const ids = new Set<string>();
  const rules = rec.rules.map((item) => {
    const rule = parseStub(item, keyName);
    if (ids.has(rule.id)) fail(keyName);
    ids.add(rule.id);
    return rule;
  });
  return {
    ...(agentPath !== undefined && { agentPath }),
    ...(rootSessionId !== undefined && { rootSessionId }),
    rules,
    token,
  };
}

function parseSessionAuth(value: unknown, keyName: string): SessionAuthContext {
  const rec = asRecord(value, keyName, [
    "attributes",
    "authenticator",
    "issuer",
    "principalId",
    "principalType",
    "subject",
  ]);
  const authenticator = reqStr(rec.authenticator, keyName);
  const principalId = reqStr(rec.principalId, keyName, true);
  const principalType = reqStr(rec.principalType, keyName);
  const issuer = optStr(rec.issuer, keyName, true);
  const subject = optStr(rec.subject, keyName, true);
  const attributes: Record<string, string | readonly string[]> = {};
  for (const [k, v] of Object.entries(asRecord(rec.attributes, keyName))) {
    if (typeof v === "string") attributes[k] = v;
    else if (Array.isArray(v) && v.every((entry) => typeof entry === "string"))
      attributes[k] = [...v];
    else fail(keyName);
  }
  return {
    attributes,
    authenticator,
    ...(issuer !== undefined && { issuer }),
    principalId,
    principalType,
    ...(subject !== undefined && { subject }),
  };
}

export function parseAnswerResponders(
  data: unknown,
): Readonly<Record<string, SessionAuthContext | null>> {
  const keyName = "eve.answerResponders";
  const out: Record<string, SessionAuthContext | null> = {};
  for (const [responseId, responder] of Object.entries(asRecord(data, keyName))) {
    if (!isNonEmptyString(responseId)) fail(keyName);
    out[responseId] = responder === null ? null : parseSessionAuth(responder, keyName);
  }
  return out;
}

export function parseSerializedSessionCallback(data: unknown): SessionCallback {
  const keyName = "eve.sessionCallback";
  const rec = asRecord(data, keyName, ["callId", "subagentName", "token", "url"]);
  const callId = reqStr(rec.callId, keyName);
  const subagentName = reqStr(rec.subagentName, keyName);
  const token = reqStr(rec.token, keyName);
  const urlText = reqStr(rec.url, keyName);
  let url: URL;
  try {
    url = new URL(urlText);
  } catch {
    fail(keyName);
  }
  const pathname = url.pathname.replace(/^\/eve\/[a-z0-9][a-z0-9_-]*\/v1(?=\/|$)/, "/eve/v1");
  const idx = pathname.lastIndexOf(CALLBACK_TOKEN_PREFIX);
  const encoded = idx === -1 ? "" : pathname.slice(idx + CALLBACK_TOKEN_PREFIX.length);
  let decoded = "";
  if (encoded.length > 0 && !encoded.includes("/")) {
    try {
      decoded = decodeURIComponent(encoded);
    } catch {
      decoded = "";
    }
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username !== "" ||
    url.password !== "" ||
    decoded !== token
  ) {
    fail(keyName);
  }
  return { callId, subagentName, token, url: urlText };
}

function parseReasoning(value: unknown, keyName: string): AgentReasoningDefinition {
  if (typeof value !== "string" || !REASONING_LEVELS.has(value)) fail(keyName);
  return value as AgentReasoningDefinition;
}

function parseModuleSource(value: unknown, keyName: string): ModuleSourceRef {
  const rec = asRecord(value, keyName, ["exportName", "logicalPath", "sourceId", "sourceKind"]);
  if (rec.sourceKind !== "module") fail(keyName);
  const sourceId = reqStr(rec.sourceId, keyName);
  const logicalPath = reqStr(rec.logicalPath, keyName);
  if (logicalPath.includes("\0")) fail(keyName);
  const exportName = optStr(rec.exportName, keyName);
  return {
    ...(exportName !== undefined && { exportName }),
    logicalPath,
    sourceId,
    sourceKind: "module",
  };
}

function parsePromptCache(value: unknown, keyName: string): AgentPromptCacheDefinition {
  const rec = asRecord(value, keyName, ["anthropic"]);
  if (rec.anthropic === undefined) return {};
  const anthropic = asRecord(rec.anthropic, keyName, ["ttl"]);
  if (anthropic.ttl !== undefined && anthropic.ttl !== "5m" && anthropic.ttl !== "1h") {
    fail(keyName);
  }
  return { anthropic: anthropic.ttl === undefined ? {} : { ttl: anthropic.ttl } };
}

function parseModelRef(value: unknown, keyName: string): RuntimeModelReference {
  const rec = asRecord(value, keyName, [
    "contextWindowTokens",
    "credentialed",
    "dynamicBinding",
    "dynamicSlotScope",
    "dynamicToolName",
    "experimentalCacheAwareWaits",
    "gatewayAgentTag",
    "id",
    "liveModelId",
    "maxOutputTokens",
    "promptCache",
    "providerOptions",
    "reasoning",
    "source",
    "sourceField",
    "sourceModelOption",
    "sourceModelResolver",
    "sourceNodeId",
  ]);
  const id = reqStr(rec.id, keyName);
  const contextWindowTokens = optPosNum(rec.contextWindowTokens, keyName);
  const maxOutputTokens = optPosNum(rec.maxOutputTokens, keyName);
  const source = rec.source === undefined ? undefined : parseModuleSource(rec.source, keyName);
  if (rec.sourceField !== undefined && rec.sourceField !== "compaction.model") fail(keyName);
  const sourceModelOption = optStr(rec.sourceModelOption, keyName);
  const sourceModelResolver = optTrue(rec.sourceModelResolver, keyName);
  const dynamicBinding =
    rec.dynamicBinding === undefined
      ? undefined
      : parseBoundedJson(rec.dynamicBinding, keyName, true);
  const dynamicSlotScope = optStr(rec.dynamicSlotScope, keyName);
  const dynamicToolName = optStr(rec.dynamicToolName, keyName);
  let providerOptions: Record<string, JsonObject> | undefined;
  if (rec.providerOptions !== undefined) {
    providerOptions = {};
    for (const [k, v] of Object.entries(asRecord(rec.providerOptions, keyName))) {
      if (!isNonEmptyString(k)) fail(keyName);
      providerOptions[k] = parseBoundedJson(v, keyName, true);
    }
  }
  const promptCache =
    rec.promptCache === undefined ? undefined : parsePromptCache(rec.promptCache, keyName);
  const experimentalCacheAwareWaits = optBool(rec.experimentalCacheAwareWaits, keyName);
  const credentialed = optTrue(rec.credentialed, keyName);
  const gatewayAgentTag = optBool(rec.gatewayAgentTag, keyName);
  const liveModelId = optStr(rec.liveModelId, keyName);
  const reasoning =
    rec.reasoning === undefined ? undefined : parseReasoning(rec.reasoning, keyName);
  const sourceNodeId = optStr(rec.sourceNodeId, keyName);
  return {
    ...(contextWindowTokens !== undefined && { contextWindowTokens }),
    ...(credentialed !== undefined && { credentialed }),
    ...(dynamicBinding !== undefined && { dynamicBinding }),
    ...(dynamicSlotScope !== undefined && { dynamicSlotScope }),
    ...(dynamicToolName !== undefined && { dynamicToolName }),
    ...(experimentalCacheAwareWaits !== undefined && { experimentalCacheAwareWaits }),
    ...(gatewayAgentTag !== undefined && { gatewayAgentTag }),
    id,
    ...(liveModelId !== undefined && { liveModelId }),
    ...(maxOutputTokens !== undefined && { maxOutputTokens }),
    ...(promptCache !== undefined && { promptCache }),
    ...(providerOptions !== undefined && { providerOptions }),
    ...(reasoning !== undefined && { reasoning }),
    ...(source !== undefined && { source }),
    ...(rec.sourceField !== undefined && { sourceField: rec.sourceField }),
    ...(sourceModelOption !== undefined && { sourceModelOption }),
    ...(sourceModelResolver !== undefined && { sourceModelResolver }),
    ...(sourceNodeId !== undefined && { sourceNodeId }),
  };
}

export function parseDynamicSubagentAgentConfig(data: unknown): DynamicSubagentAgentConfig {
  const keyName = "eve.dynamicSubagentAgentConfig";
  const rec = asRecord(data, keyName, [
    "compaction",
    "description",
    "limits",
    "model",
    "reasoning",
    "tool",
  ]);
  const description = reqStr(rec.description, keyName, true);
  const model = parseModelRef(rec.model, keyName);
  let compaction: DynamicSubagentAgentConfig["compaction"];
  if (rec.compaction !== undefined) {
    const raw = asRecord(rec.compaction, keyName, ["model", "thresholdPercent"]);
    const cModel = raw.model === undefined ? undefined : parseModelRef(raw.model, keyName);
    const thresholdPercent = optPosNum(raw.thresholdPercent, keyName);
    if (thresholdPercent !== undefined && thresholdPercent > 100) fail(keyName);
    compaction = {
      ...(cModel !== undefined && { model: cModel }),
      ...(thresholdPercent !== undefined && { thresholdPercent }),
    };
  }
  let limits: DynamicSubagentAgentConfig["limits"];
  if (rec.limits !== undefined) {
    const raw = asRecord(rec.limits, keyName, ["sessionTimeoutMs"]);
    if (
      raw.sessionTimeoutMs !== undefined &&
      raw.sessionTimeoutMs !== false &&
      (typeof raw.sessionTimeoutMs !== "number" ||
        !Number.isFinite(raw.sessionTimeoutMs) ||
        raw.sessionTimeoutMs < 0)
    ) {
      fail(keyName);
    }
    limits = raw.sessionTimeoutMs === undefined ? {} : { sessionTimeoutMs: raw.sessionTimeoutMs };
  }
  const reasoning =
    rec.reasoning === undefined ? undefined : parseReasoning(rec.reasoning, keyName);
  let tool: AgentToolExposure | undefined;
  if (rec.tool !== undefined) {
    if (typeof rec.tool !== "boolean" && rec.tool !== "deferred") fail(keyName);
    tool = rec.tool;
  }
  return {
    ...(compaction !== undefined && { compaction }),
    description,
    ...(limits !== undefined && { limits }),
    model,
    ...(reasoning !== undefined && { reasoning }),
    ...(tool !== undefined && { tool }),
  };
}

export function parseAgentSessionRuntimeOverrides(data: unknown): AgentSessionRuntimeOverrides {
  const keyName = "eve.agentSessionRuntimeOverrides";
  const rec = asRecord(data, keyName, ["model", "reasoning"]);
  const model = rec.model === undefined ? undefined : parseModelRef(rec.model, keyName);
  const reasoning =
    rec.reasoning === undefined ? undefined : parseReasoning(rec.reasoning, keyName);
  return {
    ...(model !== undefined && { model }),
    ...(reasoning !== undefined && { reasoning }),
  };
}

export function parseConnectionApprovalPins(
  data: unknown,
  maxPins: number,
): Readonly<Record<string, string>> {
  const keyName = "eve.connectionApprovalPins";
  const entries = Object.entries(asRecord(data, keyName));
  if (entries.length > maxPins) fail(keyName);
  const out: Record<string, string> = {};
  for (const [callId, instanceId] of entries) {
    if (!isNonEmptyString(callId) || typeof instanceId !== "string") fail(keyName);
    out[callId] = instanceId;
  }
  return out;
}

export function parseRelayedAuthorizationCallbacks(
  data: unknown,
): readonly AuthorizationCallbackInput[] {
  const keyName = "eve.relayedAuthorizationCallbacks";
  if (!Array.isArray(data)) fail(keyName);
  const seen = new Set<string>();
  const out: AuthorizationCallbackInput[] = [];
  for (const item of data) {
    const rec = asRecord(item, keyName, ["attemptId", "callback", "connectionName", "source"]);
    const attemptId = reqStr(rec.attemptId, keyName);
    const connectionName = reqStr(rec.connectionName, keyName);
    let source: AuthorizationCallbackInput["source"];
    if (rec.source !== undefined) {
      if (rec.source !== "external" && rec.source !== "internal") fail(keyName);
      source = rec.source;
    }
    const cbRec = asRecord(rec.callback, keyName, ["body", "method", "params"]);
    const method = reqStr(cbRec.method, keyName);
    const body = optStr(cbRec.body, keyName, true);
    const params: Record<string, string> = {};
    for (const [k, v] of Object.entries(asRecord(cbRec.params, keyName))) {
      if (typeof v !== "string") fail(keyName);
      params[k] = v;
    }
    if (seen.has(attemptId)) continue;
    seen.add(attemptId);
    const callback: AuthorizationCallback = {
      ...(body !== undefined && { body }),
      method,
      params,
    };
    out.push({
      attemptId,
      callback,
      connectionName,
      ...(source !== undefined && { source }),
    });
  }
  return out;
}
