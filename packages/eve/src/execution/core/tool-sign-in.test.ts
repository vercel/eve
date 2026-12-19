import { describe, expect, it } from "vitest";
import { z } from "#compiled/zod/index.js";

import type { Approval } from "#approval/definition.js";
import {
  ConnectionAuthorizationFailedError,
  ConnectionAuthorizationRequiredError,
} from "#connections/errors.js";
import { ScheduleIdKey } from "#context/keys.js";
import type { AuthorizationDefinition, TokenResult } from "#shared/connection-types.js";
import {
  ALICE,
  coreTestSession,
  ofType,
  signInCallback,
  withAuthPorts,
} from "#testing/core-session.js";
import type { ScriptedModelStep } from "#testing/scripted-model.js";
import { defineTool } from "#tools/definition.js";

function createWeatherFixture(
  options: {
    readonly approval?: Approval;
    readonly completeDelayMs?: number;
    readonly completeError?: Error;
    readonly secondToolDelayMs?: number;
  } = {},
) {
  let completeCalls = 0;
  const seenCallbacks: Array<{ readonly code?: string; readonly resume?: { nonce: string } }> = [];
  const executions: { city: string }[] = [];
  const weatherAuth: AuthorizationDefinition<{ nonce: string }> = {
    principalType: "user",
    async getToken(): Promise<TokenResult> {
      throw new ConnectionAuthorizationRequiredError("weather");
    },
    async startAuthorization({ callbackUrl }) {
      return {
        challenge: {
          displayName: "Weather",
          instructions: "Sign in to continue.",
          url: `https://idp.example/authorize?callback=${encodeURIComponent(callbackUrl)}`,
        },
        resume: { nonce: "weather-nonce" },
      };
    },
    async completeAuthorization({ callback, resume }): Promise<TokenResult> {
      completeCalls += 1;
      if (options.completeDelayMs !== undefined && options.completeDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, options.completeDelayMs));
      }
      if (options.completeError !== undefined) throw options.completeError;
      if (callback.params.error === "access_denied") {
        throw new ConnectionAuthorizationFailedError("weather", {
          reason: "access_denied",
          retryable: false,
        });
      }
      seenCallbacks.push({ code: callback.params.code, resume });
      return { token: "weather-token" };
    },
  };

  const weatherTool = (name: string) =>
    defineTool({
      ...(options.approval !== undefined && { approval: options.approval }),
      description: `${name} for a city.`,
      execute: async (input, ctx) => {
        if (
          name === "get_forecast" &&
          options.secondToolDelayMs !== undefined &&
          options.secondToolDelayMs > 0
        ) {
          await new Promise((resolve) => setTimeout(resolve, options.secondToolDelayMs));
        }
        const token = await ctx.getToken(weatherAuth, {
          authKey: "weather",
          displayName: "Weather",
        });
        executions.push({ city: input.city });
        return {
          city: input.city,
          condition: "Sunny",
          summary: `authorized with ${token.token}`,
          temperatureF: 72,
        };
      },
      inputSchema: z.object({ city: z.string() }),
    });

  return {
    completeCalls: () => completeCalls,
    executions: () => executions,
    seenCallbacks,
    tools: {
      get_forecast: weatherTool("get_forecast"),
      get_weather: weatherTool("get_weather"),
    },
  };
}

function createIssuesFixture(
  options: {
    readonly failCompletion?: boolean;
  } = {},
) {
  let starts = 0;
  let completes = 0;
  const issuesAuth: AuthorizationDefinition<{ nonce: string }> = {
    principalType: "user",
    vercelConnect: { connector: "oauth/issues" },
    async getToken() {
      throw new ConnectionAuthorizationRequiredError("issues");
    },
    async startAuthorization({ callbackUrl }) {
      starts += 1;
      return {
        challenge: {
          displayName: "Issues",
          url: `https://idp.example/authorize?cb=${callbackUrl}`,
        },
        resume: { nonce: "issues-nonce" },
      };
    },
    async completeAuthorization() {
      completes += 1;
      if (options.failCompletion === true) {
        throw new ConnectionAuthorizationFailedError("issues", {
          message: "Authorization did not complete.",
          reason: "authorization_incomplete",
          retryable: false,
        });
      }
      throw new Error("The sign-in never completes in this test.");
    },
  };
  const issuesTool = (name: string) =>
    defineTool({
      description: `Run ${name}.`,
      execute: async (_input, ctx) => ({ token: (await ctx.getToken(issuesAuth)).token }),
      inputSchema: z.object({}),
    });
  return {
    completes: () => completes,
    starts: () => starts,
    tools: {
      create_issue: issuesTool("create_issue"),
      list_issues: issuesTool("list_issues"),
    },
  };
}

