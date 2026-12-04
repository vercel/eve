import { normalizeApproval } from "#internal/authored-definition/approval.js";
import type { ConnectionWebhooks } from "#public/definitions/connections/events.js";
import type { McpClientConnectionDefinition } from "#public/definitions/connections/mcp.js";
import type { OpenAPIConnectionDefinition } from "#public/definitions/connections/openapi.js";
import type {
  ConnectionToolCallDefinition,
  ProvidedArgumentsDefinition,
} from "#public/definitions/connections/tool-call.js";
import type { ChannelSubscriptionsDefinition } from "#shared/channel-subscriptions.js";
import type {
  ConnectionAuthDefinition,
  HeadersDefinition,
  ToolFilterDefinition,
} from "#shared/connection-types.js";
import type { WebhookMethod } from "#shared/webhook-events.js";
import { normalizeAuthorizationSpec } from "#shared/validate-authorization.js";
import { expectObjectRecord, expectOnlyKnownKeys } from "#internal/authored-module.js";
import { parseJsonValue } from "#shared/json.js";

const KNOWN_TOP_LEVEL_KEYS = [
  "approval",
  "auth",
  "description",
  "forwardPrincipal",
  "experimental",
  "headers",
  "instanceKey",
  "protocolVersionDiscovery",
  "toolCall",
  "tools",
  "url",
] as const;
const KNOWN_OPENAPI_TOP_LEVEL_KEYS = [
  "approval",
  "auth",
  "baseUrl",
  "description",
  "experimental",
  "headers",
  "instanceKey",
  "operations",
  "spec",
  "toolCall",
] as const;
const KNOWN_WEBHOOKS_KEYS = [
  "handle",
  "methods",
  "parse",
  "subscriptions",
  "trigger",
  "verify",
] as const;
const KNOWN_SUBSCRIPTIONS_KEYS = ["catalog", "onEvent", "onSubscribe"] as const;
const VALID_WEBHOOK_METHODS = new Set<WebhookMethod>(["POST", "GET"]);
const KNOWN_AUTHORIZATION_KEYS = [
  "completeAuthorization",
  "credentialOwner",
  "displayName",
  "evict",
  "getToken",
  "principalType",
  "startAuthorization",
  "vercelConnect",
] as const;
const KNOWN_TOOL_CALL_KEYS = ["providedArguments", "toModelOutput"] as const;

