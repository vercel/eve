import { afterEach, describe, expect, it, vi } from "vitest";

import { Client } from "#client/client.js";
import { encodeLine } from "#protocol/session-events/envelope.js";
import {
  EVE_MESSAGE_STREAM_VERSION,
  EVE_STREAM_TAIL_INDEX_HEADER,
  EVE_STREAM_VERSION_HEADER,
} from "#protocol/session-http.js";
import { createTestAgentInfoResult } from "#testing/channel-fixtures/agent-info-fixture.js";

const AGENT_INFO = createTestAgentInfoResult({
  agentRoot: "/tmp/weather-agent/agent",
  appRoot: "/tmp/weather-agent",
  name: "Weather Agent",
});

function streamResponse(deliveryId: string, tailIndex = 0): Response {
  return new Response(
    encodeLine({
      at: "2026-10-20T00:00:00.000Z",
      facts: [
        { type: "delivery.admitted", data: { deliveryId } },
        { type: "delivery.settled", data: { deliveryId, outcome: "completed" } },
      ],
    }),
    {
      headers: {
        [EVE_STREAM_TAIL_INDEX_HEADER]: String(tailIndex),
        [EVE_STREAM_VERSION_HEADER]: EVE_MESSAGE_STREAM_VERSION,
      },
    },
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Client custom fetch", () => {
  it("uses ClientOptions.fetch for every client and session operation without calling globalThis.fetch", async () => {
    const globalFetch = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("globalThis.fetch must not be called"));

    let deliveries = 0;
    const calls: Array<{ readonly method: string; readonly url: string }> = [];
    const customFetch = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      const method = (
        init?.method ?? (input instanceof Request ? input.method : "GET")
      ).toUpperCase();
      calls.push({ method, url });

      const parsed = new URL(url);
      if (method === "GET" && parsed.pathname === "/eve/v1/health") {
        return Response.json({ ok: true, status: "ready", workflowId: "wf_1" });
      }
      if (method === "GET" && parsed.pathname === "/eve/v1/info") {
        return Response.json(AGENT_INFO);
      }
      if (method === "GET" && parsed.pathname === "/custom") {
        return new Response("ok", { status: 200 });
      }
      if (method === "POST" && parsed.pathname === "/eve/v1/session") {
        if (init?.body === undefined) {
          return Response.json({ sessionId: "session_idle" }, { status: 200 });
        }
        deliveries += 1;
        return Response.json(
          { deliveryId: `d_${deliveries}`, sessionId: "session_1" },
          { status: 202 },
        );
      }
      if (method === "POST" && parsed.pathname === "/eve/v1/session/session_idle") {
        return Response.json({ ok: true, status: "ready" }, { status: 200 });
      }
      if (method === "POST" && parsed.pathname === "/eve/v1/session/session_1") {
        deliveries += 1;
        return Response.json(
          { deliveryId: `d_${deliveries}`, sessionId: "session_1" },
          { status: 202 },
        );
      }
      if (
        method === "POST" &&
        /^\/eve\/v1\/session\/session_1\/(cancel|clear|compact|end)$/.test(parsed.pathname)
      ) {
        deliveries += 1;
        return Response.json(
          { ok: true, deliveryId: `d_${deliveries}`, sessionId: "session_1" },
          { status: 202 },
        );
      }
      if (method === "GET" && parsed.pathname === "/eve/v1/session/session_1/stream") {
        const startIndex = Number(parsed.searchParams.get("startIndex") ?? "0");
        return streamResponse(`d_${deliveries}`, startIndex);
      }
      return new Response("not found", { status: 404 });
    });

    const client = new Client({
      baseUrl: "https://eve.test",
      fetch: customFetch,
    });

    await expect(client.health()).resolves.toMatchObject({ ok: true, status: "ready" });
    await expect(client.info()).resolves.toMatchObject({ agent: { name: "Weather Agent" } });
    await expect((await client.fetch("/custom")).text()).resolves.toBe("ok");

    const { session: idleSession } = await client.sessions.create();
    await expect(idleSession.prewarm()).resolves.toEqual({ status: "ready" });

    const { delivery: createdDelivery, session } = await client.sessions.create({
      message: "Hello",
    });
    await createdDelivery.result();

    const followUp = await session.send("Second");
    await followUp.result();

    const responseDelivery = await session.respond([{ interactionId: "i_1", text: "yes" }]);
    await responseDelivery.result();

    const snapshot = await session.snapshot();
    expect(snapshot.events.length).toBeGreaterThan(0);

    const streamed: unknown[] = [];
    for await (const event of session.stream({ follow: false, startIndex: 0 })) {
      streamed.push(event);
    }
    expect(streamed.length).toBeGreaterThan(0);

    await (await session.cancel()).result();
    await (await session.clear()).result();
    await (await session.compact()).result();
    await (await session.end({ reason: "done" })).result();

    expect(globalFetch).not.toHaveBeenCalled();
    expect(customFetch).toHaveBeenCalled();
    expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual(
      expect.arrayContaining([
        "GET /eve/v1/health",
        "GET /eve/v1/info",
        "GET /custom",
        "POST /eve/v1/session",
        "POST /eve/v1/session/session_idle",
        "POST /eve/v1/session/session_1",
        "GET /eve/v1/session/session_1/stream",
        "POST /eve/v1/session/session_1/cancel",
        "POST /eve/v1/session/session_1/clear",
        "POST /eve/v1/session/session_1/compact",
        "POST /eve/v1/session/session_1/end",
      ]),
    );
  });
});
