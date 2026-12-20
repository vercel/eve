// @linux-only: in-process HTTP and custom-channel cancellation, steering, reset, and queued-identity evals
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";

import type { TurnPolicy } from "#channel/types.js";
import { defineChannel, POST } from "#channels/index.js";
import { createInProcessEvalHarness, type InProcessEvalHarness } from "#cli/dev/in-process-eval.js";
import { createAgent } from "#embed/create-agent.js";
import { defineEval } from "#evals/define-eval.js";
import { equals, satisfies } from "#evals/expect/index.js";
import { mockModel, type MockModelRequest, type MockModelResponse } from "#evals/mock-model.js";
import type { EveEvalTargetHandle } from "#evals/types.js";
import { never } from "#public/tools/approval/index.js";
import { defineTool } from "#tools/definition.js";

const TOOL_NAME = "wait-for-cancellation";

const THREADS_AUTH = {
  attributes: { source: "cancellation-eval" },
  authenticator: "threads",
  principalId: "cancellation-eval",
  principalType: "service",
} as const;

async function postJson<T>(
  target: EveEvalTargetHandle,
  path: string,
  body: unknown,
  expectedStatus = 200,
): Promise<T> {
  const response = await target.fetch(path, {
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
    method: "POST",
  });
  const text = await response.text();
  if (response.status !== expectedStatus) {
    throw new Error(
      `POST ${path} returned ${response.status}, expected ${expectedStatus}: ${text}`,
    );
  }
  return JSON.parse(text) as T;
}

function createWaitForCancellationTool() {
  return defineTool({
    approval: never(),
    description: "Waits until the current turn is cancelled.",
    execute(_input, ctx) {
      return new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          resolve("wait-for-cancellation: fallback timeout reached without cancellation");
        }, 30_000);
        timer.unref();
        const abort = (): void => {
          clearTimeout(timer);
          reject(ctx.abortSignal.reason);
        };
        if (ctx.abortSignal.aborted) {
          abort();
          return;
        }
        ctx.abortSignal.addEventListener("abort", abort, { once: true });
      });
    },
    inputSchema: z.object({}),
  });
}