export function normalizeMcpClientConnectionDefinition(
  value: unknown,
  message: string,
): McpClientConnectionDefinition {
  const record = expectObjectRecord(value, message);
  expectOnlyKnownKeys(record, KNOWN_TOP_LEVEL_KEYS, message);

  validateUrl(record, message);
  validateDescription(record, message);
  validateInstanceKey(record, message);

  const authorization = normalizeAuthorization(record, message);
  const headers = normalizeHeaders(record, message);
  const toolCall = normalizeConnectionToolCall(record, message);
  const tools = normalizeToolFilter(record, message);

  if (authorization !== undefined && headers !== undefined && typeof headers !== "function") {
    const headerKeys = Object.keys(headers as Record<string, unknown>);
    if (headerKeys.some((k) => k.toLowerCase() === "authorization")) {
      throw new Error(
        `${message} "headers" must not include an "Authorization" key when "auth" is also provided.`,
      );
    }
  }

  const result: {
    -readonly [K in keyof McpClientConnectionDefinition]: McpClientConnectionDefinition[K];
  } = {
    description: record.description as string,
    url: record.url as string,
  };

  const experimental =
    record.experimental === undefined
      ? undefined
      : expectObjectRecord(record.experimental, `${message} experimental must be an object.`);
  if (experimental !== undefined)
    expectOnlyKnownKeys(experimental, ["events", "webhooks"], message);
  if (experimental?.events !== undefined && experimental?.webhooks !== undefined) {
    throw new Error(
      `${message} A connection cannot set both "experimental.events" and "experimental.webhooks".`,
    );
  }
  if (experimental?.events !== undefined) {
    const events = expectObjectRecord(
      experimental.events,
      `${message} experimental.events must be an object.`,
    );
    expectOnlyKnownKeys(events, ["onEvent", "onGap", "onTerminated"], message);
    if (
      typeof events.onEvent !== "function" ||
      (events.onGap !== undefined && typeof events.onGap !== "function") ||
      (events.onTerminated !== undefined && typeof events.onTerminated !== "function")
    ) {
      throw new Error(
        `${message} experimental.events requires onEvent; onGap and onTerminated must be functions when provided.`,
      );
    }
    if (
      authorization === undefined ||
      typeof authorization === "function" ||
      authorization.vercelConnect?.experimental_events === undefined
    ) {
      throw new Error(
        `${message} experimental.events requires a static Connect auth provider with the events bridge.`,
      );
    }
    type Events = NonNullable<NonNullable<McpClientConnectionDefinition["experimental"]>["events"]>;
    result.experimental = {
      events: {
        onEvent: events.onEvent as Events["onEvent"],
        onGap: events.onGap as Events["onGap"],
        onTerminated: events.onTerminated as Events["onTerminated"],
      },
    };
  }
  if (experimental?.webhooks !== undefined) {
    result.experimental = {
      webhooks: normalizeConnectionWebhooks(experimental.webhooks, message, authorization),
    };
  }

  if (record.protocolVersionDiscovery !== undefined) {
    if (typeof record.protocolVersionDiscovery !== "boolean") {
      throw new Error(`${message} "protocolVersionDiscovery" must be a boolean.`);
    }
    result.protocolVersionDiscovery = record.protocolVersionDiscovery;
  }

  if (record.forwardPrincipal !== undefined) {
    if (typeof record.forwardPrincipal !== "boolean") {
      throw new Error(`${message} "forwardPrincipal" must be a boolean.`);
    }
    result.forwardPrincipal = record.forwardPrincipal;
  }

  if (record.instanceKey !== undefined) {
    result.instanceKey = record.instanceKey as string;
  }

  if (authorization !== undefined) {
    result.auth = authorization;
  }
  if (headers !== undefined) {
    result.headers = headers;
  }
  if (toolCall !== undefined) {
    result.toolCall = toolCall;
  }
  if (tools !== undefined) {
    result.tools = tools;
  }

  if (record.approval !== undefined) {
    result.approval = normalizeApproval(record.approval, message);
  }

  return result;
}

function normalizeConnectionToolCall(
  record: Record<string, unknown>,
  message: string,
): ConnectionToolCallDefinition | undefined {
  if (record.toolCall === undefined) {
    return undefined;
  }

  const toolCall = expectObjectRecord(
    record.toolCall,
    `${message} The "toolCall" field must be a plain object.`,
  );
  expectOnlyKnownKeys(toolCall, KNOWN_TOOL_CALL_KEYS, `${message} The "toolCall" field`);

  const result: {
    -readonly [K in keyof ConnectionToolCallDefinition]: ConnectionToolCallDefinition[K];
  } = {};
  if (toolCall.providedArguments !== undefined) {
    result.providedArguments = normalizeProvidedArguments(toolCall.providedArguments, message);
  }
  if (toolCall.toModelOutput !== undefined) {
    if (typeof toolCall.toModelOutput !== "function") {
      throw new Error(`${message} The "toolCall.toModelOutput" field must be a function.`);
    }
    result.toModelOutput = toolCall.toModelOutput as ConnectionToolCallDefinition["toModelOutput"];
  }
  return result;
}

function normalizeProvidedArguments(value: unknown, message: string): ProvidedArgumentsDefinition {
  const providedArguments = expectObjectRecord(
    value,
    `${message} The "toolCall.providedArguments" field must be a plain object.`,
  );

  for (const [key, provided] of Object.entries(providedArguments)) {
    if (typeof provided === "function") {
      continue;
    }
    if (
      typeof provided === "object" &&
      provided !== null &&
      typeof (provided as { then?: unknown }).then === "function"
    ) {
      continue;
    }
    try {
      parseJsonValue(provided);
    } catch {
      throw new Error(
        `${message} The "toolCall.providedArguments.${key}" value must be JSON-serializable, a Promise, or a function.`,
      );
    }
  }

  return providedArguments as ProvidedArgumentsDefinition;
}

