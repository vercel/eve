import type { SpanContext } from "#compiled/@opentelemetry/api/index.js";
import { installedWebhookDispatcher } from "#execution/hosts.js";
import { createLogger, logError } from "#internal/logging.js";
import type { RuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import type { CompiledBundle } from "#runtime/sessions/runtime-context-keys.js";
import type { WebhookSourceRef } from "#runtime/webhooks/types.js";
import { isObject } from "#shared/guards.js";
import { parseJsonObject } from "#shared/json.js";
import type {
  EventOccurrence,
  VerifyWebhookResult,
  WebhookMethod,
  WebhookVerifyFn,
} from "#shared/webhook-events.js";
import { connectionEventError } from "#tracing/eve/connection-events.js";

export const MAX_WEBHOOK_BATCH_SIZE = 100;
const MAX_OCCURRENCE_ID_LENGTH = 256;
const MAX_OCCURRENCE_NAME_LENGTH = 256;

const log = createLogger("runtime.webhooks.ingress");

function normalizeOccurrence(raw: unknown): EventOccurrence | undefined {
  if (!isObject(raw)) return undefined;
  const { id, name, data, timestamp, auth } = raw;
  if (typeof id !== "string" || id.length === 0 || id.length > MAX_OCCURRENCE_ID_LENGTH) {
    return undefined;
  }
  if (typeof name !== "string" || name.length === 0 || name.length > MAX_OCCURRENCE_NAME_LENGTH) {
    return undefined;
  }
  if (!isObject(data)) return undefined;
  let parsedData: Readonly<Record<string, unknown>>;
  try {
    parsedData = parseJsonObject(data);
  } catch {
    return undefined;
  }
  if (timestamp !== undefined && (typeof timestamp !== "string" || timestamp.length === 0)) {
    return undefined;
  }
  if (auth !== undefined && auth !== null && !isObject(auth)) {
    return undefined;
  }
  const occurrence: {
    id: string;
    name: string;
    data: Readonly<Record<string, unknown>>;
    timestamp?: string;
    auth?: EventOccurrence["auth"];
  } = { id, name, data: parsedData };
  if (timestamp !== undefined) occurrence.timestamp = timestamp;
  if (auth !== undefined) occurrence.auth = auth as EventOccurrence["auth"];
  return occurrence;
}

function classifyVerifyResult(
  result: VerifyWebhookResult,
):
  | { readonly kind: "reject"; readonly status: number }
  | { readonly kind: "respond"; readonly response: Response }
  | { readonly kind: "occurrences"; readonly items: readonly EventOccurrence[] }
  | { readonly kind: "malformed" } {
  if (!isObject(result) || typeof result.ok !== "boolean") return { kind: "malformed" };
  if (!result.ok) {
    const status = result.status;
    if (status === 400 || status === 401 || status === 403) return { kind: "reject", status };
    return { kind: "reject", status: 401 };
  }
  if ("respond" in result && result.respond instanceof Response) {
    return { kind: "respond", response: result.respond };
  }
  if ("occurrence" in result) {
    return { kind: "occurrences", items: [result.occurrence] };
  }
  if ("occurrences" in result && Array.isArray(result.occurrences)) {
    return { kind: "occurrences", items: result.occurrences };
  }
  return { kind: "malformed" };
}

export interface HandleWebhookIngressInput {
  readonly request: Request;
  readonly source: WebhookSourceRef;
  readonly path: string;
  readonly methods: readonly WebhookMethod[];
  readonly verify: WebhookVerifyFn;
  readonly requestIp: string | null;
  readonly compiledArtifactsSource: RuntimeCompiledArtifactsSource;
  readonly bundle?: CompiledBundle;
  readonly requestTraceContext?: SpanContext;
  readonly onVerified?: (occurrences: readonly EventOccurrence[]) => void;
}

export async function handleWebhookIngress(input: HandleWebhookIngressInput): Promise<Response> {
  if (!input.methods.includes(input.request.method as WebhookMethod)) {
    return new Response(null, {
      status: 405,
      headers: { Allow: input.methods.join(", ") },
    });
  }

  let stage = "verify";
  try {
    const verified = await input.verify(input.request, {
      sourceName: input.source.name,
      path: input.path,
      requestIp: input.requestIp,
    });
    const parsed = classifyVerifyResult(verified);
    if (parsed.kind === "reject") return new Response(null, { status: parsed.status });
    if (parsed.kind === "malformed") return new Response(null, { status: 400 });
    if (parsed.kind === "respond") return parsed.response;
    if (parsed.items.length > MAX_WEBHOOK_BATCH_SIZE) {
      return new Response(null, { status: 400 });
    }
    const occurrences: EventOccurrence[] = [];
    for (const item of parsed.items) {
      const normalized = normalizeOccurrence(item);
      if (normalized === undefined) return new Response(null, { status: 400 });
      occurrences.push(normalized);
    }
    input.onVerified?.(occurrences);
    if (occurrences.length === 0) return new Response(null, { status: 202 });

    stage = "enqueue";
    const dispatcher = installedWebhookDispatcher();
    if (dispatcher === undefined) {
      throw new Error("This host has no durable webhook dispatcher installed.");
    }
    await dispatcher.enqueueBatch({
      source: input.source,
      occurrences,
      requestTraceContext: input.requestTraceContext,
      compiledArtifactsSource: input.compiledArtifactsSource,
      bundle: input.bundle,
    });
    return new Response(null, { status: 202 });
  } catch (error) {
    if (isObject(error) && error.code === "invalid_delivery") {
      return new Response(null, { status: 401 });
    }
    logError(log, "webhook ingress failed", connectionEventError(error), {
      sourceKind: input.source.kind,
      sourceName: input.source.name,
      stage,
    });
    return new Response(null, { status: 503, headers: { "Retry-After": "5" } });
  }
}
