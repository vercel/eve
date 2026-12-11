// @linux-only: in-process HITL response-policy, OAuth, dynamic-approval, interactive-auth, and model-sign-in evals
import { describe, expect, it, vi } from "vitest";
import { z } from "#compiled/zod/index.js";

import { defineChannel, POST } from "#channels/index.js";
import { createInProcessEvalHarness } from "#cli/dev/in-process-eval.js";
import { defineDynamic as defineDynamicModel } from "#definitions/authoring/agent.js";
import { createAgent } from "#embed/create-agent.js";
import { eveChannel, type EveAuthFn } from "#eve-channel/index.js";
import { defineEval } from "#evals/define-eval.js";
import { equals } from "#evals/expect/index.js";
import { mockModel, type MockModelRequest } from "#evals/mock-model.js";
import { defineModel } from "#models/definition.js";
import {
  ConnectionAuthorizationRequiredError,
  defineInteractiveAuthorization,
} from "#public/connections/index.js";
import { interactions } from "#public/events/index.js";
import { always, once } from "#public/tools/approval/index.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { defineTool } from "#tools/definition.js";
import { defineDynamic as defineDynamicTool } from "#tools/dynamic.js";
import { askQuestion } from "#tools/provided/ask-question.js";

const DYNAMIC_GUARDED_TOKEN = "dynamic-guarded-echo-ok-L8R6";
const SLOW_ECHO_TOKEN = "guarded-slow-echo-ok-V7K2";
const AUTH_PROBE_TOKEN = "interactive-auth-token-H6P3";
const MODEL_SIGN_IN = "eve__model__fixture-model";
const MODEL_TOKEN = "fixture-model-token-K2Q8";
const PROJECT_MODEL_REPLY = "Answered on the project's credential.";

function hasToolAfterLastUser(request: MockModelRequest): boolean {
  const roles = request.messages.map((entry) => entry.role);
  return roles.lastIndexOf("tool") > roles.lastIndexOf("user");
}

function userHeaders(user: string, extra: Record<string, string> = {}): Record<string, string> {
  return { "x-eve-fixture-user": user, ...extra };
}