export function normalizeOpenApiConnectionDefinition(
  value: unknown,
  message: string,
): OpenAPIConnectionDefinition {
  const record = expectObjectRecord(value, message);
  expectOnlyKnownKeys(record, KNOWN_OPENAPI_TOP_LEVEL_KEYS, message);

  validateSpec(record, message);
  validateBaseUrl(record, message);
  validateDescription(record, message);
  validateInstanceKey(record, message);

  const authorization = normalizeAuthorization(record, message);
  const headers = normalizeHeaders(record, message);
  const operations = normalizeFilterField(record, "operations", message);
  const toolCall = normalizeConnectionToolCall(record, message);

  if (authorization !== undefined && headers !== undefined && typeof headers !== "function") {
    const headerKeys = Object.keys(headers as Record<string, unknown>);
    if (headerKeys.some((k) => k.toLowerCase() === "authorization")) {
      throw new Error(
        `${message} "headers" must not include an "Authorization" key when "auth" is also provided.`,
      );
    }
  }

  const result: {
    -readonly [K in keyof OpenAPIConnectionDefinition]: OpenAPIConnectionDefinition[K];
  } = {
    description: record.description as string,
    spec: record.spec as OpenAPIConnectionDefinition["spec"],
  };

  if (record.baseUrl !== undefined) {
    result.baseUrl = record.baseUrl as string;
  }

  if (record.instanceKey !== undefined) {
    result.instanceKey = record.instanceKey as string;
  }

  if (authorization !== undefined) {
    result.auth = authorization;
  }
  if (headers !== undefined) {
    result.headers = headers;
  }
  if (toolCall !== undefined) {
    result.toolCall = toolCall;
  }
  if (operations !== undefined) {
    result.operations = operations;
  }

  const experimental =
    record.experimental === undefined
      ? undefined
      : expectObjectRecord(record.experimental, `${message} experimental must be an object.`);
  if (experimental !== undefined) {
    expectOnlyKnownKeys(experimental, ["webhooks"], message);
    if (experimental.webhooks !== undefined) {
      result.experimental = {
        webhooks: normalizeConnectionWebhooks(experimental.webhooks, message, authorization),
      };
    }
  }

  if (record.approval !== undefined) {
    result.approval = normalizeApproval(record.approval, message);
  }

  return result;
}

