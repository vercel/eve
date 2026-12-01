/**
 * Shared guards for the asset tools, which read and write the project's private Vercel Blob
 * store with the ambient Vercel OIDC credentials.
 *
 * @remarks
 * `eve/memory/` is where eve's file memory keeps each writer's preferences when it shares the
 * asset store, and `writer-preferences/` is where earlier versions of this template kept them.
 * The asset tools treat both as off-limits, so they can't be used as a side channel to read or
 * overwrite another writer's preferences. Downloads are also restricted to Vercel Blob hosts,
 * because their URL is model-supplied.
 */

/**
 * Blob path prefixes the general-purpose asset tools refuse.
 */
const RESERVED_PREFIXES = ["eve/memory/", "writer-preferences/"] as const;

/**
 * Error returned by an asset tool asked to touch a reserved path.
 */
export const RESERVED_PATH_ERROR =
  "That path is reserved for writer memory and isn't available to the asset tools.";

/**
 * Host suffix a downloadable URL must end with.
 */
const BLOB_HOST_SUFFIX = ".blob.vercel-storage.com";

const LEADING_SLASHES = /^\/+/;
const AMBIGUOUS_PATH = /[%\\?#]|(?:^|\/)\.{1,2}(?:\/|$)/;

/**
 * Whether a Blob pathname falls under a reserved prefix.
 *
 * @remarks
 * Use the same decoded, slash-stripped representation for storage paths and URL paths. Reject
 * nested escapes, traversal, URL delimiters, backslashes, and control characters: their
 * interpretation can differ between the storage API and an HTTP URL.
 *
 * @param pathname - A Blob object pathname, e.g. `drafts/post.md`.
 * @returns `true` when the path is reserved, malformed, or ambiguous.
 */
export const isReservedPath = (pathname: string): boolean => {
  try {
    const normalized = decodeURIComponent(pathname).replace(
      LEADING_SLASHES,
      ""
    );
    return (
      AMBIGUOUS_PATH.test(normalized) ||
      Array.from(normalized).some((char) => {
        const code = char.charCodeAt(0);
        return code < 32 || code === 127;
      }) ||
      RESERVED_PREFIXES.some((prefix) => normalized.startsWith(prefix))
    );
  } catch {
    return true;
  }
};

/**
 * Whether a Blob URL points at a reserved object.
 *
 * @param url - A full Blob URL.
 * @returns `true` when the URL addresses a reserved object or cannot be checked safely.
 */
export const isReservedUrl = (url: string): boolean => {
  try {
    return isReservedPath(new URL(url).pathname);
  } catch {
    return true;
  }
};

/**
 * Refuses a model-supplied download URL unless it is an HTTPS Vercel Blob URL for an ordinary
 * object.
 *
 * @param url - The URL supplied to the `download_asset` tool.
 * @returns The error message to return, or `null` when the URL is allowed.
 */
export const blobDownloadError = (url: string): string | null => {
  if (isReservedUrl(url)) {
    return RESERVED_PATH_ERROR;
  }
  if (!new URL(url).hostname.endsWith(BLOB_HOST_SUFFIX)) {
    return `Refusing to download: only Vercel Blob URLs (*${BLOB_HOST_SUFFIX}) are allowed.`;
  }
  return null;
};

/**
 * Reads a Blob response stream into memory, refusing more than `limit` bytes.
 *
 * @remarks
 * One fixed buffer bounds memory even when the stream sends many tiny chunks, and the limit is
 * enforced independently of the Blob metadata's `size`.
 *
 * @param stream - The response body.
 * @param limit - Maximum bytes accepted.
 * @returns The bytes read, at most `limit` long.
 * @throws When the stream carries more than `limit` bytes.
 */
export const readBlobStream = async (
  stream: ReadableStream<Uint8Array>,
  limit: number
): Promise<Uint8Array> => {
  const bytes = Buffer.alloc(limit);
  let length = 0;
  for await (const chunk of stream) {
    if (chunk.byteLength > limit - length) {
      throw new Error(
        `Asset too large: the download limit is ${limit} bytes. Use a smaller asset or split the file before downloading.`
      );
    }
    bytes.set(chunk, length);
    length += chunk.byteLength;
  }
  return bytes.subarray(0, length);
};