describe("HTTP and channel cancellation, steering, and session-control evals", () => {
  let harness: InProcessEvalHarness | undefined;
  let completeWorkGate = Promise.withResolvers<void>();

  beforeAll(async () => {
    const respond = async (request: MockModelRequest): Promise<MockModelResponse | string> => {
      if (
        request.messages.some(
          (entry) =>
            entry.role === "system" && entry.text.includes("CONTEXT CHECKPOINT COMPACTION"),
        )
      ) {
        return "Summary of prior conversation.";
      }
      const message = request.lastUserMessage ?? "";
      if (message.includes("Please complete work before answering.")) {
        return request.toolResults.some((result) => result.id === "complete-work")
          ? "The work item is complete."
          : { toolCalls: [{ id: "complete-work", input: {}, name: "complete-work" }] };
      }
      if (message.includes("Please wait for cancellation.")) {
        return {
          toolCalls: [{ id: "wait-for-cancellation", input: {}, name: "wait-for-cancellation" }],
        };
      }
      const markers = [...message.matchAll(/record-request with marker "([^"]+)"/gu)].map(
        (match) => match[1]!,
      );
      if (markers.length > 0) {
        const pending = markers.filter(
          (marker) => !request.toolResults.some((entry) => entry.id === `record-${marker}`),
        );
        return pending.length > 0
          ? {
              toolCalls: pending.map((marker) => ({
                id: `record-${marker}`,
                input: { marker },
                name: "record-request",
              })),
            }
          : markers
              .map((marker) =>
                String(
                  request.toolResults.find((entry) => entry.id === `record-${marker}`)?.output,
                ),
              )
              .join("\n");
      }
      return `Mock reply: ${message}`;
    };

    const threadsChannel = defineChannel({
      routes: [
        POST("/threads/:threadId/messages", async (request, { from, params }) => {
          const body = (await request.json().catch(() => ({}))) as {
            actor?: "alice" | "bob" | "carol" | null;
            message?: string;
            turnPolicy?: TurnPolicy;
          };
          const session = await from(params.threadId ?? "").send(body.message ?? "", {
            auth:
              body.actor === null
                ? null
                : { ...THREADS_AUTH, principalId: body.actor ?? THREADS_AUTH.principalId },
            turnPolicy: body.turnPolicy,
          });
          return Response.json({ ok: true, sessionId: session.sessionId });
        }),
        POST("/threads/:threadId/stop", async (_request, { from, params }) => {
          const result = await from(params.threadId ?? "").cancel();
          return Response.json(result);
        }),
        POST("/threads/:threadId/new", async (_request, { from, params }) => {
          const result = await from(params.threadId ?? "").end({
            reason: "E2E user requested /new",
          });
          return Response.json({ acknowledgement: "Started a new conversation.", ...result });
        }),
        POST("/threads/:threadId/owner", async (_request, { params, resolveSession }) => {
          const session = await resolveSession(params.threadId ?? "");
          return Response.json({ sessionId: session?.id ?? null });
        }),
      ],
      turnPolicy: "queue",
    });

    const agent = await createAgent({
      channels: {
        threads: threadsChannel,
      },
      instructions: "Handle HTTP and channel session controls.",
      model: mockModel({ modelId: "cancellation-in-process", respond }),
      modelContextWindowTokens: 128_000,
      name: "cancellation-in-process",
      tools: {
        "complete-work": defineTool({
          approval: never(),
          description: "Completes a short work item.",
          execute: async (_input, ctx) => {
            await new Promise<void>((resolve) => {
              if (ctx.abortSignal.aborted) {
                resolve();
                return;
              }
              const done = () => {
                ctx.abortSignal.removeEventListener("abort", done);
                resolve();
              };
              ctx.abortSignal.addEventListener("abort", done, { once: true });
              void completeWorkGate.promise.then(done);
            });
            return "The work item is complete.";
          },
          inputSchema: z.object({}),
        }),
        "record-request": defineTool({
          approval: never(),
          description: "Records a request marker with the current authenticated actor.",
          execute: ({ marker }, ctx) =>
            `request=${marker};actor=${ctx.session.auth.current?.principalId ?? "anonymous"}`,
          inputSchema: z.object({ marker: z.string() }),
        }),
        "wait-for-cancellation": createWaitForCancellationTool(),
      },
    });

    harness = await createInProcessEvalHarness(agent);
  });

  afterAll(async () => {
    completeWorkGate.resolve();
    await harness?.close();
  });

  const cases = [
    {
      evaluation: defineEval({
        description: "Cancel an in-flight turn over the eve HTTP cancel route.",
        async test(t) {
          const session = await t.session();
          const live = await session.start("Please wait for cancellation.");
          await live.waitForEvent("call.requested", {
            data: { capability: { name: TOOL_NAME } },
          });
          const cancelled = await live.cancel();
          await t.require(
            cancelled,
            satisfies(
              (value: typeof cancelled) =>
                typeof value.deliveryId === "string" && value.sessionId === live.sessionId,
              "cancel receipt",
            ),
          );
          const cancelledTurn = await live.result();
          cancelledTurn.event("turn.settled", { count: 1, data: { outcome: "cancelled" } });
          cancelledTurn.eventOrder([{ data: { outcome: "cancelled" }, type: "turn.settled" }]);
          cancelledTurn.notEvent("turn.settled", { data: { outcome: "failed" } });
          cancelledTurn.notEvent("model.settled", { data: { outcome: "failed" } });
          cancelledTurn.notEvent("session.ended", { data: { outcome: "failed" } });

          const followUp = await session.send("Reply with exactly CANCELLATION-FOLLOW-UP-OK.");
          followUp.expectOk();
          followUp.notEvent("turn.settled", { data: { outcome: "cancelled" } });
          followUp.notEvent("turn.settled", { data: { outcome: "failed" } });
          followUp.notEvent("session.ended", { data: { outcome: "failed" } });
          followUp.messageIncludes(/CANCELLATION-FOLLOW-UP-OK/i);

          const late = await session.cancel();
          await t.require(
            late,
            satisfies(
              (value: typeof late) =>
                typeof value.deliveryId === "string" && value.sessionId === live.sessionId,
              "late cancel no-op",
            ),
          );
          const afterLate = await session.send("Reply with exactly CANCELLATION-LATE-NOOP-OK.");
          afterLate.expectOk();
          afterLate.notEvent("turn.settled", { data: { outcome: "cancelled" } });
          afterLate.notEvent("turn.settled", { data: { outcome: "failed" } });
          afterLate.notEvent("session.ended", { data: { outcome: "failed" } });
          afterLate.messageIncludes(/CANCELLATION-LATE-NOOP-OK/i);
          t.event("turn.settled", { count: 1, data: { outcome: "cancelled" } });
        },
      }),
      id: "cancellation/cancel-turn",
    },
    {
      evaluation: defineEval({
        description: "Cancel an in-flight turn from a custom channel stop route.",
        async test(t) {
          const threadId = crypto.randomUUID();
          const unknownThread = await postJson<{ readonly code?: string }>(
            t.target,
            `/threads/${crypto.randomUUID()}/stop`,
            {},
            409,
          );
          await t.require(unknownThread.code, equals("session_not_active"));

          const started = await postJson<{ readonly ok: boolean; readonly sessionId?: string }>(
            t.target,
            `/threads/${threadId}/messages`,
            { message: "Please wait for cancellation." },
          );
          const sessionId = started.sessionId!;
          const live = t.target.attach(sessionId).watch();
          await live.waitForEvent("call.requested", {
            data: { capability: { name: TOOL_NAME } },
          });
          const stopped = await postJson<{ readonly deliveryId?: string }>(
            t.target,
            `/threads/${threadId}/stop`,
            {},
          );
          await t.require(
            stopped,
            satisfies(
              (value: typeof stopped) => typeof value.deliveryId === "string",
              "stop request accepted",
            ),
          );
          const cancelledTurn = await live.result();
          cancelledTurn.event("turn.settled", { count: 1, data: { outcome: "cancelled" } });
          cancelledTurn.eventOrder([{ data: { outcome: "cancelled" }, type: "turn.settled" }]);
          cancelledTurn.notEvent("turn.settled", { data: { outcome: "failed" } });
          cancelledTurn.notEvent("model.settled", { data: { outcome: "failed" } });
          cancelledTurn.notEvent("session.ended", { data: { outcome: "failed" } });

          const resumed = await postJson<{ readonly sessionId?: string }>(
            t.target,
            `/threads/${threadId}/messages`,
            { message: "Reply with exactly CHANNEL-CANCEL-FOLLOW-UP-OK." },
          );
          await t.require(resumed.sessionId, equals(sessionId));
          const followUp = await t.target
            .attach(sessionId, { startIndex: cancelledTurn.session.state!.streamIndex })
            .watch()
            .result();
          followUp.notEvent("turn.settled", { data: { outcome: "cancelled" } });
          followUp.notEvent("turn.settled", { data: { outcome: "failed" } });
          followUp.notEvent("session.ended", { data: { outcome: "failed" } });
          followUp.messageIncludes(/CHANNEL-CANCEL-FOLLOW-UP-OK/i);
          t.succeeded();
        },
      }),
      id: "cancellation/cancel-channel-route",
    },
    {
      evaluation: defineEval({
        description: "Reset a custom-channel session without creating a model turn for /new.",
        async test(t) {
          const threadId = crypto.randomUUID();
          const initial = await postJson<{ readonly ok: boolean; readonly sessionId?: string }>(
            t.target,
            `/threads/${threadId}/messages`,
            { message: "Reply with exactly RESET-INITIAL-OK." },
          );
          const previousSessionId = initial.sessionId!;
          const initialTurn = await t.target.attach(previousSessionId).watch().result();
          initialTurn.notEvent("turn.settled", { data: { outcome: "failed" } });
          initialTurn.notEvent("session.ended", { data: { outcome: "failed" } });
          initialTurn.messageIncludes(/RESET-INITIAL-OK/i);

          const reset = await postJson<{
            readonly acknowledgement?: string;
            readonly deliveryId?: string;
            readonly sessionId?: string;
          }>(t.target, `/threads/${threadId}/new`, {});
          await t.require(
            reset,
            satisfies(
              (value: typeof reset) =>
                typeof value.deliveryId === "string" &&
                value.sessionId === previousSessionId &&
                value.acknowledgement === "Started a new conversation.",
              "reset retires previous session",
            ),
          );

          const afterReset = await postJson<{ readonly sessionId: string | null }>(
            t.target,
            `/threads/${threadId}/owner`,
            {},
          );
          await t.require(afterReset.sessionId, equals(null));

          const replacement = await postJson<{
            readonly ok: boolean;
            readonly sessionId?: string;
          }>(t.target, `/threads/${threadId}/messages`, {
            message: "Reply with exactly RESET-REPLACEMENT-OK.",
          });
          await t.require(replacement.sessionId !== previousSessionId, equals(true));
          const replacementTurn = await t.target.attach(replacement.sessionId!).watch().result();
          replacementTurn.notEvent("turn.settled", { data: { outcome: "failed" } });
          replacementTurn.notEvent("session.ended", { data: { outcome: "failed" } });
          replacementTurn.messageIncludes(/RESET-REPLACEMENT-OK/i);
          t.succeeded();
        },
      }),
      id: "cancellation/reset-channel-session",
    },
    {
      evaluation: defineEval({
        description: "Keep HTTP session operations pinned to one immutable session ID.",
        async test(t) {
          const created = await postJson<{
            readonly deliveryId?: string;
            readonly ok?: boolean;
            readonly sessionId?: string;
          }>(
            t.target,
            "/eve/v1/session",
            { message: "Reply with exactly HTTP-SESSION-INITIAL-OK." },
            202,
          );
          const sessionId = created.sessionId!;
          const initial = await t.target.attach(sessionId).watch().result();
          initial.notEvent("turn.settled", { data: { outcome: "failed" } });
          initial.notEvent("session.ended", { data: { outcome: "failed" } });
          initial.messageIncludes(/HTTP-SESSION-INITIAL-OK/i);

          const liveCancel = t.target
            .attach(sessionId, { startIndex: initial.session.state!.streamIndex })
            .watch();
          await postJson(
            t.target,
            `/eve/v1/session/${sessionId}`,
            { message: "Please wait for cancellation." },
            202,
          );
          await liveCancel.waitForEvent("call.requested", {
            data: { capability: { name: TOOL_NAME } },
          });
          await postJson(t.target, `/eve/v1/session/${sessionId}/cancel`, {}, 202);
          const cancelledTurn = await liveCancel.result();
          cancelledTurn.event("turn.settled", { count: 1, data: { outcome: "cancelled" } });
          cancelledTurn.notEvent("turn.settled", { data: { outcome: "failed" } });
          cancelledTurn.notEvent("session.ended", { data: { outcome: "failed" } });

          const settlesContext = (event: { readonly type: string }) =>
            event.type === "context.settled";
          const liveCompact = t.target
            .attach(sessionId, { startIndex: cancelledTurn.session.state!.streamIndex })
            .watch({ until: settlesContext });
          await postJson(t.target, `/eve/v1/session/${sessionId}/compact`, {}, 202);
          const compacted = await liveCompact.result();
          compacted.eventOrder([
            { data: { kind: "compaction" }, type: "context.started" },
            { data: { kind: "compaction", outcome: "completed" }, type: "context.settled" },
          ]);
          compacted.notEvent("turn.started");

          const liveClear = t.target
            .attach(sessionId, { startIndex: compacted.session.state!.streamIndex })
            .watch({ until: settlesContext });
          await postJson(t.target, `/eve/v1/session/${sessionId}/clear`, {}, 202);
          const cleared = await liveClear.result();
          cleared.event("context.settled", {
            count: 1,
            data: { kind: "clear", outcome: "completed" },
          });
          cleared.notEvent("turn.started");

          const liveFollowUp = t.target
            .attach(sessionId, { startIndex: cleared.session.state!.streamIndex })
            .watch();
          await postJson(
            t.target,
            `/eve/v1/session/${sessionId}`,
            { message: "Reply with exactly HTTP-SESSION-FOLLOW-UP-OK." },
            202,
          );
          const followUp = await liveFollowUp.result();
          followUp.notEvent("turn.settled", { data: { outcome: "failed" } });
          followUp.notEvent("session.ended", { data: { outcome: "failed" } });
          followUp.messageIncludes(/HTTP-SESSION-FOLLOW-UP-OK/i);

          const liveEnd = t.target
            .attach(sessionId, { startIndex: followUp.session.state!.streamIndex })
            .watch({ until: (event) => event.type === "session.ended" });
          await postJson(
            t.target,
            `/eve/v1/session/${sessionId}/end`,
            { reason: "Verify immutable HTTP session identity" },
            202,
          );
          const retired = await liveEnd.result();
          retired.event("session.ended", { count: 1, data: { outcome: "completed" } });

          const rejected = await postJson<{ readonly code?: string; readonly ok?: boolean }>(
            t.target,
            `/eve/v1/session/${sessionId}`,
            { message: "This must not create or follow a replacement." },
            409,
          );
          await t.require(rejected.code, equals("session_not_active"));

          const replacement = await postJson<{
            readonly deliveryId?: string;
            readonly sessionId?: string;
          }>(
            t.target,
            "/eve/v1/session",
            { message: "Reply with exactly HTTP-SESSION-REPLACEMENT-OK." },
            202,
          );
          await t.require(
            replacement,
            satisfies(
              (value: typeof replacement) =>
                typeof value.deliveryId === "string" &&
                typeof value.sessionId === "string" &&
                value.sessionId !== sessionId,
              "explicit replacement session created",
            ),
          );
          const replacementTurn = await t.target.attach(replacement.sessionId!).watch().result();
          replacementTurn.notEvent("turn.settled", { data: { outcome: "failed" } });
          replacementTurn.notEvent("session.ended", { data: { outcome: "failed" } });
          replacementTurn.messageIncludes(/HTTP-SESSION-REPLACEMENT-OK/i);
          t.succeeded();
        },
      }),
      id: "cancellation/unified-http-session-operations",
    },
    {
      evaluation: defineEval({
        description:
          "An accepted channel message steers the active turn without cancelling its work.",
        async test(t) {
          completeWorkGate = Promise.withResolvers<void>();
          try {
            const threadId = crypto.randomUUID();
            const started = await postJson<{ readonly sessionId?: string }>(
              t.target,
              `/threads/${threadId}/messages`,
              { message: "Please complete work before answering." },
            );
            const sessionId = started.sessionId!;
            const activeTurn = t.target.attach(sessionId).watch();
            await activeTurn.waitForEvent("call.requested", {
              data: { capability: { name: "complete-work" } },
            });
            const replacement = await postJson<{ readonly sessionId?: string }>(
              t.target,
              `/threads/${threadId}/messages`,
              {
                message: "Reply with exactly CHANNEL-STEERING-REPLACEMENT-OK.",
                turnPolicy: "steer",
              },
            );
            await t.require(replacement.sessionId, equals(sessionId));
            completeWorkGate.resolve();
            const result = await activeTurn.result();
            result.event("turn.started", { count: 1 });
            result.event("delivery.consumed", { count: 2 });
            result.notEvent("turn.settled", { data: { outcome: "cancelled" } });
            result.notEvent("turn.settled", { data: { outcome: "failed" } });
            result.notEvent("session.ended", { data: { outcome: "failed" } });
            result.messageIncludes(/CHANNEL-STEERING-REPLACEMENT-OK/i);
            t.succeeded();
          } finally {
            completeWorkGate.resolve();
          }
        },
      }),
      id: "cancellation/steer-channel-message",
    },
    {
      evaluation: defineEval({
        description:
          "Queued channel requests batch only adjacent matching identities and retain their auth.",
        async test(t) {
          const threadId = crypto.randomUUID();
          const post = (message: string, actor: "alice" | "bob" | "carol" | null) =>
            postJson<{ readonly sessionId: string }>(t.target, `/threads/${threadId}/messages`, {
              actor,
              message,
              turnPolicy: "queue",
            });

          const { sessionId } = await post("Please wait for cancellation.", "alice");
          const active = t.target.attach(sessionId).watch();
          await active.waitForEvent("call.requested", {
            data: { capability: { name: TOOL_NAME } },
          });

          const groups = [
            { actor: "bob", markers: ["bob-first"] },
            { actor: "carol", markers: ["carol-first", "carol-second"] },
            { actor: "bob", markers: ["bob-second"] },
            { actor: null, markers: ["guest-first"] },
            { actor: null, markers: ["guest-second"] },
          ] as const;
          const messageFor = (marker: string) =>
            `Please call record-request with marker "${marker}" once.`;
          for (const { actor, markers } of groups) {
            for (const marker of markers) {
              const accepted = await post(messageFor(marker), actor);
              t.check(accepted.sessionId, equals(sessionId));
            }
          }

          await postJson(t.target, `/threads/${threadId}/stop`, {});
          const cancelled = await active.result();
          cancelled.event("turn.settled", { count: 1, data: { outcome: "cancelled" } });
          cancelled.notEvent("turn.settled", { data: { outcome: "failed" } });

          let cursor = active.session.state!.streamIndex;
          const turnIds = new Set<string>();
          const deliveryIds = new Set<string>();
          for (const { actor, markers } of groups) {
            const live = t.target.attach(sessionId, { startIndex: cursor }).watch();
            const turn = await live.result();
            turn.expectOk();
            turn.calledTool("record-request", { count: markers.length, status: "completed" });
            const outputs = turn.toolCalls.flatMap((call) =>
              call.name === "record-request" && call.status === "completed" ? [call.output] : [],
            );
            t.check(
              outputs,
              equals(markers.map((marker) => `request=${marker};actor=${actor ?? "anonymous"}`)),
            );
            turn.notEvent("turn.settled", { data: { outcome: "cancelled" } });
            turn.notEvent("turn.settled", { data: { outcome: "failed" } });
            const received = turn.events.flatMap((event) =>
              event.type === "delivery.consumed" ? [event.data] : [],
            );
            await t.require(
              received.map(({ parts }) =>
                parts.map((part) => (part.kind === "text" ? part.text : "")).join(""),
              ),
              equals(markers.map(messageFor)),
            );
            for (const delivery of received) {
              turnIds.add(delivery.turnId);
              deliveryIds.add(delivery.deliveryId);
            }
            t.check(new Set(received.map((d) => d.turnId)).size, equals(1));
            cursor = live.session.state!.streamIndex;
          }
          t.check(turnIds.size, equals(groups.length));
          t.check(deliveryIds.size, equals(groups.flatMap((group) => group.markers).length));
          t.succeeded();
        },
      }),
      id: "cancellation/queued-request-identity",
    },
  ];

  for (const { evaluation, id } of cases) {
    it(id, async () => {
      const res = await harness!.run({ ...evaluation, id });
      expect(res.error, `${id} failed: ${res.error}`).toBeUndefined();
      expect(res.verdict, `${id} verdict`).toBe("passed");
    });
  }
});