export function normalizeConnectionWebhooks(
  value: unknown,
  message: string,
  authorization?: ConnectionAuthDefinition,
): ConnectionWebhooks {
  const webhooks = expectObjectRecord(
    value,
    `${message} experimental.webhooks must be a plain object.`,
  );
  expectOnlyKnownKeys(webhooks, KNOWN_WEBHOOKS_KEYS, `${message} experimental.webhooks`);
  if (typeof webhooks.handle !== "function") {
    throw new Error(`${message} experimental.webhooks requires a "handle" function.`);
  }
  const isConnectTrigger = webhooks.trigger === "connect";
  if (webhooks.trigger !== undefined && !isConnectTrigger) {
    throw new Error(
      `${message} experimental.webhooks.trigger only accepts "connect", got ${JSON.stringify(webhooks.trigger)}.`,
    );
  }
  if (isConnectTrigger) {
    if (webhooks.verify !== undefined) {
      throw new Error(
        `${message} experimental.webhooks cannot set both "trigger: \\"connect\\"" and "verify"; provide "parse" instead.`,
      );
    }
    if (typeof webhooks.parse !== "function") {
      throw new Error(
        `${message} experimental.webhooks with trigger "connect" requires a "parse" function.`,
      );
    }
    if (
      authorization === undefined ||
      typeof authorization === "function" ||
      authorization.vercelConnect === undefined
    ) {
      throw new Error(
        `${message} experimental.webhooks with trigger "connect" requires a static Connect auth provider.`,
      );
    }
  } else {
    if (webhooks.parse !== undefined) {
      throw new Error(
        `${message} experimental.webhooks.parse is only valid with trigger: "connect"; provide "verify" instead.`,
      );
    }
    if (typeof webhooks.verify !== "function") {
      throw new Error(`${message} experimental.webhooks requires a "verify" function.`);
    }
  }
  let methods: readonly WebhookMethod[] | undefined;
  if (webhooks.methods !== undefined) {
    if (!Array.isArray(webhooks.methods) || webhooks.methods.length === 0) {
      throw new Error(
        `${message} experimental.webhooks.methods must be a non-empty array of "POST" or "GET".`,
      );
    }
    const deduped: WebhookMethod[] = [];
    for (const entry of webhooks.methods) {
      if (typeof entry !== "string" || !VALID_WEBHOOK_METHODS.has(entry as WebhookMethod)) {
        throw new Error(
          `${message} experimental.webhooks.methods only accepts "POST" and "GET", got ${JSON.stringify(entry)}.`,
        );
      }
      if (!deduped.includes(entry as WebhookMethod)) deduped.push(entry as WebhookMethod);
    }
    methods = deduped;
  }
  let subscriptions: ChannelSubscriptionsDefinition | undefined;
  if (webhooks.subscriptions !== undefined) {
    const subs = expectObjectRecord(
      webhooks.subscriptions,
      `${message} experimental.webhooks.subscriptions must be a plain object.`,
    );
    expectOnlyKnownKeys(
      subs,
      KNOWN_SUBSCRIPTIONS_KEYS,
      `${message} experimental.webhooks.subscriptions`,
    );
    if (typeof subs.catalog !== "function" && !Array.isArray(subs.catalog)) {
      throw new Error(
        `${message} experimental.webhooks.subscriptions requires "catalog" (an array or function).`,
      );
    }
    if (typeof subs.onEvent !== "function") {
      throw new Error(
        `${message} experimental.webhooks.subscriptions requires an "onEvent" function.`,
      );
    }
    if (subs.onSubscribe !== undefined && typeof subs.onSubscribe !== "function") {
      throw new Error(
        `${message} experimental.webhooks.subscriptions.onSubscribe must be a function when provided.`,
      );
    }
    subscriptions = {
      catalog: subs.catalog as ChannelSubscriptionsDefinition["catalog"],
      onEvent: subs.onEvent as ChannelSubscriptionsDefinition["onEvent"],
      onSubscribe: subs.onSubscribe as ChannelSubscriptionsDefinition["onSubscribe"],
    };
  }
  if (isConnectTrigger) {
    const normalized: {
      trigger: "connect";
      parse: Extract<ConnectionWebhooks, { trigger: "connect" }>["parse"];
      handle: ConnectionWebhooks["handle"];
      methods?: readonly WebhookMethod[];
      subscriptions?: ChannelSubscriptionsDefinition;
    } = {
      trigger: "connect",
      parse: webhooks.parse as Extract<ConnectionWebhooks, { trigger: "connect" }>["parse"],
      handle: webhooks.handle as ConnectionWebhooks["handle"],
    };
    if (methods !== undefined) normalized.methods = methods;
    if (subscriptions !== undefined) normalized.subscriptions = subscriptions;
    return normalized;
  }
  const normalized: {
    verify: Extract<ConnectionWebhooks, { verify: unknown }>["verify"];
    handle: ConnectionWebhooks["handle"];
    methods?: readonly WebhookMethod[];
    subscriptions?: ChannelSubscriptionsDefinition;
  } = {
    verify: webhooks.verify as Extract<ConnectionWebhooks, { verify: unknown }>["verify"],
    handle: webhooks.handle as ConnectionWebhooks["handle"],
  };
  if (methods !== undefined) normalized.methods = methods;
  if (subscriptions !== undefined) normalized.subscriptions = subscriptions;
  return normalized;
}

function validateSpec(record: Record<string, unknown>, message: string): void {
  const spec = record.spec;
  if (typeof spec === "string") {
    if (!URL.canParse(spec)) {
      throw new Error(`${message} The "spec" field must be a valid URL when provided as a string.`);
    }
    const parsed = new URL(spec);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error(
        `${message} The "spec" URL must use the http or https protocol, got "${parsed.protocol}".`,
      );
    }
    return;
  }
  if (typeof spec !== "object" || spec === null || Array.isArray(spec)) {
    throw new Error(
      `${message} The "spec" field must be a URL string or an inline OpenAPI document object.`,
    );
  }
}

function validateBaseUrl(record: Record<string, unknown>, message: string): void {
  if (record.baseUrl === undefined) {
    return;
  }
  if (typeof record.baseUrl !== "string" || !URL.canParse(record.baseUrl)) {
    throw new Error(`${message} The "baseUrl" field must be a valid URL when provided.`);
  }

  const parsed = new URL(record.baseUrl);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(
      `${message} The "baseUrl" field must use the http or https protocol, got "${parsed.protocol}".`,
    );
  }
}

