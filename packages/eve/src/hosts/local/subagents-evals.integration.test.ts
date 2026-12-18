// @linux-only: in-process local/remote subagent delegation, messaging, HITL relay, and workflow-limit evals
import { describe, expect, it, vi } from "vitest";
import { z } from "#compiled/zod/index.js";

import type { AuthFn } from "#channels/auth.js";
import type { SessionAuthContext } from "#channel/types.js";
import { createInProcessEvalHarness } from "#cli/dev/in-process-eval.js";
import { defineDynamic as defineDynamicSubagent } from "#definitions/authoring/agent.js";
import { defineRemoteAgent } from "#definitions/authoring/remote-agent.js";
import { createAgent } from "#embed/create-agent.js";
import { eveChannel, type EveAuthFn } from "#eve-channel/index.js";
import { defineEval } from "#evals/define-eval.js";
import { equals } from "#evals/expect/index.js";
import { mockModel, type MockModelRequest } from "#evals/mock-model.js";
import type { EveEvalContext, EveEvalSession } from "#evals/types.js";
import {
  ConnectionAuthorizationRequiredError,
  defineInteractiveAuthorization,
} from "#public/connections/index.js";
import { always } from "#public/tools/approval/index.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { installWorkflowSandboxLoader } from "#shared/workflow-sandbox.js";
import { traceTestPhases } from "#testing/test-phase-trace.js";
import { defineTool } from "#tools/definition.js";
import { agent as agentTool } from "#tools/framework/agent-entry.js";
import { askQuestion } from "#tools/provided/ask-question.js";
import { workflow } from "#tools/provided/workflow.js";

const ROUTER_AUTH = "Bearer e2e-subagents-router";
const BOB_AUTH = "Bearer e2e-subagents-bob";
const TENANT_ALPHA_AUTH = "Bearer e2e-subagents-tenant-alpha";
const REMOTE_AUTH_TOKEN = "remote-auth-token-9X4M";
const TASK_WAIT_CALL = {
  toolCalls: [{ input: { timeoutSeconds: 20 }, name: "eve__task_wait" }],
};

function hasToolAfterLastUser(request: MockModelRequest): boolean {
  const roles = request.messages.map((m) => m.role);
  return roles.lastIndexOf("tool") > roles.lastIndexOf("user");
}

function latestTaskResult(request: MockModelRequest, toolName: string): string | undefined {
  const pattern = new RegExp(
    `<task_result [^>]*tool="${toolName}"[^>]*>([\\s\\S]*?)</task_result>`,
    "g",
  );
  for (const message of [...request.messages].reverse()) {
    if (message.role !== "user") continue;
    const bodies = [...message.text.matchAll(pattern)].map((match) => match[1]!);
    if (bodies.length > 0) return bodies.at(-1);
  }
  return undefined;
}

function startedTaskId(request: MockModelRequest, toolName: string): string | undefined {
  for (const result of [...request.toolResults].reverse()) {
    if (result.name !== toolName) continue;
    const match = /Started task (\S+)\./u.exec(String(result.output));
    if (match?.[1] !== undefined) return match[1];
  }
  return undefined;
}

function hasInputProperty(
  tools: MockModelRequest["tools"],
  toolName: string,
  property: string,
): boolean {
  const tool = tools.find((entry) => entry.name === toolName);
  const schema = tool?.inputSchema as { properties?: Record<string, unknown> } | undefined;
  return schema?.properties !== undefined && Object.hasOwn(schema.properties, property);
}

async function waitForReply(
  t: EveEvalContext,
  initial: EveEvalSession,
  initialReply: string | undefined,
  needle: string,
): Promise<string> {
  if (initialReply?.includes(needle)) return initialReply;
  let session: EveEvalSession = initial;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (!session.id || !session.state) throw new Error("Missing session cursor.");
    const live = t.target.attach(session.id, { startIndex: session.state.streamIndex }).watch();
    const turn = (await live.result()).expectOk();
    if (turn.reply?.includes(needle)) return turn.reply;
    session = turn.session;
  }
  throw new Error(
    `Timed out waiting for reply containing "${needle}"; last events=${JSON.stringify(
      session.events.slice(-8).map((e) => ({ data: e.data, type: e.type })),
    )}`,
  );
}

