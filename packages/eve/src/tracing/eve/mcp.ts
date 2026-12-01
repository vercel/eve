import {
  context as otelContext,
  propagation,
  trace,
  type Context as OtelContext,
  type TextMapSetter,
} from "#compiled/@opentelemetry/api/index.js";
import {
  otelTelemetry,
  type CaptureDecision,
  type ContentSerializer,
} from "#compiled/@vercel/agent-runs/index.js";
import {
  activeTraceOperation,
  contentAttribute,
  mcpLifecycle,
  telemetryByteLength,
  truncateTelemetryText,
  type McpLifecycle,
} from "#compiled/@vercel/agent-runs/otel.js";
import { eveOutputMapping } from "./profile.js";

const MAX_REQUEST_BYTES = 1024 * 1024;
const MAX_CONTEXT_BYTES = 8192;
const setter: TextMapSetter<Record<string, string>> = {
  set(carrier, key, value) {
    carrier[key] = value;
  },
};

type Context = Pick<OtelContext, "getValue">;
interface JsonRpcRequest extends Record<string, unknown> {
  readonly method: string;
  readonly params?: unknown;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const withinReqLimit = (v: string) =>
  v.length <= MAX_REQUEST_BYTES && telemetryByteLength(v) <= MAX_REQUEST_BYTES;

function withinCtxLimit(carrier: Readonly<Record<string, string>>): boolean {
  let bytes = 0;
  for (const [k, v] of Object.entries(carrier)) {
    if (k.length + v.length > MAX_CONTEXT_BYTES) return false;
    bytes += telemetryByteLength(k) + telemetryByteLength(v) + 2;
    if (bytes > MAX_CONTEXT_BYTES) return false;
  }
  return bytes > 0;
}

function headerValue(headers: RequestInit["headers"], name: string): string | undefined {
  if (headers === undefined) return undefined;
  try {
    return new Headers(headers).get(name) ?? undefined;
  } catch {
    return undefined;
  }
}

const jsonRpcErrorCode = (error: unknown): string | undefined => {
  if (!isObj(error)) return undefined;
  const code = error["code"];
  return typeof code === "number" || typeof code === "string" ? String(code) : undefined;
};

const errorTypeOf = (error: unknown, code: string | undefined): string | undefined =>
  code ?? (error instanceof Error ? error.name || "Error" : undefined);

export function createMcpTraceFetch(input: {
  readonly connectionName: string;
  readonly fetcher?: typeof fetch;
  readonly getActiveContext?: () => Context;
  readonly getProtocolVersion: () => string | undefined;
  readonly injectContext?: (ctx: Context, carrier: Record<string, string>) => void;
  readonly filterCarrier?: (carrier: Record<string, string>) => void;
}): typeof fetch {
  const fetcher = input.fetcher ?? ((req, init) => globalThis.fetch(req, init));
  const getActive = input.getActiveContext ?? (() => otelContext.active());
  const inject =
    input.injectContext ??
    ((ctx, carrier) => propagation.inject(ctx as OtelContext, carrier, setter));

  return async (request, init) => {
    const body = init?.body;
    let message: JsonRpcRequest | undefined;
    if (typeof body === "string" && withinReqLimit(body)) {
      try {
        const parsed: unknown = JSON.parse(body);
        if (isObj(parsed) && typeof parsed["method"] === "string")
          message = parsed as JsonRpcRequest;
      } catch {}
    }
    if (message === undefined) return fetcher(request, init);

    const active = getActive();
    let propagated: JsonRpcRequest | undefined;
    if (
      withinReqLimit(JSON.stringify(message)) &&
      (message.params === undefined || isObj(message.params))
    ) {
      const carrier: Record<string, string> = {};
      inject(active, carrier);
      if (withinCtxLimit(carrier)) {
        input.filterCarrier?.(carrier);
        const params = isObj(message.params) ? message.params : {};
        const existingMeta = isObj(params["_meta"]) ? params["_meta"] : {};
        propagated = { ...message, params: { ...params, _meta: { ...existingMeta, ...carrier } } };
      }
    }

    const annotate =
      message.method === "tools/call" ||
      ((message.method === "tools/list" || message.method === "events/list") &&
        activeTraceOperation(active)?.type === "mcp");
    if (annotate) {
      const params = isObj(message.params) ? message.params : {};
      const meta = params["_meta"];
      const reqId = message.id;
      activeTraceOperation(active)?.mcp?.update({
        connectionName: input.connectionName,
        method: message.method,
        toolName: typeof params["name"] === "string" ? params["name"] : undefined,
        protocolVersion:
          headerValue(init?.headers, "mcp-protocol-version") ??
          input.getProtocolVersion() ??
          (isObj(meta) && typeof meta["io.modelcontextprotocol/protocolVersion"] === "string"
            ? meta["io.modelcontextprotocol/protocolVersion"]
            : undefined),
        requestId:
          typeof reqId === "number" || typeof reqId === "string" ? String(reqId) : undefined,
      });
    }

    const response = await fetcher(
      request,
      propagated === undefined ? init : { ...init, body: JSON.stringify(propagated) },
    );
    if (annotate) {
      const sessionId = response.headers.get("mcp-session-id");
      if (sessionId !== null)
        activeTraceOperation(active)?.mcp?.update({
          sessionId: truncateTelemetryText(sessionId, 512),
        });
    }
    return response;
  };
}

const noContent = () => undefined;
export const MCP_SERIALIZER: ContentSerializer = {
  json: contentAttribute,
  text: noContent,
  inputMessages: noContent,
  instructions: noContent,
  toolDefinitions: noContent,
  outputMessages: noContent,
  toolResults: noContent,
};

const DEFAULT_CAPTURE: CaptureDecision = { emit: true, recordInputs: false, recordOutputs: false };

export function createMcpTracing() {
  const telemetry = otelTelemetry({ tracerName: "eve.mcp", mapping: eveOutputMapping() });

  function start(input: {
    method: "tools/list" | "tools/call" | "events/list";
    connectionName: string;
    toolName?: string;
    protocolVersion?: string;
    executionContext: OtelContext;
    capture: CaptureDecision;
  }) {
    const span = telemetry.startSpan(
      {
        type: "mcp",
        operationId: `${input.connectionName}:${input.method}`,
        name:
          input.method === "tools/call"
            ? `tools/call ${input.toolName ?? "unknown"}`
            : input.method,
        kind: "CLIENT",
        parent: trace.getSpan(input.executionContext)?.spanContext(),
        attributes: {
          "agent.connection.name": input.connectionName,
          "mcp.method.name": input.method,
          "network.protocol.name": "http",
          "network.transport": "tcp",
          "mcp.protocol.version": input.protocolVersion,
          "gen_ai.operation.name": input.method === "tools/call" ? "execute_tool" : undefined,
          "gen_ai.tool.name": input.toolName,
        },
      },
      { context: input.executionContext },
    );
    const semantic = mcpLifecycle({
      serializer: MCP_SERIALIZER,
      ...input.capture,
      write(attrs) {
        for (const [k, v] of Object.entries(attrs)) if (v !== undefined) span.setAttribute(k, v);
      },
      error: span.fail,
    });
    return {
      ...semantic,
      end: span.end,
      run: <T>(execute: () => T): T =>
        telemetry.run(
          { type: "mcp", reference: span.reference, capture: input.capture, mcp: semantic },
          execute,
          input.executionContext,
        ),
    };
  }

  function runCall<T>(
    input: { readonly arguments: unknown; readonly execute: () => Promise<T> },
    fallbackSpan: McpLifecycle | undefined,
  ): Promise<T> {
    fallbackSpan?.arguments(input.arguments);
    return input.execute().then(
      (result) => {
        if (isObj(result) && result["isError"] === true)
          activeTraceOperation()?.mcp?.error(undefined, "tool_error");
        fallbackSpan?.result(result);
        return result;
      },
      (error: unknown) => {
        const code = jsonRpcErrorCode(error);
        if (code !== undefined) activeTraceOperation()?.mcp?.update({ statusCode: code });
        if (fallbackSpan !== undefined)
          activeTraceOperation()?.mcp?.error(error, errorTypeOf(error, code));
        throw error;
      },
    );
  }

  return {
    async list<T>(input: {
      readonly method?: "tools/list" | "events/list";
      readonly connectionName: string;
      readonly execute: () => Promise<T>;
      readonly protocolVersion?: string;
    }): Promise<T> {
      const span = start({
        method: input.method ?? "tools/list",
        connectionName: input.connectionName,
        protocolVersion: input.protocolVersion,
        executionContext: otelContext.active(),
        capture: activeTraceOperation()?.capture ?? DEFAULT_CAPTURE,
      });
      try {
        return await span.run(async () => {
          try {
            return await input.execute();
          } catch (error) {
            const code = jsonRpcErrorCode(error);
            if (code !== undefined) span.update({ statusCode: code });
            span.error(error, errorTypeOf(error, code));
            throw error;
          }
        });
      } finally {
        span.end();
      }
    },
    async call<T>(input: {
      readonly arguments: unknown;
      readonly connectionName: string;
      readonly execute: () => Promise<T>;
      readonly protocolVersion?: string;
      readonly toolName: string;
    }): Promise<T> {
      const existing = activeTraceOperation();
      if (existing?.type === "tool" && existing.mcp !== undefined) {
        existing.mcp.update({ ...input, method: "tools/call" });
        return runCall(input, undefined);
      }
      const span = start({
        method: "tools/call",
        connectionName: input.connectionName,
        toolName: truncateTelemetryText(input.toolName, 128),
        protocolVersion: input.protocolVersion,
        executionContext: otelContext.active(),
        capture: existing?.capture ?? DEFAULT_CAPTURE,
      });
      try {
        return await span.run(() => runCall(input, span));
      } finally {
        span.end();
      }
    },
  };
}
