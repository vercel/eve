// @linux-only: in-memory OAuth responder, tool authorization, and model sign-in AuthorizationPort lifecycle
import { describe, expect, it, vi } from "vitest";
import { z } from "#compiled/zod/index.js";

import { createCoreSession, memory, type CoreSessionHandle } from "#embed/core-session.js";
import type { AuthorizationCallbackInput } from "#harness/types.js";
import { defineModel } from "#models/definition.js";
import { parseEveConnectionCallbackRoutePath } from "#protocol/routes.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import type { InteractionRow } from "#protocol/session-projection/tables.js";
import {
  ConnectionAuthorizationRequiredError,
  defineInteractiveAuthorization,
} from "#public/connections/index.js";
import { interactions } from "#public/events/index.js";
import { createEveAuthPorts } from "#runtime/auth-ports.js";
import { defineHarness } from "#shared/harness-definition.js";
import type { SessionAuthContext } from "#shared/session-types.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { always } from "#tools/approval/policies.js";
import { defineTool } from "#tools/definition.js";

const AUTH_PROBE_TOKEN = "interactive-auth-token-H6P3";
const MODEL_SIGN_IN = "eve__model__fixture-model";
const MODEL_TOKEN = "fixture-model-token-K2Q8";
const PROJECT_MODEL_REPLY = "Answered on the project's credential.";
const hostPorts = createEveAuthPorts({ callbackBaseUrl: "https://app.example" });

const fixtureUser = (principalId: string): SessionAuthContext => ({
  attributes: { fixture: "oauth-ports" },
  authenticator: "e2e-fixture",
  issuer: "e2e",
  principalId,
  principalType: "user",
  subject: principalId,
});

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

function callbackFromSignIn(
  signIn: InteractionRow,
  overrideParams?: Readonly<Record<string, string>>,
): AuthorizationCallbackInput {
  const url = new URL(signIn.request.signIn!.url!);
  const parsed = parseEveConnectionCallbackRoutePath(url.pathname)!;
  return {
    attemptId: parsed.attemptId,
    callback: {
      method: "GET",
      params:
        overrideParams ??
        Object.fromEntries(Array.from(url.searchParams.entries(), ([k, v]) => [k, v])),
    },
    connectionName: parsed.name,
  };
}

async function readEvents(session: CoreSessionHandle): Promise<SessionStreamEvent[]> {
  const events: SessionStreamEvent[] = [];
  for await (const event of session.stream({ follow: false })) events.push(event);
  return events;
}

