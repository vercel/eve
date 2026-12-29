// @linux-only: delivery dedup on Workflow; in-memory schedules
import { afterEach, describe, expect, it, vi } from "vitest";
import { createChannelOperations } from "#channel/channel-operations.js";
import { createCrossChannelToFn, toCrossChannelTargets } from "#channel/cross-channel-receive.js";
import { createSession } from "#channel/session.js";
import { deliveryIdForIdempotencyKey } from "#channel/delivery-idempotency.js";
import { createTestRuntime } from "#testing/app-harness.js";
import {
  createBundledRuntimeCompiledArtifactsSource,
  resolveSessionAgentFromSource,
} from "#execution/session/runtime-artifacts-source.js";
import { createDualHostedRuntime } from "#hosts/world/hosted-runtime.js";
import { getWorld } from "#hosts/workflow/runtime/runtime.js";
import { captureSessionEvents } from "#testing/events.js";
import { waitForParkedTurnStep } from "#testing/session-test-helpers.js";
import { ScheduleDispatcher } from "#channel/schedule.js";
import { slackChannel } from "#channels/slack/slackChannel.js";
import { defineChannel, POST } from "#definitions/authoring/channel.js";
import { defineHook } from "#definitions/authoring/hook.js";
import { inMemoryScheduleProvider } from "#schedules/providers/in-memory.js";
import { defineDynamicSchedules } from "#schedules/subscription.js";
import { createScheduleCollectionPayload } from "#schedules/runtime/payload.js";
import { z } from "zod";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("delivery idempotency", () => {
  it("deduplicates racing initial and follow-up sends across addresses and replay", async () => {
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", await (await getWorld()).getDeploymentId());
    const messages: string[] = [];
    const app = await createTestRuntime({
      agent: { name: "keyed-delivery", limits: { sessionTimeoutMs: false } },
      hooks: {
        record: defineHook({
          events: {
            "turn.started"() {
              messages.push("turn");
            },
          },
        }),
      },
    });
    await app.run(async () => {
      const runtime = createDualHostedRuntime({
        compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      });
      const operations = () =>
        createChannelOperations({ adapter: { kind: "http" }, channelName: "test", runtime });
      const address = crypto.randomUUID();
      const send = () =>
        operations()
          .from(address)
          .send("Alice asks for a report.", { auth: null, idempotencyKey: "initial" });
      const initial = await Promise.all([send(), send()]);
      expect(initial[0]!.sessionId).toBe(initial[1]!.sessionId);
      const session = initial[0]!;
      const stream = captureSessionEvents(await runtime.getEventStream(session.sessionId));
      let completed = false;
      try {
        await stream.nextTurn();
        await waitForParkedTurnStep(session.sessionId);
        const firstResults = await Promise.all(
          initial.map((receipt) => receipt.result({ signal: AbortSignal.timeout(5_000) })),
        );
        expect(firstResults.map((result) => result.outcome).sort()).toEqual(["handled", "ignored"]);
        expect((await (await send()).result({ signal: AbortSignal.timeout(5_000) })).outcome).toBe(
          "ignored",
        );
        const fixed = createSession(session.sessionId, runtime);
        const followUp = () =>
          fixed.send("Bob asks for the next step.", {
            auth: null,
            idempotencyKey: "followup",
            turnPolicy: "queue",
          });
        await Promise.all([followUp(), followUp()]);
        await stream.nextTurn();
        await waitForParkedTurnStep(session.sessionId, 2);
        expect(
          (await (await followUp()).result({ signal: AbortSignal.timeout(5_000) })).outcome,
        ).toBe("ignored");
        await fixed.send("Alice thanks Bob.", { auth: null, turnPolicy: "queue" });
        await stream.nextTurn();
        await waitForParkedTurnStep(session.sessionId, 3);
        await fixed.end();
        completed = true;
        expect(messages).toHaveLength(3);
      } finally {
        stream.dispose();
        if (!completed) {
          await runtime
            .dispatchSession({
              command: { deliveryId: "cleanup", kind: "reset" },
              sessionId: session.sessionId,
            })
            .catch(() => {});
        }
        await runtime.close();
      }
    });
  }, 60_000);

  it("gives both of two racing first sends to an address the session that takes them", async () => {
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", await (await getWorld()).getDeploymentId());
    let turns = 0;
    const app = await createTestRuntime({
      agent: { name: "racing-first-sends", limits: { sessionTimeoutMs: false } },
      hooks: {
        record: defineHook({
          events: {
            "turn.started"() {
              turns += 1;
            },
          },
        }),
      },
    });
    await app.run(async () => {
      const runtime = createDualHostedRuntime({
        compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      });
      const address = createChannelOperations({
        adapter: { kind: "http" },
        channelName: "test",
        runtime,
      }).from(crypto.randomUUID());
      const [alice, bob] = await Promise.all([
        address.send("Alice asks for the report.", { auth: null, turnPolicy: "queue" }),
        address.send("Bob asks for the summary.", { auth: null, turnPolicy: "queue" }),
      ]);
      let completed = false;
      try {
        expect(bob.sessionId).toBe(alice.sessionId);
        const outcomes = await Promise.all(
          [alice, bob].map(
            async (receipt) =>
              (await receipt.result({ signal: AbortSignal.timeout(10_000) })).outcome,
          ),
        );
        expect(outcomes).toEqual(["handled", "handled"]);
        await waitForParkedTurnStep(alice.sessionId, 2);
        expect(turns).toBe(2);
        await createSession(alice.sessionId, runtime).end();
        completed = true;
      } finally {
        if (!completed) {
          for (const sessionId of new Set([alice.sessionId, bob.sessionId])) {
            await runtime
              .dispatchSession({
                command: { deliveryId: "cleanup", kind: "reset" },
                sessionId,
              })
              .catch(() => {});
          }
        }
        await runtime.close();
      }
    });
  }, 60_000);

  it("delivers a cancel sent as soon as a session is created", async () => {
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", await (await getWorld()).getDeploymentId());
    const app = await createTestRuntime({
      agent: { name: "cancel-on-create", limits: { sessionTimeoutMs: false } },
    });
    await app.run(async () => {
      const runtime = createDualHostedRuntime({
        compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      });
      const started = await runtime.createSession({
        adapter: { kind: "http" },
        auth: null,
        input: { message: "Alice asks for a long report." },
      });
      const stream = captureSessionEvents(started.events);
      try {
        await expect(
          runtime.dispatchSession({
            command: { deliveryId: "alice-stop", kind: "cancel" },
            sessionId: started.sessionId,
          }),
        ).resolves.toMatchObject({ sessionId: started.sessionId, status: "accepted" });
        await stream.nextUntil(
          (event) => event.type === "turn.settled" || event.type === "session.ended",
        );
      } finally {
        stream.dispose();
        await runtime
          .dispatchSession({
            command: { deliveryId: "cleanup", kind: "reset" },
            sessionId: started.sessionId,
          })
          .catch(() => {});
        await runtime.close();
      }
    });
  }, 60_000);

  it("gives a keyed request's repeat the original receipt, as the session route does", async () => {
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", await (await getWorld()).getDeploymentId());
    let turns = 0;
    const app = await createTestRuntime({
      agent: { name: "keyed-receipt", limits: { sessionTimeoutMs: false } },
      hooks: {
        record: defineHook({
          events: {
            "turn.started"() {
              turns += 1;
            },
          },
        }),
      },
    });
    await app.run(async () => {
      const runtime = createDualHostedRuntime({
        compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      });
      const started = await createChannelOperations({
        adapter: { kind: "http" },
        channelName: "test",
        runtime,
      })
        .from(crypto.randomUUID())
        .send("Alice opens the session.", { auth: null });
      const stream = captureSessionEvents(await runtime.getEventStream(started.sessionId));
      let completed = false;
      try {
        await stream.nextTurn();
        await waitForParkedTurnStep(started.sessionId);
        const idempotencyKey = "agent-session:run_0:step_3:child:send";
        const deliveryId = await deliveryIdForIdempotencyKey(idempotencyKey);
        const fixed = createSession(started.sessionId, runtime);
        const continueOnce = () =>
          fixed.send("Bob asks for the next step.", {
            auth: null,
            deliveryId,
            idempotencyKey,
            turnPolicy: "queue",
          } as Parameters<typeof fixed.send>[1]);
        const first = await continueOnce();
        const repeat = await continueOnce();
        expect(first.deliveryId).toBe(deliveryId);
        expect(repeat.deliveryId).toBe(deliveryId);
        await stream.nextTurn();
        await waitForParkedTurnStep(started.sessionId, 2);
        const outcomes = await Promise.all(
          [first, repeat].map(
            async (receipt) =>
              (await receipt.result({ signal: AbortSignal.timeout(5_000) })).outcome,
          ),
        );
        expect(outcomes).toEqual(["handled", "handled"]);
        await fixed.end();
        completed = true;
        expect(turns).toBe(2);
      } finally {
        stream.dispose();
        if (!completed) {
          await runtime
            .dispatchSession({
              command: { deliveryId: "cleanup", kind: "reset" },
              sessionId: started.sessionId,
            })
            .catch(() => {});
        }
        await runtime.close();
      }
    });
  }, 60_000);

  it.each([
    ["after the first turn parks", "parked"],
    ["while the first send is in flight", "racing"],
  ] as const)(
    "reaches one session when a keyed to().send() to a threadless Slack target retries %s",
    async (_label, timing) => {
      vi.stubEnv("VERCEL_DEPLOYMENT_ID", await (await getWorld()).getDeploymentId());
      vi.stubEnv("SLACK_BOT_TOKEN", "xoxb-test");
      let nextTs = 1;
      const realFetch = globalThis.fetch;
      vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.hostname !== "slack.com") return realFetch(input, init);
        const ts = `1700000000.${String(nextTs++).padStart(6, "0")}`;
        return Response.json({ ok: true, channel: "C_OPS", message: { ts }, messages: [], ts });
      });
      const turns: string[] = [];
      const app = await createTestRuntime({
        agent: { name: "keyed-slack-handoff", limits: { sessionTimeoutMs: false } },
        channels: {
          slack: slackChannel({ credentials: { botToken: "xoxb-test", signingSecret: "s" } }),
        },
        hooks: {
          record: defineHook({
            events: {
              "turn.started"() {
                turns.push("turn");
              },
            },
          }),
        },
      });
      await app.run(async () => {
        const compiledArtifactsSource = createBundledRuntimeCompiledArtifactsSource();
        const runtime = createDualHostedRuntime({ compiledArtifactsSource });
        const agent = await resolveSessionAgentFromSource({ compiledArtifactsSource });
        const channels = agent.channels?.() ?? [];
        const to = createCrossChannelToFn(runtime, toCrossChannelTargets(channels));
        const slack = channels.find((channel) => channel.name === "slack")!.definition!;
        const send = () =>
          to(slack, { channelId: "C_OPS" }).send("Alice opened incident 42.", {
            auth: null,
            idempotencyKey: `pagerduty:incident-42:${timing}`,
          });

        const racing = timing === "racing" ? await Promise.all([send(), send()]) : undefined;
        const first = racing?.[0] ?? (await send());
        const stream = captureSessionEvents(await runtime.getEventStream(first.sessionId));
        try {
          await stream.nextTurn();
          await waitForParkedTurnStep(first.sessionId);
          const retry = racing?.[1] ?? (await send());
          expect(retry.sessionId).toBe(first.sessionId);
          const outcomes = await Promise.all(
            [first, retry].map(
              async (delivery) =>
                (await delivery.result({ signal: AbortSignal.timeout(5_000) })).outcome,
            ),
          );
          expect(outcomes.sort()).toEqual(["handled", "ignored"]);
          await createSession(first.sessionId, runtime).send("Bob is on it.", {
            auth: null,
            turnPolicy: "queue",
          });
          await stream.nextTurn();
          await waitForParkedTurnStep(first.sessionId, 2);
          expect(turns).toHaveLength(2);
        } finally {
          stream.dispose();
          await runtime
            .dispatchSession({
              command: { deliveryId: "cleanup", kind: "reset" },
              sessionId: first.sessionId,
            })
            .catch(() => {});
          await runtime.close();
        }
      });
    },
    60_000,
  );

  it("reaches one session when a dynamic schedule's callback retries a keyed send", async () => {
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", await (await getWorld()).getDeploymentId());
    const turns: string[] = [];
    const outbox = defineChannel<undefined, void, { inbox: string }>({
      routes: [POST("/outbox", async () => new Response("ok"))],
      async receive({ message, target, ...send }, { from }) {
        return await from(target.inbox).send(message, send);
      },
    });
    const app = await createTestRuntime({
      agent: { name: "keyed-schedule", limits: { sessionTimeoutMs: false } },
      channels: {
        outbox: outbox,
      },
      hooks: {
        record: defineHook({
          events: {
            "turn.started"() {
              turns.push("turn");
            },
          },
        }),
      },
    });
    await app.run(async () => {
      const compiledArtifactsSource = createBundledRuntimeCompiledArtifactsSource();
      const agent = await resolveSessionAgentFromSource({ compiledArtifactsSource });
      const runtime = createDualHostedRuntime({ compiledArtifactsSource });
      const dispatcher = new ScheduleDispatcher({
        runtime,
        channels: agent.channels?.() ?? [],
      });
      const definition = defineDynamicSchedules({
        provider: inMemoryScheduleProvider(),
        inputSchema: z.object({ task: z.string() }),
        auth: () => ({
          attributes: {},
          authenticator: "test",
          principalId: "alice",
          principalType: "user",
        }),
        async run({ payload, occurrence, to }) {
          await to(outbox, { inbox: "team" }).send(payload.task, {
            idempotencyKey: `${occurrence.executionId}:digest`,
          });
        },
      });
      const occurrence = (scheduleId: string) => ({
        collection: "digests",
        executionId: "exec-1",
        name: scheduleId,
        scheduleId,
        scheduledAt: "2026-10-27T09:00:00Z",
      });
      const trigger = async (scheduleId: string) =>
        (
          await dispatcher.triggerCollection({
            collectionId: "digests",
            definition,
            occurrence: occurrence(scheduleId),
            payload: createScheduleCollectionPayload({
              application: "fixture",
              collection: "digests",
              envelope: {
                version: 3,
                payload: { task: "Alice asks for the weekly digest." },
                scope: "alice",
                principal: { type: "user", authenticator: "test", principalId: "alice" },
              },
            }),
            schedule: { disable: async () => {}, delete: async () => {} },
          })
        ).sessions[0]!;

      const first = await trigger("weekly");
      const other = await trigger("daily");
      const stream = captureSessionEvents(await runtime.getEventStream(first.sessionId));
      try {
        await stream.nextTurn();
        await waitForParkedTurnStep(first.sessionId);
        const retry = await trigger("weekly");
        expect(retry.sessionId).toBe(first.sessionId);
        expect(other.sessionId).not.toBe(first.sessionId);
        const outcomes = await Promise.all(
          [first, retry].map(
            async (delivery) =>
              (await delivery.result({ signal: AbortSignal.timeout(5_000) })).outcome,
          ),
        );
        expect(outcomes).toEqual(["handled", "ignored"]);
      } finally {
        stream.dispose();
        await Promise.all([
          runtime
            .dispatchSession({
              command: { deliveryId: "cleanup-1", kind: "reset" },
              sessionId: first.sessionId,
            })
            .catch(() => {}),
          runtime
            .dispatchSession({
              command: { deliveryId: "cleanup-2", kind: "reset" },
              sessionId: other.sessionId,
            })
            .catch(() => {}),
        ]);
        await runtime.close();
      }
    });
  }, 60_000);
});