function validateUrl(record: Record<string, unknown>, message: string): void {
  if (typeof record.url !== "string" || !URL.canParse(record.url)) {
    throw new Error(`${message} The "url" field must be a valid URL.`);
  }

  const parsed = new URL(record.url);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(
      `${message} The "url" field must use the http or https protocol, got "${parsed.protocol}".`,
    );
  }
}

function validateDescription(record: Record<string, unknown>, message: string): void {
  if (typeof record.description !== "string" || record.description.length === 0) {
    throw new Error(`${message} The "description" field must be a non-empty string.`);
  }
}

function validateInstanceKey(record: Record<string, unknown>, message: string): void {
  if (record.instanceKey === undefined) return;
  if (typeof record.instanceKey !== "string" || record.instanceKey.length === 0) {
    throw new Error(`${message} The "instanceKey" field must be a non-empty string.`);
  }
}

function normalizeAuthorization(
  record: Record<string, unknown>,
  message: string,
): ConnectionAuthDefinition | undefined {
  if (record.auth === undefined) {
    return undefined;
  }

  if (typeof record.auth === "function") {
    return record.auth as ConnectionAuthDefinition;
  }

  const auth = expectObjectRecord(
    record.auth,
    `${message} The "auth" field must be an object with a "getToken" method or a function.`,
  );
  expectOnlyKnownKeys(auth, KNOWN_AUTHORIZATION_KEYS, `${message} The "auth" field`);

  return normalizeAuthorizationSpec(auth, message);
}

function normalizeHeaders(
  record: Record<string, unknown>,
  message: string,
): HeadersDefinition | undefined {
  if (record.headers === undefined) {
    return undefined;
  }

  if (typeof record.headers === "function") {
    return record.headers as HeadersDefinition;
  }

  if (
    typeof record.headers !== "object" ||
    record.headers === null ||
    Array.isArray(record.headers)
  ) {
    throw new Error(`${message} The "headers" field must be a plain object or a function.`);
  }

  const headersRecord = record.headers as Record<string, unknown>;

  for (const [key, val] of Object.entries(headersRecord)) {
    const valType = typeof val;
    if (valType !== "string" && valType !== "function" && valType !== "object") {
      throw new Error(
        `${message} The "headers.${key}" value must be a string, Promise, or function.`,
      );
    }
    if (
      valType === "object" &&
      (val === null || typeof (val as { then?: unknown }).then !== "function")
    ) {
      throw new Error(
        `${message} The "headers.${key}" value must be a string, Promise, or function.`,
      );
    }
  }

  return headersRecord as HeadersDefinition;
}

function normalizeToolFilter(
  record: Record<string, unknown>,
  message: string,
): ToolFilterDefinition | undefined {
  return normalizeFilterField(record, "tools", message);
}

function normalizeFilterField(
  record: Record<string, unknown>,
  fieldName: "tools" | "operations",
  message: string,
): ToolFilterDefinition | undefined {
  const value = record[fieldName];
  if (value === undefined) {
    return undefined;
  }

  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${message} The "${fieldName}" field must specify either "allow" or "block".`);
  }

  const filterRecord = value as Record<string, unknown>;

  const hasAllow = "allow" in filterRecord;
  const hasBlock = "block" in filterRecord;

  if (hasAllow && hasBlock) {
    throw new Error(
      `${message} The "${fieldName}" field must specify either "allow" or "block", not both.`,
    );
  }

  if (!hasAllow && !hasBlock) {
    throw new Error(`${message} The "${fieldName}" field must specify either "allow" or "block".`);
  }

  if (hasAllow) {
    validateStringArray(filterRecord.allow, `${message} The "${fieldName}.allow"`);
    return { allow: filterRecord.allow as readonly string[] };
  }

  validateStringArray(filterRecord.block, `${message} The "${fieldName}.block"`);
  return { block: filterRecord.block as readonly string[] };
}

function validateStringArray(value: unknown, label: string): void {
  if (!Array.isArray(value)) {
    throw new Error(`${label} field must be an array of strings.`);
  }
  for (let i = 0; i < value.length; i++) {
    if (typeof value[i] !== "string") {
      throw new Error(`${label}[${i}] must be a string.`);
    }
  }
}
