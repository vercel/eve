// @linux-only: uses on-disk Workflow World (world-local)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { dehydrateStepArguments } from "#compiled/@workflow/core/serialization.js";
import { createWorld } from "#compiled/@workflow/world-local/index.js";
import { readFileData } from "#attachments/data.js";
import { isCompiledChannel } from "#channel/compiled-channel.js";
import { createChannelRouteArgs, type ChannelRoutePorts } from "#channel/route-args.js";
import { none } from "#channels/auth.js";
import { Client } from "#client/client.js";
import { SessionStore } from "#client/session-store.js";
import { defineAgent } from "#definitions/authoring/agent.js";
import { defineSandbox } from "#definitions/authoring/sandbox.js";
import { defineDynamic } from "#dynamic/definition.js";
import { eveChannel } from "#eve-channel/index.js";
import { EVE_VERSION_ATTRIBUTE } from "#execution/eve-workflow-attributes.js";
import { createLocalRuntime } from "#hosts/local/runtime.js";
import { workflowHost } from "#hosts/workflow/host/host.js";
import { setWorld } from "#hosts/workflow/runtime/runtime.js";
import { storeWorkflowSessionUpload } from "#hosts/workflow/runtime/workflow-runtime.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { createEveSessionEndRoutePath, createEveSessionFilesRoutePath } from "#protocol/routes.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import { defineSandboxProvider } from "#sandbox/provider.js";
import {
  SESSION_INBOX_SESSION_ID_METADATA_KEY,
  sessionCommandHookToken,
  sessionInboxHookToken,
} from "#shared/session-inbox-address.js";
import { createTestRuntime } from "#testing/app-harness.js";
import { pngBytes } from "#testing/channel-fixtures/media-fixtures.js";
import { mockSandbox, type MockSandbox } from "#testing/mocks/mock-sandbox.js";
import { resetTestRealm } from "#testing/reset-test-realm.js";
import { createScriptedModel } from "#testing/scripted-model.js";

const AGENT_ORIGIN = "https://agent.test";
const AGENT_NAME = "session-file-uploads";
const SANDBOX_PROVIDER_NAME = "eve-test-memory";
const UPLOAD_CHUNK_BYTES = 1024 * 1024;
const ATTACHMENT_PATH_PATTERN = /^\/workspace\/\.eve\/attachments\/[0-9a-f]{16}\/chart\.png$/;

type World = ReturnType<typeof createWorld>;

function createMemorySandboxes() {
  const sandboxes = new Map<string, MockSandbox>();
  function sandboxFor(sessionId: string): MockSandbox {
    const existing = sandboxes.get(sessionId);
    if (existing !== undefined) return existing;
    const created = mockSandbox({ id: sessionId });
    sandboxes.set(sessionId, created);
    return created;
  }
  const provider = defineSandboxProvider({
    name: SANDBOX_PROVIDER_NAME,
    environment: () => ({
      async onSessionEnd() {},
      async prepare() {
        return null;
      },
      async resume(context) {
        return sandboxFor(context.session.id).connection;
      },
      async start(context) {
        return { connection: sandboxFor(context.session.id).connection, state: null };
      },
    }),
  });
  return { provider, sandboxFor };
}

function matchRouteParams(pattern: string, pathname: string): Record<string, string> | undefined {
  const expected = pattern.split("/");
  const actual = pathname.split("/");
  if (expected.length !== actual.length) return undefined;
  const params: Record<string, string> = {};
  for (const [index, segment] of expected.entries()) {
    const value = actual[index]!;
    if (segment.startsWith(":")) params[segment.slice(1)] = decodeURIComponent(value);
    else if (segment !== value) return undefined;
  }
  return params;
}

async function createSessionRun(world: World, deploymentId: string): Promise<string> {
  const created = await world.events.create(null, {
    eventData: {
      allowReservedAttributes: true,
      attributes: { [EVE_VERSION_ATTRIBUTE]: resolveInstalledPackageInfo().version },
      deploymentId,
      input: [],
      workflowName: "session-file-uploads",
    },
    eventType: "run_created",
    specVersion: 2,
  });
  const runId = created.run?.runId;
  if (runId === undefined) throw new Error("Expected run_created to create a run.");
  const metadata = (await dehydrateStepArguments(
    { [SESSION_INBOX_SESSION_ID_METADATA_KEY]: runId },
    runId,
    undefined,
  )) as Uint8Array;
  await world.events.create(runId, {
    correlationId: `hook_${runId}`,
    eventData: { metadata, token: sessionInboxHookToken(sessionCommandHookToken(runId)) },
    eventType: "hook_created",
    specVersion: 2,
  });
  return runId;
}

