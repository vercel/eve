import type { StandardSchemaV1 } from "#compiled/@standard-schema/spec/index.js";
import type { DeliveryResult } from "#shared/delivery.js";
import type { MessageContent } from "#shared/message-content.js";
import { getStandardSchemaProperties, serializeOutputSchema } from "#shared/schema-emission.js";
import type { RuntimeBackend } from "./internal.js";
import type { RuntimeRunOptions } from "./types.js";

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
): Promise<DeliveryResult<TOutput>> {
  if (options.signal?.aborted === true) {
    throw options.signal.reason ?? new DOMException("Aborted", "AbortError");
  }
  const sessionId =
    options.sessionId !== undefined && options.sessionId.length > 0
      ? options.sessionId
      : `run_${crypto.randomUUID()}`;
  const outputSchema =
    options.outputSchema === undefined ? undefined : serializeOutputSchema(options.outputSchema);
  const session = backend.session(sessionId);
  const delivery = await session.send(input, {
    ...(options.auth !== undefined && { auth: options.auth }),
    ...(options.deliveryId !== undefined && { deliveryId: options.deliveryId }),
    ...(outputSchema !== undefined && { outputSchema }),
    ...(options.signal !== undefined && { signal: options.signal }),
    ...(options.waitUntil !== undefined && { waitUntil: options.waitUntil }),
  });
  const settled = await delivery.result({ signal: options.signal });
  const parsed = await parseStructuredOutput<TOutput>(options.outputSchema, settled.data);
  if (parsed.ok) return { ...settled, data: parsed.value };
  if (settled.status === "failed") return { ...settled, data: undefined };
  return {
    ...settled,
    data: undefined,
    error: { code: "invalid_structured_output", message: parsed.message },
    outcome: "failed",
    status: "failed",
  };
}