describe("HITL OAuth and model sign-in over createCoreSession + createEveAuthPorts", () => {
  it("covers responder OAuth completion, cancel beating OAuth, and non-blocking queued follow-up", async () => {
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

    const [alice, carol] = [fixtureUser("alice"), fixtureUser("carol")];
    const makeSession = (id: string, marker: string, followUpReply: string) => {
      const executed: string[] = [];
      const session = createCoreSession({
        agent: {
          defaultTools: false,
          model: createScriptedModel([
            { toolCall: { id: "oauth-gate-1", input: { marker }, name: "oauth_authorized_gate" } },
            `Gate done: ${marker}`,
            followUpReply,
          ]).model,
          modelContextWindowTokens: 128_000,
          tools: {
            oauth_authorized_gate: defineTool({
              approval: {
                request: always(),
                response: async ({ auth, response }) => {
                  if (response.decision === "deny") return { status: "allowed" };
                  const cred = await auth.getToken(fakeResponderOAuth, {
                    authKey: "fixture-oauth",
                  });
                  return cred.providerSubject === response.principal.principalId
                    ? { status: "allowed" }
                    : { reason: "Fixture OAuth identity mismatch.", status: "rejected" };
                },
              },
              description: "Requires responder OAuth to approve.",
              execute: async ({ marker: m }) => {
                executed.push(m);
                return { executed: true, marker: m };
              },
              inputSchema: z.object({ marker: z.string() }),
            }),
          },
        },
        hostPorts,
        sessionId: id,
        storage: memory(),
      });
      return { executed, session };
    };

    const s1 = makeSession("oauth-responder-ok", "oauth-1", "Unused.");
    await s1.session.send("Call gate.", { auth: alice });
    const [a1] = await s1.session.pending();
    await s1.session.answer(
      a1!.interactionId,
      { optionId: "approve" },
      { auth: fixtureUser("r1") },
    );
    const signIn1 = (await s1.session.pending()).find((row) => row.request.kind === "sign-in")!;
    expect((await s1.session.completeAuthorization([callbackFromSignIn(signIn1)])).status).toBe(
      "idle",
    );
    expect(s1.executed).toEqual(["oauth-1"]);
    s1.session.close();

    oauthTokens.clear();
    const s2 = makeSession("oauth-responder-cancel", "oauth-cancel", "Healthy.");
    await s2.session.send("Call gate.", { auth: alice });
    const [a2] = await s2.session.pending();
    await s2.session.answer(
      a2!.interactionId,
      { optionId: "approve" },
      { auth: fixtureUser("r2") },
    );
    const cb2 = callbackFromSignIn(
      (await s2.session.pending()).find((r) => r.request.kind === "sign-in")!,
    );
    expect(
      (await s2.session.answer(a2!.interactionId, { optionId: "deny" }, { auth: alice })).status,
    ).toBe("idle");
    await s2.session.completeAuthorization([cb2]);
    expect((await s2.session.send("Confirm healthy.", { auth: alice })).settledTurn?.output).toBe(
      "Healthy.",
    );
    expect(s2.executed).toEqual([]);
    s2.session.close();

    oauthTokens.clear();
    const s3 = makeSession("oauth-responder-nonblocking", "oauth-nb", "Carol says hello.");
    await s3.session.send("Call gate.", { auth: alice });
    const [a3] = await s3.session.pending();
    await s3.session.answer(
      a3!.interactionId,
      { optionId: "approve" },
      { auth: fixtureUser("r3") },
    );
    const signIn3 = (await s3.session.pending()).find((row) => row.request.kind === "sign-in")!;
    const carolQueued = await s3.session.send("Carol says hello.", { auth: carol });
    expect(carolQueued.queuedOnly).toBe(true);
    expect(carolQueued.status).toBe("parked");

    const afterAuth = await s3.session.completeAuthorization([callbackFromSignIn(signIn3)]);
    expect(afterAuth.status).toBe("running");
    await vi.waitFor(async () => {
      expect((await s3.session.runtime.getRecord(s3.session.sessionId))?.ownerId).toBeUndefined();
    });
    expect(s3.executed).toEqual(["oauth-nb"]);
    const events3 = await readEvents(s3.session);
    expect(events3.filter((event) => event.type === "turn.settled")).toHaveLength(2);
    expect(
      events3.some(
        (event) =>
          event.type === "content.completed" &&
          String(event.data.value).includes("Carol says hello."),
      ),
    ).toBe(true);
    s3.session.close();
  });

  it("handles interactive tool authorization resume, cancel, and steer", async () => {
    const probeAuth = makeFixtureAuth("auth-probe", AUTH_PROBE_TOKEN);
    const alice = fixtureUser("alice");
    const makeProbe = (id: string, marker: string) => {
      const outputs: unknown[] = [];
      const session = createCoreSession({
        agent: {
          defaultTools: false,
          model: createScriptedModel([
            { toolCall: { id: "probe-1", input: { marker }, name: "auth_probe" } },
            ({ prompt }) => `Reply: ${JSON.stringify(prompt.at(-1))}`,
          ]).model,
          modelContextWindowTokens: 128_000,
          tools: {
            auth_probe: defineTool({
              description: "Interactive authorization lifecycle probe.",
              execute: async (input, ctx) => {
                const token = await ctx.getToken(probeAuth, {
                  authKey: "auth-probe",
                  displayName: "Fixture Auth",
                });
                const value = {
                  actor: ctx.session.auth.current?.principalId ?? "none",
                  marker: input.marker,
                  token: token.token,
                };
                outputs.push(value);
                return value;
              },
              inputSchema: z.object({ marker: z.string() }),
            }),
          },
        },
        hostPorts,
        sessionId: id,
        storage: memory(),
      });
      return { outputs, session };
    };

    const s1 = makeProbe("tool-oauth-resume", "p1");
    expect((await s1.session.send("Call probe.", { auth: alice })).status).toBe("parked");
    const [signIn1] = await s1.session.pending();
    expect((await s1.session.completeAuthorization([callbackFromSignIn(signIn1!)])).status).toBe(
      "idle",
    );
    expect(s1.outputs).toEqual([{ actor: "alice", marker: "p1", token: AUTH_PROBE_TOKEN }]);
    s1.session.close();

    const s2 = makeProbe("tool-oauth-cancel", "p2");
    await s2.session.send("Call probe.", { auth: alice });
    expect((await s2.session.cancel())?.cancelled).toBe(true);
    expect(
      (await readEvents(s2.session)).some(
        (event) => event.type === "turn.settled" && event.data.outcome === "cancelled",
      ),
    ).toBe(true);
    s2.session.close();

    const s3 = makeProbe("tool-oauth-steer", "p3");
    await s3.session.send("Call probe.", { auth: alice });
    const steered = await s3.session.send("Never mind the probe.", { auth: alice });
    expect(steered.status).toBe("idle");
    expect(String(steered.settledTurn?.output)).toContain("Never mind the probe.");
    expect(s3.outputs).toEqual([]);
    s3.session.close();
  });

  it("handles model sign-in resume, decline failure, and dynamic harness fallback", async () => {
    const ownCredentialModel = defineModel({
      auth: makeFixtureAuth("fixture-model", MODEL_TOKEN),
      authKey: "fixture-model",
      create: ({ token }) => createScriptedModel([`Answered with ${token}.`]).model,
      id: "fixture/own-credential",
    });
    const projectModel = createScriptedModel([PROJECT_MODEL_REPLY]).model;
    const alice = fixtureUser("alice");
    const resolveModel = async (ref: { readonly id: string }) =>
      ref.id === "fixture/own-credential" ? ownCredentialModel : projectModel;
    const openModelSession = (sessionId: string, harness?: ReturnType<typeof defineHarness>) =>
      createCoreSession({
        agent: {
          defaultTools: false,
          ...(harness !== undefined && { harness }),
          model: "fixture/own-credential",
          modelContextWindowTokens: 128_000,
          resolveModel,
        },
        hostPorts,
        sessionId,
        storage: memory(),
      });

    const s1 = openModelSession("model-signin-ok");
    expect((await s1.send("Say hello.", { auth: alice })).status).toBe("parked");
    const [signIn1] = await s1.pending();
    const done1 = await s1.completeAuthorization([callbackFromSignIn(signIn1!)]);
    expect(done1.status).toBe("idle");
    expect(done1.settledTurn?.output).toBe(`Answered with ${MODEL_TOKEN}.`);
    s1.close();

    const s2 = openModelSession("model-signin-decline");
    await s2.send("Say hello.", { auth: alice });
    const [signIn2] = await s2.pending();
    await s2.completeAuthorization([callbackFromSignIn(signIn2!, { error: "access_denied" })]);
    expect(
      (await readEvents(s2)).some(
        (event) => event.type === "turn.settled" && event.data.outcome === "failed",
      ),
    ).toBe(true);
    s2.close();

    const s3 = openModelSession(
      "model-signin-fallback",
      defineHarness({
        model(ctx) {
          const declined = interactions(ctx.view).some(
            (asked) =>
              asked.turnId === ctx.turn?.id &&
              asked.request.signIn?.name === MODEL_SIGN_IN &&
              asked.outcome === "declined",
          );
          return declined ? "fixture/project" : "fixture/own-credential";
        },
      }),
    );
    await s3.send("Say hello.", { auth: alice });
    const [signIn3] = await s3.pending();
    const fallback3 = await s3.completeAuthorization([
      callbackFromSignIn(signIn3!, { error: "access_denied" }),
    ]);
    expect(fallback3.status).toBe("idle");
    expect(fallback3.settledTurn?.output).toBe(PROJECT_MODEL_REPLY);
    s3.close();
  });
});
