import { get, list, put } from "@vercel/blob";

import { ResultStoreError, type BlobClient, type StoreBlob } from "../core/result-store.ts";

export const RESULT_STORE_TOKEN_ENV = "EVE_BENCH_BLOB_READ_WRITE_TOKEN";
const ACCESS = "private";
const LIST_PAGE_SIZE = 1000;

export function resultStoreToken(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const token = env[RESULT_STORE_TOKEN_ENV];
  return token && token.trim().length > 0 ? token : undefined;
}

/**
 * Vercel Blob client bound to the read-write token from the environment. Every SDK
 * failure is rewrapped so token-bearing URLs and provider messages never surface.
 */
export function createVercelBlobClient(
  readToken: () => string | undefined = resultStoreToken,
): BlobClient {
  const token = (): string => {
    const value = readToken();
    if (!value) throw new ResultStoreError(`${RESULT_STORE_TOKEN_ENV} is not configured`);
    return value;
  };
  return {
    async *list(prefix: string): AsyncIterable<StoreBlob> {
      const credential = token();
      let cursor: string | undefined;
      do {
        let page;
        try {
          page = await list({ prefix, cursor, limit: LIST_PAGE_SIZE, token: credential });
        } catch (error) {
          throw wrap("listing the result store failed", error);
        }
        for (const blob of page.blobs)
          yield { pathname: blob.pathname, url: blob.url, size: blob.size };
        cursor = page.hasMore ? page.cursor : undefined;
      } while (cursor);
    },
    async get(url: string, maxBytes: number) {
      // Reads use the URL returned by list(): the SDK re-encodes escapes in raw pathnames.
      if (!url.startsWith("https://"))
        throw new ResultStoreError("stored objects are read by their listed URL");
      const credential = token();
      let response;
      try {
        response = await get(url, { access: ACCESS, token: credential, useCache: false });
      } catch (error) {
        throw wrap("reading from the result store failed", error);
      }
      if (!response) return undefined;
      if (response.statusCode !== 200 || !response.stream)
        throw new ResultStoreError("reading from the result store failed");
      if (response.blob.size > maxBytes) {
        await response.stream.cancel().catch(() => undefined);
        throw new ResultStoreError("stored object exceeds the size limit");
      }
      return readBounded(response.stream, maxBytes);
    },
    async put(pathname: string, body: string, contentType: string) {
      const credential = token();
      try {
        const stored = await put(pathname, body, {
          access: ACCESS,
          token: credential,
          contentType,
          addRandomSuffix: false,
          allowOverwrite: false,
        });
        return { url: stored.url };
      } catch (error) {
        throw wrap("writing to the result store failed", error);
      }
    },
  };
}

async function readBounded(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new ResultStoreError("stored object exceeds the size limit");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

function wrap(message: string, cause: unknown): ResultStoreError {
  // Provider messages can embed request URLs; keep them on the cause only.
  return new ResultStoreError(message, { cause });
}
