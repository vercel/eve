import { beforeEach, describe, expect, test, vi } from "vitest";

const blobs = new Map();
let revision = 0;

class BlobPreconditionFailedError extends Error {}

function store(pathname, body) {
  revision += 1;
  blobs.set(pathname, { body, etag: `"${revision}"` });
}

vi.mock("@vercel/blob", () => ({
  BlobPreconditionFailedError,
  get: async (pathname, { headers, useCache }) => {
    const blob = blobs.get(pathname);
    if (blob === undefined) return null;
    const strong = headers?.["accept-encoding"] === "identity" && useCache === false;
    return {
      stream: new Blob([blob.body]).stream(),
      blob: { etag: strong ? blob.etag : `W/${blob.etag}` },
    };
  },
  put: async (pathname, body, { allowOverwrite, ifMatch }) => {
    const existing = blobs.get(pathname);
    if (ifMatch !== undefined && existing?.etag !== ifMatch) {
      throw new BlobPreconditionFailedError("Precondition failed");
    }
    if (existing !== undefined && !allowOverwrite) throw new Error("This blob already exists");
    store(pathname, body);
  },
}));

const { updatePointer } = await import("./publication-store.mjs");

const pathname = "packages/refs/main.json";
const manifest = { sourceSha: "b".repeat(40) };
const published = () => JSON.parse(blobs.get(pathname).body);

beforeEach(() => {
  blobs.clear();
});

describe("package pointer", () => {
  test.each([
    ["creates a missing pointer", undefined],
    ["replaces an existing pointer", { sourceSha: "a".repeat(40) }],
  ])("%s", async (_name, existing) => {
    if (existing !== undefined) store(pathname, JSON.stringify(existing));
    await updatePointer(pathname, manifest, {}, async () => {});
    expect(published()).toEqual(manifest);
  });

  test.each([
    ["created", false],
    ["replaced", true],
  ])("rechecks the target when another build %s the pointer first", async (_name, exists) => {
    if (exists) store(pathname, "{}");
    let checks = 0;
    const update = updatePointer(pathname, manifest, {}, async () => {
      checks += 1;
      if (checks === 2) throw new Error("stale build");
      store(pathname, JSON.stringify({ sourceSha: "c".repeat(40) }));
    });
    await expect(update).rejects.toThrow("stale build");
    expect(published()).toEqual({ sourceSha: "c".repeat(40) });
  });
});
