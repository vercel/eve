import type { StandardSchemaV1 } from "#compiled/@standard-schema/spec/index.js";
import type { MessageContent } from "#shared/message-content.js";
import { getStandardSchemaProperties, serializeOutputSchema } from "#shared/schema-emission.js";
import type { RuntimeBackend } from "./internal.js";
import type { RuntimeRunOptions, RuntimeRunResult } from "./types.js";

async function parseStructuredOutput<TOutput>(
  schema: RuntimeRunOptions<TOutput>["outputSchema"],
  raw: unknown,
): Promise<
  | { readonly ok: true; readonly value: TOutput | undefined }
  | { readonly ok: false; readonly message: string }
> {
  if (raw === undefined) return { ok: true, value: undefined };
  const standard = getStandardSchemaProperties(schema);
  if (standard !== undefined && typeof standard.validate === "function") {
    const validated = await (standard.validate as StandardSchemaV1["~standard"]["validate"])(raw);
    if (validated.issues !== undefined) {
      const summary = validated.issues
        .map((issue) => {
          const path = issue.path
            ?.map((segment) =>
              typeof segment === "object" && segment !== null
                ? String(segment.key)
                : String(segment),
            )
            .join(".");
          return path && path.length > 0 ? `${path}: ${issue.message}` : issue.message;
        })
        .join("; ");
      return {
        message: `Structured output failed schema validation: ${summary || "validation error"}.`,
        ok: false,
      };
    }
    return { ok: true, value: validated.value as TOutput };
  }
  return { ok: true, value: raw as TOutput };
}

export async function runRuntime<TOutput = unknown>(
  backend: RuntimeBackend,
  input: MessageContent,
  options: RuntimeRunOptions<TOutput> = {},
): Promise<RuntimeRunResult<TOutput>> {
  if (options.signal?.aborted === true) {
    throw options.signal.reason ?? new DOMException("Aborted", "AbortError");
  }
  const sessionId =
    options.id !== undefined && options.id.length > 0 ? options.id : `run_${crypto.randomUUID()}`;
  const outputSchema =
    options.outputSchema === undefined ? undefined : serializeOutputSchema(options.outputSchema);
  const session = backend.session(
    sessionId,
    options.agentKey !== undefined ? { agentKey: options.agentKey } : undefined,
  );
  const delivery = await session.send(input, {
    ...(options.auth !== undefined && { auth: options.auth }),
    ...(options.deliveryId !== undefined && { deliveryId: options.deliveryId }),
    ...(outputSchema !== undefined && { outputSchema }),
    ...(options.signal !== undefined && { signal: options.signal }),
    ...(options.waitUntil !== undefined && { waitUntil: options.waitUntil }),
  });
  const settled = await delivery.result({ signal: options.signal });
  if (options.endAfter === true && settled.status !== "awaiting-input" && !settled.sessionEnded) {
    const ended = await session.end({
      ...(options.signal !== undefined && { signal: options.signal }),
      ...(options.waitUntil !== undefined && { waitUntil: options.waitUntil }),
    });
    await ended.result({ signal: options.signal });
  }
  const parsed = await parseStructuredOutput<TOutput>(options.outputSchema, settled.data);
  if (settled.status === "failed") {
    return {
      data: parsed.ok ? parsed.value : undefined,
      deliveryId: settled.deliveryId,
      error: settled.error,
      interactions: settled.interactions,
      sessionId: settled.sessionId,
      status: "failed",
      text: settled.reply,
    };
  }
  if (!parsed.ok) {
    return {
      data: undefined,
      deliveryId: settled.deliveryId,
      error: {
        code: "invalid_structured_output",
        message: parsed.message,
      },
      interactions: settled.interactions,
      sessionId: settled.sessionId,
      status: "failed",
      text: settled.reply,
    };
  }
  return {
    data: parsed.value,
    deliveryId: settled.deliveryId,
    interactions: settled.interactions,
    sessionId: settled.sessionId,
    status: settled.status,
    text: settled.reply,
  };
}
