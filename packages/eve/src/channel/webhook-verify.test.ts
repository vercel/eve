import { describe, expect, it, vi } from "vitest";

import {
  constantTimeCompare,
  DEFAULT_MAX_WEBHOOK_BYTES,
  readBoundedWebhookBody,
  readVerifiedWebhookBody,
  WebhookBodyTooLargeError,
} from "#channel/webhook-verify.js";

function streamedRequest(chunks: readonly Uint8Array[]): {
  readonly request: Request;
  readonly getPulled: () => number;
  readonly wasCancelled: () => boolean;
} {
  let index = 0;
  let pulled = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = chunks[index++];
      if (next === undefined) {
        controller.close();
        return;
      }
      pulled += next.byteLength;
      controller.enqueue(next);
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    getPulled: () => pulled,
    request: new Request("https://example.com/webhook", {
      body: stream,
      duplex: "half",
      method: "POST",
    } as RequestInit),
    wasCancelled: () => cancelled,
  };
}

describe("webhook-verify bounded reads", () => {
  it("defaults maxBytes to 25 MiB so large GitHub webhooks fit", () => {
    expect(DEFAULT_MAX_WEBHOOK_BYTES).toBe(25 * 1024 * 1024);
  });

  it("rejects declared Content-Length over maxBytes before calling the verifier", async () => {
    const verifier = vi.fn(() => true);
    const request = new Request("https://example.com/webhook", {
      body: "small",
      headers: { "content-length": "1025" },
      method: "POST",
    });

    await expect(
      readVerifiedWebhookBody(request, verifier, "rejected", { maxBytes: 1024 }),
    ).rejects.toThrow(WebhookBodyTooLargeError);
    expect(verifier).not.toHaveBeenCalled();
  });

  it("cancels streamed bodies once they exceed maxBytes", async () => {
    const { getPulled, request, wasCancelled } = streamedRequest([
      new Uint8Array(400),
      new Uint8Array(400),
      new Uint8Array(400),
      new Uint8Array(400),
    ]);

    await expect(readBoundedWebhookBody(request, 1000)).rejects.toThrow(WebhookBodyTooLargeError);
    expect(wasCancelled()).toBe(true);
    expect(getPulled()).toBeLessThanOrEqual(1200);
  });

  it.each([
    ["exact match", "sha256=abcdef0123456789", "sha256=abcdef0123456789", true],
    ["empty strings", "", "", true],
    ["single bit difference", "sha256=abcdef0123456789", "sha256=abcdef0123456788", false],
    ["different length", "sha256=abc", "sha256=abcd", false],
    ["variable-length secret prefix", "telegram-secret-token", "telegram-secret", false],
    ["empty vs non-empty", "", "a", false],
    ["unicode multi-byte same length", "é", "a", false],
    ["unicode multi-byte exact match", "tökén-✓", "tökén-✓", true],
  ])("constantTimeCompare handles %s", (_label, a, b, expected) => {
    expect(constantTimeCompare(a, b)).toBe(expected);
  });

  it.each([
    ["falsy boolean verifier", () => false],
    ["empty string verifier", () => ""],
    ["null verifier", () => null],
    ["undefined verifier", () => undefined],
  ])("readVerifiedWebhookBody rejects %s with rejectedMessage", async (_label, verifier) => {
    const request = new Request("https://example.com/webhook", { body: "payload", method: "POST" });
    await expect(readVerifiedWebhookBody(request, verifier, "bad signature")).rejects.toThrow(
      "bad signature",
    );
  });

  it("does not preallocate from declared Content-Length while reading a webhook body", async () => {
    const declared = 10 * 1024 * 1024;
    const alloc = vi.spyOn(Buffer, "alloc");
    try {
      const request = new Request("https://example.com/webhook", {
        body: new Blob(["ok"]).stream(),
        duplex: "half",
        headers: { "content-length": String(declared) },
        method: "POST",
      } as RequestInit);

      await expect(readBoundedWebhookBody(request)).resolves.toBe("ok");
      expect(alloc).not.toHaveBeenCalledWith(declared);
    } finally {
      alloc.mockRestore();
    }
  });

  it("handles hostile boundary bodies (exact limit passes, +1 byte fails)", async () => {
    const exact = new Request("https://example.com/webhook", {
      body: "a".repeat(512),
      method: "POST",
    });
    await expect(readBoundedWebhookBody(exact, 512)).resolves.toHaveLength(512);

    const over = new Request("https://example.com/webhook", {
      body: "a".repeat(513),
      method: "POST",
    });
    await expect(readBoundedWebhookBody(over, 512)).rejects.toThrow(WebhookBodyTooLargeError);
  });
});
