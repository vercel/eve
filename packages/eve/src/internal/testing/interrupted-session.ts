import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { MockLanguageModelV4 } from "ai/test";
import { expect } from "vitest";
import { z } from "zod";
import type { PrincipalPolicy, SessionAuthContext } from "#channel/types.js";
import { createChannelDeliveryMetadata } from "#channel/delivery-metadata.js";
import { defineDynamic } from "#dynamic/definition.js";
import { resumeRoutedHook } from "#execution/hosts.js";
import {
  sessionCommandHookToken,
  sessionInboxHookToken,
} from "#execution/session-inbox/address.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { createTestRuntime } from "#internal/testing/app-harness.js";
import { buildSerializedContext } from "#internal/testing/entry-test-helpers.js";
import { captureTurnEvents } from "#internal/testing/events.js";
import type { StepAttempt, StepFaults } from "#execution/in-process/step-attempts.js";
import { startTestSession } from "#internal/testing/test-session-hosts.js";
import {
  deployServiceBody,
  deployServiceWorkflow,
} from "#internal/testing/workflow-tool-fixtures.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { defineAgent } from "#public/definitions/agent.js";
import { defineHook } from "#public/definitions/hook.js";
import { workflow } from "#public/tools/workflow.js";
import { always } from "#tools/approval/policies.js";
import { defineTool, type ToolContext } from "#tools/definition.js";
import { defineWorkflowTool } from "#tools/workflow-definition.js";

type StreamResult = Awaited<ReturnType<MockLanguageModelV4["doStream"]>>;

const ALICE = {
  attributes: {},
  authenticator: "test",
  issuer: "test",
  principalId: "alice",
  principalType: "user" as const,
};

export interface InterruptedSession {
  readonly next: (label: string) => Promise<SessionStreamEvent[]>;
  readonly until: (
    label: string,
    matches: (event: SessionStreamEvent) => boolean,
  ) => Promise<SessionStreamEvent[]>;
  readonly answer: (interactionId: string, optionId: string) => Promise<void>;
  readonly send: (
    message: string,
    options?: {
      readonly auth?: SessionAuthContext | null;
      readonly principalPolicy?: PrincipalPolicy;
    },
  ) => Promise<void>;
  readonly cancel: () => Promise<void>;
  readonly events: () => readonly SessionStreamEvent[];
  readonly interrupted: () => number;
  readonly failedWrites: () => number;
}

export interface InterruptedSessionOptions {
  readonly initialAuth?: SessionAuthContext;
  readonly tools: readonly {
    readonly name: string;
    readonly approval?: boolean;
    readonly execute?: (ctx: ToolContext) => unknown | Promise<unknown>;
    readonly program?: true;
    readonly workflow?: true;
  }[];
  readonly respond: (prompt: string, call: number) => StreamResult;
  readonly interruptAfter?: { readonly type: string; readonly nth?: number };
  readonly loseTurnStep?: (completion: number) => boolean;
  readonly failTurnStepWrites?: number;
  readonly failWriteOf?: string;
  readonly holdRetryUntilStopped?: true;
}

