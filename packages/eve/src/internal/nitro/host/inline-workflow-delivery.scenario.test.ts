import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, it, vi } from "vitest";

import { resolvePackageRoot } from "#internal/application/package.js";
import { buildApplication } from "#internal/nitro/host/build-application.js";
import { useTemporaryAppRoots } from "#internal/testing/use-temporary-app-roots.js";

interface QueueCall {
  readonly runId: string;
  readonly queueName: string;
  readonly held: boolean;
}

interface ProbePhase {
  readonly status: number;
  readonly runIds: string[];
  readonly calls: QueueCall[];
  readonly runtimeFlag: string | undefined;
}

interface RuntimeProbe {
  readonly enabled: {
    readonly initial: ProbePhase;
    readonly optedOut: ProbePhase;
    readonly result: { readonly marker: string; readonly childRunId: string } | null;
    readonly session: {
      readonly sessionId: string;
      readonly statuses: readonly number[];
      readonly calls: readonly QueueCall[][];
      readonly replies: readonly string[];
    };
  };
  readonly disabled: {
    readonly initial: ProbePhase;
  };
}

const execFileAsync = promisify(execFile);
const createAppRoot = useTemporaryAppRoots();
const PROBE_RESULT_PREFIX = "EVE_INLINE_RESULT ";
const HOST_PROBE_SOURCE = String.raw`
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [runtimePath, enabledRoot, enabledOutput, disabledRoot, disabledOutput] = process.argv.slice(1);
const { getRun, getWorld, setWorld } = await import(pathToFileURL(runtimePath).href);
const requestContextKey = Symbol.for("@vercel/request-context");

async function probeHost(appRoot, outputDir, runtimeFlag, exerciseRuntimeOptOut) {
  if (runtimeFlag === undefined) delete process.env.WORKFLOW_INLINE_DELIVERY;
  else process.env.WORKFLOW_INLINE_DELIVERY = runtimeFlag;
  process.env.WORKFLOW_LOCAL_DATA_DIR = join(appRoot, ".workflow-data");
  const { default: server } = await import(
    pathToFileURL(join(outputDir, "functions", "__server.func", "index.mjs")).href
  );
  const health = await server.fetch(new Request("https://example.com/eve/v1/health"), {
    waitUntil() {},
  });
  if (health.status !== 200) throw new Error("Host failed its health check: " + health.status);
  const baseWorld = await getWorld();
  const calls = [];
  const consumed = [];
  const waiting = [];
  let requestContext;
  const previousContext = globalThis[requestContextKey];
  const holdWorld = {
    ...baseWorld,
    capabilities: { ...baseWorld.capabilities, experimental_queueHold: true },
    getDeploymentId: async () => process.env.VERCEL_DEPLOYMENT_ID,
    async queue(name, message, options) {
      const runId = message.runId;
      const held = options?.experimental_hold !== undefined;
      calls.push({ runId, queueName: name, held });
      const messageId = "msg_inline_" + calls.length;
      return {
        messageId,
        ...(held && {
          experimental_hold: {
            status: "held",
            messageId,
            leaseExpiresAt: new Date(Date.now() + 30_000),
            consume(handler) {
              const pending = Promise.resolve().then(async () => {
                await handler(message, {
                  queueName: name,
                  messageId,
                  attempt: 1,
                  deliveryCount: 1,
                  requestId: "eve-inline-request",
                  invocationStartedAt: Date.now(),
                });
              });
              consumed.push(pending);
              return pending;
            },
            async release() {},
          },
        }),
      };
    },
  };
  setWorld(holdWorld);
  globalThis[requestContextKey] = { get: () => requestContext };
  const send = (path = "/inline-probe", init) => {
    requestContext = { waitUntil: (promise) => waiting.push(promise) };
    return server.fetch(new Request("https://example.com" + path, init), requestContext);
  };
  const settle = async () => {
    let count;
    do {
      count = consumed.length + waiting.length;
      await Promise.all([...consumed, ...waiting]);
    } while (count !== consumed.length + waiting.length);
  };
  try {
    const response = await send();
    const runIds = await response.json();
    await settle();
    const initial = {
      status: response.status,
      runIds,
      calls: [...calls],
      runtimeFlag: process.env.WORKFLOW_INLINE_DELIVERY,
    };
    const held = initial.calls.filter((call) => call.held);
    const result = held.length === 1 ? await getRun(held[0].runId).returnValue : null;
    let optedOut;
    let session;
    if (exerciseRuntimeOptOut) {
      const headers = {
        authorization: "Basic " + Buffer.from("alice:fixture").toString("base64"),
        "content-type": "application/json",
      };
      const createOffset = calls.length;
      const created = await send("/eve/v1/session", {
        method: "POST",
        headers,
        body: JSON.stringify({ message: "first" }),
      });
      const body = await created.json();
      if (typeof body.sessionId !== "string") throw new Error(JSON.stringify(body));
      await settle();
      const createCalls = calls.slice(createOffset);
      const followUpOffset = calls.length;
      const followed = await send("/eve/v1/session/" + body.sessionId, {
        method: "POST",
        headers,
        body: JSON.stringify({ message: "second" }),
      });
      await followed.body?.cancel();
      await settle();
      const followUpCalls = calls.slice(followUpOffset);
      const stream = await send("/eve/v1/session/" + body.sessionId + "/stream?follow=false", {
        headers,
      });
      const lines = await stream.text();
      session = {
        sessionId: body.sessionId,
        statuses: [created.status, followed.status, stream.status],
        calls: [createCalls, followUpCalls],
        replies: lines.trim().split("\n").flatMap((line) => JSON.parse(line).facts ?? [])
          .filter((event) => event.type === "content.completed" && event.data.kind === "text")
          .map((event) => event.data.value),
      };
      process.env.WORKFLOW_INLINE_DELIVERY = "0";
      const offset = calls.length;
      const response = await send();
      const runIds = await response.json();
      await settle();
      optedOut = {
        status: response.status,
        runIds,
        calls: calls.slice(offset),
        runtimeFlag: process.env.WORKFLOW_INLINE_DELIVERY,
      };
    }
    return { initial, optedOut, result, session };
  } finally {
    globalThis[requestContextKey] = previousContext;
    setWorld(baseWorld);
    await baseWorld.close?.();
  }
}

const enabled = await probeHost(enabledRoot, enabledOutput, undefined, true);
const disabled = await probeHost(disabledRoot, disabledOutput, "1", false);
console.log("EVE_INLINE_RESULT " + JSON.stringify({ enabled, disabled }));
process.exit(0);
`;

