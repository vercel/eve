import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerInProcessWebhooks } from "#execution/hosts.js";
import { handleWebhookIngress } from "./ingress.js";

describe("handleWebhookIngress", () => {
  const enqueueBatch = vi.fn();
  let unregister: (() => void) | undefined;

  beforeEach(() => {
    enqueueBatch.mockReset();
    enqueueBatch.mockResolvedValue(undefined);
    unregister = registerInProcessWebhooks({ enqueueBatch });
  });

  afterEach(() => {
    unregister?.();
    vi.restoreAllMocks();
  });

  const base = {
    source: { kind: "channel" as const, name: "stripe", routePath: "/eve/v1/stripe" },
    path: "/eve/v1/stripe",
    methods: ["POST", "GET"] as const,
    requestIp: "203.0.113.10",
    compiledArtifactsSource: { kind: "disk" as const, appRoot: "/virtual/webhooks" },
  };

  it("enqueues a verified batch atomically in one enqueueBatch call", async () => {
    const verify = vi.fn(async () => ({
      ok: true as const,
      occurrences: [
        { id: "evt_1", name: "invoice.paid", data: { total: 100 } },
        {
          id: "evt_2",
          name: "invoice.failed",
          data: { total: 200 },
          timestamp: "2026-12-04T00:00:00Z",
        },
      ],
    }));

    const res = await handleWebhookIngress({
      ...base,
      request: new Request("https://agent.example/eve/v1/stripe", { method: "POST", body: "{}" }),
      verify,
    });

    expect(res.status).toBe(202);
    expect(enqueueBatch).toHaveBeenCalledTimes(1);
    expect(enqueueBatch.mock.calls[0]?.[0]).toMatchObject({
      source: base.source,
      occurrences: [
        { id: "evt_1", name: "invoice.paid", data: { total: 100 } },
        {
          id: "evt_2",
          name: "invoice.failed",
          data: { total: 200 },
          timestamp: "2026-12-04T00:00:00Z",
        },
      ],
    });
  });

  it("returns handshake responses, rejection statuses, method 405s, and bounds oversized batches", async () => {
    const denied = await handleWebhookIngress({
      ...base,
      request: new Request("https://agent.example/eve/v1/stripe", { method: "DELETE" }),
      verify: vi.fn(),
    });
    expect(denied.status).toBe(405);
    expect(denied.headers.get("Allow")).toBe("POST, GET");

    const challenge = await handleWebhookIngress({
      ...base,
      request: new Request("https://agent.example/eve/v1/stripe?challenge=ok", { method: "GET" }),
      verify: async () => ({ ok: true, respond: new Response("ok", { status: 200 }) }),
    });
    expect(challenge.status).toBe(200);
    expect(await challenge.text()).toBe("ok");
    expect(enqueueBatch).not.toHaveBeenCalled();

    const rejected = await handleWebhookIngress({
      ...base,
      request: new Request("https://agent.example/eve/v1/stripe", { method: "POST" }),
      verify: async () => ({ ok: false, status: 403 }),
    });
    expect(rejected.status).toBe(403);
    expect(enqueueBatch).not.toHaveBeenCalled();

    const oversized = await handleWebhookIngress({
      ...base,
      request: new Request("https://agent.example/eve/v1/stripe", { method: "POST" }),
      verify: async () => ({
        ok: true,
        occurrences: Array.from({ length: 101 }, (_, i) => ({
          id: `evt_${i}`,
          name: "bulk",
          data: {},
        })),
      }),
    });
    expect(oversized.status).toBe(400);
    expect(enqueueBatch).not.toHaveBeenCalled();

    const empty = await handleWebhookIngress({
      ...base,
      request: new Request("https://agent.example/eve/v1/stripe", { method: "POST" }),
      verify: async () => ({ ok: true, occurrences: [] }),
    });
    expect(empty.status).toBe(202);
    expect(enqueueBatch).not.toHaveBeenCalled();
  });
});