afterEach(() => resetTestRealm());

describe("session file uploads", () => {
  it("stores an uploaded file through the eve routes, stages it into the sandbox, and hydrates it for the model", async () => {
    const sandboxes = createMemorySandboxes();
    const environment = sandboxes.provider.environment();
    const scripted = createScriptedModel(["The chart shows two bars.", "Nothing to describe."]);
    const channel = eveChannel({ auth: none() });
    if (!isCompiledChannel(channel)) throw new Error("Expected the eve channel to compile.");

    const test = await createTestRuntime({
      agent: {
        definition: defineAgent({
          model: defineDynamic(() => ({
            model: markMockModel(scripted.model),
            modelContextWindowTokens: 200_000,
          })),
        }),
        name: AGENT_NAME,
      },
      channels: { eve: channel },
      sandbox: { default: defineSandbox(() => environment.open()), environment },
    });

    await test.run(async () => {
      const runtime = createLocalRuntime({
        compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      });
      try {
        const unused = async (): Promise<never> => {
          throw new Error("This route does not use that port.");
        };
        const ports = {
          adapter: channel.adapter,
          agent: {
            describe: unused,
            invokeTool: unused,
            listSkillFiles: unused,
            readSkill: unused,
          },
          agentInfo: async () => Response.json({ ok: true }),
          agentName: AGENT_NAME,
          compiledArtifactsSource: () => createBundledRuntimeCompiledArtifactsSource(),
          deliverySource: { channelKind: channel.adapter.kind, channelName: "eve" },
          requestIp: null,
          runtime,
          to: () => {
            throw new Error("This route does not reach another channel.");
          },
          waitUntil: () => undefined,
          ...(channel.turnPolicy !== undefined && { turnPolicy: channel.turnPolicy }),
        } satisfies Omit<ChannelRoutePorts, "params">;

        async function serve(request: Request): Promise<Response> {
          const { pathname } = new URL(request.url);
          for (const route of channel.routes) {
            if (route.transport === "websocket" || route.method !== request.method) continue;
            const params = matchRouteParams(route.path, pathname);
            if (params === undefined) continue;
            return await route.handler(request, createChannelRouteArgs({ ...ports, params }));
          }
          throw new Error(`No ${request.method} route matches ${pathname}.`);
        }

        const dispatchFetch: typeof fetch = async (input, init) =>
          await serve(new Request(input, init));

        const client = new Client({ baseUrl: AGENT_ORIGIN, fetch: dispatchFetch });
        const store = new SessionStore({ client });
        const chart = pngBytes(2, 2, 32);

        const uploaded = await store.uploadFile(new Uint8Array(chart), {
          filename: "chart.png",
          mediaType: "image/png",
        });
        expect(uploaded).toMatchObject({
          filename: "chart.png",
          mediaType: "image/png",
          size: chart.byteLength,
          type: "file",
        });
        expect(uploaded.data.startsWith("eve-upload:")).toBe(true);

        const delivery = await store.send({
          message: [{ type: "text", text: "Describe this chart." }, uploaded],
        });
        const sessionA = delivery.sessionId;
        const result = await delivery.result();
        expect(result.status).toBe("completed");
        expect(scripted.callCount()).toBe(1);

        const sessionSandbox = sandboxes.sandboxFor(sessionA);
        const chartWrites = sessionSandbox.writes.filter((write) =>
          write.path.endsWith("/chart.png"),
        );
        expect(chartWrites).toHaveLength(1);
        const chartWrite = chartWrites[0];
        expect(chartWrite?.path).toMatch(ATTACHMENT_PATH_PATTERN);
        const writtenBytes =
          chartWrite === undefined ? undefined : Buffer.from(chartWrite.content as Uint8Array);
        expect(writtenBytes?.equals(chart)).toBe(true);

        const firstPrompt = scripted.calls[0]?.prompt ?? [];
        const firstUser = firstPrompt.filter((message) => message.role === "user").at(-1);
        const firstParts = Array.isArray(firstUser?.content) ? firstUser.content : [];
        const filePart = firstParts.find((part) => part.type === "file");
        expect(filePart?.mediaType).toBe("image/png");
        const hydratedData = readFileData(filePart?.data);
        expect(hydratedData.kind).toBe("bytes");
        if (hydratedData.kind !== "bytes") throw new Error("Expected hydrated file bytes.");
        expect(hydratedData.bytes.equals(chart)).toBe(true);
        expect(JSON.stringify(firstPrompt)).not.toContain("eve-upload:");

        const { session: sessionB } = await client.sessions.create();
        const otherDelivery = await sessionB.send([
          { type: "text", text: "Describe this chart." },
          uploaded,
        ]);
        expect((await otherDelivery.result()).status).toBe("completed");
        expect(scripted.callCount()).toBe(2);

        const secondPrompt = scripted.calls[1]?.prompt ?? [];
        const secondUser = secondPrompt.filter((message) => message.role === "user").at(-1);
        const secondParts = Array.isArray(secondUser?.content) ? secondUser.content : [];
        expect(secondParts.some((part) => part.type === "file")).toBe(false);
        const note = secondParts.find(
          (part) => part.type === "text" && part.text.startsWith("Attachment chart.png"),
        );
        expect(note?.type === "text" ? note.text : undefined).toBe(
          "Attachment chart.png could not be retrieved: uploaded file is missing or expired.",
        );
        expect(JSON.stringify(secondPrompt)).not.toContain("eve-upload:");
        expect(JSON.stringify(secondPrompt)).not.toContain(chart.toString("base64"));

        const endResponse = await serve(
          new Request(new URL(createEveSessionEndRoutePath(sessionA), AGENT_ORIGIN), {
            method: "POST",
          }),
        );
        expect(endResponse.status).toBe(202);
        await runtime.settled(sessionA);

        const rejected = await serve(
          new Request(
            new URL(`${createEveSessionFilesRoutePath(sessionA)}?filename=chart.png`, AGENT_ORIGIN),
            {
              body: new Uint8Array(chart),
              headers: { "content-type": "image/png" },
              method: "POST",
            },
          ),
        );
        expect(rejected.status).toBe(409);
        expect(await rejected.json()).toMatchObject({ code: "session_not_active", ok: false });
      } finally {
        await runtime.dispose();
      }
    });
  });

  it("round-trips a chunked session upload through world-local and keeps it to its own session", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "eve-session-uploads-world-"));
    const world = createWorld({ dataDir });
    setWorld(world);
    try {
      const deploymentId = await world.getDeploymentId();
      const sessionA = await createSessionRun(world, deploymentId);
      const sessionB = await createSessionRun(world, deploymentId);

      const uploadStore = workflowHost.uploadStore;
      if (uploadStore === undefined)
        throw new Error("Expected the workflow host to expose an upload store.");

      const uploadId = crypto.randomUUID();
      const payload = new Uint8Array(UPLOAD_CHUNK_BYTES + UPLOAD_CHUNK_BYTES / 2);
      for (let index = 0; index < payload.length; index += 1) {
        payload[index] = (index * 37) % 251;
      }

      await storeWorkflowSessionUpload(sessionA, uploadId, payload);

      const stored = await uploadStore.read(sessionA, uploadId, 2 * UPLOAD_CHUNK_BYTES);
      if (stored.kind !== "ok")
        throw new Error(`Expected the upload to read back, received ${stored.kind}.`);
      expect(Buffer.from(stored.bytes).equals(Buffer.from(payload))).toBe(true);

      expect(await uploadStore.read(sessionA, uploadId, UPLOAD_CHUNK_BYTES)).toEqual({
        byteLength: payload.byteLength,
        kind: "too-large",
      });
      expect(await uploadStore.read(sessionA, crypto.randomUUID(), 2 * UPLOAD_CHUNK_BYTES)).toEqual(
        { kind: "missing" },
      );
      expect(await uploadStore.read(sessionB, uploadId, 2 * UPLOAD_CHUNK_BYTES)).toEqual({
        kind: "missing",
      });
    } finally {
      setWorld(undefined);
      await world.close?.();
      fs.rmSync(dataDir, { force: true, recursive: true });
    }
  });
});