afterEach(() => vi.unstubAllEnvs());

async function buildProbeApplication(flag: "0" | undefined) {
  const { appRoot } = await createAppRoot("eve-inline-workflow-", {
    files: {
      "agent/agent.ts": [
        'import { defineAgent } from "eve";',
        'import { mockModel } from "eve/evals";',
        'export default defineAgent({ model: mockModel(({ lastUserMessage }) => "session:" + lastUserMessage), modelContextWindowTokens: 32_000, limits: { sessionTimeoutMs: false }, experimental: { workflow: { world: "local" } } });',
      ].join("\n"),
      "agent/instructions.md": "Reply briefly.\n",
      "agent/channels/eve.ts": [
        'import { httpBasic } from "eve/channels/auth";',
        'import { eveChannel } from "eve/channels/eve";',
        'export default eveChannel({ auth: httpBasic({ username: "alice", password: "fixture" }) });',
      ].join("\n"),
      "agent/tools/probe.ts": [
        'import { defineWorkflowTool } from "eve/tools";',
        'import { run } from "../../lib/run";',
        'export default defineWorkflowTool({ description: "Run the probe", inputSchema: {}, execute: run });',
      ].join("\n"),
      "agent/channels/probe.ts": [
        'import { defineChannel, GET } from "eve/channels";',
        'import { start } from "eve/workflow/api";',
        'import { run } from "../../lib/run";',
        'export default defineChannel({ routes: [GET("/inline-probe", async () => {',
        "  const runs = await Promise.all([start(run), start(run)]);",
        "  return Response.json(runs.map(({ runId }) => runId));",
        "})] });",
      ].join("\n"),
      "lib/run.ts": [
        'import { mark } from "./step";',
        'export async function run() { "use workflow"; return mark(); }',
        'export async function child() { "use workflow"; return "child"; }',
      ].join("\n"),
      "lib/step.ts": [
        'import { start } from "eve/workflow/api";',
        'import { child } from "./run";',
        'export async function mark() { "use step"; return { marker: "eve-inline", childRunId: (await start(child)).runId }; }',
      ].join("\n"),
    },
  });
  vi.stubEnv("WORKFLOW_INLINE_DELIVERY", flag);
  vi.stubEnv("WORKFLOW_LOCAL_DATA_DIR", join(appRoot, ".workflow-data"));
  vi.stubEnv("VERCEL", "1");
  vi.stubEnv("VERCEL_DEPLOYMENT_ID", "");
  const outputDir = await buildApplication(appRoot, { skipSandboxPrewarm: true });
  return { appRoot, outputDir };
}

