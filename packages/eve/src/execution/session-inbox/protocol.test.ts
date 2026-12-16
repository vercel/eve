import { describe, expect, it } from "vitest";

import {
  decodeSessionInboxPayload,
  SessionInboxPayloadError,
} from "#execution/session-inbox/protocol.js";

describe("session inbox payloads", () => {
  it("normalizes send into the current delivery shape", () => {
    expect(
      decodeSessionInboxPayload({
        delivery: { deliveryId: "delivery-1" },
        kind: "send",
        payload: { message: "hello" },
      }),
    ).toEqual({
      auth: undefined,
      caller: undefined,
      deliveryMetadata: [{ deliveryId: "delivery-1", payloadIndex: 0 }],
      kind: "deliver",
      payloads: [{ message: "hello" }],
      requestId: undefined,
      title: undefined,
      turnPolicy: undefined,
    });
  });

  it("accepts only current delivery and control kinds", () => {
    expect(decodeSessionInboxPayload({ kind: "deliver", payloads: [] })).toEqual({
      kind: "deliver",
      payloads: [],
    });
    expect(() => decodeSessionInboxPayload({ kind: "legacy-send" })).toThrowError(
      SessionInboxPayloadError,
    );
    for (const idempotencyKey of ["", "x".repeat(257), 1]) {
      expect(() =>
        decodeSessionInboxPayload({ kind: "send", idempotencyKey, payload: { message: "hello" } }),
      ).toThrowError(SessionInboxPayloadError);
    }
    expect(
      decodeSessionInboxPayload({
        data: { id: "current", kind: "session-title", value: { title: "Hi" } },
        kind: "emit-data",
      }),
    ).toEqual({
      data: { id: "current", kind: "session-title", value: { title: "Hi" } },
      kind: "emit-data",
    });
    for (const bad of [
      { kind: "emit-data" },
      { data: { kind: "   ", value: { ok: true } }, kind: "emit-data" },
      { data: { id: "", kind: "title", value: { ok: true } }, kind: "emit-data" },
      { data: { kind: "title" }, kind: "emit-data" },
    ]) {
      expect(() => decodeSessionInboxPayload(bad)).toThrowError(SessionInboxPayloadError);
    }
  });
});
