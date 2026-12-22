import { createLogger } from "#context/logging.js";
import type { ResolvedConnectionDefinition } from "#runtime/types.js";
import { resolveHeaders } from "#connections/runtime/mcp-client.js";
import {
  omitProvidedArgumentsFromSchema,
  resolveProvidedArguments,
} from "#connections/runtime/provided-arguments.js";
import {
  declaredOperationId,
  HTTP_METHODS,
  isJsonMediaType,
  type OpenApiOperation,
  operationDescription,
  operationName,
  successResponseSchema,
  uniqueName,
} from "#connections/runtime/openapi-operations.js";
import {
  buildInputSchema,
  buildOutputSchema,
  createSchemaConverter,
  deref,
  isArray,
  type OpenApiParameter,
  type OpenApiRequestBody,
  type SchemaConverter,
} from "#connections/runtime/openapi-schema.js";
import { applySecurity, resolveSecurity } from "#connections/runtime/openapi-security.js";
import { extractServerUrl, parseSpecDocument } from "#connections/runtime/openapi-spec.js";
import type {
  ConnectionClient,
  ConnectionToolExecuteOptions,
  ConnectionToolMetadata,
} from "#shared/connection-types.js";
import {
  type ConfiguredDestinationRequestInit,
  REDIRECT_STATUSES,
  requestConfiguredDestination,
  requestPublicDestination,
  ResponseTooLargeError,
  UnsafeDestinationError,
} from "#execution/public-destination.js";
import { isObject } from "#shared/guards.js";
import { parseJsonObject, type JsonObject } from "#shared/json.js";
import { isBlockedDestinationHost, isLoopbackHostname } from "#shared/network-address.js";

const log = createLogger("runtime.connections.openapi-client");

const MAX_SPEC_BYTES = 5 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const SPEC_FETCH_TIMEOUT_MS = 30_000;
const OAS_RESERVED_HEADERS = new Set(["accept", "content-type", "authorization"]);
const ALWAYS_PROTECTED_HEADERS = new Set(["accept", "content-type", "authorization", "host"]);
const RFC7230_TOKEN_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const HEADER_VALUE_FORBIDDEN_PATTERN = /[\r\n\0]/;
const utf8Decoder = new TextDecoder();

type SchemaConvert = SchemaConverter["convert"];

type BaseUrlTransport =
  | { readonly kind: "explicit" }
  | {
      readonly kind: "configured";
      readonly pinnedAddresses?: ConfiguredDestinationRequestInit["pinnedAddresses"];
    }
  | { readonly kind: "public"; readonly allowLoopback: boolean };

interface OpenApiToolCache {
  readonly metadata: readonly ConnectionToolMetadata[];
  readonly operations: ReadonlyMap<string, OpenApiOperation>;
  readonly baseUrl: string;
  readonly baseUrlTransport: BaseUrlTransport;
}

const SWAGGER_PARAMETER_SCHEMA_KEYS = [
  "default",
  "enum",
  "exclusiveMaximum",
  "exclusiveMinimum",
  "format",
  "items",
  "maximum",
  "maxItems",
  "maxLength",
  "minimum",
  "minItems",
  "minLength",
  "multipleOf",
  "pattern",
  "type",
  "uniqueItems",
] as const;

interface OpenApiToolResult {
  readonly status: number;
  readonly statusText: string;
  readonly body: unknown;
  location?: string;
}

export class OpenApiConnectionClient implements ConnectionClient {
  #toolsPromise: Promise<OpenApiToolCache> | undefined;
  #tools: OpenApiToolCache | undefined;
  #generation = 0;
  #closeController = new AbortController();
  #connection: ResolvedConnectionDefinition;

  constructor(connection: ResolvedConnectionDefinition) {
    this.#connection = connection;
  }

  async connect(): Promise<OpenApiToolCache> {
    return this.#ensureTools();
  }

