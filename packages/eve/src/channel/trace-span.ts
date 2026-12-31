import { SpanStatusCode, trace } from "@opentelemetry/api";

export type ChannelSpanAttributes = Readonly<Record<string, string | number | boolean | undefined>>;

export async function traceChannelSpan<T>(
  name: string,
  attributes: ChannelSpanAttributes,
  run: () => Promise<T>,
): Promise<T> {
  const cleaned: Record<string, string | number | boolean> = {
    "operation.name": name,
    "resource.name": name,
  };
  for (const [key, value] of Object.entries(attributes)) {
    if (value !== undefined) cleaned[key] = value;
  }
  return await trace
    .getTracer("eve.channel")
    .startActiveSpan(name, { attributes: cleaned }, async (span) => {
      try {
        const result = await run();
        span.setStatus({ code: SpanStatusCode.OK });
        return result;
      } catch (error) {
        span.setStatus({ code: SpanStatusCode.ERROR });
        throw error;
      } finally {
        span.end();
      }
    });
}
