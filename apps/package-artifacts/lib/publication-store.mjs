import { BlobPreconditionFailedError, get, put } from "@vercel/blob";

// `head()` shares a per-minute Blob API quota with every store in the team, so read from the store
// itself. Compressed responses carry weak ETags, which `ifMatch` rejects.
export async function readPublished(pathname, credentials) {
  const result = await get(pathname, {
    ...credentials,
    access: "private",
    headers: { "accept-encoding": "identity" },
    useCache: false,
  });
  if (result === null) return undefined;
  return {
    bytes: Buffer.from(await new Response(result.stream).arrayBuffer()),
    etag: result.blob.etag,
  };
}

export async function updatePointer(pathname, manifest, credentials, assertCurrent) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const etag = (await readPublished(pathname, credentials))?.etag;
    await assertCurrent();

    try {
      await put(pathname, JSON.stringify(manifest), {
        ...credentials,
        access: "private",
        addRandomSuffix: false,
        allowOverwrite: etag !== undefined,
        cacheControlMaxAge: 60,
        contentType: "application/json",
        ...(etag === undefined ? {} : { ifMatch: etag }),
      });
      return;
    } catch (error) {
      const retryable =
        error instanceof BlobPreconditionFailedError ||
        (error instanceof Error && error.message.includes("already exists"));
      if (!retryable || attempt === 2) throw error;
    }
  }
}
