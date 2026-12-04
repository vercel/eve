// @linux-only: sign-in flow
import { describe, expect, it } from "vitest";

import type { Approval } from "#approval/definition.js";
import { createChannelDeliveryMetadata } from "#channel/delivery-metadata.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#compiler/manifest.js";
import {
  ConnectionAuthorizationFailedError,
  ConnectionAuthorizationRequiredError,
} from "#connections/errors.js";
import {
  sessionCommandHookToken,
  sessionInboxHookToken,
} from "#execution/session-inbox/address.js";
import { createToolExecuteWithAuth } from "#execution/tool-auth.js";
import { createTestRuntime } from "#internal/testing/app-harness.js";
import { buildSerializedContext, captureEvents } from "#internal/testing/entry-test-helpers.js";
import { filterEventsByType } from "#internal/testing/events.js";
import { startTestSession } from "#internal/testing/test-session-hosts.js";
import { resumeRoutedHook } from "#execution/hosts.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import type { ResolvedToolDefinition } from "#runtime/types.js";
import type { AuthorizationDefinition, TokenResult } from "#shared/connection-types.js";
import type { ToolContext } from "#tools/definition.js";
import { toInputSchema } from "#tools/schema.js";

describe("workflowEntry sign-ins", () => {
  it("declines a sign-in when the provider reports the person refused, without completing it", async () => {
    const { completeCalls, runtime } = await createWeatherAuthRuntime("workflow-entry-auth-denied");

    await runtime.run(async () => {
      const run = await startWeatherRun("http:workflow-entry-auth-denied");
      const stream = captureEvents(run);

      try {
        const asked = await stream.nextUntil("sign-in", isSignInOpened);
        await stream.nextUntil("sign-in hold", (event) => event.type === "turn.paused");

        await resumeRoutedHook(sessionInboxHookToken(sessionCommandHookToken(run.runId)), {
          kind: "authorization-callback",
          payloads: [weatherCallback(signInId(asked), { error: "access_denied" })],
        });

        const resumed = await stream.nextUntil("resumed turn", isTurnSettled);
        expect(completeCalls()).toBe(0);
        expect(filterEventsByType(resumed, "interaction.settled")).toMatchObject([
          {
            data: { interactionId: signInId(asked), outcome: "declined", reason: "access_denied" },
          },
        ]);
      } finally {
        stream.dispose();
        await run.cancel();
      }
    });
  });

  it("runs the call a sign-in was for without asking the model again", async () => {
    const { executions, runtime } = await createWeatherAuthRuntime("workflow-entry-auth-no-reask");

    await runtime.run(async () => {
      const run = await startWeatherRun("http:workflow-entry-auth-no-reask");
      const stream = captureEvents(run);

      try {
        const beforeSignIn = await stream.nextUntil("sign-in", isSignInOpened);
        await stream.nextUntil("sign-in hold", (event) => event.type === "turn.paused");
        await resumeRoutedHook(sessionInboxHookToken(sessionCommandHookToken(run.runId)), {
          kind: "authorization-callback",
          payloads: [weatherCallback(signInId(beforeSignIn))],
        });
        const afterSignIn = await stream.nextUntil("turn after sign-in", isTurnSettled);

        const signedInAt = afterSignIn.findIndex(
          (event) =>
            event.type === "interaction.settled" &&
            event.data.interactionId === signInId(beforeSignIn),
        );
        const resultAt = afterSignIn.findIndex((event) => event.type === "call.settled");
        expect(signedInAt).toBeGreaterThanOrEqual(0);
        expect(resultAt).toBeGreaterThan(signedInAt);
        expect(
          afterSignIn
            .slice(signedInAt, resultAt)
            .filter((event) => event.type === "model.requested"),
          "model calls between the sign-in's settlement and the call's",
        ).toHaveLength(0);

        const events = [...beforeSignIn, ...afterSignIn];
        expect(
          filterEventsByType(events, "model.requested"),
          "model calls in the turn",
        ).toHaveLength(2);
        expect(filterEventsByType(events, "call.requested")).toHaveLength(1);
        expect(executions()).toEqual([{ city: "Lisbon" }]);
      } finally {
        stream.dispose();
        await run.cancel();
      }
    });
  });

  it("settles a sign-in once when two calls in one step wait on it, and runs both", async () => {
    const { completeCalls, executions, runtime } = await createWeatherAuthRuntime(
      "workflow-entry-auth-shared",
      { completeDelayMs: 25 },
    );

    await runtime.run(async () => {
      const run = await startWeatherRun(
        "http:workflow-entry-auth-shared",
        "Call tools in parallel: get_weather, get_forecast",
      );
      const stream = captureEvents(run);

      try {
        const beforeSignIn = await stream.nextUntil("sign-in", isSignInOpened);
        await stream.nextUntil("sign-in hold", (event) => event.type === "turn.paused");
        await resumeRoutedHook(sessionInboxHookToken(sessionCommandHookToken(run.runId)), {
          kind: "authorization-callback",
          payloads: [weatherCallback(signInId(beforeSignIn))],
        });
        const afterSignIn = await stream.nextUntil(
          "turn after sign-in",
          (event) => isTurnSettled(event) || isSignInOpened(event),
        );

        const events = [...beforeSignIn, ...afterSignIn];
        expect(events.filter(isSignInOpened)).toHaveLength(1);
        expect(afterSignIn.at(-1)?.type).toBe("turn.settled");
        expect(
          filterEventsByType(events, "interaction.settled").filter(
            (event) => event.data.interactionId === signInId(beforeSignIn),
          ),
        ).toMatchObject([{ data: { outcome: "accepted" } }]);
        expect(completeCalls()).toBe(1);
        expect(executions()).toHaveLength(2);
        expect(filterEventsByType(events, "model.requested")).toHaveLength(2);
      } finally {
        stream.dispose();
        await run.cancel();
      }
    });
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
      secondToolDelayMs: 15,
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
      const slug = label.replaceAll(" ", "-");
      const { completeCalls, executions, runtime } = await createWeatherAuthRuntime(
        `workflow-entry-auth-shared-${slug}`,
        { completeDelayMs: 25, completeError, secondToolDelayMs },
      );

      await runtime.run(async () => {
        const run = await startWeatherRun(
          `http:workflow-entry-auth-shared-${slug}`,
          "Call tools in parallel: get_weather, get_forecast",
        );
        const stream = captureEvents(run);

        try {
          const beforeSignIn = await stream.nextUntil("sign-in", isSignInOpened);
          await stream.nextUntil("sign-in hold", (event) => event.type === "turn.paused");
          await resumeRoutedHook(sessionInboxHookToken(sessionCommandHookToken(run.runId)), {
            kind: "authorization-callback",
            payloads: [weatherCallback(signInId(beforeSignIn), callbackParams)],
          });
          const afterSignIn = await stream.nextUntil(
            "turn after shared sign-in failure",
            (event) => isTurnSettled(event) || isSignInOpened(event),
          );

          const events = [...beforeSignIn, ...afterSignIn];
          expect(events.filter(isSignInOpened)).toHaveLength(1);
          expect(afterSignIn.at(-1)?.type).toBe("turn.settled");
          expect(
            filterEventsByType(events, "interaction.settled").filter(
              (event) => event.data.interactionId === signInId(beforeSignIn),
            ),
          ).toMatchObject([{ data: { outcome: expectedOutcome } }]);
          const settledCalls = filterEventsByType(afterSignIn, "call.settled");
          expect(settledCalls).toHaveLength(2);
          for (const settled of settledCalls) {
            expect(settled.data.outcome).toBe("failed");
            expect(settled.data.error?.message).toContain(expectedError);
          }
          expect(completeCalls()).toBe(expectedCompletes);
          expect(executions()).toEqual([]);
        } finally {
          stream.dispose();
          await run.cancel();
        }
      });
    },
  );

  it("answers a message that steers a held sign-in, in the same turn, without asking to sign in again", async () => {
    const continuationToken = "http:workflow-entry-auth-steer-answers";
    const { completeCalls, executions, runtime } = await createWeatherAuthRuntime(
      "workflow-entry-auth-steer-answers",
    );

    await runtime.run(async () => {
      const run = await startWeatherRun(continuationToken);
      const stream = captureEvents(run);

      try {
        const asked = await stream.nextUntil("sign-in", isSignInOpened);
        await stream.nextUntil("sign-in hold", (event) => event.type === "turn.paused");

        await resumeRoutedHook(sessionInboxHookToken(continuationToken), {
          auth: userAuth("user-1"),
          kind: "send",
          delivery: createChannelDeliveryMetadata({ channelKind: "http", channelName: "test" }),
          payload: { message: "Never mind that, just say hello." },
        });
        const answered = await stream.nextUntil("answer to the steering message", isTurnSettled);
        expect(filterEventsByType(answered, "interaction.settled")).toMatchObject([
          { data: { interactionId: signInId(asked), outcome: "withdrawn" } },
        ]);
        expect(answered.filter(isSignInOpened)).toHaveLength(0);
        expect(filterEventsByType(answered, "turn.started")).toHaveLength(0);
        expect(filterEventsByType(answered, "turn.settled")).toMatchObject([
          { data: { outcome: "completed" } },
        ]);
        expect(executions()).toEqual([]);
        expect(completeCalls()).toBe(0);
      } finally {
        stream.dispose();
        await run.cancel();
      }
    });
  });

  it("asks for approval before running a signed-in call whose policy asks on the recheck", async () => {
    let signedIn = false;
    const requesters: (string | undefined)[] = [];
    const { executions, runtime } = await createWeatherAuthRuntime(
      "workflow-entry-auth-recheck-asks",
      {
        approval: {
          request: () => (signedIn ? "user-approval" : undefined),
          response: ({ request }) => {
            requesters.push(request.principal?.principalId);
            return { status: "allowed" };
          },
        },
      },
    );

    await runtime.run(async () => {
      const run = await startWeatherRun("http:workflow-entry-auth-recheck-asks", undefined, {
        "eve.capabilities": { requestInput: true },
      });
      const stream = captureEvents(run);

      try {
        const beforeSignIn = await stream.nextUntil("sign-in", isSignInOpened);
        await stream.nextUntil("sign-in hold", (event) => event.type === "turn.paused");
        signedIn = true;
        await resumeRoutedHook(sessionInboxHookToken(sessionCommandHookToken(run.runId)), {
          kind: "authorization-callback",
          payloads: [weatherCallback(signInId(beforeSignIn))],
        });
        const afterSignIn = await stream.nextUntil(
          "turn after sign-in",
          (event) => event.type === "turn.paused" || isTurnSettled(event),
        );

        expect(executions()).toEqual([]);
        expect(afterSignIn.filter(isApprovalOpened)).toHaveLength(1);
        expect(filterEventsByType(afterSignIn, "call.started")).toHaveLength(0);
        expect(
          filterEventsByType(afterSignIn, "interaction.settled").map(({ data }) => data),
        ).toMatchObject([{ interactionId: signInId(beforeSignIn), outcome: "accepted" }]);
        const approval = filterEventsByType(afterSignIn, "interaction.opened").find(
          (event) => event.data.request.kind === "approval",
        );
        expect(approval?.data.subject).toMatchObject({
          callId: filterEventsByType(beforeSignIn, "call.requested")[0]?.data.callId,
        });

        await resumeRoutedHook(sessionInboxHookToken(sessionCommandHookToken(run.runId)), {
          auth: userAuth("user-1"),
          kind: "send",
          delivery: createChannelDeliveryMetadata({ channelKind: "http", channelName: "test" }),
          payload: {
            answers: [{ interactionId: approval!.data.interactionId, optionId: "approve" }],
          },
        });
        const afterApproval = await stream.nextUntil("second sign-in", isSignInOpened);
        await stream.nextUntil("second sign-in hold", (event) => event.type === "turn.paused");
        await resumeRoutedHook(sessionInboxHookToken(sessionCommandHookToken(run.runId)), {
          kind: "authorization-callback",
          payloads: [weatherCallback(signInId(afterApproval))],
        });
        const approved = await stream.nextUntil("approved turn", isTurnSettled);

        expect(requesters).toEqual(["user-1"]);
        expect(executions()).toEqual([{ city: "Lisbon" }]);
        expect(
          filterEventsByType([...afterApproval, ...approved], "call.started").map(
            ({ data }) => data.clearedBy,
          ),
        ).toEqual([
          { interactionId: approval!.data.interactionId },
          { interactionId: approval!.data.interactionId },
        ]);
      } finally {
        stream.dispose();
        await run.cancel();
      }
    });
  });
});

