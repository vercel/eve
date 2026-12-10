// @linux-only: in-process cancellation, steering, compaction, and HTTP/channel session control evals
import { describe, expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";

import type { TurnPolicy } from "#channel/types.js";
import { defineChannel, POST } from "#channels/index.js";
import { createInProcessEvalHarness } from "#cli/dev/in-process-eval.js";
import { createAgent } from "#embed/create-agent.js";
import { defineEval } from "#evals/define-eval.js";
import { equals, satisfies } from "#evals/expect/index.js";
import { mockModel, type MockModelRequest, type MockModelResponse } from "#evals/mock-model.js";
import type { EveEvalTargetHandle, EveEvalTurn } from "#evals/types.js";
import { never } from "#public/tools/approval/index.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { installWorkflowSandboxLoader } from "#shared/workflow-sandbox.js";
import { defineTool } from "#tools/definition.js";
import { askQuestion } from "#tools/provided/ask-question.js";
import { workflow } from "#tools/provided/workflow.js";

const HITL_REQUEST = "GENERATED-PROGRAM-CHILD-HITL";
const AGENT_TASK_CANCEL = "AGENT-TASK-CANCEL";
const SLEEPER_FOLLOW_UP = "SLEEPER-FOLLOW-UP";
const CANCELLED_TURN_FOLLOW_UP = "CANCELLATION-SUBAGENT-FOLLOW-UP-OK";
const CANCELLED_CALL_TEXT = "cancelled before this call finished";
const CODE_WORD = "ORCHID-42";
const CODE_WORD_QUESTION = "What is Alice's project code word?";
const TOOL_NAME = "wait-for-cancellation";

const THREADS_AUTH = {
  attributes: { source: "cancellation-eval" },
  authenticator: "threads",
  principalId: "cancellation-eval",
  principalType: "service",
} as const;

function nextLine(
  events: readonly { readonly meta: { readonly position: { readonly line: number } } }[],
): number {
  return (events.at(-1)?.meta.position.line ?? -1) + 1;
}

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

function expectCompaction(compacted: EveEvalTurn): void {
  compacted.event("context.started", { count: 1, data: { kind: "compaction" } });
  compacted.event("context.settled", {
    count: 1,
    data: { kind: "compaction", outcome: "completed" },
  });
  compacted.eventOrder([
    { data: { kind: "compaction" }, type: "context.started" },
    { data: { kind: "compaction", outcome: "completed" }, type: "context.settled" },
  ]);
  compacted.notEvent("turn.started");
  compacted.notEvent("session.ended", { data: { outcome: "failed" } });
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

function recallCodeWord(request: MockModelRequest): string {
  const remembered = request.messages.some(
    (entry) => !entry.text.includes(CODE_WORD_QUESTION) && entry.text.includes(CODE_WORD),
  );
  return remembered ? CODE_WORD : "Alice's code word is not in this conversation.";
}

function replyAfterCancelledTurn(request: MockModelRequest): string {
  const calledSleeper = request.toolResults.some((entry) => entry.id === "cancel-sleeper");
  const cancelledCall = request.toolResults.some((entry) =>
    String(entry.output).includes(CANCELLED_CALL_TEXT),
  );
  return calledSleeper && cancelledCall
    ? CANCELLED_TURN_FOLLOW_UP
    : "The cancelled turn's calls are missing from history.";
}

function cancelAndRestartSleeper(request: MockModelRequest): MockModelResponse | string {
  const calls = (name: string) => request.toolResults.filter((entry) => entry.name === name);
  const [started, restarted] = calls("sleeper");
  if (started === undefined) {
    return {
      toolCalls: [{ input: { message: "Please wait for cancellation." }, name: "sleeper" }],
    };
  }
  const taskId = /Started task (\S+)\./u.exec(String(started.output))?.[1];
  if (taskId === undefined) throw new Error("The sleeper call returned no task receipt.");
  if (calls("eve__task_wait").length === 0) {
    return { toolCalls: [{ input: { timeoutSeconds: 1 }, name: "eve__task_wait" }] };
  }
  if (calls("eve__task_cancel").length === 0) {
    return { toolCalls: [{ input: { taskId }, name: "eve__task_cancel" }] };
  }
  if (restarted === undefined) {
    return { toolCalls: [{ input: { message: SLEEPER_FOLLOW_UP }, name: "sleeper" }] };
  }
  const result = [...request.messages]
    .reverse()
    .find((entry) => entry.role === "user" && entry.text.startsWith("<task_result"));
  return result?.text ?? { toolCalls: [{ input: {}, name: "eve__task_wait" }] };
}

describe("cancellation, steering, compaction, and session-control defineEval suite (in-process over createAgent)", () => {
  it("covers all 13 agent-cancellation evals across eve HTTP, custom channel, sleeper subagent, and workflow programs", async () => {
    let releaseCompleteWork: (() => void) | undefined;

    const respond = async (request: MockModelRequest): Promise<MockModelResponse | string> => {
      if (
        request.messages.some(
          (entry) =>
            entry.role === "system" && entry.text.includes("CONTEXT CHECKPOINT COMPACTION"),
        )
      ) {
        const hasCodeWord = request.messages.some((entry) => entry.text.includes(CODE_WORD));
        return hasCodeWord
          ? `Summary: Alice's project code word is ${CODE_WORD}.`
          : "Summary of prior conversation.";
      }
      const message = request.lastUserMessage ?? "";
      if (message.includes(AGENT_TASK_CANCEL)) return cancelAndRestartSleeper(request);
      if (message.includes("Alice is preparing the 2026 report.")) {
        await new Promise((resolve) => setTimeout(resolve, 10_000));
        return "Original 2026 report";
      }
      if (message.includes("Alice corrected the report year to 2025.")) {
        return "Corrected 2025 report";
      }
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
      if (message.includes("call the sleeper subagent")) {
        const hitl = message.includes(HITL_REQUEST);
        const taskResult = request.messages.find(
          (entry) => entry.role === "user" && entry.text.startsWith("<task_result"),
        );
        if (taskResult !== undefined) return taskResult.text;
        if (request.toolResults.some((entry) => entry.name === "workflow")) {
          return { toolCalls: [{ id: "wait-for-sleeper", input: {}, name: "eve__task_wait" }] };
        }
        return {
          toolCalls: [
            {
              id: hitl ? "hitl-sleeper" : "cancel-sleeper",
              input: {
                js: hitl
                  ? `return await ctx.agent("sleeper", { message: ${JSON.stringify(HITL_REQUEST)} });`
                  : 'return await ctx.agent("sleeper", { message: "Call the wait-for-cancellation tool exactly once and wait until this delegated turn is cancelled." });',
              },
              name: "workflow",
            },
          ],
        };
      }
      if (message.includes(CANCELLED_TURN_FOLLOW_UP)) return replyAfterCancelledTurn(request);
      if (message.includes(CODE_WORD_QUESTION)) return recallCodeWord(request);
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
        POST("/threads/:threadId/compact", async (_request, { from, params }) => {
          const result = await from(params.threadId ?? "").compact();
          return Response.json(result);
        }),
        POST("/threads/:threadId/clear", async (_request, { from, params }) => {
          const result = await from(params.threadId ?? "").clear();
          return Response.json(result);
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
      instructions: "Handle cancellation, steering, compaction, and delegation.",
      model: mockModel({ modelId: "cancellation-in-process", respond }),
      modelContextWindowTokens: 128_000,
      name: "cancellation-in-process",
      sandbox: JustBashSandbox.environment(),
      subagents: {
        sleeper: {
          description: "Waits until its delegated turn is cancelled.",
          experimental: { workflow: { retention: "default" } },
          instructions: "Follow delegated instructions.",
          model: mockModel({
            modelId: "cancellation-sleeper",
            respond({ lastUserMessage, toolResults, userMessages }) {
              if (lastUserMessage?.includes(SLEEPER_FOLLOW_UP) === true) {
                return `SLEEPER-REMEMBERS=${String(
                  userMessages.some((entry) => entry.includes("Please wait for cancellation.")),
                )}`;
              }
              if (lastUserMessage?.includes(HITL_REQUEST) === true) {
                const answer = toolResults.find((result) => result.id === "child-question");
                return answer === undefined
                  ? {
                      toolCalls: [
                        {
                          id: "child-question",
                          input: { question: "What marker should the child return?" },
                          name: "ask_question",
                        },
                      ],
                    }
                  : `CHILD_HITL_RESULT=${JSON.stringify(answer.output)}`;
              }
              return {
                toolCalls: [
                  { id: "wait-for-cancellation", input: {}, name: "wait-for-cancellation" },
                ],
              };
            },
          }),
          modelContextWindowTokens: 128_000,
          tools: {
            ask_question: askQuestion,
            "wait-for-cancellation": createWaitForCancellationTool(),
          },
        },
      },
      tools: {
        "complete-work": defineTool({
          approval: never(),
          description: "Completes a short work item.",
          execute: async () => {
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, 2_000);
              releaseCompleteWork = () => {
                clearTimeout(timer);
                resolve();
              };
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
        workflow: workflow(),
      },
    });

    const restoreSandboxLoader = installWorkflowSandboxLoader(
      () => import("#compiled/run/index.js"),
    );
    const harness = await createInProcessEvalHarness(agent);
    try {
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
              const replacementTurn = await t.target
                .attach(replacement.sessionId!)
                .watch()
                .result();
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
              const replacementTurn = await t.target
                .attach(replacement.sessionId!)
                .watch()
                .result();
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
            description: "Clear custom-channel context without replacing the durable session.",
            async test(t) {
              const unknown = await postJson<{ readonly code?: string }>(
                t.target,
                `/threads/${crypto.randomUUID()}/clear`,
                {},
                409,
              );
              await t.require(unknown.code, equals("session_not_active"));

              const threadId = crypto.randomUUID();
              const started = await postJson<{ readonly sessionId?: string }>(
                t.target,
                `/threads/${threadId}/messages`,
                { message: "Reply with exactly CLEAR-INITIAL-OK." },
              );
              const sessionId = started.sessionId!;
              const initial = await t.target.attach(sessionId).watch().result();
              initial.notEvent("turn.settled", { data: { outcome: "failed" } });
              initial.notEvent("session.ended", { data: { outcome: "failed" } });

              const liveClear = t.target
                .attach(sessionId, { startIndex: nextLine(initial.events) })
                .watch({ until: (event) => event.type === "context.settled" });
              const clearedResponse = await postJson<{
                readonly deliveryId?: string;
                readonly sessionId?: string;
              }>(t.target, `/threads/${threadId}/clear`, {});
              await t.require(
                clearedResponse,
                satisfies(
                  (value: typeof clearedResponse) =>
                    typeof value.deliveryId === "string" && value.sessionId === sessionId,
                  "channel accepts clear",
                ),
              );
              const cleared = await liveClear.result();
              cleared.event("context.settled", {
                count: 1,
                data: { kind: "clear", outcome: "completed" },
              });
              cleared.notEvent("turn.started");
              cleared.notEvent("turn.settled", { data: { outcome: "failed" } });
              cleared.notEvent("session.ended", { data: { outcome: "failed" } });

              const followUpTurn = t.target
                .attach(sessionId, { startIndex: nextLine(cleared.events) })
                .watch();
              const resumed = await postJson<{ readonly sessionId?: string }>(
                t.target,
                `/threads/${threadId}/messages`,
                { message: "Reply with exactly CLEAR-FOLLOW-UP-OK." },
              );
              await t.require(resumed.sessionId, equals(sessionId));
              const followUp = await followUpTurn.result();
              followUp.notEvent("turn.settled", { data: { outcome: "failed" } });
              followUp.notEvent("session.ended", { data: { outcome: "failed" } });
              followUp.messageIncludes(/CLEAR-FOLLOW-UP-OK/i);
              t.succeeded();
            },
          }),
          id: "cancellation/clear-channel-session",
        },
        {
          evaluation: defineEval({
            description: "Compact a custom-channel session without creating a synthetic turn.",
            async test(t) {
              const unknown = await postJson<{ readonly code?: string }>(
                t.target,
                `/threads/${crypto.randomUUID()}/compact`,
                {},
                409,
              );
              await t.require(unknown.code, equals("session_not_active"));

              const threadId = crypto.randomUUID();
              const started = await postJson<{ readonly sessionId?: string }>(
                t.target,
                `/threads/${threadId}/messages`,
                { message: "Reply with exactly COMPACT-INITIAL-OK." },
              );
              const sessionId = started.sessionId!;
              const initial = await t.target.attach(sessionId).watch().result();
              initial.notEvent("turn.settled", { data: { outcome: "failed" } });
              initial.notEvent("session.ended", { data: { outcome: "failed" } });

              const liveCompact = t.target
                .attach(sessionId, { startIndex: nextLine(initial.events) })
                .watch({ until: (event) => event.type === "context.settled" });
              const compactedResponse = await postJson<{
                readonly deliveryId?: string;
                readonly sessionId?: string;
              }>(t.target, `/threads/${threadId}/compact`, {});
              await t.require(
                compactedResponse,
                satisfies(
                  (value: typeof compactedResponse) =>
                    typeof value.deliveryId === "string" && value.sessionId === sessionId,
                  "channel accepts compaction",
                ),
              );
              const compacted = await liveCompact.result();
              expectCompaction(compacted);
              compacted.notEvent("turn.settled", { data: { outcome: "failed" } });

              const followUpTurn = t.target
                .attach(sessionId, { startIndex: nextLine(compacted.events) })
                .watch();
              const resumed = await postJson<{ readonly sessionId?: string }>(
                t.target,
                `/threads/${threadId}/messages`,
                { message: "Reply with exactly COMPACT-FOLLOW-UP-OK." },
              );
              await t.require(resumed.sessionId, equals(sessionId));
              const followUp = await followUpTurn.result();
              followUp.notEvent("turn.settled", { data: { outcome: "failed" } });
              followUp.notEvent("session.ended", { data: { outcome: "failed" } });
              followUp.messageIncludes(/COMPACT-FOLLOW-UP-OK/i);
              t.succeeded();
            },
          }),
          id: "cancellation/compact-channel-session",
        },
        {
          evaluation: defineEval({
            description: "Continue a session and its conversation across repeated compactions.",
            async test(t) {
              const session = await t.session();
              const opening = await session.send(
                "Alice is starting a project with the code word ORCHID-42.",
              );
              opening.expectOk();
              expectCompaction(await session.compact());

              const update = await session.send("Reply with exactly STATUS-AFTER-COMPACTION-OK.");
              update.expectOk();
              update.notEvent("session.ended", { data: { outcome: "failed" } });
              update.event("turn.started", { count: 1 });
              update.messageIncludes(/STATUS-AFTER-COMPACTION-OK/);

              expectCompaction(await session.compact());

              const recall = await session.send(CODE_WORD_QUESTION);
              recall.expectOk();
              recall.notEvent("session.ended", { data: { outcome: "failed" } });
              recall.messageIncludes(/ORCHID-42/);
              session.event("session.started", { count: 1 });
              session.notEvent("session.ended");
              session.event("turn.started", { count: 3 });
              t.succeeded();
            },
          }),
          id: "cancellation/compact-session-handoff",
        },
        {
          evaluation: defineEval({
            description:
              "An accepted channel message steers the active turn without cancelling its work.",
            async test(t) {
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
              releaseCompleteWork?.();
              const result = await activeTurn.result();
              result.event("turn.started", { count: 1 });
              result.event("delivery.consumed", { count: 2 });
              result.notEvent("turn.settled", { data: { outcome: "cancelled" } });
              result.notEvent("turn.settled", { data: { outcome: "failed" } });
              result.notEvent("session.ended", { data: { outcome: "failed" } });
              result.messageIncludes(/CHANNEL-STEERING-REPLACEMENT-OK/i);
              t.succeeded();
            },
          }),
          id: "cancellation/steer-channel-message",
        },
        {
          evaluation: defineEval({
            description:
              "A correction during pending generation produces one corrected answer in the same turn.",
            async test(t) {
              const conversation = await t.session();
              const live = await conversation.start("Alice is preparing the 2026 report.");
              await live.waitForEvent("model.started");
              const correction = await live.session.start(
                "Alice corrected the report year to 2025.",
                { turnPolicy: "steer" },
              );
              const result = await live.result();
              await correction.result();
              result.event("turn.started", { count: 1 });
              result.event("turn.settled", { count: 1, data: { outcome: "completed" } });
              result.event("delivery.consumed", { count: 2 });
              result.notEvent("turn.settled", { data: { outcome: "cancelled" } });
              result.notEvent("turn.settled", { data: { outcome: "failed" } });
              result.notEvent("model.settled", { data: { outcome: "failed" } });
              result.messageIncludes("Corrected 2025 report");
              await t.require(
                result.events.some(
                  (event) =>
                    (event.type === "content.delta" && event.data.delta.includes("Original")) ||
                    (event.type === "content.completed" &&
                      String(event.data.value).includes("Original")),
                ),
                equals(false),
              );
              t.succeeded();
            },
          }),
          id: "cancellation/steer-pending-generation",
        },
        {
          evaluation: defineEval({
            description:
              "Queued channel requests batch only adjacent matching identities and retain their auth.",
            async test(t) {
              const threadId = crypto.randomUUID();
              const post = (message: string, actor: "alice" | "bob" | "carol" | null) =>
                postJson<{ readonly sessionId: string }>(
                  t.target,
                  `/threads/${threadId}/messages`,
                  {
                    actor,
                    message,
                    turnPolicy: "queue",
                  },
                );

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
                  call.name === "record-request" && call.status === "completed"
                    ? [call.output]
                    : [],
                );
                t.check(
                  outputs,
                  equals(
                    markers.map((marker) => `request=${marker};actor=${actor ?? "anonymous"}`),
                  ),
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
        {
          evaluation: defineEval({
            description:
              "Cancelling an agent task ends it; a fresh task starts with a separate conversation.",
            async test(t) {
              const turn = await t.send(`Alice stops a paused helper. ${AGENT_TASK_CANCEL}`);
              turn.expectOk();
              const started = turn.events.find((event) => event.type === "child.opened");
              if (started?.type !== "child.opened") throw new Error("Sleeper never started.");
              const cancelledTurn = await t.target.attach(started.data.sessionId).watch().result();
              cancelledTurn.event("turn.settled", { count: 1, data: { outcome: "cancelled" } });
              t.event("child.opened", { count: 2, data: { name: "sleeper" } });
              t.eventsSatisfy("the restarted sleeper has its own task and session", (events) => {
                const tasks = events.flatMap((event) =>
                  event.type === "task.started" && event.data.name === "sleeper"
                    ? [event.data.taskId]
                    : [],
                );
                const children = events.flatMap((event) =>
                  event.type === "child.opened" && event.data.name === "sleeper"
                    ? [event.data.sessionId]
                    : [],
                );
                return (
                  tasks.length === 2 && new Set(tasks).size === 2 && new Set(children).size === 2
                );
              });
              t.event("task.ended", { count: 1, data: { outcome: "cancelled" } });
              t.event("call.settled", {
                count: 1,
                data: { outcome: "interrupted" },
                scope: { taskId: /./u },
              });
              t.event("call.settled", {
                count: 1,
                data: { outcome: "completed", output: /SLEEPER-REMEMBERS=false/u },
              });
              t.notEvent("turn.settled", { data: { outcome: "failed" } });
            },
          }),
          id: "cancellation/cancel-agent-task",
        },
        {
          evaluation: defineEval({
            description:
              "Cancel a parent turn and cascade cancellation to the local sleeper session its workflow run opened.",
            async test(t) {
              const session = await t.session();
              const parent = await session.start(
                "Use the workflow tool to call the sleeper subagent.",
              );
              const started = await parent.waitForEvent("child.opened", {
                data: { name: "sleeper" },
              });
              const child = t.target.attach(started.data.sessionId).watch();
              await child.waitForEvent("call.requested", {
                data: { capability: { name: TOOL_NAME } },
              });
              const cancelled = await parent.cancel();
              await t.require(
                cancelled,
                satisfies(
                  (value: typeof cancelled) => typeof value.deliveryId === "string",
                  "parent cancel request is accepted",
                ),
              );
              const [parentTurn, childTurn] = await Promise.all([parent.result(), child.result()]);
              childTurn.event("turn.settled", { count: 1, data: { outcome: "cancelled" } });
              childTurn.eventOrder([{ data: { outcome: "cancelled" }, type: "turn.settled" }]);
              childTurn.notEvent("turn.settled", { data: { outcome: "failed" } });
              childTurn.notEvent("session.ended", { data: { outcome: "failed" } });
              parentTurn.event("turn.settled", { count: 1, data: { outcome: "cancelled" } });
              parentTurn.eventOrder([{ data: { outcome: "cancelled" }, type: "turn.settled" }]);
              parentTurn.notEvent("turn.settled", { data: { outcome: "failed" } });
              parentTurn.notEvent("session.ended", { data: { outcome: "failed" } });

              const followUp = await session.send(
                `Reply with exactly ${CANCELLED_TURN_FOLLOW_UP}.`,
              );
              followUp.expectOk();
              followUp.notEvent("turn.settled", { data: { outcome: "cancelled" } });
              followUp.messageIncludes(/CANCELLATION-SUBAGENT-FOLLOW-UP-OK/i);
              t.event("turn.settled", { count: 2, data: { outcome: "cancelled" } });
              t.event("child.opened", { count: 1, data: { name: "sleeper" } });
              t.event("call.settled", {
                count: 1,
                data: { outcome: "interrupted" },
                scope: { taskId: /./u },
              });
            },
          }),
          id: "cancellation/cancel-subagent",
        },
        {
          evaluation: defineEval({
            description:
              "A generated workflow program proxies a child question through the existing owner.",
            async test(t) {
              const parked = await t.send(
                `Use the workflow tool to call the sleeper subagent with ${HITL_REQUEST}.`,
              );
              const { session } = parked;
              const request = session.requireInteraction({
                prompt: "What marker should the child return?",
                toolName: "ask_question",
              });
              if (request.request.kind !== "question") {
                throw new Error("Child input request is not a question.");
              }
              const turnId = parked.events.flatMap((event) =>
                event.type === "turn.paused" &&
                event.data.awaiting.some((entry) => entry.interactionId === request.interactionId)
                  ? [event.data.turnId]
                  : [],
              )[0];
              if (turnId === undefined) throw new Error("Parent turn did not pause.");

              const resumed = await session.respond([
                { interactionId: request.interactionId, text: "GENERATED-HITL-MARKER" },
              ]);
              resumed.expectOk();
              if (
                !session.events.some(
                  (event) => event.type === "turn.settled" && event.data.turnId === turnId,
                )
              ) {
                await session.nextTurn({
                  startIndex: (session.events.at(-1)?.meta.position.line ?? -1) + 1,
                });
              }
              session.event("turn.settled", { count: 1, data: { outcome: "completed", turnId } });
              t.check(session.pendingInteractions.length, equals(0));
              t.succeeded();
              t.calledTool("workflow", { count: 1 });
              t.event("call.settled", {
                count: 1,
                data: {
                  outcome: "completed",
                  output: /CHILD_HITL_RESULT=.*GENERATED-HITL-MARKER/su,
                },
              });
              t.event("child.opened", { count: 1, data: { name: "sleeper" } });
              t.messageIncludes("CHILD_HITL_RESULT=");
              t.messageIncludes("GENERATED-HITL-MARKER");
              t.noFailedCalls();
            },
          }),
          id: "cancellation/generated-program-child-hitl",
        },
      ];

      for (const { evaluation, id } of cases) {
        const res = await harness.run({ ...evaluation, id });
        expect(res.error, `${id} failed: ${res.error}`).toBeUndefined();
        expect(res.verdict, `${id} verdict`).toBe("passed");
      }
    } finally {
      await harness.close();
      restoreSandboxLoader();
    }
  }, 60_000);
});
