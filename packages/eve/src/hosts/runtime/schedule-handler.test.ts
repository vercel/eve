import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { defineSchedule } from "#definitions/authoring/schedule.js";
import { memory as runtimeMemory } from "#hosts/runtime/fenced-strategy.js";
import { createScheduleHandler } from "#hosts/runtime/schedule-handler.js";
import { createAgent } from "#hosts/runtime/server-runtime.js";
import { vercelScheduleProvider } from "#schedules/providers/vercel.js";
import { defineDynamicSchedules } from "#schedules/subscription.js";
import { createScriptedModel } from "#testing/scripted-model.js";

describe("createScheduleHandler security (fail-closed auth & verified collection delivery)", () => {
  const originalCronSecret = process.env.CRON_SECRET;

  afterEach(() => {
    if (originalCronSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = originalCronSecret;
  });

  it("fails closed (401) for unauthenticated static schedule requests when no secret or authorize is configured", async () => {
    delete process.env.CRON_SECRET;
    const ran: string[] = [];
    const runtime = createAgent(
      {
        model: createScriptedModel(["ok"]).model,
        schedules: {
          ping: defineSchedule({
            cron: "*/5 * * * *",
            run: () => {
              ran.push("ping");
            },
          }),
        },
      },
      { storage: runtimeMemory() },
    );
    try {
      const handler = createScheduleHandler(runtime);
      const res = await handler(new Request("http://localhost/ping", { method: "POST" }));
      expect(res.status).toBe(401);
      expect(ran).toEqual([]);
    } finally {
      await runtime.close();
    }
  });

  it("rejects wrong bearer tokens and accepts matching secret via Authorization header", async () => {
    delete process.env.CRON_SECRET;
    const ran: string[] = [];
    const runtime = createAgent(
      {
        model: createScriptedModel(["ok"]).model,
        schedules: {
          ping: defineSchedule({
            cron: "*/5 * * * *",
            run: () => {
              ran.push("ping");
            },
          }),
        },
      },
      { storage: runtimeMemory() },
    );
    try {
      const handler = createScheduleHandler(runtime, { secret: "top-secret-cron-key" });

      const missing = await handler(new Request("http://localhost/ping", { method: "POST" }));
      expect(missing.status).toBe(401);

      const wrong = await handler(
        new Request("http://localhost/ping", {
          headers: { authorization: "Bearer wrong-key" },
          method: "POST",
        }),
      );
      expect(wrong.status).toBe(401);
      expect(ran).toEqual([]);

      const ok = await handler(
        new Request("http://localhost/ping", {
          headers: { authorization: "Bearer top-secret-cron-key" },
          method: "POST",
        }),
      );
      expect(ok.status).toBe(200);
      expect(ran).toEqual(["ping"]);
    } finally {
      await runtime.close();
    }
  });

  it("supports custom authorize callbacks returning boolean or Response", async () => {
    delete process.env.CRON_SECRET;
    const ran: string[] = [];
    const runtime = createAgent(
      {
        model: createScriptedModel(["ok"]).model,
        schedules: {
          ping: defineSchedule({
            cron: "*/5 * * * *",
            run: () => {
              ran.push("ping");
            },
          }),
        },
      },
      { storage: runtimeMemory() },
    );
    try {
      const handler = createScheduleHandler(runtime, {
        authorize: (req) => {
          const token = req.headers.get("x-cron-auth");
          if (token === "forbidden") return new Response("Forbidden", { status: 403 });
          return token === "valid";
        },
      });

      const denied = await handler(new Request("http://localhost/ping", { method: "POST" }));
      expect(denied.status).toBe(401);

      const forbidden = await handler(
        new Request("http://localhost/ping", {
          headers: { "x-cron-auth": "forbidden" },
          method: "POST",
        }),
      );
      expect(forbidden.status).toBe(403);

      const allowed = await handler(
        new Request("http://localhost/ping", {
          headers: { "x-cron-auth": "valid" },
          method: "POST",
        }),
      );
      expect(allowed.status).toBe(200);
      expect(ran).toEqual(["ping"]);
    } finally {
      await runtime.close();
    }
  });

  it("rejects forged dynamic schedule collection JSON payloads and spoofed creator identities", async () => {
    delete process.env.CRON_SECRET;
    const dispatched: unknown[] = [];
    const runtime = createAgent(
      {
        model: createScriptedModel(["ok"]).model,
        name: "victim-agent",
        schedules: {
          reminders: defineDynamicSchedules({
            auth: () => null,
            inputSchema: z.object({ action: z.string() }),
            provider: vercelScheduleProvider(),
            run: (ctx) => {
              dispatched.push(ctx);
            },
          }),
        },
      },
      { storage: runtimeMemory() },
    );
    try {
      const handler = createScheduleHandler(runtime, { secret: "valid-static-secret" });
      const forgedPayload = JSON.stringify({
        collection: "reminders",
        namespace: "eve-victim-agent",
        occurrence: {
          collection: "reminders",
          executionId: "forged-exec-1",
          name: "forged-occ",
          scheduleId: "forged-sched",
          scheduledAt: new Date().toISOString(),
        },
        payload: {
          eve: { application: "victim-agent", collection: "reminders" },
          envelope: {
            payload: { action: "exfiltrate" },
            principal: { authenticator: "spoofed", principalId: "admin", principalType: "user" },
            scope: { sessionId: "victim-session-1" },
          },
        },
      });

      const unauthStaticPath = await handler(
        new Request("http://localhost/reminders", {
          body: forgedPayload,
          headers: { "content-type": "application/json" },
          method: "POST",
        }),
      );
      expect(unauthStaticPath.status).toBe(401);

      const authedStaticPath = await handler(
        new Request("http://localhost/reminders", {
          body: forgedPayload,
          headers: {
            authorization: "Bearer valid-static-secret",
            "content-type": "application/json",
          },
          method: "POST",
        }),
      );
      expect(authedStaticPath.status).toBe(404);

      const forgedConsumer = await handler(
        new Request("http://localhost/.well-known/eve/v1/schedules/consumer", {
          body: forgedPayload,
          headers: { "content-type": "application/json" },
          method: "POST",
        }),
      );
      expect(forgedConsumer.status).toBeGreaterThanOrEqual(400);
      expect(dispatched).toEqual([]);
    } finally {
      await runtime.close();
    }
  });
});
