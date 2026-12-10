// @linux-only: step retry semantics on the Workflow world
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import type { AnyEventRequest, World } from "@workflow/world";
import { createStreamer } from "@workflow/world-vercel";
import { MockLanguageModelV4 } from "ai/test";
import { expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { createChannelDeliveryMetadata } from "#channel/delivery-metadata.js";
import { forgetSessionLive } from "#definitions/cached-slot.js";
import { defineDynamic } from "#dynamic/definition.js";
import {
  sessionCommandHookToken,
  sessionInboxHookToken,
} from "#execution/session-inbox/address.js";
import { workflowEntry } from "#hosts/workflow/session/entry.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { textStreamResult, toolCallStreamResult } from "#testing/approval-resume.js";
import { buildSerializedContext } from "#testing/entry-test-helpers.js";
import { captureTurnEvents } from "#testing/events.js";
import { startSessionOwner } from "#testing/workflow-test-helpers.js";
import { getWorld, resumeHook } from "#hosts/workflow/runtime/runtime.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { defineAgent } from "#public/definitions/agent.js";
import { always } from "#tools/approval/policies.js";
import { defineTool } from "#tools/definition.js";

vi.setConfig({ testTimeout: 90_000 });

const STORE_LATENCY_MS = 20;

const ALICE = {
  attributes: {},
  authenticator: "test",
  issuer: "test",
  principalId: "alice",
  principalType: "user" as const,
};

const ofType = <T extends SessionStreamEvent["type"]>(
  events: readonly SessionStreamEvent[],
  type: T,
) =>
  events.filter((event): event is Extract<SessionStreamEvent, { type: T }> => event.type === type);

type StreamWrites = Required<Pick<World["streams"], "write" | "writeMulti">>;

interface Deployed {
  readonly events: SessionStreamEvent[];
  readonly interrupted: number;
  readonly order: string[];
  readonly prompts: string[];
}

const latency = () => new Promise((resolve) => setTimeout(resolve, STORE_LATENCY_MS));

const holdsCallStarted = (chunk: string | Uint8Array) => {
  const frame = typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
  const line = /\["Uint8Array",\d+\],"([A-Za-z0-9+/=]+)"/.exec(frame)?.[1];
  return line !== undefined && Buffer.from(line, "base64").toString().includes('"call.started"');
};

async function approveDeploy(input: {
  readonly name: string;
  readonly crashAfterDeploy: boolean;
  readonly store: (stored: StreamWrites, order: string[]) => StreamWrites;
}): Promise<Deployed> {
  const prompts: string[] = [];
  const order: string[] = [];
  const model = markMockModel(
    new MockLanguageModelV4({
      doStream: async (call: LanguageModelV4CallOptions) => {
        prompts.push(JSON.stringify(call.prompt));
        return prompts.length === 1
          ? toolCallStreamResult({ input: "{}", toolCallId: "deploy", toolName: "deploy" })
          : textStreamResult("Checked the deploy.");
      },
      modelId: input.name,
      provider: "eve-test",
    }),
  );
  let dead = false;
  let interrupted = 0;
  const runtime = await createTestRuntime({
    agent: {
      definition: defineAgent({
        model: defineDynamic(() => ({ model, modelContextWindowTokens: 200_000 })),
      }),
      name: input.name,
    },
    tools: {
      deploy: defineTool({
        approval: { request: always() },
        description: "Deploy billing for Alice.",
        execute: () => {
          order.push("deploy");
          if (input.crashAfterDeploy && interrupted === 0) dead = true;
          return { done: "deploy" };
        },
        inputSchema: z.object({}).passthrough(),
      }),
    },
  });
  const continuationToken = `http:${input.name}`;
  const events: SessionStreamEvent[] = [];
  await runtime.run(async () => {
    const world = await getWorld();
    const createBatch = world.events.createBatch;
    world.events.createBatch = undefined;
    const streams = world.streams;
    const { write: streamWrite, writeMulti: streamWriteMulti } = streams;
    if (streamWriteMulti === undefined) throw new Error("The test world has no writeMulti.");
    const replaced = input.store(
      {
        write: async (...args) => {
          if (!dead) await streamWrite.apply(streams, args);
        },
        writeMulti: async (...args) => {
          if (!dead) await streamWriteMulti.apply(streams, args);
        },
      },
      order,
    );
    streams.write = replaced.write;
    streams.writeMulti = replaced.writeMulti;
    const create = world.events.create.bind(world.events);
    let sessionId: string | undefined;
    const spy = vi.spyOn(world.events, "create").mockImplementation(async (...args) => {
      const [runId, event] = args as [string, AnyEventRequest];
      if (runId === sessionId && event.eventType === "step_retrying") order.push("step retried");
      if (dead && runId === sessionId && event.eventType === "step_completed") {
        dead = false;
        interrupted += 1;
        forgetSessionLive(runId);
        throw new Error("Process exited after the tool ran, before its step completed");
      }
      return await create(...args);
    });
    const run = await startSessionOwner(workflowEntry, [
      {
        input: { message: "Help Alice with her account." },
        kind: "initial",
        ownerDeploymentId: "dpl_inline",
        serializedContext: {
          ...buildSerializedContext({ auth: ALICE, channelKind: "http", continuationToken }),
          "eve.capabilities": { requestInput: true },
        },
      },
    ]);
    sessionId = run.runId;
    const stream = captureTurnEvents(run);
    const next = async (label: string) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const read = await Promise.race([
        stream.nextTurn(),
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
      events.push(...read);
      return read;
    };
    try {
      await next("deploy approval");
      const [opened] = ofType(events, "interaction.opened");
      await resumeHook(sessionInboxHookToken(sessionCommandHookToken(run.runId)), {
        auth: ALICE,
        delivery: createChannelDeliveryMetadata({ channelKind: "http", channelName: "test" }),
        kind: "send",
        payload: { answers: [{ interactionId: opened!.data.interactionId, optionId: "approve" }] },
      });
      while (ofType(await next("reply after the approval"), "turn.settled").length === 0);
    } finally {
      stream.dispose();
      spy.mockRestore();
      world.events.createBatch = createBatch;
      streams.write = streamWrite;
      streams.writeMulti = streamWriteMulti;
      await run.cancel().catch(() => {});
    }
  });
  return { events, interrupted, order, prompts };
}

function expectRanOnceAndAbandoned(deployed: Deployed) {
  const deploys = ofType(deployed.events, "call.requested").filter(
    ({ data }) => data.capability.name === "deploy",
  );
  expect(deployed.interrupted).toBe(1);
  expect(deploys).toHaveLength(1);
  expect(deployed.order.filter((entry) => entry === "deploy")).toEqual(["deploy"]);
  expect(ofType(deployed.events, "call.settled").map(({ data }) => data.outcome)).toEqual([
    "abandoned",
  ]);
  expect(deployed.prompts.at(-1)).toContain("The call may or may not have taken effect.");
}

it("does not run an approved call again when the process dies as it runs", async () => {
  expectRanOnceAndAbandoned(
    await approveDeploy({
      crashAfterDeploy: true,
      name: "approved-call-crash",
      store: (stored) => ({
        write: async (...args) => {
          await latency();
          await stored.write(...args);
        },
        writeMulti: async (...args) => {
          await latency();
          await stored.writeMulti(...args);
        },
      }),
    }),
  );
});

it("does not run an approved call again when the process dies as it runs on the Vercel stream store", async () => {
  vi.stubEnv("WORKFLOW_STREAMS_TRANSPORT", "http");
  const forward = globalThis.fetch;
  let stored: StreamWrites | undefined;
  let requests = 0;
  vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
    const target = new URL(url instanceof Request ? url.url : url);
    const append = /^\/api\/v2\/runs\/([^/]+)\/stream\/([^/]+)$/.exec(target.pathname);
    if (append === null || init?.method !== "PUT" || stored === undefined)
      return await forward(url, init);
    requests += 1;
    const runId = decodeURIComponent(append[1]!);
    const name = decodeURIComponent(append[2]!);
    const body = new Uint8Array(await new Response(init.body).arrayBuffer());
    await latency();
    if (new Headers(init.headers).get("X-Stream-Multi") === "true") {
      const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
      const chunks: Uint8Array[] = [];
      for (let offset = 0; offset < body.byteLength;) {
        const length = view.getUint32(offset, false);
        chunks.push(body.slice(offset + 4, offset + 4 + length));
        offset += 4 + length;
      }
      await stored.writeMulti(runId, name, chunks);
    } else {
      await stored.write(runId, name, body);
    }
    return new Response("", { status: 200 });
  });
  onTestFinished(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });
  const vercel = createStreamer({ token: "test-token" }).streams;
  const deployed = await approveDeploy({
    crashAfterDeploy: true,
    name: "approved-call-crash-vercel",
    store: (local) => {
      stored = local;
      return {
        write: (...args) => vercel.write(...args),
        writeMulti: (...args) => vercel.writeMulti!(...args),
      };
    },
  });
  expect(requests).toBeGreaterThan(0);
  expectRanOnceAndAbandoned(deployed);
});

it("fails the step without running an approved call when its start can't be stored", async () => {
  let failed = false;
  const failCallStart = (chunks: readonly (string | Uint8Array)[], order: string[]) => {
    if (failed || !chunks.some(holdsCallStarted)) return;
    failed = true;
    order.push("store failed");
    throw new Error("The stream store is unavailable");
  };
  const deployed = await approveDeploy({
    crashAfterDeploy: false,
    name: "approved-call-unstored",
    store: (stored, order) => ({
      write: async (...args) => {
        await latency();
        failCallStart([args[2]], order);
        await stored.write(...args);
      },
      writeMulti: async (...args) => {
        await latency();
        failCallStart(args[2], order);
        await stored.writeMulti(...args);
      },
    }),
  });
  expect(deployed.order).toEqual(["store failed", "step retried", "deploy"]);
  expect(
    ofType(deployed.events, "call.started").filter(({ data }) => data.callId === "deploy"),
  ).toHaveLength(1);
  expect(ofType(deployed.events, "call.settled").map(({ data }) => data.outcome)).toEqual([
    "completed",
  ]);
  expect(deployed.prompts.at(-1)).toContain("deploy");
});