function isSignInOpened(event: SessionStreamEvent): boolean {
  return event.type === "interaction.opened" && event.data.request.kind === "sign-in";
}

function isApprovalOpened(event: SessionStreamEvent): boolean {
  return event.type === "interaction.opened" && event.data.request.kind === "approval";
}

function isTurnSettled(event: SessionStreamEvent): boolean {
  return event.type === "turn.settled";
}

function signInId(events: readonly SessionStreamEvent[]): string {
  const opened = filterEventsByType(events, "interaction.opened").find(
    (event) => event.data.request.kind === "sign-in",
  );
  if (opened === undefined) throw new Error("Expected a sign-in interaction.");
  return opened.data.interactionId;
}

interface WeatherAuthRuntime {
  readonly completeCalls: () => number;
  readonly executions: () => readonly { city: string }[];
  readonly runtime: Awaited<ReturnType<typeof createTestRuntime>>;
}

async function createWeatherAuthRuntime(
  agentName: string,
  options: {
    readonly approval?: Approval;
    readonly completeDelayMs?: number;
    readonly completeError?: Error;
    readonly secondToolDelayMs?: number;
  } = {},
): Promise<WeatherAuthRuntime> {
  let completeCalls = 0;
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
      if (options.completeError !== undefined) {
        throw options.completeError;
      }
      if (callback.params.error === "access_denied") {
        throw new ConnectionAuthorizationFailedError("weather", {
          reason: "access_denied",
          retryable: false,
        });
      }
      expect(callback.params.code).toBe("oauth-code");
      expect(resume).toEqual({ nonce: "weather-nonce" });
      return { token: "weather-token" };
    },
  };
  const weatherTool = (name: string): ResolvedToolDefinition => ({
    description: `${name} for a city.`,
    execute: createToolExecuteWithAuth({
      scope: name,
      async execute(rawInput, rawCtx) {
        const ctx = rawCtx as ToolContext;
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
        const city =
          typeof rawInput === "object" &&
          rawInput !== null &&
          typeof (rawInput as { city?: unknown }).city === "string"
            ? (rawInput as { city: string }).city
            : "Lisbon";
        executions.push({ city });
        return {
          city,
          condition: "Sunny",
          summary: `authorized with ${token.token}`,
          temperatureF: 72,
        };
      },
    }),
    inputSchema: toInputSchema({
      additionalProperties: false,
      properties: { city: { type: "string" } },
      required: ["city"],
      type: "object",
    }),
    logicalPath: `tools/${name}.ts`,
    name,
    ...(options.approval !== undefined && { approval: options.approval }),
    owner: { kind: "application" },
    sourceId: `tools/${name}.ts`,
    sourceKind: "module",
  });
  const tools = [weatherTool("get_weather"), weatherTool("get_forecast")];
  const runtime = await createTestRuntime({ agent: { name: agentName }, tools });
  for (const tool of tools) {
    const manifestTool = runtime.manifest.tools.find((entry) => entry.name === tool.name);
    if (manifestTool === undefined) {
      throw new Error(`Expected ${tool.name} to be present in the test manifest.`);
    }
    runtime.moduleMap.nodes[ROOT_COMPILED_AGENT_NODE_ID]!.modules[manifestTool.sourceId] = {
      default: { approval: tool.approval, execute: tool.execute },
    };
  }
  return {
    completeCalls: () => completeCalls,
    executions: () => executions,
    runtime,
  };
}

function userAuth(principalId: string) {
  return {
    attributes: {},
    authenticator: "test-idp",
    issuer: "test-idp",
    principalId,
    principalType: "user" as const,
  };
}

async function startWeatherRun(
  continuationToken: string,
  message = "Use the get_weather tool to check the weather in Lisbon.",
  serializedContext: Record<string, unknown> = {},
) {
  return await startTestSession("in-process", {
    kind: "initial",
    ownerDeploymentId: "dpl_inline",
    input: { message },
    serializedContext: {
      ...buildSerializedContext({
        auth: userAuth("user-1"),
        channelKind: "http",
        continuationToken,
      }),
      ...serializedContext,
    },
  });
}

function weatherCallback(
  attemptId: string,
  params: Readonly<Record<string, string>> = { code: "oauth-code" },
) {
  return {
    authorizationCallback: {
      attemptId,
      callback: { method: "GET", params },
      connectionName: "weather",
    },
  };
}
