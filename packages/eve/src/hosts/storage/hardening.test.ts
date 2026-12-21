import { describe, expect, it } from "vitest";

import {
  constantTimeEqual,
  hasForbiddenInternalUriScheme,
  PayloadTooLargeError,
  readLimitedBytes,
  sanitizeMediaType,
} from "#hosts/runtime/http-security.js";
import type { BlobRef, PlatformBlobStore } from "./blobs.js";
import { sha256Hex } from "./blobs.js";
import { encryptedBlobStore } from "./encryption.js";

function createMemoryBlobStore(): {
  readonly raw: Map<string, Uint8Array>;
  readonly store: PlatformBlobStore;
} {
  const raw = new Map<string, Uint8Array>();
  let seq = 0;
  return {
    raw,
    store: {
      async delete(id) {
        raw.delete(id);
      },
      async get(ref) {
        const data = raw.get(ref.id);
        if (data === undefined) throw new Error(`Missing blob ${ref.id}`);
        return data;
      },
      async put(bytes) {
        const id = `b_${++seq}`;
        raw.set(id, new Uint8Array(bytes));
        const ref: BlobRef = {
          bytes: bytes.byteLength,
          id,
          sha256: await sha256Hex(bytes),
        };
        return ref;
      },
    },
  };
}

describe("storage and http-security hardening", () => {
  it("encrypts custom PlatformBlobStore payloads with session/context AAD", async () => {
    const { raw, store } = createMemoryBlobStore();
    const key = crypto.getRandomValues(new Uint8Array(32));
    const encrypted = encryptedBlobStore(store, { secret: key });
    const secretText = "super-secret-attachment-body";
    const plaintext = new TextEncoder().encode(secretText);

    const ref = await encrypted.put(plaintext, { context: "attachment", sessionId: "sess-a" });
    const stored = raw.get(ref.id)!;
    expect(new TextDecoder().decode(stored.subarray(0, 4))).toBe("encb");
    expect(new TextDecoder().decode(stored)).not.toContain(secretText);

    const opened = await encrypted.get(ref, { context: "attachment", sessionId: "sess-a" });
    expect(new TextDecoder().decode(opened)).toBe(secretText);

    await expect(
      encrypted.get(ref, { context: "attachment", sessionId: "sess-b" }),
    ).rejects.toThrow();
    await expect(
      encrypted.get(ref, { context: "kv-spill", sessionId: "sess-a" }),
    ).rejects.toThrow();
  });

  it("enforces streaming byte caps, constant-time compare, internal URI blocking, and mediaType sanitization", async () => {
    let chunksPulled = 0;
    const oversizedStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled += 1;
        controller.enqueue(new Uint8Array(40));
      },
    });
    const req = new Request("https://eve.test/upload", {
      body: oversizedStream,
      duplex: "half",
      method: "POST",
    } as RequestInit);
    await expect(readLimitedBytes(req, 100)).rejects.toBeInstanceOf(PayloadTooLargeError);
    expect(chunksPulled).toBeLessThanOrEqual(4);

    expect(await constantTimeEqual("secret-token", "secret-token")).toBe(true);
    expect(await constantTimeEqual("secret-token", "secret-tokeN")).toBe(false);
    expect(await constantTimeEqual("short", "much-longer-token")).toBe(false);

    expect(hasForbiddenInternalUriScheme("eve-blob://attachment/s/eve-blob-1")).toBe(true);
    expect(hasForbiddenInternalUriScheme("  EVE-URL:https://internal")).toBe(true);
    expect(hasForbiddenInternalUriScheme("eve-sandbox://file.txt")).toBe(true);
    expect(hasForbiddenInternalUriScheme("eve-chat-sdk-file://123")).toBe(true);
    expect(hasForbiddenInternalUriScheme("https://example.com/a.png")).toBe(false);

    expect(sanitizeMediaType("image/png; charset=utf-8")).toBe("image/png");
    expect(sanitizeMediaType("text/html\r\nX-Evil: 1")).toBe("application/octet-stream");
    expect(sanitizeMediaType("not a mime")).toBe("application/octet-stream");
  });
});
