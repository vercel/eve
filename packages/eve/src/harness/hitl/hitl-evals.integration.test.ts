// @linux-only: HTTP /eve/v1/connections/callback route smoke test for tool OAuth and subagent model sign-in relay
import { describe, expect, it, vi } from "vitest";
import { z } from "#compiled/zod/index.js";

import { createInProcessEvalHarness } from "#cli/dev/in-process-eval.js";
import { defineDynamic as defineDynamicModel } from "#definitions/authoring/agent.js";
import { createAgent } from "#embed/create-agent.js";
import { eveChannel, type EveAuthFn } from "#eve-channel/index.js";
import { defineEval } from "#evals/define-eval.js";
import { equals } from "#evals/expect/index.js";
import { mockModel } from "#evals/mock-model.js";
import { defineModel } from "#models/definition.js";
import {
  ConnectionAuthorizationRequiredError,
  defineInteractiveAuthorization,
} from "#public/connections/index.js";
import { defineTool } from "#tools/definition.js";

const AUTH_PROBE_TOKEN = "interactive-auth-token-H6P3";
const MODEL_TOKEN = "fixture-model-token-K2Q8";

function userHeaders(user: string, extra: Record<string, string> = {}): Record<string, string> {
  return { "x-eve-fixture-user": user, ...extra };
}

describe("HITL HTTP OAuth callback route smoke test", () => {
  it("dispatches /eve/v1/connections/callback for root tool OAuth and relayed child model sign-in", async () => {
    const makeFixtureAuth = (name: string, token: string) =>
      defineInteractiveAuthorization<{ marker: string }>({
        completeAuthorization: async ({ callback, resume }) => {
          if (callback.params.code !== "fixture-ok" || resume?.marker !== "fixture-resume") {
            throw new Error("Fixture authorization state mismatch.");
          }
          return { token };
        },
        getToken: async () => {
          throw new ConnectionAuthorizationRequiredError(name);
        },
        startAuthorization: async ({ callbackUrl }) => {
          const url = new URL(callbackUrl);
          url.searchParams.set("code", "fixture-ok");
          return {
            challenge: { displayName: name, url: url.href },
            resume: { marker: "fixture-resume" },
          };
        },
      });

    const probeAuth = makeFixtureAuth("auth-probe", AUTH_PROBE_TOKEN);
    const ownCredentialModel = defineModel({
      auth: makeFixtureAuth("fixture-model", MODEL_TOKEN),
      authKey: "fixture-model",
      create: ({ token }) => mockModel(`Answered with ${token}.`),
      id: "fixture/own-credential",
    });

    const rootModel = mockModel({
      modelId: "hitl-callback-smoke",
      respond(request) {
        const message = request.lastUserMessage ?? "";
        if (message.includes("call `auth-probe`")) {
          const roles = request.messages.map((entry) => entry.role);
          if (roles.lastIndexOf("tool") <= roles.lastIndexOf("user")) {
            return { toolCalls: [{ input: { marker: "http-1" }, name: "auth-probe" }] };
          }
          const out = [...request.toolResults]
            .reverse()
            .find((r) => r.name === "auth-probe")?.output;
          return `auth-probe: ${JSON.stringify(out ?? null)}`;
        }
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
      },
    });

    const authenticate: EveAuthFn = (request) => {
      const principalId = request.headers.get("x-eve-fixture-user") ?? "alice";
      return {
        allowAgentInfo: true,
        attributes: {},
        authenticator: "e2e-fixture",
        issuer: "e2e",
        principalId,
        principalType: "user",
        subject: principalId,
      };
    };

    const agent = await createAgent({
      channels: {
        eve: eveChannel({
          auth: authenticate,
          sessionAccess: (caller) => caller.authenticator === "e2e-fixture",
        }),
      },
      instructions: "Handle interactive sign-in callbacks.",
      model: rootModel,
      modelContextWindowTokens: 128_000,
      name: "hitl-callback-http-smoke",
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
        "auth-probe": defineTool({
          description: "Interactive authorization probe.",
          execute: async (input, ctx) => {
            const token = await ctx.getToken(probeAuth, {
              authKey: "auth-probe",
              displayName: "Fixture Auth",
            });
            return { marker: input.marker, token: token.token };
          },
          inputSchema: z.object({ marker: z.string() }),
        }),
      },
    });

    vi.stubEnv("NODE_ENV", "development");
    const harness = await createInProcessEvalHarness(agent);
    try {
      const result = await harness.run(
        {
          ...defineEval({
            description:
              "HTTP callback route resumes root tool OAuth and relayed child model sign-in.",
            async test(t) {
              const s1 = await t.session({ headers: userHeaders("alice") });
              const parked1 = await s1.send("Please call `auth-probe`.", {
                headers: userHeaders("alice"),
              });
              const signIn1 = parked1.session.requireInteraction({ kind: "sign-in" });
              const w1 = t.target
                .attach(s1.id!, { startIndex: parked1.session.state!.streamIndex })
                .watch();
              const cb1 = await fetch(signIn1.request.signIn!.url!);
              await t.require(cb1.ok, equals(true));
              const done1 = (await w1.result()).expectOk();
              done1.calledTool("auth-probe", {
                count: 1,
                output: { marker: "http-1", token: AUTH_PROBE_TOKEN },
              });

              const s2 = await t.session({ headers: userHeaders("alice") });
              const parked2 = await s2.send("Delegate please.", {
                headers: userHeaders("alice"),
              });
              const signIn2 = parked2.session.requireInteraction({ kind: "sign-in" });
              const w2 = t.target
                .attach(s2.id!, { startIndex: parked2.session.state!.streamIndex })
                .watch();
              const cb2 = await fetch(signIn2.request.signIn!.url!);
              await t.require(cb2.ok, equals(true));
              const done2 = (await w2.result()).expectOk();
              done2.messageIncludes(`Answered with ${MODEL_TOKEN}.`);
            },
          }),
          id: "hitl/http-callback-route-smoke",
        },
        { timeoutMs: 60_000 },
      );
      expect(result.error, result.error).toBeUndefined();
      expect(result.verdict).toBe("passed");
    } finally {
      await harness.close();
      vi.unstubAllEnvs();
    }
  }, 60_000);
});