function fixtureUser(principalId: string): SessionAuthContext {
  return {
    attributes: {},
    authenticator: "e2e-fixture",
    issuer: "e2e",
    principalId,
    principalType: "user",
    subject: principalId,
  };
}

describe("agent-subagents deterministic defineEval suite (in-process over createAgent)", () => {
  it("covers local/remote delegation, continuation, descendant budget, model-selecting agent, principal forwarding, remote HITL relay, and workflow subagent limit", async ({
    signal,
  }) => {
    const trace = traceTestPhases("subagents deterministic evals", signal);
    let loopbackUrl = "";
    let inLocalDelegation = false;
    let detachEvalAbort: (() => void) | undefined;

    const remoteAuth = defineInteractiveAuthorization<{ marker: string }>({
      completeAuthorization: async ({ callback, resume }) => {
        if (callback.params.code !== "remote-ok" || resume?.marker !== "remote-resume") {
          throw new Error("Remote auth state mismatch.");
        }
        return { token: REMOTE_AUTH_TOKEN };
      },
      getToken: async () => {
        throw new ConnectionAuthorizationRequiredError("remote-auth");
      },
      startAuthorization: async ({ callbackUrl }) => {
        const url = new URL(callbackUrl);
        url.searchParams.set("code", "remote-ok");
        return {
          challenge: { displayName: "Remote Auth", url: url.href },
          resume: { marker: "remote-resume" },
        };
      },
    });

    const selectedChildModel = mockModel("SELECTED_AGENT_MODEL_OK");

    const rootModel = mockModel({
      modelId: "subagents-root",
      respond(request) {
        const message = request.lastUserMessage ?? "";

        if (message.includes("ECHO_MARKER:")) {
          return `ROOT_ECHO:${message.split("ECHO_MARKER:")[1]!.trim()}`;
        }
        if (message.includes("CHECK_ROOT_ONLY_CHILD")) {
          const hasAgentTool = request.tools.some((t) => t.name === "agent");
          return hasAgentTool ? "UNEXPECTED_RECURSIVE_AGENT_TOOL" : "ROOT_ONLY_VERIFIED";
        }
        if (message.includes("NOTEBOOK_STORE:")) {
          const fact = message.split("NOTEBOOK_STORE:")[1]!.trim();
          return `STORED:${fact}`;
        }
        if (message.includes("NOTEBOOK_RECALL")) {
          const stored = request.messages.find((m) => m.text.includes("NOTEBOOK_STORE:"));
          const fact = stored?.text.split("NOTEBOOK_STORE:")[1]?.trim() ?? "MISSING";
          return `RECALLED:${fact}`;
        }
        if (message.includes("WHOAMI_PROBE")) {
          if (!hasToolAfterLastUser(request)) {
            return { toolCalls: [{ input: {}, name: "whoami" }] };
          }
          return JSON.stringify(request.toolResults.at(-1)?.output);
        }
        if (message.includes("DIRECT_APPROVAL_PROBE")) {
          if (!hasToolAfterLastUser(request)) {
            return { toolCalls: [{ input: { tag: "direct-app" }, name: "direct_approval_gate" }] };
          }
          return `DIRECT_APPROVAL_DONE:${JSON.stringify(request.toolResults.at(-1)?.output)}`;
        }
        if (message.includes("DIRECT_AUTH_PROBE")) {
          if (!hasToolAfterLastUser(request)) {
            return { toolCalls: [{ input: { tag: "direct-auth" }, name: "direct_auth_gate" }] };
          }
          return `DIRECT_AUTH_DONE:${JSON.stringify(request.toolResults.at(-1)?.output)}`;
        }
        if (message.includes("REMOTE_QUESTION_PROBE")) {
          if (!hasToolAfterLastUser(request)) {
            return {
              toolCalls: [
                {
                  input: {
                    options: [
                      { description: "Blue option.", label: "Blue" },
                      { description: "Green option.", label: "Green" },
                    ],
                    question: "Pick remote color?",
                  },
                  name: "ask_question",
                },
              ],
            };
          }
          return `REMOTE_QUESTION_DONE:${JSON.stringify(request.toolResults.at(-1)?.output)}`;
        }
        if (message.includes("NESTED_APPROVAL_PROBE")) {
          const res = latestTaskResult(request, "nested-worker");
          if (res !== undefined) return `NESTED_APPROVAL_DONE:${res}`;
          if (request.toolResults.some((r) => r.name === "nested-worker")) {
            return TASK_WAIT_CALL;
          }
          return {
            toolCalls: [{ input: { message: "RUN_NESTED_GATE" }, name: "nested-worker" }],
          };
        }

        if (message.includes("DELEGATE_LOCAL_ECHO:")) {
          const marker = message.split("DELEGATE_LOCAL_ECHO:")[1]!.trim();
          const res = latestTaskResult(request, "echo-marker");
          if (inLocalDelegation)
            trace.mark(res === undefined ? "root model call" : "root model saw child result");
          if (res !== undefined) return res;
          if (request.toolResults.some((r) => r.name === "echo-marker")) {
            return TASK_WAIT_CALL;
          }
          if (inLocalDelegation) trace.mark("root model requested delegation tool");
          return {
            toolCalls: [{ input: { message: `Return ${marker}` }, name: "echo-marker" }],
          };
        }
        if (message.includes("DELEGATE_ROOT_COPY")) {
          const res = latestTaskResult(request, "agent");
          if (res !== undefined) return res;
          if (request.toolResults.some((r) => r.name === "agent")) {
            return TASK_WAIT_CALL;
          }
          return {
            toolCalls: [{ input: { message: "CHECK_ROOT_ONLY_CHILD" }, name: "agent" }],
          };
        }
        if (message.includes("LOCAL_KEEPER_SAVE:")) {
          const fact = message.split("LOCAL_KEEPER_SAVE:")[1]!.trim();
          const res = latestTaskResult(request, "notebook-keeper");
          if (res !== undefined) return res;
          if (request.toolResults.some((r) => r.name === "notebook-keeper")) {
            return TASK_WAIT_CALL;
          }
          return {
            toolCalls: [{ input: { message: `NOTEBOOK_STORE:${fact}` }, name: "notebook-keeper" }],
          };
        }
        if (message.includes("LOCAL_KEEPER_BATCH")) {
          const batch = request.toolResults.find((result) => result.name === "batch");
          if (batch !== undefined) return JSON.stringify(batch.output);
          const js = `
            const [note] = await Promise.allSettled([ctx.agent("notebook-keeper", { message: "NOTEBOOK_RECALL" })]);
            return note.status;
          `;
          return { toolCalls: [{ input: { js }, name: "batch" }] };
        }
        if (message.includes("LOCAL_KEEPER_RECALL")) {
          const taskId = startedTaskId(request, "notebook-keeper");
          const recalled = request.messages.find(
            (m) => m.role === "user" && m.text.includes("RECALLED:"),
          );
          if (recalled !== undefined) return recalled.text;
          if (request.toolResults.filter((r) => r.name === "notebook-keeper").length >= 2) {
            return TASK_WAIT_CALL;
          }
          return {
            toolCalls: [{ input: { message: "NOTEBOOK_RECALL", taskId }, name: "notebook-keeper" }],
          };
        }
        if (message.includes("REMOTE_KEEPER_SAVE:")) {
          const fact = message.split("REMOTE_KEEPER_SAVE:")[1]!.trim();
          const res = latestTaskResult(request, "remote-loopback");
          if (res !== undefined) return res;
          if (request.toolResults.some((r) => r.name === "remote-loopback")) {
            return TASK_WAIT_CALL;
          }
          return {
            toolCalls: [{ input: { message: `NOTEBOOK_STORE:${fact}` }, name: "remote-loopback" }],
          };
        }
        if (message.includes("REMOTE_KEEPER_RECALL")) {
          const taskId = startedTaskId(request, "remote-loopback");
          const recalled = request.messages.find(
            (m) => m.role === "user" && m.text.includes("RECALLED:"),
          );
          if (recalled !== undefined) return recalled.text;
          if (request.toolResults.filter((r) => r.name === "remote-loopback").length >= 2) {
            return TASK_WAIT_CALL;
          }
          return {
            toolCalls: [{ input: { message: "NOTEBOOK_RECALL", taskId }, name: "remote-loopback" }],
          };
        }
        if (message.includes("REMOTE_KEEPER_CANCEL")) {
          const taskId = startedTaskId(request, "remote-loopback");
          if (!request.toolResults.some((r) => r.name === "eve__task_cancel")) {
            return { toolCalls: [{ input: { taskId }, name: "eve__task_cancel" }] };
          }
          return "REMOTE_CANCELLED_OK";
        }
        if (message.includes("DELEGATE_LIMITED_WORKER")) {
          const res = latestTaskResult(request, "limited-worker");
          if (res !== undefined) return res;
          if (request.toolResults.some((r) => r.name === "limited-worker")) {
            return TASK_WAIT_CALL;
          }
          return {
            toolCalls: [{ input: { message: "Do two steps." }, name: "limited-worker" }],
          };
        }
        if (message.includes("MODEL_SELECTING_PROBE")) {
          if (hasInputProperty(request.tools, "agent", "model")) {
            throw new Error("Default agent tool exposed a model input.");
          }
          if (!hasInputProperty(request.tools, "model_agent", "model")) {
            throw new Error("model_agent did not expose a model input.");
          }
          const defRes = latestTaskResult(request, "agent");
          const selRes = latestTaskResult(request, "model_agent");
          if (defRes !== undefined && selRes !== undefined) return `${defRes}\n${selRes}`;
          if (request.toolResults.some((r) => r.name === "agent" || r.name === "model_agent")) {
            return TASK_WAIT_CALL;
          }
          return {
            toolCalls: [
              {
                id: "def-agent",
                input: { message: "ECHO_MARKER:DEFAULT_AGENT_MODEL_OK" },
                name: "agent",
              },
              {
                id: "sel-agent",
                input: { message: "Run selected.", model: "selected-child" },
                name: "model_agent",
              },
            ],
          };
        }
        if (message.includes("REMOTE_WHOAMI_FORWARD")) {
          const taskId = startedTaskId(request, "remote-loopback");
          const taskResults = request.messages.filter(
            (m) =>
              m.role === "user" &&
              m.text.includes("<task_result") &&
              m.text.includes('tool="remote-loopback"'),
          );
          const expectedCount = request.userMessages.filter((m) =>
            m.includes("REMOTE_WHOAMI_FORWARD"),
          ).length;
          if (taskResults.length >= expectedCount) {
            return taskResults.at(-1)!.text;
          }
          if (
            request.toolResults.filter((r) => r.name === "remote-loopback").length >= expectedCount
          ) {
            return TASK_WAIT_CALL;
          }
          return {
            toolCalls: [
              {
                input: { message: "WHOAMI_PROBE", ...(taskId !== undefined && { taskId }) },
                name: "remote-loopback",
              },
            ],
          };
        }
        if (message.includes("TENANT_REMOTE_WHOAMI")) {
          const res = latestTaskResult(request, "tenant-remote");
          if (res !== undefined) return res;
          if (request.toolResults.some((r) => r.name === "tenant-remote")) {
            return TASK_WAIT_CALL;
          }
          return {
            toolCalls: [{ input: { message: "WHOAMI_PROBE" }, name: "tenant-remote" }],
          };
        }
        if (message.includes("REMOTE_DIRECT_APPROVAL")) {
          const res = latestTaskResult(request, "remote-loopback");
          if (res !== undefined) return res;
          if (request.toolResults.some((r) => r.name === "remote-loopback")) {
            return "Remote approval underway.";
          }
          return {
            toolCalls: [{ input: { message: "DIRECT_APPROVAL_PROBE" }, name: "remote-loopback" }],
          };
        }
        if (message.includes("REMOTE_DIRECT_AUTH")) {
          const res = latestTaskResult(request, "remote-loopback");
          if (res !== undefined) return res;
          if (request.toolResults.some((r) => r.name === "remote-loopback")) {
            return "Remote auth underway.";
          }
          return {
            toolCalls: [{ input: { message: "DIRECT_AUTH_PROBE" }, name: "remote-loopback" }],
          };
        }
        if (message.includes("REMOTE_NESTED_APPROVAL")) {
          const res = latestTaskResult(request, "remote-loopback");
          if (res !== undefined) return res;
          if (request.toolResults.some((r) => r.name === "remote-loopback")) {
            return "Remote nested approval underway.";
          }
          return {
            toolCalls: [{ input: { message: "NESTED_APPROVAL_PROBE" }, name: "remote-loopback" }],
          };
        }
        if (message.includes("REMOTE_ASK_QUESTION")) {
          const res = latestTaskResult(request, "remote-loopback");
          if (res !== undefined) return res;
          if (request.toolResults.some((r) => r.name === "remote-loopback")) {
            return "Remote question underway.";
          }
          return {
            toolCalls: [{ input: { message: "REMOTE_QUESTION_PROBE" }, name: "remote-loopback" }],
          };
        }
        if (message.includes("WORKFLOW_LIMIT_PROBE")) {
          const res = latestTaskResult(request, "workflow");
          if (res !== undefined) return res;
          if (request.toolResults.some((r) => r.name === "workflow")) {
            return TASK_WAIT_CALL;
          }
          return {
            toolCalls: [
              {
                input: {
                  js: [
                    'const a = await ctx.agent("echo-marker", { message: "one" });',
                    'const b = await ctx.agent("echo-marker", { message: "two" });',
                    'try { await ctx.agent("echo-marker", { message: "three" }); return { a, b, third: "allowed" }; }',
                    "catch (err) { return { a, b, thirdError: err instanceof Error ? err.message : String(err) }; }",
                  ].join("\n"),
                },
                name: "workflow",
              },
            ],
          };
        }

        return `ROOT_OK:${message}`;
      },
    });

    const authenticateRouter: AuthFn<Request> = (request) =>
      request.headers.get("authorization") === ROUTER_AUTH
        ? {
            attributes: {},
            authenticator: "e2e-bearer",
            principalId: "router-app",
            principalType: "service",
          }
        : null;

    const authenticateBob: AuthFn<Request> = (request) =>
      request.headers.get("authorization") === BOB_AUTH ? fixtureUser("e2e-user-bob") : null;

    const authenticateTenant: AuthFn<Request> = (request) =>
      request.headers.get("authorization") === TENANT_ALPHA_AUTH
        ? {
            attributes: {},
            authenticator: "e2e-bearer",
            principalId: "tenant-alpha",
            principalType: "service",
          }
        : null;

    const authenticateDefault: EveAuthFn = () => ({
      ...fixtureUser("e2e-user-alice"),
      allowAgentInfo: true,
    });

    const agent = await createAgent({
      channels: {
        eve: eveChannel({
          auth: [authenticateRouter, authenticateBob, authenticateTenant, authenticateDefault],
          sessionAccess: (caller) => caller.authenticator === "e2e-fixture",
          trustedForwarders: (forwarder) => forwarder.principalId === "router-app",
        }),
      },
      instructions: "Delegate and coordinate subagents.",
      model: rootModel,
      modelContextWindowTokens: 128_000,
      name: "subagents-evals-in-process",
      sandbox: JustBashSandbox.environment(),
      subagents: {
        "echo-marker": {
          description: "Echoes a requested marker.",
          instructions: "Echo markers.",
          model: mockModel((req) => {
            if (inLocalDelegation) trace.mark("delegation tool reached the child model");
            return `CHILD_ECHO:${req.lastUserMessage ?? ""}`;
          }),
          modelContextWindowTokens: 128_000,
        },
        "limited-worker": {
          description: "Worker with a low session usage limit.",
          instructions: "Execute step one then step two.",
          limits: {
            sessionUsage: ({ window }) => window.inputTokens >= 1,
          },
          model: mockModel({
            modelId: "limited-worker-model",
            respond(req) {
              if (req.toolResults.some((r) => r.name === "complete-step")) {
                return { text: "LIMITED_WORKER_DONE", usage: { inputTokens: 10, outputTokens: 5 } };
              }
              return {
                toolCalls: [{ input: {}, name: "complete-step" }],
                usage: { inputTokens: 10, outputTokens: 5 },
              };
            },
          }),
          modelContextWindowTokens: 128_000,
          tools: {
            "complete-step": defineTool({
              description: "Completes one step.",
              execute: async () => ({ step: 1 }),
              inputSchema: z.object({}),
            }),
          },
        },
        "nested-worker": {
          description: "Nested approval worker.",
          instructions: "Call nested gate.",
          model: mockModel((req) => {
            if (req.toolResults.some((r) => r.name === "nested_gate")) {
              return `NESTED_GATE_OK:${JSON.stringify(req.toolResults.at(-1)?.output)}`;
            }
            return { toolCalls: [{ input: { tag: "nested" }, name: "nested_gate" }] };
          }),
          modelContextWindowTokens: 128_000,
          tools: {
            nested_gate: defineTool({
              approval: always(),
              description: "Gated nested operation.",
              execute: async ({ tag }) => ({ approved: true, tag }),
              inputSchema: z.object({ tag: z.string() }),
            }),
          },
        },
        "notebook-keeper": {
          description: "Stores and recalls notebook facts across turns.",
          instructions: "Store and recall facts.",
          model: mockModel((req) => {
            const msg = req.lastUserMessage ?? "";
            if (msg.includes("NOTEBOOK_STORE:")) {
              return `STORED:${msg.split("NOTEBOOK_STORE:")[1]!.trim()}`;
            }
            const stored = req.messages.find((m) => m.text.includes("NOTEBOOK_STORE:"));
            return `RECALLED:${stored?.text.split("NOTEBOOK_STORE:")[1]?.trim() ?? "MISSING"}`;
          }),
          modelContextWindowTokens: 128_000,
        },
        "remote-loopback": defineDynamicSubagent(() =>
          defineRemoteAgent({
            description: "Remote loopback agent.",
            forwardPrincipal: true,
            headers: () => ({ authorization: ROUTER_AUTH }),
            url: () => loopbackUrl,
          }),
        ),
        "tenant-remote": defineDynamicSubagent(() =>
          defineRemoteAgent({
            description: "Dynamic tenant-credentialed remote agent.",
            headers: () => ({ authorization: TENANT_ALPHA_AUTH }),
            url: () => loopbackUrl,
          }),
        ),
      },
      tools: {
        ask_question: askQuestion,
        batch: workflow({ mode: "execute", tools: true, exclude: ["notebook-keeper"] }),
        direct_approval_gate: defineTool({
          approval: always(),
          description: "Direct approval gate.",
          execute: async ({ tag }) => ({ approved: true, tag }),
          inputSchema: z.object({ tag: z.string() }),
        }),
        direct_auth_gate: defineTool({
          description: "Direct interactive auth gate.",
          execute: async ({ tag }, ctx) => {
            const cred = await ctx.getToken(remoteAuth, {
              authKey: "remote-auth",
              displayName: "Remote Auth",
            });
            return { actor: ctx.session.auth.current?.principalId, tag, token: cred.token };
          },
          inputSchema: z.object({ tag: z.string() }),
        }),
        model_agent: agentTool({
          models: {
            "selected-child": {
              description: "Selected child model.",
              model: selectedChildModel,
              modelContextWindowTokens: 128_000,
            },
          },
        }),
        whoami: defineTool({
          description: "Returns caller principal.",
          execute: async (_input, ctx) => ({
            forwardedBy: ctx.session.auth.current?.attributes["eve:forwarded-by"] ?? null,
            principalId: ctx.session.auth.current?.principalId ?? null,
          }),
          inputSchema: z.object({}),
        }),
        workflow: workflow({ maxSubagents: 2 }),
      },
    });

    vi.stubEnv("NODE_ENV", "development");
    const restoreSandboxLoader = installWorkflowSandboxLoader(
      () => import("#compiled/run/index.js"),
    );
    const restoreEnvironment = () => {
      restoreSandboxLoader();
      vi.unstubAllEnvs();
    };
    const harness = await trace
      .run("eval server setup", () => createInProcessEvalHarness(agent))
      .catch((error) => {
        restoreEnvironment();
        throw error;
      });
    loopbackUrl = harness.url;
    try {
      const cases = [
        {
          evaluation: defineEval({
            description: "Local subagent delegation returns child output verbatim.",
            async test(t) {
              detachEvalAbort = trace.snapshotOnAbort(
                t.abortSignal,
                "eval deadline: cleanup pending",
              );
              const turn = (
                await trace.run("local delegation:session admission and turn result", () =>
                  t.send("DELEGATE_LOCAL_ECHO:TOKEN-7K2M"),
                )
              ).expectOk();
              turn.messageIncludes("TOKEN-7K2M");
              turn.event("child.opened", { count: 1, data: { name: "echo-marker" } });
            },
          }),
          id: "subagents/local-delegation",
        },
        {
          evaluation: defineEval({
            description: "Built-in recursive agent tool is exposed only to the root session.",
            async test(t) {
              const turn = (await t.send("DELEGATE_ROOT_COPY")).expectOk();
              turn.messageIncludes("ROOT_ONLY_VERIFIED");
            },
          }),
          id: "subagents/recursive-root-only",
        },
        {
          evaluation: defineEval({
            description:
              "A specialist excluded from a program still recalls a fact on direct taskId follow-up.",
            async test(t) {
              const session = await t.session();
              const first = (await session.send("LOCAL_KEEPER_SAVE:MAPLE-91")).expectOk();
              first.messageIncludes("STORED:MAPLE-91");
              const batch = (await session.send("LOCAL_KEEPER_BATCH")).expectOk();
              batch.calledTool("batch", { output: { result: "rejected", calls: {} } });
              batch.notEvent("child.opened");
              const second = (await session.send("LOCAL_KEEPER_RECALL")).expectOk();
              second.messageIncludes("RECALLED:MAPLE-91");
            },
          }),
          id: "subagents/agent-messaging-local",
        },
        {
          evaluation: defineEval({
            description:
              "Parked remote child re-messaged in a later turn recalls first-turn fact and can be cancelled.",
            async test(t) {
              const session = await t.session();
              const first = (await session.send("REMOTE_KEEPER_SAVE:CEDAR-42")).expectOk();
              first.messageIncludes("STORED:CEDAR-42");
              const second = (await session.send("REMOTE_KEEPER_RECALL")).expectOk();
              second.messageIncludes("RECALLED:CEDAR-42");
              const cancelled = (await session.send("REMOTE_KEEPER_CANCEL")).expectOk();
              cancelled.messageIncludes("REMOTE_CANCELLED_OK");
            },
          }),
          id: "subagents/agent-messaging-and-continuation-remote",
        },
        {
          evaluation: defineEval({
            description:
              "Descendant session-limit prompt relays to root; approve resumes child and stop leaves root reusable.",
            async test(t) {
              const s1 = await t.session();
              const held1 = await s1.send("DELEGATE_LIMITED_WORKER");
              const req1 = held1.session.requireInteraction({ kind: "budget" });
              const resumed = (
                await s1.respond([{ interactionId: req1.interactionId, optionId: "approve" }])
              ).expectOk();
              resumed.messageIncludes("LIMITED_WORKER_DONE");

              const s2 = await t.session();
              const held2 = await s2.send("DELEGATE_LIMITED_WORKER");
              const req2 = held2.session.requireInteraction({ kind: "budget" });
              await s2.respond([{ interactionId: req2.interactionId, optionId: "deny" }]);
              const afterStop = (await s2.send("Root still works.")).expectOk();
              afterStop.messageIncludes("ROOT_OK:Root still works.");
            },
          }),
          id: "subagents/descendant-session-limit",
        },
        {
          evaluation: defineEval({
            description:
              "Opt-in model_agent selects child model while default agent hides model input.",
            async test(t) {
              const turn = (await t.send("MODEL_SELECTING_PROBE")).expectOk();
              turn.messageIncludes("DEFAULT_AGENT_MODEL_OK");
              turn.messageIncludes("SELECTED_AGENT_MODEL_OK");
            },
          }),
          id: "subagents/model-selecting-agent-tool",
        },
        {
          evaluation: defineEval({
            description:
              "Persistent remote child switches callers with principal forwarding and dynamic tenant credentials work.",
            async test(t) {
              const session = await t.session();
              const asAlice = (await session.send("REMOTE_WHOAMI_FORWARD")).expectOk();
              asAlice.messageIncludes("e2e-user-alice");
              asAlice.messageIncludes("router-app");

              const asBob = (
                await session.send("REMOTE_WHOAMI_FORWARD", {
                  headers: { authorization: BOB_AUTH },
                })
              ).expectOk();
              asBob.messageIncludes("e2e-user-bob");

              const tenantTurn = (await t.send("TENANT_REMOTE_WHOAMI")).expectOk();
              tenantTurn.messageIncludes("tenant-alpha");
            },
          }),
          id: "subagents/remote-principal-forwarding-and-dynamic-credentials",
        },
        {
          evaluation: defineEval({
            description:
              "Remote direct approval, nested approval, and remote ask_question relay through root.",
            async test(t) {
              const waitInteraction = async (initial: EveEvalSession, toolName: string) => {
                let session = initial;
                for (let attempt = 0; attempt < 8; attempt += 1) {
                  const found = session.pendingInteractions.find((i) => i.call?.name === toolName);
                  if (found !== undefined) return { req: found, session };
                  const live = t.target
                    .attach(session.id!, { startIndex: session.state!.streamIndex })
                    .watch();
                  await live.result();
                  session = live.session;
                }
                throw new Error(`Timed out waiting for ${toolName}.`);
              };

              const sApp = await t.session();
              const pApp = (await sApp.send("REMOTE_DIRECT_APPROVAL")).expectOk();
              const { req: reqApp, session: pendingApp } = await waitInteraction(
                pApp.session,
                "direct_approval_gate",
              );
              const rApp = (
                await pendingApp.respond([
                  { interactionId: reqApp.interactionId, optionId: "approve" },
                ])
              ).expectOk();
              await waitForReply(t, rApp.session, rApp.reply, "DIRECT_APPROVAL_DONE");

              const sNested = await t.session();
              const pNested = (await sNested.send("REMOTE_NESTED_APPROVAL")).expectOk();
              const { req: reqNested, session: pendingNested } = await waitInteraction(
                pNested.session,
                "nested_gate",
              );
              const rNested = (
                await pendingNested.respond([
                  { interactionId: reqNested.interactionId, optionId: "approve" },
                ])
              ).expectOk();
              await waitForReply(t, rNested.session, rNested.reply, "NESTED_APPROVAL_DONE");

              const sQ = await t.session();
              const pQ = (await sQ.send("REMOTE_ASK_QUESTION")).expectOk();
              const { req: reqQ, session: pendingQ } = await waitInteraction(
                pQ.session,
                "ask_question",
              );
              const rQ = (
                await pendingQ.respond([{ interactionId: reqQ.interactionId, optionId: "Blue" }])
              ).expectOk();
              await waitForReply(t, rQ.session, rQ.reply, "Blue");
            },
          }),
          id: "subagents/remote-hitl-and-question-relay",
        },
        {
          evaluation: defineEval({
            description:
              "Remote direct authorization relays sign-in and completes as forwarded user.",
            async test(t) {
              const session = await t.session();
              const started = (await session.send("REMOTE_DIRECT_AUTH")).expectOk();
              let cur = started.session;
              let signIn = cur.pendingInteractions.find((i) => i.request.kind === "sign-in");
              for (let attempt = 0; attempt < 8 && signIn === undefined; attempt += 1) {
                const live = t.target
                  .attach(cur.id!, { startIndex: cur.state!.streamIndex })
                  .watch();
                await live.result();
                cur = live.session;
                signIn = cur.pendingInteractions.find((i) => i.request.kind === "sign-in");
              }
              if (!signIn?.request.signIn?.url) throw new Error("Missing remote sign-in URL.");
              const cb = await fetch(signIn.request.signIn.url);
              await t.require(cb.ok, equals(true));
              await waitForReply(t, cur, undefined, REMOTE_AUTH_TOKEN);
            },
          }),
          id: "subagents/remote-direct-authorization",
        },
        {
          evaluation: defineEval({
            description:
              "workflow({ maxSubagents: 2 }) enforces the subagent limit with WORKFLOW_PROGRAM_SUBAGENT_LIMIT_REACHED.",
            async test(t) {
              const turn = (await t.send("WORKFLOW_LIMIT_PROBE")).expectOk();
              turn.messageIncludes("WORKFLOW_PROGRAM_SUBAGENT_LIMIT_REACHED");
            },
          }),
          id: "subagents/workflow-subagent-limit",
        },
      ];

      for (const { evaluation, id } of cases) {
        inLocalDelegation = id === "subagents/local-delegation";
        try {
          const res = await trace.run(id, () =>
            harness.run({ ...evaluation, id }, { timeoutMs: 60_000 }),
          );
          expect(res.error, `${id} failed: ${res.error}`).toBeUndefined();
          expect(res.verdict, `${id} verdict: assertions=${JSON.stringify(res.assertions)}`).toBe(
            "passed",
          );
        } finally {
          inLocalDelegation = false;
          detachEvalAbort?.();
          detachEvalAbort = undefined;
        }
      }
    } finally {
      try {
        await trace.run("eval server cleanup", () => harness.close());
      } finally {
        restoreEnvironment();
      }
    }
  }, 120_000);
});