export async function withInterruptedSession(
  name: string,
  options: InterruptedSessionOptions,
  body: (session: InterruptedSession) => Promise<void>,
): Promise<{ prompts: string[]; ran: string[]; observed: number }> {
  const prompts: string[] = [];
  const ran: string[] = [];
  const model = markMockModel(
    new MockLanguageModelV4({
      doStream: async (call: LanguageModelV4CallOptions) => {
        const prompt = JSON.stringify(call.prompt);
        prompts.push(prompt);
        return options.respond(prompt, prompts.length);
      },
      modelId: name,
      provider: "eve-test",
    }),
  );
  let seen = 0;
  let armed = false;
  let interrupted = 0;
  let turnSteps = 0;
  const failed = { writes: 0 };
  const loses = (): boolean => {
    const lost = options.loseTurnStep?.(++turnSteps) === true || armed;
    if (lost) {
      armed = false;
      interrupted += 1;
    }
    return lost;
  };
  const runtime = await createTestRuntime({
    agent: {
      definition: defineAgent({
        model: defineDynamic(() => ({ model, modelContextWindowTokens: 200_000 })),
      }),
      name,
    },
    modules: [
      {
        loadNamespace: async () => ({
          default: defineHook({
            events: {
              [options.interruptAfter?.type ?? "session.started"]() {
                seen += 1;
                if (
                  options.interruptAfter !== undefined &&
                  seen === (options.interruptAfter.nth ?? 1)
                )
                  armed = true;
              },
            },
          }),
        }),
        logicalPath: "hooks/interrupt.ts",
      },
      ...options.tools.map((tool) => ({
        loadNamespace: async () => ({
          default: tool.program
            ? workflow({ mode: "execute", tools: true })
            : tool.workflow
              ? defineWorkflowTool({
                  approval: tool.approval === true ? { request: always() } : undefined,
                  description: `Run ${tool.name} for Alice.`,
                  execute: deployServiceWorkflow,
                  inputSchema: { properties: { service: { type: "string" } }, type: "object" },
                })
              : defineTool({
                  approval: tool.approval === true ? { request: always() } : undefined,
                  description: `Run ${tool.name} for Alice.`,
                  execute: async (_input, ctx) => {
                    ran.push(tool.name);
                    if (tool.execute !== undefined) return await tool.execute(ctx);
                    return { done: tool.name };
                  },
                  inputSchema: z.object({}).passthrough(),
                }),
        }),
        logicalPath: `tools/${tool.name}.ts`,
      })),
    ],
  });
  const continuationToken = `http:${name}`;
  const events: SessionStreamEvent[] = [];
  await runtime.run(async () => {
    const run = await startTestSession(
      "in-process",
      {
        input: { message: "Help Alice with her account." },
        kind: "initial",
        ownerDeploymentId: "dpl_inline",
        serializedContext: {
          ...buildSerializedContext({
            auth: { ...(options.initialAuth ?? ALICE) },
            channelKind: "http",
            continuationToken,
          }),
          "eve.capabilities": { requestInput: true },
        },
      },
      { stepFaults: inProcessFaults(options, loses, failed), workflows: [deployServiceBody()] },
    );
    const commandInbox = sessionInboxHookToken(sessionCommandHookToken(run.runId));
    const stream = captureTurnEvents(run);
    try {
      const read = async (label: string, pending: Promise<SessionStreamEvent[]>) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const batch = await Promise.race([
          pending,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(
              () =>
                reject(
                  new Error(
                    `Timed out waiting for ${label} after: ${events.map((event) => event.type).join(", ")}`,
                  ),
                ),
              60_000,
            );
          }),
        ]).finally(() => clearTimeout(timer));
        events.push(...batch);
        return batch;
      };
      await body({
        async answer(interactionId, optionId) {
          await resumeRoutedHook(commandInbox, {
            auth: ALICE,
            delivery: createChannelDeliveryMetadata({ channelKind: "http", channelName: "test" }),
            kind: "send",
            payload: { answers: [{ interactionId, optionId }] },
          });
        },
        async cancel() {
          await resumeRoutedHook(sessionInboxHookToken(continuationToken), {
            auth: ALICE,
            deliveryId: "alice-stop",
            kind: "cancel",
          });
        },
        events: () => events,
        failedWrites: () => failed.writes,
        interrupted: () => interrupted,
        next: (label) => read(label, stream.nextTurn()),
        until: (label, matches) => read(label, stream.nextUntil(matches)),
        async send(message, sendOptions) {
          const auth = sendOptions && "auth" in sendOptions ? sendOptions.auth : ALICE;
          await resumeRoutedHook(sessionInboxHookToken(continuationToken), {
            ...(auth !== undefined && { auth }),
            delivery: createChannelDeliveryMetadata({ channelKind: "http", channelName: "test" }),
            kind: "send",
            payload: { message },
            ...(sendOptions?.principalPolicy !== undefined && {
              principalPolicy: sendOptions.principalPolicy,
            }),
          });
        },
      });
    } finally {
      stream.dispose();
      await run.cancel().catch(() => {});
    }
  });
  const lines = [...new Set(events.map(({ meta }) => meta.position.line))];
  expect(lines).toEqual(Array.from({ length: lines.length }, (_, index) => index + lines[0]!));
  const ids = {
    "call.requested": "callId",
    "model.requested": "runId",
    "turn.settled": "turnId",
    "turn.started": "turnId",
  } as const;
  for (const [type, field] of Object.entries(ids)) {
    const written = events
      .filter((event) => event.type === type)
      .map((event) => (event.data as Record<string, unknown>)[field]);
    expect(new Set(written).size, type).toBe(written.length);
  }
  return { prompts, ran, observed: seen };
}

function inProcessFaults(
  options: InterruptedSessionOptions,
  loses: () => boolean,
  failed: { writes: number },
): StepFaults {
  let failingWrites = options.failTurnStepWrites ?? 0;
  let failWriteOf = options.failWriteOf;
  const written = new WeakSet<StepAttempt>();
  return {
    loseCompletion: loses,
    failWrite(step, chunk) {
      const first = !written.has(step);
      written.add(step);
      const fails =
        (first && failingWrites > 0) ||
        (failWriteOf !== undefined && new TextDecoder().decode(chunk).includes(failWriteOf));
      if (!fails) return false;
      if (first && failingWrites > 0) failingWrites -= 1;
      else failWriteOf = undefined;
      failed.writes += 1;
      return true;
    },
    async retrying({ signal }) {
      if (options.holdRetryUntilStopped !== true || signal === undefined || signal.aborted) return;
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    },
  };
}