  async getToolMetadata(): Promise<readonly ConnectionToolMetadata[]> {
    const cache = await this.#ensureTools();
    return cache.metadata;
  }

  async executeTool(
    toolName: string,
    args: unknown,
    options: ConnectionToolExecuteOptions,
  ): Promise<OpenApiToolResult> {
    const cache = await this.#ensureTools();
    const operation = cache.operations.get(toolName);
    if (operation === undefined) {
      throw new Error(
        `Tool "${toolName}" not found in connection "${this.#connection.connectionName}".`,
      );
    }
    return this.#request(
      operation,
      cache.baseUrl,
      cache.baseUrlTransport,
      isObject(args) ? args : {},
      {
        abortSignal: options.abortSignal,
        callId: options.callId,
      },
    );
  }

  async close(): Promise<void> {
    this.#generation += 1;
    this.#closeController.abort();
    this.#closeController = new AbortController();
    this.#toolsPromise = undefined;
    this.#tools = undefined;
  }

  async #ensureTools(): Promise<OpenApiToolCache> {
    if (this.#tools !== undefined) {
      return this.#tools;
    }
    if (this.#toolsPromise !== undefined) {
      return this.#toolsPromise;
    }
    const generation = this.#generation;
    const closeSignal = this.#closeController.signal;
    const pending = this.#buildTools(closeSignal);
    this.#toolsPromise = pending;
    try {
      const built = await pending;
      if (this.#generation === generation) {
        this.#tools = built;
      }
      return built;
    } catch (error) {
      if (this.#toolsPromise === pending) {
        this.#toolsPromise = undefined;
      }
      throw error;
    }
  }

  async #buildTools(closeSignal: AbortSignal): Promise<OpenApiToolCache> {
    const { allowPrivateBaseUrl, document, pinnedAddresses } =
      await this.#loadDocument(closeSignal);
    const { baseUrl, transport: baseUrlTransport } = this.#resolveBaseUrl(
      document,
      allowPrivateBaseUrl,
      pinnedAddresses,
    );
    const operations = this.#extractOperations(document);

    const metadata: ConnectionToolMetadata[] = [];
    const operationMap = new Map<string, OpenApiOperation>();
    const providedArgumentNames = Object.keys(this.#connection.toolCall?.providedArguments ?? {});

    for (const operation of operations) {
      let inputSchema: JsonObject;
      try {
        inputSchema = parseJsonObject(
          omitProvidedArgumentsFromSchema(operation.inputSchema, providedArgumentNames),
        );
      } catch (error) {
        this.#warnInvalidInputSchema(operation.toolName, error);
        continue;
      }

      operationMap.set(operation.toolName, operation);
      metadata.push({
        description: operation.description,
        inputSchema,
        name: operation.toolName,
        ...(operation.operationId !== undefined && { operationId: operation.operationId }),
        ...(operation.outputSchema !== undefined && { outputSchema: operation.outputSchema }),
      });
    }

    return { metadata, operations: operationMap, baseUrl, baseUrlTransport };
  }

  #warnInvalidInputSchema(toolName: string, error: unknown): void {
    log.warn("omitting OpenAPI operation with an invalid input schema", {
      connectionName: this.#connection.connectionName,
      error,
      toolName,
    });
  }

  #resolveBaseUrl(
    document: Record<string, unknown>,
    allowPrivateSpecOrigin: boolean,
    pinnedSpecAddresses: ConfiguredDestinationRequestInit["pinnedAddresses"],
  ): { readonly baseUrl: string; readonly transport: BaseUrlTransport } {
    const explicit = this.#connection.url;
    const hasExplicit = typeof explicit === "string" && explicit.trim().length > 0;
    const baseUrl = hasExplicit ? explicit : extractServerUrl(document, this.#connection.spec);
    if (baseUrl === undefined) {
      throw new Error(
        `OpenAPI connection "${this.#connection.connectionName}" has no base URL: set "baseUrl" or ensure the document declares an absolute "servers" entry or Swagger "host".`,
      );
    }
    const spec = this.#connection.spec;
    const specIsInline = typeof spec !== "string";
    const specUrl = specIsInline ? null : URL.parse(spec);
    const baseParsed = URL.parse(baseUrl);
    const sameOriginAsSpec =
      specUrl !== null && baseParsed !== null && baseParsed.origin === specUrl.origin;
    const allowLoopback =
      hasExplicit || specIsInline || (specUrl !== null && isLoopbackHostname(specUrl.hostname));
    const allowPrivateHosts =
      hasExplicit || specIsInline || (sameOriginAsSpec && allowPrivateSpecOrigin);
    assertSecureUrl(baseUrl, this.#connection.connectionName, "base", {
      allowLoopback,
      allowPrivateHosts,
    });
    const transport: BaseUrlTransport = hasExplicit
      ? { kind: "explicit" }
      : specIsInline || (sameOriginAsSpec && allowPrivateSpecOrigin)
        ? {
            kind: "configured",
            ...(sameOriginAsSpec &&
              pinnedSpecAddresses !== undefined && { pinnedAddresses: pinnedSpecAddresses }),
          }
        : { kind: "public", allowLoopback };
    return { baseUrl, transport };
  }

  async #loadDocument(closeSignal: AbortSignal): Promise<{
    readonly allowPrivateBaseUrl: boolean;
    readonly document: Record<string, unknown>;
    readonly pinnedAddresses?: ConfiguredDestinationRequestInit["pinnedAddresses"];
  }> {
    const spec = this.#connection.spec;
    if (spec === undefined) {
      throw new Error(
        `OpenAPI connection "${this.#connection.connectionName}" is missing its "spec" source.`,
      );
    }

    if (typeof spec !== "string") {
      return { allowPrivateBaseUrl: true, document: spec };
    }

    const sanitizedSpec = formatSanitizedUrl(spec);
    const initialUrl = assertSecureUrl(spec, this.#connection.connectionName, "spec", {
      allowLoopback: true,
      allowPrivateHosts: true,
    });
    const allowLoopbackRedirects = isLoopbackHostname(initialUrl.hostname);
    const signal = AbortSignal.any([closeSignal, AbortSignal.timeout(SPEC_FETCH_TIMEOUT_MS)]);

    const { allowPrivateBaseUrl, pinnedAddresses, response } = await fetchSpecDocument(
      initialUrl,
      this.#connection.connectionName,
      signal,
      allowLoopbackRedirects,
    );
    if (response.redirected) {
      const redirectedUrl = URL.parse(response.url);
      assertSecureUrl(response.url, this.#connection.connectionName, "spec", {
        allowLoopback: allowLoopbackRedirects,
        allowPrivateHosts:
          allowPrivateBaseUrl &&
          redirectedUrl !== null &&
          redirectedUrl.origin === initialUrl.origin,
      });
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(
        `OpenAPI connection "${this.#connection.connectionName}" failed to fetch its spec from "${sanitizedSpec}": HTTP ${response.status}.`,
      );
    }

    const text = await readBoundedText(
      response,
      MAX_SPEC_BYTES,
      `OpenAPI connection "${this.#connection.connectionName}" spec at "${sanitizedSpec}" exceeds the ${MAX_SPEC_BYTES}-byte size limit.`,
    );
    let parsed: unknown;
    try {
      parsed = parseSpecDocument(text);
    } catch (error) {
      throw new Error(
        `OpenAPI connection "${this.#connection.connectionName}" spec at "${sanitizedSpec}" could not be parsed as JSON or YAML: ${String(error)}`,
      );
    }
    if (!isObject(parsed)) {
      throw new Error(
        `OpenAPI connection "${this.#connection.connectionName}" spec at "${sanitizedSpec}" is not an OpenAPI document object.`,
      );
    }
    return {
      allowPrivateBaseUrl,
      document: parsed,
      ...(pinnedAddresses !== undefined && { pinnedAddresses }),
    };
  }

  #extractOperations(document: Record<string, unknown>): OpenApiOperation[] {
    const paths = document.paths;
    if (!isObject(paths)) {
      return [];
    }

    const operations: OpenApiOperation[] = [];
    const usedNames = new Set<string>();

    for (const [pathTemplate, pathItemValue] of Object.entries(paths)) {
      if (!isObject(pathItemValue)) {
        continue;
      }
      const sharedParams = isArray(pathItemValue.parameters) ? pathItemValue.parameters : [];

      for (const method of HTTP_METHODS) {
        const operationValue = pathItemValue[method];
        if (!isObject(operationValue)) {
          continue;
        }

        const toolName = uniqueName(operationName(operationValue, method, pathTemplate), usedNames);

        const opParams = isArray(operationValue.parameters) ? operationValue.parameters : [];
        const rawParameters = [...sharedParams, ...opParams];
        const { convert, defs } = createSchemaConverter(document);
        let parameters: OpenApiParameter[];
        let requestBody: OpenApiRequestBody | undefined;
        try {
          parameters = this.#resolveParameters(document, rawParameters, convert);
          requestBody = this.#resolveRequestBody(
            document,
            operationValue.requestBody,
            rawParameters,
            convert,
          );
        } catch (error) {
          this.#warnInvalidInputSchema(toolName, error);
          continue;
        }

        operations.push({
          toolName,
          operationId: declaredOperationId(operationValue),
          method,
          pathTemplate,
          description: operationDescription(operationValue),
          parameters,
          requestBody,
          inputSchema: buildInputSchema(parameters, requestBody, defs),
          outputSchema: this.#resolveOutputSchema(document, operationValue),
          security: resolveSecurity(document, operationValue),
        });
      }
    }

    return operations;
  }

  #resolveOutputSchema(
    document: Record<string, unknown>,
    operation: Record<string, unknown>,
  ): JsonObject | undefined {
    const body = successResponseSchema(document, operation);
    if (body === undefined) {
      return undefined;
    }
    const { convert, defs } = createSchemaConverter(document);
    try {
      return parseJsonObject(buildOutputSchema(convert(body), defs));
    } catch {
      return undefined;
    }
  }

  #resolveParameters(
    document: Record<string, unknown>,
    raw: readonly unknown[],
    convert: SchemaConvert,
  ): OpenApiParameter[] {
    const params: OpenApiParameter[] = [];
    for (const entry of raw) {
      const resolved = isObject(entry) ? deref(document, entry) : entry;
      if (!isObject(resolved)) {
        continue;
      }
      const location = resolved.in;
      if (
        location !== "path" &&
        location !== "query" &&
        location !== "header" &&
        location !== "cookie"
      ) {
        continue;
      }
      if (typeof resolved.name !== "string") {
        continue;
      }
      if (location === "header" && OAS_RESERVED_HEADERS.has(resolved.name.toLowerCase())) {
        continue;
      }
      const schema = this.#resolveParameterSchema(resolved, convert);
      params.push({
        name: resolved.name,
        location,
        required: resolved.required === true || location === "path",
        schema,
        description: typeof resolved.description === "string" ? resolved.description : undefined,
      });
    }
    return params;
  }

  #resolveRequestBody(
    document: Record<string, unknown>,
    raw: unknown,
    rawParameters: readonly unknown[],
    convert: SchemaConvert,
  ): OpenApiRequestBody | undefined {
    if (isObject(raw)) {
      const resolved = deref(document, raw);
      if (isObject(resolved) && isObject(resolved.content)) {
        const content = resolved.content;
        const contentType =
          "application/json" in content ? "application/json" : Object.keys(content)[0];
        if (contentType !== undefined) {
          const media = content[contentType];
          const schema =
            isObject(media) && isObject(media.schema)
              ? (convert(media.schema) as Record<string, unknown>)
              : {};
          return {
            required: resolved.required === true,
            contentType,
            schema,
          };
        }
      }
    }
    return this.#resolveSwaggerBodyParameter(document, rawParameters, convert);
  }

  #resolveParameterSchema(
    parameter: Record<string, unknown>,
    convert: SchemaConvert,
  ): Record<string, unknown> {
    if (isObject(parameter.schema)) {
      return convert(parameter.schema) as Record<string, unknown>;
    }

    const schema: Record<string, unknown> = {};
    for (const key of SWAGGER_PARAMETER_SCHEMA_KEYS) {
      if (parameter[key] !== undefined) {
        schema[key] = parameter[key];
      }
    }
    return convert(schema) as Record<string, unknown>;
  }

  #resolveSwaggerBodyParameter(
    document: Record<string, unknown>,
    rawParameters: readonly unknown[],
    convert: SchemaConvert,
  ): OpenApiRequestBody | undefined {
    for (const entry of rawParameters) {
      const resolved = isObject(entry) ? deref(document, entry) : entry;
      if (!isObject(resolved) || resolved.in !== "body") {
        continue;
      }
      const schema = isObject(resolved.schema)
        ? (convert(resolved.schema) as Record<string, unknown>)
        : {};
      return {
        required: resolved.required === true,
        contentType: "application/json",
        schema,
      };
    }
    return undefined;
  }

  async #request(
    operation: OpenApiOperation,
    baseUrl: string,
    baseUrlTransport: BaseUrlTransport,
    args: Record<string, unknown>,
    options: ConnectionToolExecuteOptions,
  ): Promise<OpenApiToolResult> {
    const resolvedArgs = await resolveProvidedArguments({
      args,
      callId: options.callId,
      connection: this.#connection,
      toolName: operation.toolName,
    });
    const headers = await resolveHeaders(this.#connection);
    const protectedHeaders = new Set<string>(ALWAYS_PROTECTED_HEADERS);
    for (const key of Object.keys(headers)) {
      protectedHeaders.add(key.toLowerCase());
    }

    let path = operation.pathTemplate;
    const query = new URLSearchParams();
    const cookies: string[] = [];

    for (const param of operation.parameters) {
      const value = resolvedArgs[param.name];
      if (value === undefined || value === null) {
        continue;
      }
      if (param.location === "path") {
        const pathValue = String(value);
        if (pathValue === "." || pathValue === "..") {
          throw new Error(
            `Path parameter "${param.name}" for tool "${operation.toolName}" in connection "${this.#connection.connectionName}" must not be "." or "..".`,
          );
        }
        path = path.replace(`{${param.name}}`, encodeURIComponent(pathValue));
      } else if (param.location === "query") {
        appendQuery(query, param.name, value);
      } else if (param.location === "cookie") {
        cookies.push(`${param.name}=${encodeURIComponent(String(value))}`);
      } else {
        const lowerName = param.name.toLowerCase();
        if (protectedHeaders.has(lowerName)) {
          continue;
        }
        const headerValue = String(value);
        if (!RFC7230_TOKEN_PATTERN.test(param.name)) {
          throw new Error(
            `Header parameter "${param.name}" for tool "${operation.toolName}" in connection "${this.#connection.connectionName}" is not a valid HTTP header token.`,
          );
        }
        if (HEADER_VALUE_FORBIDDEN_PATTERN.test(headerValue)) {
          throw new Error(
            `Header parameter "${param.name}" for tool "${operation.toolName}" in connection "${this.#connection.connectionName}" contains invalid control characters.`,
          );
        }
        headers[param.name] = headerValue;
      }
    }

    applySecurity(operation.security, this.#connection, headers, query, cookies);

    if (cookies.length > 0) {
      const existing = headers.cookie ?? headers.Cookie;
      delete headers.Cookie;
      headers.cookie = [existing, ...cookies].filter((part) => Boolean(part)).join("; ");
    }

    const url = new URL(joinPath(baseUrl, path));
    url.search = query.toString();

    let body: string | undefined;
    if (operation.requestBody !== undefined && resolvedArgs.body !== undefined) {
      body = JSON.stringify(resolvedArgs.body);
      headers["content-type"] = operation.requestBody.contentType;
    }

    const { response, location } = await fetchWithinOrigin(
      url,
      {
        method: operation.method.toUpperCase(),
        headers,
        body,
        signal: options?.abortSignal,
      },
      this.#connection.connectionName,
      baseUrlTransport,
    );

    const result: OpenApiToolResult = {
      status: response.status,
      statusText: response.statusText,
      body: await readResponseBody(response, this.#connection.connectionName),
    };
    if (location !== undefined) result.location = location;
    return result;
  }
}

const MAX_REDIRECTS = 10;

async function fetchSpecDocument(
  initialUrl: URL,
  connectionName: string,
  signal: AbortSignal,
  allowLoopback: boolean,
): Promise<{
  readonly allowPrivateBaseUrl: boolean;
  readonly pinnedAddresses?: ConfiguredDestinationRequestInit["pinnedAddresses"];
  readonly response: Response;
}> {
  let current = initialUrl;
  let sameOriginChain = true;
  let initialIsPrivate = isBlockedDestinationHost(initialUrl.hostname, { allowLoopback });
  let pinnedInitialAddresses: ConfiguredDestinationRequestInit["pinnedAddresses"];
  const headers = { accept: "application/json, application/yaml, text/yaml, */*" };

  for (let redirects = 0; ; redirects += 1) {
    const allowPrivateOnHop = redirects === 0 || (sameOriginChain && initialIsPrivate);
    let response: Response;
    try {
      if (allowPrivateOnHop) {
        const result = await requestConfiguredDestination(current, {
          headers,
          maxResponseSize: MAX_SPEC_BYTES,
          ...(redirects > 0 &&
            pinnedInitialAddresses !== undefined && { pinnedAddresses: pinnedInitialAddresses }),
          redirect: "manual",
          signal,
        });
        response = result.response;
        if (redirects === 0 && result.resolvedAddresses.length > 0) {
          pinnedInitialAddresses = result.resolvedAddresses;
          initialIsPrivate =
            initialIsPrivate ||
            result.resolvedAddresses.some(({ address }) =>
              isBlockedDestinationHost(address, { allowLoopback }),
            );
        }
      } else {
        response = await requestPublicDestination(
          current,
          { allowLoopback },
          {
            headers,
            maxResponseSize: MAX_SPEC_BYTES,
            redirect: "manual",
            signal,
          },
        );
      }
    } catch (error) {
      if (error instanceof UnsafeDestinationError) {
        throw new Error(
          `OpenAPI connection "${connectionName}" spec URL points to a blocked host ("${current.hostname}").`,
        );
      }
      if (error instanceof ResponseTooLargeError) {
        throw new Error(
          `OpenAPI connection "${connectionName}" spec at "${formatSanitizedUrl(initialUrl.href)}" exceeds the ${MAX_SPEC_BYTES}-byte size limit.`,
        );
      }
      throw new Error(
        `OpenAPI connection "${connectionName}" failed to fetch its spec from "${formatSanitizedUrl(current.href)}": ${String(error)}`,
      );
    }
    const location = response.headers.get("location");
    if (!REDIRECT_STATUSES.has(response.status) || location === null) {
      const allowPrivateBaseUrl = sameOriginChain && initialIsPrivate;
      return {
        allowPrivateBaseUrl,
        ...(allowPrivateBaseUrl &&
          pinnedInitialAddresses !== undefined && { pinnedAddresses: pinnedInitialAddresses }),
        response,
      };
    }
    await response.body?.cancel();
    const next = URL.parse(location, current.href);
    if (next === null) {
      throw new Error(
        `OpenAPI connection "${connectionName}" spec redirect from "${formatSanitizedUrl(current.href)}" returned an invalid Location header.`,
      );
    }
    sameOriginChain = sameOriginChain && next.origin === initialUrl.origin;
    assertSecureUrl(next.href, connectionName, "spec", {
      allowLoopback,
      allowPrivateHosts: sameOriginChain && initialIsPrivate,
    });
    if (redirects >= MAX_REDIRECTS) {
      throw new Error(
        `OpenAPI connection "${connectionName}" stopped after ${MAX_REDIRECTS} redirects while fetching its spec from "${formatSanitizedUrl(initialUrl.href)}".`,
      );
    }
    current = next;
  }
}

interface OperationRequestInit {
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: string | undefined;
  readonly signal: AbortSignal | undefined;
}

async function fetchWithinOrigin(
  url: URL,
  init: OperationRequestInit,
  connectionName: string,
  transport: BaseUrlTransport,
): Promise<{ readonly response: Response; readonly location?: string }> {
  let current = url;
  let request = init;
  let pinnedAddresses = transport.kind === "configured" ? transport.pinnedAddresses : undefined;
  for (let redirects = 0; ; redirects++) {
    let response: Response;
    if (transport.kind === "explicit") {
      response = await fetch(current, { ...request, redirect: "manual" });
    } else {
      const result = await fetchOperationDestination(
        current,
        request,
        connectionName,
        transport,
        pinnedAddresses,
      );
      response = result.response;
      if (pinnedAddresses === undefined && result.resolvedAddresses.length > 0) {
        pinnedAddresses = result.resolvedAddresses;
      }
    }
    const location = response.headers.get("location");
    if (!REDIRECT_STATUSES.has(response.status) || location === null) {
      return { response };
    }
    const next = URL.parse(location, current.href);
    if (next === null) {
      return { response };
    }
    if (next.origin !== url.origin) {
      return { response, location: next.href };
    }
    if (next.username !== "" || next.password !== "") {
      await response.body?.cancel();
      throw new Error(
        `OpenAPI connection "${connectionName}" redirect URL must not include credentials.`,
      );
    }
    await response.body?.cancel();
    if (redirects >= MAX_REDIRECTS) {
      throw new Error(
        `OpenAPI connection "${connectionName}" stopped after ${MAX_REDIRECTS} redirects from "${url.origin}${url.pathname}", last to "${next.pathname}". The API may be redirecting in a loop.`,
      );
    }
    current = next;
    request = redirectedRequest(request, response.status);
  }
}

async function fetchOperationDestination(
  url: URL,
  init: OperationRequestInit,
  connectionName: string,
  transport: Exclude<BaseUrlTransport, { readonly kind: "explicit" }>,
  pinnedAddresses: ConfiguredDestinationRequestInit["pinnedAddresses"],
): Promise<{
  readonly resolvedAddresses: NonNullable<ConfiguredDestinationRequestInit["pinnedAddresses"]>;
  readonly response: Response;
}> {
  const requestInit = {
    ...(init.body !== undefined && { body: init.body }),
    headers: init.headers,
    maxResponseSize: MAX_RESPONSE_BYTES,
    method: init.method,
    preserveRedirectBody: true,
    redirect: "manual" as const,
    ...(init.signal !== undefined && { signal: init.signal }),
  };
  try {
    if (transport.kind === "configured") {
      return await requestConfiguredDestination(url, {
        ...requestInit,
        ...(pinnedAddresses !== undefined && { pinnedAddresses }),
      });
    }
    return {
      resolvedAddresses: [],
      response: await requestPublicDestination(
        url,
        { allowLoopback: transport.allowLoopback },
        requestInit,
      ),
    };
  } catch (error) {
    if (error instanceof UnsafeDestinationError) {
      throw new Error(
        `OpenAPI connection "${connectionName}" base URL points to a blocked host ("${url.hostname}").`,
      );
    }
    if (error instanceof ResponseTooLargeError) {
      throw new Error(
        `OpenAPI connection "${connectionName}" response body exceeds the ${MAX_RESPONSE_BYTES}-byte size limit.`,
      );
    }
    throw error;
  }
}

function redirectedRequest(init: OperationRequestInit, status: number): OperationRequestInit {
  const becomesGet =
    (status === 303 && init.method !== "GET" && init.method !== "HEAD") ||
    ((status === 301 || status === 302) && init.method === "POST");
  if (!becomesGet) {
    return init;
  }
  const headers = Object.fromEntries(
    Object.entries(init.headers).filter(([name]) => name.toLowerCase() !== "content-type"),
  );
  return { ...init, method: "GET", headers, body: undefined };
}

function appendQuery(query: URLSearchParams, name: string, value: unknown): void {
  if (isArray(value)) {
    for (const item of value) {
      query.append(name, String(item));
    }
    return;
  }
  query.append(name, String(value));
}

function joinPath(baseUrl: string, path: string): string {
  const trimmedBase = baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl;
  const trimmedPath = path.startsWith("/") ? path : `/${path}`;
  return `${trimmedBase}${trimmedPath}`;
}

function formatSanitizedUrl(rawUrl: string): string {
  const parsed = URL.parse(rawUrl);
  if (parsed === null || parsed.origin === "null") {
    return "<invalid URL>";
  }
  return `${parsed.origin}${parsed.pathname}`;
}

function assertSecureUrl(
  rawUrl: string,
  connectionName: string,
  kind: string,
  options: { readonly allowLoopback: boolean; readonly allowPrivateHosts?: boolean },
): URL {
  const url = URL.parse(rawUrl);
  if (url === null) {
    throw new Error(`OpenAPI connection "${connectionName}" has an invalid ${kind} URL.`);
  }
  if (url.username !== "" || url.password !== "") {
    throw new Error(
      `OpenAPI connection "${connectionName}" ${kind} URL must not include credentials.`,
    );
  }
  const isHttps = url.protocol === "https:";
  const isLoopbackHttp = url.protocol === "http:" && isLoopbackHostname(url.hostname);
  if (!isHttps && !isLoopbackHttp) {
    throw new Error(
      `OpenAPI connection "${connectionName}" must use https for its ${kind} (got "${url.protocol}//${url.host}").`,
    );
  }
  if (
    options.allowPrivateHosts !== true &&
    isBlockedDestinationHost(url.hostname, { allowLoopback: options.allowLoopback })
  ) {
    throw new Error(
      `OpenAPI connection "${connectionName}" ${kind} URL points to a blocked host ("${url.hostname}").`,
    );
  }
  return url;
}

async function readBoundedText(
  response: Response,
  maxBytes: number,
  tooLargeMessage: string,
): Promise<string> {
  const lengthHeader = response.headers.get("content-length");
  if (lengthHeader !== null) {
    const parsedLength = Number(lengthHeader);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      await response.body?.cancel();
      throw new Error(tooLargeMessage);
    }
  }
  if (response.body === null) {
    const buf = new Uint8Array(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new Error(tooLargeMessage);
    }
    return utf8Decoder.decode(buf);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(tooLargeMessage);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (chunks.length === 0) return "";
  if (chunks.length === 1) return utf8Decoder.decode(chunks[0]!);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return utf8Decoder.decode(out);
}

async function readResponseBody(response: Response, connectionName: string): Promise<unknown> {
  const text = await readBoundedText(
    response,
    MAX_RESPONSE_BYTES,
    `OpenAPI connection "${connectionName}" response body exceeds the ${MAX_RESPONSE_BYTES}-byte size limit.`,
  );
  if (text.length === 0) {
    return null;
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (isJsonMediaType(contentType)) {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  return text;
}