describe("core tool sign-in lifecycle over coreTestSession", () => {
  it("declines a sign-in when the provider reports the person refused, without completing it", async () => {
    const fixture = createWeatherFixture();
    const session = coreTestSession({
      agent: { defaultTools: false, tools: fixture.tools },
      hostPorts: withAuthPorts(),
      sessionId: "tool-sign-in-declined",
      steps: [
        { toolCall: { id: "w-1", input: { city: "Lisbon" }, name: "get_weather" } },
        "Sign-in was declined.",
      ],
    });

    expect((await session.send("Check weather in Lisbon.", { auth: ALICE })).status).toBe("parked");
    const [signIn] = await session.pending();
    expect(signIn?.request.kind).toBe("sign-in");

    const done = await session.completeAuthorization([
      signInCallback(signIn!, { error: "access_denied" }),
    ]);
    expect(done.status).toBe("idle");
    expect(fixture.completeCalls()).toBe(0);
    expect(ofType(await session.readEvents(), "interaction.settled")).toMatchObject([
      {
        data: {
          interactionId: signIn!.interactionId,
          outcome: "declined",
          reason: "access_denied",
        },
      },
    ]);
  });

  it("runs the call a sign-in was for without asking the model again", async () => {
    const fixture = createWeatherFixture();
    const session = coreTestSession({
      agent: { defaultTools: false, tools: fixture.tools },
      hostPorts: withAuthPorts(),
      sessionId: "tool-sign-in-no-reask",
      steps: [
        { toolCall: { id: "w-1", input: { city: "Lisbon" }, name: "get_weather" } },
        "Lisbon is 72F and Sunny.",
      ],
    });

    expect((await session.send("Check weather in Lisbon.", { auth: ALICE })).status).toBe("parked");
    const [signIn] = await session.pending();
    const beforeCount = (await session.readEvents()).length;

    const done = await session.completeAuthorization([
      signInCallback(signIn!, { code: "oauth-code" }),
    ]);
    expect(done.status).toBe("idle");

    const events = await session.readEvents();
    const afterSignIn = events.slice(beforeCount);
    const signedInAt = afterSignIn.findIndex(
      (event) =>
        event.type === "interaction.settled" && event.data.interactionId === signIn!.interactionId,
    );
    const resultAt = afterSignIn.findIndex((event) => event.type === "call.settled");
    expect(signedInAt).toBeGreaterThanOrEqual(0);
    expect(resultAt).toBeGreaterThan(signedInAt);
    expect(
      afterSignIn.slice(signedInAt, resultAt).filter((event) => event.type === "model.requested"),
    ).toHaveLength(0);
    expect(ofType(events, "model.requested")).toHaveLength(2);
    expect(ofType(events, "call.requested")).toHaveLength(1);
    expect(fixture.executions()).toEqual([{ city: "Lisbon" }]);
    expect(fixture.seenCallbacks).toEqual([
      { code: "oauth-code", resume: { nonce: "weather-nonce" } },
    ]);
  });

  it("settles a sign-in once when two parallel calls in one step wait on it, and runs both", async () => {
    const fixture = createWeatherFixture({ completeDelayMs: 15 });
    const session = coreTestSession({
      agent: { defaultTools: false, tools: fixture.tools },
      hostPorts: withAuthPorts(),
      sessionId: "tool-sign-in-shared",
      steps: [
        {
          toolCalls: [
            { id: "w-1", input: { city: "Lisbon" }, name: "get_weather" },
            { id: "f-1", input: { city: "Lisbon" }, name: "get_forecast" },
          ],
        },
        "Both weather and forecast ready.",
      ],
    });

    expect((await session.send("Check weather and forecast.", { auth: ALICE })).status).toBe(
      "parked",
    );
    const [signIn] = await session.pending();

    const done = await session.completeAuthorization([
      signInCallback(signIn!, { code: "oauth-code" }),
    ]);
    expect(done.status).toBe("idle");

    const events = await session.readEvents();
    expect(
      ofType(events, "interaction.opened").filter((e) => e.data.request.kind === "sign-in"),
    ).toHaveLength(1);
    expect(
      ofType(events, "interaction.settled").filter(
        (e) => e.data.interactionId === signIn!.interactionId,
      ),
    ).toMatchObject([{ data: { outcome: "accepted" } }]);
    expect(fixture.completeCalls()).toBe(1);
    expect(fixture.executions()).toHaveLength(2);
    expect(ofType(events, "model.requested")).toHaveLength(2);
  });

  it.each<{
    readonly callbackParams: Readonly<Record<string, string>>;
    readonly completeError: Error | undefined;
    readonly expectedCompletes: number;
    readonly expectedError: string;
    readonly expectedOutcome: "declined" | "failed";
    readonly label: string;
    readonly secondToolDelayMs: number;
  }>([
    {
      callbackParams: { error: "access_denied" },
      completeError: undefined,
      expectedCompletes: 0,
      expectedError: 'Sign-in to "weather" was declined.',
      expectedOutcome: "declined",
      label: "declined",
      secondToolDelayMs: 10,
    },
    {
      callbackParams: { code: "oauth-code" },
      completeError: new Error("token exchange failed"),
      expectedCompletes: 1,
      expectedError: "token exchange failed",
      expectedOutcome: "failed",
      label: "failed code exchange",
      secondToolDelayMs: 0,
    },
  ])(
    "settles both parallel calls with the same error on $label without opening a second sign-in",
    async ({
      callbackParams,
      completeError,
      expectedCompletes,
      expectedError,
      expectedOutcome,
      label,
      secondToolDelayMs,
    }) => {
      const fixture = createWeatherFixture({
        completeDelayMs: 10,
        completeError,
        secondToolDelayMs,
      });
      const session = coreTestSession({
        agent: { defaultTools: false, tools: fixture.tools },
        hostPorts: withAuthPorts(),
        sessionId: `tool-sign-in-shared-${label.replaceAll(" ", "-")}`,
        steps: [
          {
            toolCalls: [
              { id: "w-1", input: { city: "Lisbon" }, name: "get_weather" },
              { id: "f-1", input: { city: "Lisbon" }, name: "get_forecast" },
            ],
          },
          "Could not authorize weather.",
        ],
      });

      expect((await session.send("Check both.", { auth: ALICE })).status).toBe("parked");
      const [signIn] = await session.pending();
      const done = await session.completeAuthorization([signInCallback(signIn!, callbackParams)]);
      expect(done.status).toBe("idle");

      const events = await session.readEvents();
      expect(
        ofType(events, "interaction.opened").filter((e) => e.data.request.kind === "sign-in"),
      ).toHaveLength(1);
      expect(
        ofType(events, "interaction.settled").filter(
          (e) => e.data.interactionId === signIn!.interactionId,
        ),
      ).toMatchObject([{ data: { outcome: expectedOutcome } }]);
      const settledCalls = ofType(events, "call.settled");
      expect(settledCalls).toHaveLength(2);
      for (const settled of settledCalls) {
        expect(settled.data.outcome).toBe("failed");
        expect(settled.data.error?.message).toContain(expectedError);
      }
      expect(fixture.completeCalls()).toBe(expectedCompletes);
      expect(fixture.executions()).toEqual([]);
    },
  );

  it("answers a message that steers a held sign-in in the same turn without asking again", async () => {
    const fixture = createWeatherFixture();
    const session = coreTestSession({
      agent: { defaultTools: false, tools: fixture.tools },
      hostPorts: withAuthPorts(),
      sessionId: "tool-sign-in-steer",
      steps: [
        { toolCall: { id: "w-1", input: { city: "Lisbon" }, name: "get_weather" } },
        "Hello!",
      ],
    });

    expect((await session.send("Check weather.", { auth: ALICE })).status).toBe("parked");
    const [signIn] = await session.pending();
    const beforeCount = (await session.readEvents()).length;

    const steered = await session.send("Never mind that, just say hello.", { auth: ALICE });
    expect(steered.status).toBe("idle");
    expect(steered.settledTurn?.output).toBe("Hello!");

    const after = (await session.readEvents()).slice(beforeCount);
    expect(ofType(after, "interaction.settled")).toMatchObject([
      { data: { interactionId: signIn!.interactionId, outcome: "withdrawn" } },
    ]);
    expect(ofType(after, "interaction.opened")).toEqual([]);
    expect(ofType(after, "turn.started")).toEqual([]);
    expect(ofType(after, "turn.settled")).toMatchObject([{ data: { outcome: "completed" } }]);
    expect(fixture.executions()).toEqual([]);
    expect(fixture.completeCalls()).toBe(0);
  });

  it("asks for approval before running a signed-in call whose policy asks on the recheck", async () => {
    let signedIn = false;
    const requesters: (string | undefined)[] = [];
    const approval: Approval = {
      request: () => (signedIn ? "user-approval" : undefined),
      response: ({ request }) => {
        requesters.push(request.principal?.principalId);
        return { status: "allowed" };
      },
    };
    const fixture = createWeatherFixture({ approval });
    const session = coreTestSession({
      agent: { defaultTools: false, tools: fixture.tools },
      hostPorts: withAuthPorts(),
      sessionId: "tool-sign-in-recheck-asks",
      steps: [
        { toolCall: { id: "w-1", input: { city: "Lisbon" }, name: "get_weather" } },
        "Lisbon weather ready.",
      ],
    });

    expect((await session.send("Check weather.", { auth: ALICE })).status).toBe("parked");
    const [firstSignIn] = await session.pending();
    const beforeSignIn = (await session.readEvents()).length;
    signedIn = true;

    expect(
      (await session.completeAuthorization([signInCallback(firstSignIn!, { code: "oauth-code" })]))
        .status,
    ).toBe("parked");
    const afterFirstSignIn = (await session.readEvents()).slice(beforeSignIn);
    expect(fixture.executions()).toEqual([]);
    expect(ofType(afterFirstSignIn, "call.started")).toHaveLength(0);
    expect(ofType(afterFirstSignIn, "interaction.settled")).toMatchObject([
      { data: { interactionId: firstSignIn!.interactionId, outcome: "accepted" } },
    ]);
    const [approvalRow] = await session.pending();
    expect(approvalRow?.request.kind).toBe("approval");
    expect(approvalRow?.subject).toMatchObject({ callId: "w-1" });

    const beforeApproval = (await session.readEvents()).length;
    expect(
      (await session.answer(approvalRow!.interactionId, { optionId: "approve" }, { auth: ALICE }))
        .status,
    ).toBe("parked");
    const [secondSignIn] = await session.pending();
    expect(secondSignIn?.request.kind).toBe("sign-in");

    const done = await session.completeAuthorization([
      signInCallback(secondSignIn!, { code: "oauth-code" }),
    ]);
    expect(done.status).toBe("idle");
    expect(requesters).toEqual(["alice"]);
    expect(fixture.executions()).toEqual([{ city: "Lisbon" }]);
    const afterApproval = (await session.readEvents()).slice(beforeApproval);
    expect(ofType(afterApproval, "call.started").map((e) => e.data.clearedBy)).toEqual([
      { interactionId: approvalRow!.interactionId },
      { interactionId: approvalRow!.interactionId },
    ]);
  });

  it("does not prompt again in the same turn after a retryable: false sign-in failure, and prompts on the next turn", async () => {
    const fixture = createIssuesFixture({ failCompletion: true });
    const steps: ScriptedModelStep[] = [
      { toolCall: { id: "c-1", input: {}, name: "list_issues" } },
      { toolCall: { id: "c-2", input: {}, name: "create_issue" } },
      "All done.",
      { toolCall: { id: "c-3", input: {}, name: "create_issue" } },
    ];
    const session = coreTestSession({
      agent: { defaultTools: false, tools: fixture.tools },
      hostPorts: withAuthPorts(),
      sessionId: "tool-sign-in-retryable-false",
      steps,
    });

    expect((await session.send("List then create.", { auth: ALICE })).status).toBe("parked");
    const [signIn] = await session.pending();
    const beforeCallback = (await session.readEvents()).length;

    const done = await session.completeAuthorization([
      signInCallback(signIn!, { code: "oauth-code" }),
    ]);
    expect(done.status).toBe("idle");

    const after = (await session.readEvents()).slice(beforeCallback);
    expect(fixture.completes()).toBe(1);
    expect(fixture.starts()).toBe(1);
    expect(
      ofType(after, "interaction.opened").filter((e) => e.data.request.kind === "sign-in"),
    ).toEqual([]);
    expect(ofType(after, "interaction.settled")).toContainEqual(
      expect.objectContaining({
        data: expect.objectContaining({
          interactionId: signIn!.interactionId,
          outcome: "failed",
          response: { retryable: false },
        }),
      }),
    );
    const refused = ofType(after, "call.settled").find((e) => e.data.callId === "c-2");
    expect(refused?.data.outcome).toBe("failed");
    expect(JSON.stringify(refused?.data)).toContain("already failed in this turn");

    expect((await session.send("Create one more.", { auth: ALICE })).status).toBe("parked");
    expect(fixture.starts()).toBe(2);
    expect((await session.pending())[0]?.request.kind).toBe("sign-in");
  });

  it("does not ask again in the same turn for a sign-in a new message withdrew, and asks on the next turn", async () => {
    const fixture = createIssuesFixture();
    const steps: ScriptedModelStep[] = [
      { toolCall: { id: "c-1", input: {}, name: "create_issue" } },
      { toolCall: { id: "c-2", input: {}, name: "create_issue" } },
      "That needs Issues access.",
      { toolCall: { id: "c-3", input: {}, name: "create_issue" } },
    ];
    const session = coreTestSession({
      agent: { defaultTools: false, tools: fixture.tools },
      hostPorts: withAuthPorts(),
      sessionId: "tool-sign-in-withdrawn-no-reask",
      steps,
    });

    expect((await session.send("Create an issue.", { auth: ALICE })).status).toBe("parked");
    const [signIn] = await session.pending();
    const beforeSteer = (await session.readEvents()).length;

    const done = await session.send("Also add a label.", { auth: ALICE });
    expect(done.status).toBe("idle");

    const after = (await session.readEvents()).slice(beforeSteer);
    expect(fixture.starts()).toBe(1);
    expect(
      ofType(after, "interaction.opened").filter((e) => e.data.request.kind === "sign-in"),
    ).toEqual([]);
    expect(ofType(after, "interaction.settled")).toContainEqual(
      expect.objectContaining({
        data: expect.objectContaining({
          interactionId: signIn!.interactionId,
          outcome: "withdrawn",
        }),
      }),
    );
    const refused = ofType(after, "call.settled").find((e) => e.data.callId === "c-2");
    expect(refused?.data.outcome).toBe("failed");
    expect(JSON.stringify(refused?.data)).toContain("ended without being completed in this turn");

    expect((await session.send("Try again, I'll sign in.", { auth: ALICE })).status).toBe("parked");
    expect(fixture.starts()).toBe(2);
    expect((await session.pending())[0]?.request.kind).toBe("sign-in");
  });

  it("never asks across scheduled firings and asks once when a person sends an interactive turn", async () => {
    const fixture = createIssuesFixture();
    let scheduled = true;
    const session = coreTestSession({
      agent: { defaultTools: false, tools: fixture.tools },
      hostPorts: withAuthPorts(undefined, {
        host: {
          stepLifecycle: {
            openStep: async ({ ctx, input, session: stepSession }) => {
              if (scheduled) ctx.set(ScheduleIdKey, "daily-issues");
              else ctx.delete(ScheduleIdKey);
              return {
                commit: async (next) => next,
                dispose: async () => {},
                rollback: async () => {},
                session: stepSession,
                stepInput: input,
              };
            },
          },
        },
      }),
      sessionId: "tool-sign-in-scheduled-conversation",
      steps: (options) =>
        options.prompt.at(-1)?.role === "tool"
          ? "That needs Issues access."
          : {
              toolCall: {
                id: `call-${options.prompt.length}`,
                input: {},
                name: "create_issue",
              },
            },
    });

    for (let firing = 1; firing <= 10; firing += 1) {
      const res = await session.send(`Firing ${firing}: create today's issue.`, { auth: ALICE });
      expect(res.status).toBe("idle");
    }
    const scheduledEvents = await session.readEvents();
    expect(ofType(scheduledEvents, "turn.settled")).toHaveLength(10);
    expect(
      ofType(scheduledEvents, "interaction.opened").filter(
        (e) => e.data.request.kind === "sign-in",
      ),
    ).toEqual([]);
    expect(fixture.starts()).toBe(0);
    expect(JSON.stringify(ofType(scheduledEvents, "call.settled").at(-1)?.data)).toContain(
      "isn't asked for in a scheduled run",
    );

    scheduled = false;
    expect((await session.send("Create it, I'll sign in.", { auth: ALICE })).status).toBe("parked");
    expect(fixture.starts()).toBe(1);
    expect((await session.pending())[0]?.request.kind).toBe("sign-in");
  });

  it("never asks in an unattended scheduled session", async () => {
    const fixture = createIssuesFixture();
    const session = coreTestSession({
      agent: { defaultTools: false, tools: fixture.tools },
      capabilities: { requestInput: false },
      hostPorts: withAuthPorts(undefined, {
        host: {
          stepLifecycle: {
            seedContext: (ctx) => ctx.set(ScheduleIdKey, "daily-issues"),
          },
        },
      }),
      sessionId: "tool-sign-in-scheduled-unattended",
      steps: (options) =>
        options.prompt.at(-1)?.role === "tool"
          ? "That needs Issues access."
          : { toolCall: { id: "call-unattended", input: {}, name: "create_issue" } },
    });

    const res = await session.send("Create today's issue.", { auth: ALICE });
    expect(res.status).toBe("idle");
    const events = await session.readEvents();
    expect(
      ofType(events, "interaction.opened").filter((e) => e.data.request.kind === "sign-in"),
    ).toEqual([]);
    expect(fixture.starts()).toBe(0);
    expect(JSON.stringify(ofType(events, "call.settled").at(-1)?.data)).toContain(
      "isn't asked for in a scheduled run",
    );
  });
});