describe("agent-tools-hitl deterministic defineEval suite (in-process over createAgent)", () => {
  it("covers authorized-response, responder OAuth, dynamic guarded replay, slow once replay, ask_question, steering, interactive auth, and model sign-in", async () => {
    const oauthTokens = new Map<string, string>();
    const fakeResponderOAuth = defineInteractiveAuthorization<{ principalId: string }>({
      completeAuthorization: async ({ callback, resume }) => {
        if (callback.params.code !== "fake-oauth-code" || resume === undefined) {
          throw new Error("Unexpected fixture OAuth callback.");
        }
        oauthTokens.set(resume.principalId, "fake-oauth-token");
        return { providerSubject: resume.principalId, token: "fake-oauth-token" };
      },
      displayName: "Fixture OAuth",
      getToken: async ({ principal }) => {
        if (principal.type !== "user") throw new Error("Expected a user principal.");
        const token = oauthTokens.get(principal.id);
        if (token === undefined) throw new ConnectionAuthorizationRequiredError("fixture-oauth");
        return { providerSubject: principal.id, token };
      },
      startAuthorization: async ({ callbackUrl, principal }) => {
        if (principal.type !== "user") throw new Error("Expected a user principal.");
        const url = new URL(callbackUrl);
        url.searchParams.set("code", "fake-oauth-code");
        return {
          challenge: { instructions: "Complete fixture OAuth.", url: url.href },
          resume: { principalId: principal.id },
        };
      },
    });

    const probeAuth = defineInteractiveAuthorization<{ marker: string }>({
      completeAuthorization: async ({ callback, resume }) => {
        if (callback.params.code !== "fixture-ok" || resume?.marker !== "fixture-resume") {
          throw new Error("Fixture authorization state mismatch.");
        }
        return { token: AUTH_PROBE_TOKEN };
      },
      getToken: async () => {
        throw new ConnectionAuthorizationRequiredError("auth-probe");
      },
      startAuthorization: async ({ callbackUrl }) => {
        const url = new URL(callbackUrl);
        url.searchParams.set("code", "fixture-ok");
        return {
          challenge: { displayName: "Fixture Auth", url: url.href },
          resume: { marker: "fixture-resume" },
        };
      },
    });

    const modelSignInAuth = defineInteractiveAuthorization<{ marker: string }>({
      completeAuthorization: async ({ callback, resume }) => {
        if (callback.params.code !== "fixture-ok" || resume?.marker !== "fixture-resume") {
          throw new Error("Fixture model auth state mismatch.");
        }
        return { token: MODEL_TOKEN };
      },
      getToken: async () => {
        throw new ConnectionAuthorizationRequiredError("fixture-model");
      },
      startAuthorization: async ({ callbackUrl }) => {
        const url = new URL(callbackUrl);
        url.searchParams.set("code", "fixture-ok");
        return {
          challenge: { displayName: "Fixture Model", url: url.href },
          resume: { marker: "fixture-resume" },
        };
      },
    });

    const ownCredentialModel = defineModel({
      auth: modelSignInAuth,
      authKey: "fixture-model",
      create: ({ token }) => mockModel(`Answered with ${token}.`),
      id: "fixture/own-credential",
    });

    const projectModel = mockModel(PROJECT_MODEL_REPLY);

    const delegatingModel = mockModel((request) => {
      const taskResult = request.messages.find(
        (m) => m.role === "user" && m.text.startsWith("<task_result"),
      );
      if (taskResult !== undefined) return `Child answered: ${taskResult.text}`;
      if (request.toolResults.some((r) => r.name === "own-credential-child")) {
        return { toolCalls: [{ id: "wait-own-cred", input: {}, name: "eve__task_wait" }] };
      }
      return {
        toolCalls: [
          {
            id: "delegate-own-cred",
            input: { message: "Answer Alice's question." },
            name: "own-credential-child",
          },
        ],
      };
    });

    const defaultModel = mockModel({
      modelId: "hitl-evals-default",
      respond(request) {
        const message = request.lastUserMessage ?? "";
        const callOnce = (name: string, input: Record<string, unknown>) => {
          if (!hasToolAfterLastUser(request)) {
            return { toolCalls: [{ input, name }] };
          }
          const out = [...request.toolResults].reverse().find((r) => r.name === name)?.output;
          return `${name}: ${JSON.stringify(out ?? null)}`;
        };

        if (message.includes("call `authorized-gate`")) {
          return callOnce("authorized-gate", { marker: "auth-ok" });
        }
        if (message.includes("call `oauth-authorized-gate`")) {
          const marker = /marker "([^"]+)"/u.exec(message)?.[1] ?? "oauth-ok";
          return callOnce("oauth-authorized-gate", { marker });
        }
        if (message.includes("call `responder-gate`")) {
          return callOnce("responder-gate", { marker: "responder-ok" });
        }
        if (message.includes("call `gate`")) {
          return callOnce("gate", { marker: "always-gate" });
        }
        if (message.includes("call `guarded-slow-echo`")) {
          const note = /note "([^"]+)"/u.exec(message)?.[1] ?? "first";
          return callOnce("guarded-slow-echo", { note });
        }
        if (message.includes("call `dynamic_guarded_echo`")) {
          const note = /note "([^"]+)"/u.exec(message)?.[1] ?? "dyn";
          return callOnce("dynamic_guarded_echo", { note });
        }
        if (message.includes("call `ask_question`")) {
          return callOnce("ask_question", {
            options: [
              { description: "Ship to staging.", label: "Staging" },
              { description: "Ship to production.", label: "Production" },
            ],
            question: "Which environment?",
          });
        }
        if (message.includes("call `auth-probe`")) {
          const marker = /marker "([^"]+)"/u.exec(message)?.[1] ?? "probe-1";
          return callOnce("auth-probe", { marker });
        }
        return `Reply: ${message}`;
      },
    });

    const authenticate: EveAuthFn = (request) => {
      const principalId = request.headers.get("x-eve-fixture-user") ?? "e2e-approval-responder";
      return {
        allowAgentInfo: true,
        attributes: {
          fixture: "authorized-response",
          model: request.headers.get("x-eve-fixture-model") ?? "default",
        },
        authenticator: "e2e-fixture",
        issuer: "e2e",
        principalId,
        principalType: "user",
        subject: principalId,
      };
    };

    const sharedChannel = defineChannel({
      routes: [
        POST("/shared/:threadId/messages", async (request, { from, params }) => {
          const body = (await request.json().catch(() => ({}))) as { message?: string };
          const principalId = request.headers.get("x-eve-fixture-user") ?? "e2e-approval-responder";
          const session = await from(params.threadId ?? "").send(body.message ?? "", {
            auth: {
              attributes: { fixture: "authorized-response", model: "default" },
              authenticator: "e2e-fixture",
              issuer: "e2e",
              principalId,
              principalType: "user",
              subject: principalId,
            },
          });
          return Response.json({ ok: true, sessionId: session.sessionId });
        }),
      ],
      turnPolicy: { mode: "steer", principal: "retain" },
    });

    const agent = await createAgent({
      channels: {
        eve: eveChannel({
          auth: authenticate,
          sessionAccess: (caller) => caller.authenticator === "e2e-fixture",
        }),
        shared: sharedChannel,
      },
      instructions: "Handle approvals, questions, and sign-ins.",
      model: defineDynamicModel((ctx) => {
        const selected =
          ctx.session.auth.current?.attributes?.model ??
          ctx.session.auth.initiator?.attributes?.model;
        switch (selected) {
          case "own-credential":
            return { model: ownCredentialModel, modelContextWindowTokens: 128_000 };
          case "own-credential-relay":
            return { model: delegatingModel, modelContextWindowTokens: 128_000 };
          case "own-credential-fallback": {
            const declined = interactions(ctx.view).some(
              (asked) =>
                asked.turnId === ctx.turn?.id &&
                asked.request.signIn?.name === MODEL_SIGN_IN &&
                asked.outcome === "declined",
            );
            return {
              model: declined ? projectModel : ownCredentialModel,
              modelContextWindowTokens: 128_000,
            };
          }
          default:
            return { model: defaultModel, modelContextWindowTokens: 128_000 };
        }
      }),
      name: "hitl-evals-in-process",
      sandbox: JustBashSandbox.environment(),
      subagents: {
        "own-credential-child": {
          description: "Answers using its own credentialed model.",
          instructions: "Answer concisely.",
          model: defineDynamicModel(() => ({
            model: ownCredentialModel,
            modelContextWindowTokens: 128_000,
          })),
        },
      },
      tools: {
        ask_question: askQuestion,
        "auth-probe": defineTool({
          description: "Interactive authorization lifecycle probe.",
          execute: async (input, ctx) => {
            const token = await ctx.getToken(probeAuth, {
              authKey: "auth-probe",
              displayName: "Fixture Auth",
            });
            return {
              actor: ctx.session.auth.current?.principalId ?? "none",
              marker: input.marker,
              token: token.token,
            };
          },
          inputSchema: z.object({ marker: z.string() }),
        }),
        "authorized-gate": defineTool({
          approval: {
            request: always(),
            response: ({ response }) =>
              response.decision === "approve" &&
              response.principal.principalId === "e2e-approval-responder"
                ? ({ status: "allowed" } as const)
                : ({ reason: "Unexpected eval responder.", status: "rejected" } as const),
          },
          description: "Executes after authorized responder approves.",
          execute: async ({ marker }) => ({ executed: true, marker }),
          inputSchema: z.object({ marker: z.string() }),
        }),
        "dynamic-guarded-echo": defineDynamicTool(() => ({
          dynamic_guarded_echo: defineTool({
            approval: () => "user-approval",
            description: "Dynamic guarded echo.",
            execute: async (input) => ({
              echoed: input.note ?? null,
              token: DYNAMIC_GUARDED_TOKEN,
            }),
            inputSchema: z.object({ note: z.string().optional() }),
          }),
        })),
        gate: defineTool({
          approval: always(),
          description: "Always-gated tool.",
          execute: async ({ marker }) => ({ executed: true, marker }),
          inputSchema: z.object({ marker: z.string() }),
        }),
        "guarded-slow-echo": defineTool({
          approval: once(),
          description: "Slow once-gated echo tool.",
          execute: async (input) => {
            await new Promise((resolve) => setTimeout(resolve, 60));
            return { echoed: input.note ?? null, token: SLOW_ECHO_TOKEN };
          },
          inputSchema: z.object({ note: z.string().optional() }),
        }),
        "oauth-authorized-gate": defineTool({
          approval: {
            request: always(),
            response: async ({ auth, response }) => {
              if (response.decision === "deny") return { status: "allowed" };
              const credential = await auth.getToken(fakeResponderOAuth, {
                authKey: "fixture-oauth",
              });
              return credential.providerSubject === response.principal.principalId
                ? { status: "allowed" }
                : { reason: "Fixture OAuth identity mismatch.", status: "rejected" };
            },
          },
          description: "Requires responder OAuth to approve.",
          execute: async ({ marker }) => ({ executed: true, marker }),
          inputSchema: z.object({ marker: z.string() }),
        }),
        "responder-gate": defineTool({
          approval: {
            request: always(),
            response: ({ response }) =>
              response.principal.principalId === "e2e-approval-responder"
                ? { status: "allowed" }
                : { reason: "This responder is not authorized.", status: "rejected" },
          },
          description: "Only authorized responder may approve.",
          execute: async ({ marker }) => ({ executed: true, marker }),
          inputSchema: z.object({ marker: z.string() }),
        }),
      },
    });

    vi.stubEnv("NODE_ENV", "development");
    const harness = await createInProcessEvalHarness(agent);
    try {
      const cases = [
        {
          evaluation: defineEval({
            description: "Authorized response policy allows authorized responder and runs call.",
            async test(t) {
              const asked = await t.send("Please call `authorized-gate`.");
              const { interactionId } = asked.session.requireInteraction({
                toolName: "authorized-gate",
              });
              const approved = (
                await asked.session.respond([{ interactionId, optionId: "approve" }])
              ).expectOk();
              approved.calledTool("authorized-gate", {
                count: 1,
                output: { executed: true, marker: "auth-ok" },
              });
            },
          }),
          id: "hitl/authorized-response",
        },
        {
          evaluation: defineEval({
            description:
              "Rejected responder leaves approval open; authorized responder then settles via text approve.",
            async test(t) {
              const alice = userHeaders("alice");
              const bob = userHeaders("bob");
              const approver = userHeaders("e2e-approval-responder");
              const session = await t.session({ headers: alice });
              const asked = await session.send("Please call `responder-gate`.", { headers: alice });
              const req = asked.session.requireInteraction({ toolName: "responder-gate" });

              const rejectedTurn = await session.startRespond(
                [{ interactionId: req.interactionId, optionId: "approve" }],
                { headers: bob },
              );
              await rejectedTurn.waitForEvent("response.settled", { data: { outcome: "refused" } });
              (await rejectedTurn.result()).expectOk();

              const settled = (
                await rejectedTurn.session.respond(
                  [{ interactionId: req.interactionId, optionId: "approve" }],
                  { headers: approver },
                )
              ).expectOk();
              settled.calledTool("responder-gate", {
                count: 1,
                output: { executed: true, marker: "responder-ok" },
              });

              const plainSession = await t.session({ headers: alice });
              const plainAsked = await plainSession.send("Please call `gate`.", { headers: alice });
              plainAsked.session.requireInteraction({ toolName: "gate" });
              const plainApproved = (
                await plainSession.send("approve", { headers: alice })
              ).expectOk();
              plainApproved.calledTool("gate", {
                count: 1,
                output: { executed: true, marker: "always-gate" },
              });
            },
          }),
          id: "hitl/rejected-responder-and-text-approve",
        },
        {
          evaluation: defineEval({
            description: "Responder OAuth flow parks, completes via callback, and runs call.",
            async test(t) {
              oauthTokens.clear();
              const responder = `responder-oauth-${crypto.randomUUID()}`;
              const session = await t.session({ headers: userHeaders("alice") });
              const asked = await session.send(
                'Please call `oauth-authorized-gate` with marker "oauth-1".',
                { headers: userHeaders("alice") },
              );
              const approval = asked.session.requireInteraction({
                toolName: "oauth-authorized-gate",
              });

              const oauthPark = await session.respond(
                [{ interactionId: approval.interactionId, optionId: "approve" }],
                { headers: userHeaders(responder) },
              );
              const signIn = oauthPark.session.pendingInteractions.find(
                (i) => i.request.kind === "sign-in",
              );
              const url = signIn?.request.signIn?.url;
              if (!url) throw new Error("Missing sign-in URL.");

              const resumeWatch = t.target
                .attach(session.id!, { startIndex: oauthPark.session.state!.streamIndex })
                .watch();
              const cb = await fetch(url);
              await t.require(cb.ok, equals(true));
              const done = (await resumeWatch.result()).expectOk();
              done.calledTool("oauth-authorized-gate", {
                count: 1,
                output: { executed: true, marker: "oauth-1" },
              });
            },
          }),
          id: "hitl/authorized-response-oauth",
        },
        {
          evaluation: defineEval({
            description:
              "Cancel beats a responder parked on OAuth and late callback cannot execute.",
            async test(t) {
              oauthTokens.clear();
              const responder = `responder-cancel-${crypto.randomUUID()}`;
              const session = await t.session({ headers: userHeaders("alice") });
              const asked = await session.send(
                'Please call `oauth-authorized-gate` with marker "oauth-cancel".',
                { headers: userHeaders("alice") },
              );
              const approval = asked.session.requireInteraction({
                toolName: "oauth-authorized-gate",
              });
              const oauthPark = await session.respond(
                [{ interactionId: approval.interactionId, optionId: "approve" }],
                { headers: userHeaders(responder) },
              );
              const signIn = oauthPark.session.pendingInteractions.find(
                (i) => i.request.kind === "sign-in",
              );
              if (!signIn?.request.signIn?.url) throw new Error("Missing sign-in URL.");
              const url = signIn.request.signIn.url;

              const cancelled = await session.respond(
                [{ interactionId: approval.interactionId, optionId: "deny" }],
                { headers: userHeaders("alice") },
              );
              cancelled.expectOk();
              cancelled.calledTool("oauth-authorized-gate", { count: 0, status: "completed" });
              await fetch(url);
              const followUp = (
                await session.send("Confirm healthy.", { headers: userHeaders("alice") })
              ).expectOk();
              followUp.calledTool("oauth-authorized-gate", { count: 0, status: "completed" });
            },
          }),
          id: "hitl/authorized-response-oauth-cancel",
        },
        {
          evaluation: defineEval({
            description: "Carol's message waits while responder OAuth holds the turn.",
            async test(t) {
              oauthTokens.clear();
              const responder = `responder-nb-${crypto.randomUUID()}`;
              const session = await t.session({ headers: userHeaders("alice") });
              const asked = await session.send(
                'Please call `oauth-authorized-gate` with marker "oauth-nb".',
                { headers: userHeaders("alice") },
              );
              const approval = asked.session.requireInteraction({
                toolName: "oauth-authorized-gate",
              });
              const oauthPark = await session.respond(
                [{ interactionId: approval.interactionId, optionId: "approve" }],
                { headers: userHeaders(responder) },
              );
              const signIn = oauthPark.session.pendingInteractions.find(
                (i) => i.request.kind === "sign-in",
              );
              if (!signIn?.request.signIn?.url) throw new Error("Missing sign-in URL.");

              const carolPending = session.send("Carol says hello.", {
                headers: userHeaders("carol"),
              });
              const resumeWatch = t.target
                .attach(session.id!, { startIndex: oauthPark.session.state!.streamIndex })
                .watch();
              const cb = await fetch(signIn.request.signIn!.url);
              await t.require(cb.ok, equals(true));
              const done = (await resumeWatch.result()).expectOk();
              done.calledTool("oauth-authorized-gate", {
                count: 1,
                output: { executed: true, marker: "oauth-nb" },
              });
              const carolTurn = (await carolPending).expectOk();
              carolTurn.messageIncludes("Carol says hello.");
            },
          }),
          id: "hitl/authorized-response-oauth-nonblocking",
        },
        {
          evaluation: defineEval({
            description:
              "Authored always-approve resumes, button cancel declines, and unrelated message steers.",
            async test(t) {
              const s1 = await t.session();
              const a1 = await s1.send("Please call `gate`.");
              const r1 = a1.session.requireInteraction({ toolName: "gate" });
              const ok = (
                await s1.respond([{ interactionId: r1.interactionId, optionId: "approve" }])
              ).expectOk();
              ok.calledTool("gate", {
                count: 1,
                output: { executed: true, marker: "always-gate" },
              });

              const s2 = await t.session();
              const a2 = await s2.send("Please call `gate`.");
              const r2 = a2.session.requireInteraction({ toolName: "gate" });
              const denied = (
                await s2.respond([{ interactionId: r2.interactionId, optionId: "deny" }])
              ).expectOk();
              denied.calledTool("gate", { count: 1, status: "rejected" });

              const s3 = await t.session();
              const a3 = await s3.send("Please call `gate`.");
              a3.session.requireInteraction({ toolName: "gate" });
              const steered = (await s3.send("Skip that, just say hi.")).expectOk();
              steered.calledTool("gate", { count: 0, status: "completed" });
              steered.messageIncludes("Skip that, just say hi.");
            },
          }),
          id: "hitl/authored-always-and-button-cancel-and-unrelated",
        },
        {
          evaluation: defineEval({
            description:
              "Slow once() approval result survives replay and second call is not re-gated.",
            async test(t) {
              const session = await t.session();
              const asked = await session.send('Please call `guarded-slow-echo` with note "one".');
              const req = asked.session.requireInteraction({ toolName: "guarded-slow-echo" });
              const approved = (
                await session.respond([{ interactionId: req.interactionId, optionId: "approve" }])
              ).expectOk();
              approved.calledTool("guarded-slow-echo", {
                count: 1,
                output: { echoed: "one", token: SLOW_ECHO_TOKEN },
              });

              const second = (
                await session.send('Please call `guarded-slow-echo` with note "two".')
              ).expectOk();
              second.notEvent("interaction.opened");
              second.calledTool("guarded-slow-echo", {
                count: 1,
                output: { echoed: "two", token: SLOW_ECHO_TOKEN },
              });
            },
          }),
          id: "hitl/slow-once-approve-replay-and-no-regate",
        },
        {
          evaluation: defineEval({
            description:
              "Dynamic guarded tool preserves approval on replay and supports follow-up turns.",
            async test(t) {
              const session = await t.session();
              const asked = await session.send(
                'Please call `dynamic_guarded_echo` with note "alpha".',
              );
              const req = asked.session.requireInteraction({ toolName: "dynamic_guarded_echo" });
              const approved = (
                await session.respond([{ interactionId: req.interactionId, optionId: "approve" }])
              ).expectOk();
              approved.calledTool("dynamic_guarded_echo", {
                count: 1,
                output: { echoed: "alpha", token: DYNAMIC_GUARDED_TOKEN },
              });
              const followUp = (await session.send("Follow-up check.")).expectOk();
              followUp.messageIncludes("Follow-up check.");

              const second = await session.send(
                'Please call `dynamic_guarded_echo` with note "beta".',
              );
              const req2 = second.session.requireInteraction({ toolName: "dynamic_guarded_echo" });
              const approved2 = (
                await session.respond([{ interactionId: req2.interactionId, optionId: "approve" }])
              ).expectOk();
              approved2.calledTool("dynamic_guarded_echo", {
                count: 1,
                output: { echoed: "beta", token: DYNAMIC_GUARDED_TOKEN },
              });
            },
          }),
          id: "hitl/dynamic-guarded-replay-and-followup",
        },
        {
          evaluation: defineEval({
            description:
              "ask_question parks, accepts option selection, and resumes with chosen label.",
            async test(t) {
              const asked = await t.send("Please call `ask_question`.");
              const req = asked.session.requireInteraction({ toolName: "ask_question" });
              const answered = (
                await asked.session.respond([
                  { interactionId: req.interactionId, optionId: "Staging" },
                ])
              ).expectOk();
              answered.messageIncludes("Staging");
            },
          }),
          id: "hitl/ask-question-select",
        },
        {
          evaluation: defineEval({
            description:
              "Interactive tool authorization holds, resumes as requester, supports cancel, and supports steer.",
            async test(t) {
              const s1 = await t.session({ headers: userHeaders("alice") });
              const parked = await s1.send('Please call `auth-probe` with marker "p1".', {
                headers: userHeaders("alice"),
              });
              const signIn = parked.session.requireInteraction({ kind: "sign-in" });
              const watch = t.target
                .attach(s1.id!, { startIndex: parked.session.state!.streamIndex })
                .watch();
              await fetch(signIn.request.signIn!.url!);
              const resumed = (await watch.result()).expectOk();
              resumed.calledTool("auth-probe", {
                count: 1,
                output: { actor: "alice", marker: "p1", token: AUTH_PROBE_TOKEN },
              });

              const s2 = await t.session({ headers: userHeaders("alice") });
              const parkedCancel = await s2.send('Please call `auth-probe` with marker "p2".', {
                headers: userHeaders("alice"),
              });
              parkedCancel.session.requireInteraction({ kind: "sign-in" });
              const cancelWatch = t.target
                .attach(s2.id!, { startIndex: parkedCancel.session.state!.streamIndex })
                .watch();
              await s2.cancel();
              const cancelled = await cancelWatch.result();
              cancelled.event("turn.settled", { count: 1, data: { outcome: "cancelled" } });

              const s3 = await t.session({ headers: userHeaders("alice") });
              const parkedSteer = await s3.send('Please call `auth-probe` with marker "p3".', {
                headers: userHeaders("alice"),
              });
              parkedSteer.session.requireInteraction({ kind: "sign-in" });
              const steered = (
                await s3.send("Never mind the probe.", { headers: userHeaders("alice") })
              ).expectOk();
              steered.messageIncludes("Never mind the probe.");
            },
          }),
          id: "hitl/interactive-authorization-lifecycle",
        },
        {
          evaluation: defineEval({
            description:
              "Model sign-in resumes on callback, fails on decline, falls back when dynamic model checks decline, and relays from subagents.",
            async test(t) {
              const s1 = await t.session({
                headers: userHeaders("alice", { "x-eve-fixture-model": "own-credential" }),
              });
              const parked = await s1.send("Say hello.", {
                headers: userHeaders("alice", { "x-eve-fixture-model": "own-credential" }),
              });
              const signIn = parked.events.find(
                (e) => e.type === "interaction.opened" && e.data.request.kind === "sign-in",
              );
              if (signIn?.type !== "interaction.opened" || !signIn.data.request.signIn?.url) {
                throw new Error(
                  `s1 did not open sign-in: reply=${parked.reply} events=${JSON.stringify(parked.events.map((e) => e.type))}`,
                );
              }
              const w1 = t.target
                .attach(s1.id!, { startIndex: parked.session.state!.streamIndex })
                .watch();
              await fetch(signIn.data.request.signIn.url);
              const done1 = (await w1.result()).expectOk();
              done1.messageIncludes(`Answered with ${MODEL_TOKEN}.`);

              const s2 = await t.session({
                headers: userHeaders("alice", { "x-eve-fixture-model": "own-credential" }),
              });
              const parked2 = await s2.send("Say hello.", {
                headers: userHeaders("alice", { "x-eve-fixture-model": "own-credential" }),
              });
              const signIn2 = parked2.session.requireInteraction({ kind: "sign-in" });
              const declineUrl = new URL(signIn2.request.signIn!.url!);
              declineUrl.searchParams.delete("code");
              declineUrl.searchParams.set("error", "access_denied");
              const w2 = t.target
                .attach(s2.id!, { startIndex: parked2.session.state!.streamIndex })
                .watch();
              await fetch(declineUrl.href);
              const failed = await w2.result();
              failed.event("turn.settled", { count: 1, data: { outcome: "failed" } });

              const s3 = await t.session({
                headers: userHeaders("alice", { "x-eve-fixture-model": "own-credential-fallback" }),
              });
              const parked3 = await s3.send("Say hello.", {
                headers: userHeaders("alice", { "x-eve-fixture-model": "own-credential-fallback" }),
              });
              const signIn3 = parked3.session.requireInteraction({ kind: "sign-in" });
              const declineUrl3 = new URL(signIn3.request.signIn!.url!);
              declineUrl3.searchParams.delete("code");
              declineUrl3.searchParams.set("error", "access_denied");
              const w3 = t.target
                .attach(s3.id!, { startIndex: parked3.session.state!.streamIndex })
                .watch();
              await fetch(declineUrl3.href);
              const fallback = (await w3.result()).expectOk();
              fallback.messageIncludes(PROJECT_MODEL_REPLY);

              const s4 = await t.session({
                headers: userHeaders("alice", { "x-eve-fixture-model": "own-credential-relay" }),
              });
              const parked4 = await s4.send("Delegate please.", {
                headers: userHeaders("alice", { "x-eve-fixture-model": "own-credential-relay" }),
              });
              const signIn4 = parked4.session.requireInteraction({ kind: "sign-in" });
              const w4 = t.target
                .attach(s4.id!, { startIndex: parked4.session.state!.streamIndex })
                .watch();
              await fetch(signIn4.request.signIn!.url!);
              const relayed = (await w4.result()).expectOk();
              relayed.messageIncludes(`Answered with ${MODEL_TOKEN}.`);
            },
          }),
          id: "hitl/model-sign-in-matrix",
        },
      ];

      for (const { evaluation, id } of cases) {
        const res = await harness.run({ ...evaluation, id }, { timeoutMs: 60_000 });
        expect(res.error, `${id} failed: ${res.error}`).toBeUndefined();
        expect(res.verdict, `${id} verdict: assertions=${JSON.stringify(res.assertions)}`).toBe(
          "passed",
        );
      }
    } finally {
      await harness.close();
      vi.unstubAllEnvs();
    }
  }, 120_000);
});
