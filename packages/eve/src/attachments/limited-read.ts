import { EveAttachmentError } from "#attachments/errors.js";
import type { UploadPolicy } from "#channel/upload-policy.js";

export function maxBytesOf(policy: UploadPolicy): number {
  return policy === "disabled" ? 0 : policy.maxBytes;
}

export async function readBoundedBytes(
  source: Pick<Response, "body" | "headers">,
  maxBytes: number,
  createOverLimitError: (maxBytes: number) => Error,
): Promise<Buffer> {
  const header = source.headers.get("content-length");
  const declared = header !== null && header.trim() !== "" ? Number(header) : Number.NaN;
  if (Number.isFinite(declared) && declared > maxBytes) {
    await source.body?.cancel().catch(() => undefined);
    throw createOverLimitError(maxBytes);
  }
  if (source.body === null) return Buffer.alloc(0);

  // With a declared length, fill one buffer of that size as chunks arrive so the
  // whole file is never held twice; fall back to collecting chunks otherwise.
  let filled = Number.isFinite(declared) && declared > 0 ? Buffer.alloc(declared) : undefined;
  const reader = source.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (received + value.byteLength > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw createOverLimitError(maxBytes);
      }
      if (filled !== undefined && received + value.byteLength <= filled.byteLength) {
        filled.set(value, received);
      } else {
        if (filled !== undefined) {
          chunks.push(filled.subarray(0, received));
          filled = undefined;
        }
        chunks.push(value);
      }
      received += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return filled !== undefined ? filled.subarray(0, received) : Buffer.concat(chunks);
}

export async function readLimitedBytes(
  response: Pick<Response, "body" | "headers">,
  maxBytes: number,
  adapterKind: string,
): Promise<Buffer> {
  return readBoundedBytes(response, maxBytes, (limit) => overLimit(limit, adapterKind));
}

export function limitedFetch(
  fetchImpl: typeof globalThis.fetch,
  maxBytes: number,
  adapterKind: string,
): typeof globalThis.fetch {
  return async (input, init) => {
    const response = await fetchImpl(input, init);
    const declared = Number(response.headers.get("content-length") ?? Number.NaN);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel();
      throw overLimit(maxBytes, adapterKind);
    }
    if (response.body === null) return response;
    let received = 0;
    const capped = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          received += chunk.byteLength;
          if (received > maxBytes) controller.error(overLimit(maxBytes, adapterKind));
          else controller.enqueue(chunk);
        },
      }),
    );
    return new Response(capped, {
      headers: response.headers,
      status: response.status,
      statusText: response.statusText,
    });
  };
}

export function assertWithinLimit(bytes: Uint8Array, maxBytes: number, adapterKind: string): void {
  if (bytes.byteLength > maxBytes) throw overLimit(maxBytes, adapterKind);
}

export function overLimit(maxBytes: number, adapterKind: string): EveAttachmentError {
  return new EveAttachmentError({
    adapterKind,
    kind: "resolver-threw",
    message: `it is over the ${formatMegabytes(maxBytes)} upload limit.`,
  });
}

function formatMegabytes(bytes: number): string {
  const megabytes = bytes / (1024 * 1024);
  return `${Number.isInteger(megabytes) ? megabytes : megabytes.toFixed(1)} MB`;
}