function expectQueued(phase: ProbePhase) {
  expect(phase.status).toBe(200);
  expect(phase.runIds).toHaveLength(2);
  expect(new Set(phase.runIds).size).toBe(2);
  expect(phase.calls.map((call) => call.runId).sort()).toEqual([...phase.runIds].sort());
  expect(phase.calls.map((call) => call.held)).toEqual([false, false]);
}

describe("inline Workflow delivery", () => {
  it("defaults to one inline attempt and keeps runtime and build opt-outs effective with warm handlers", async () => {
    const enabled = await buildProbeApplication(undefined);
    const disabled = await buildProbeApplication("0");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      VERCEL_DEPLOYMENT_ID: "dpl_eve_inline_workflow",
    };
    delete env.WORKFLOW_INLINE_DELIVERY;
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        HOST_PROBE_SOURCE,
        join(resolvePackageRoot(), "dist", "src", "internal", "workflow", "runtime.js"),
        enabled.appRoot,
        enabled.outputDir,
        disabled.appRoot,
        disabled.outputDir,
      ],
      { env, timeout: 30_000 },
    );
    const resultLine = stdout.split("\n").find((line) => line.startsWith(PROBE_RESULT_PREFIX));
    expect(resultLine).toBeDefined();
    const report = JSON.parse(resultLine!.slice(PROBE_RESULT_PREFIX.length)) as RuntimeProbe;
    const initial = report.enabled.initial;
    expect(initial.status).toBe(200);
    expect(initial.runIds).toHaveLength(2);
    expect(new Set(initial.runIds).size).toBe(2);
    const held = initial.calls.filter((call) => call.held);
    expect(held).toHaveLength(1);
    expect(initial.runIds).toContain(held[0]!.runId);
    expect(report.enabled.result?.marker).toBe("eve-inline");
    expect(
      initial.calls.find((call) => call.runId === report.enabled.result?.childRunId)?.held,
    ).toBe(false);
    expect(initial.calls).toHaveLength(3);
    expect(report.enabled.session.statuses).toEqual([202, 202, 200]);
    for (const calls of report.enabled.session.calls) {
      expect(calls).toContainEqual(
        expect.objectContaining({ runId: report.enabled.session.sessionId, held: true }),
      );
    }
    expect(report.enabled.session.replies).toEqual([
      expect.stringMatching(/\bfirst\s*$/),
      expect.stringMatching(/\bsecond\s*$/),
    ]);
    expectQueued(report.enabled.optedOut);
    expectQueued(report.disabled.initial);
    expect(report.disabled.initial.runtimeFlag).toBe("0");
    expect(report.disabled.initial.calls[0]?.queueName).toBe(initial.calls[0]?.queueName);
  }, 120_000);
});
