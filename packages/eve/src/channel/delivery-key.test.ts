import { describe, expect, it } from "vitest";
import { canonicalJson, createDeliveryKeyGenerator } from "./delivery-key.js";

describe("createDeliveryKeyGenerator", () => {
  it("produces deterministic keys per target and call index, independent of message content", () => {
    const first = createDeliveryKeyGenerator("eve-webhook", ["channel:stripe:/wh", "evt_1"]);
    const retry = createDeliveryKeyGenerator("eve-webhook", ["channel:stripe:/wh", "evt_1"]);

    const targetA = `channel:slack:${canonicalJson({ channelId: "C1", threadTs: "1.0" })}`;
    const targetAReordered = `channel:slack:${canonicalJson({ threadTs: "1.0", channelId: "C1" })}`;
    const targetB = `channel:slack:${canonicalJson({ channelId: "C2" })}`;

    const k1 = first(targetA);
    const k1SecondCall = first(targetA);
    const k1OtherTarget = first(targetB);

    const retryK1 = retry(targetAReordered);
    const retryK1SecondCall = retry(targetAReordered);

    expect(k1).toMatch(/^eve-webhook:[a-f0-9]{64}$/);
    expect(retryK1).toBe(k1);
    expect(retryK1SecondCall).toBe(k1SecondCall);
    expect(new Set([k1, k1SecondCall, k1OtherTarget]).size).toBe(3);
  });
});
