import http from "node:http";
import https from "node:https";
import {
  context as apiContext,
  diag,
  DiagLogLevel,
  propagation as apiPropagation,
  trace as apiTrace,
} from "@opentelemetry/api";
import { InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { trace as vendoredTrace } from "#compiled/@opentelemetry/api/index.js";
import { registerOTel } from "#compiled/@vercel/otel/index.js";
import { createWorld } from "#compiled/@workflow/world-local/index.js";
import { EVE_VERSION_ATTRIBUTE } from "#execution/eve-workflow-attributes.js";
import {
  closeWorkflowWorld,
  installWorkflowWorld,
} from "#hosts/workflow/runtime/install-workflow-world.js";
import {
  WORKFLOW_PRUNE_COMMAND,
  WORKFLOW_ROLE_ENV,
  WORKFLOW_SHUTDOWN_GRACE_ENV,
  WORLD_POSTGRES_PACKAGE,
} from "#shared/postgres-chart.js";
import { WORKFLOW_ENTRY_NAME } from "#hosts/workflow/runtime/stable-workflow-names.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import { captureLogRecords } from "#testing/log-records.js";

async function installWorld(
  close: () => Promise<void>,
  start?: () => Promise<void>,
  packageName?: string,
) {
  await installWorkflowWorld({
    packageName,
    world: { close, createQueueHandler: () => undefined, events: {}, specVersion: 9, start },
  } as never);
}

function captureConsoleError() {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => error.mockRestore());
  return error;
}

describe("closeWorkflowWorld", () => {
  it("closes the installed World once, so its timers cannot keep a stopped server alive", async () => {
    const close = vi.fn(async () => {});
    const start = vi.fn(async () => {});
    await installWorld(close, start);

    await closeWorkflowWorld();
    await closeWorkflowWorld();

    expect(start).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("logs a failed close instead of rejecting, so later Nitro close hooks still run", async () => {
    const error = captureConsoleError();
    await installWorld(async () => {
      throw new Error("pool already ended");
    });

    await expect(closeWorkflowWorld()).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledWith(expect.stringContaining("pool already ended"));
  });

  it("stops waiting for a close that never settles, so later Nitro close hooks still run", async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const error = captureConsoleError();
    await installWorld(() => new Promise<void>(() => {}));

    const closed = closeWorkflowWorld();
    await vi.advanceTimersByTimeAsync(5_000);

    await expect(closed).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledWith(expect.stringContaining("timed out"));
  });

  it("waits the Postgres world's shutdown grace on top of its own before giving up", async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    vi.stubEnv(WORKFLOW_SHUTDOWN_GRACE_ENV, "60000");
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const error = captureConsoleError();
    await installWorld(() => new Promise<void>(() => {}));
    let settled = false;

    const closed = closeWorkflowWorld().then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(5_000);

    await closed;
    expect(error).toHaveBeenCalledWith(expect.stringContaining("timed out"));
  });

  it("does nothing before a World is installed", async () => {
    await expect(closeWorkflowWorld()).resolves.toBeUndefined();
  });
});

describe("installWorkflowWorld", () => {
  it("refuses to start a World in the Postgres world chart's prune job", async () => {
    vi.stubEnv(WORKFLOW_ROLE_ENV, "prune");
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const start = vi.fn(async () => {});

    await expect(installWorld(async () => {}, start, WORLD_POSTGRES_PACKAGE)).rejects.toThrow(
      WORKFLOW_PRUNE_COMMAND.join(", "),
    );
    expect(start).not.toHaveBeenCalled();
  });

  it("leaves WORKFLOW_ROLE alone on worlds other than Postgres", async () => {
    vi.stubEnv(WORKFLOW_ROLE_ENV, "prune");
    onTestFinished(async () => {
      vi.unstubAllEnvs();
      await closeWorkflowWorld();
    });
    const start = vi.fn(async () => {});

    await installWorld(async () => {}, start);
    expect(start).toHaveBeenCalledOnce();
  });

  it("guards the World's queue against replaying a stranded session run", async () => {
    const logs = captureLogRecords();
    const { name, version } = resolveInstalledPackageInfo();
    const runs: Record<string, Record<string, string>> = {
      run_stranded: {},
      run_owned: { [EVE_VERSION_ATTRIBUTE]: version },
    };
    let deliver: ((message: unknown, meta: unknown) => Promise<unknown>) | undefined;
    await installWorkflowWorld({
      world: {
        close: async () => {},
        createQueueHandler: (_prefix: string, handler: typeof deliver) => {
          deliver = handler;
          return async () => new Response();
        },
        events: {},
        runs: {
          get: async (runId: string) => ({ attributes: runs[runId], runId, status: "running" }),
        },
        specVersion: 9,
      },
    } as never);
    onTestFinished(() => closeWorkflowWorld());
    const handler = vi.fn(async () => "replayed");
    const { getWorld } = await import("#hosts/workflow/runtime/runtime.js");
    (await getWorld()).createQueueHandler("__prefix_" as never, handler as never);
    const meta = { queueName: `__prefix_workflow//${name}//${WORKFLOW_ENTRY_NAME}` };

    await expect(deliver!({ runId: "run_stranded" }, meta)).resolves.toBeUndefined();
    expect(handler).not.toHaveBeenCalled();
    expect(logs.records.map((record) => record.message).join("\n")).toContain(
      'Skipping replay of stranded session run "run_stranded"',
    );
    await expect(deliver!({ runId: "run_owned" }, meta)).resolves.toBe("replayed");
  });

  it("detaches loopback queue deliveries from the caller span so fetch instrumentation never writes to an ended span", async () => {
    const originalHttpRequest = http.request;
    const originalHttpGet = http.get;
    const originalHttpsRequest = https.request;
    const originalHttpsGet = https.get;
    onTestFinished(async () => {
      await closeWorkflowWorld();
      http.request = originalHttpRequest;
      http.get = originalHttpGet;
      https.request = originalHttpsRequest;
      https.get = originalHttpsGet;
      vi.unstubAllGlobals();
      apiTrace.disable();
      apiContext.disable();
      apiPropagation.disable();
      diag.disable();
    });

    const deliveries: { resolve: (response: Response) => void }[] = [];
    vi.stubGlobal(
      "fetch",
      () =>
        new Promise<Response>((resolve) => {
          deliveries.push({ resolve });
        }),
    );

    const diagnostics: string[] = [];
    diag.setLogger(
      {
        debug() {},
        error: (...args: unknown[]) => diagnostics.push(args.map(String).join(" ")),
        info() {},
        verbose() {},
        warn: (...args: unknown[]) => diagnostics.push(args.map(String).join(" ")),
      },
      DiagLogLevel.WARN,
    );

    const exporter = new InMemorySpanExporter();
    registerOTel({
      instrumentations: ["fetch"],
      serviceName: "loopback-queue-otel",
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    } as never);

    const localWorld = createWorld({
      baseUrl: "http://127.0.0.1",
      dataDir: "",
      queueAuthKey: "read",
      recoverActiveRuns: false,
    });
    expect(localWorld.queueAuthMode).toBe("loopback");
    const batchSpanIds: (string | undefined)[] = [];
    const startSpanIds: (string | undefined)[] = [];
    await installWorkflowWorld({
      world: {
        ...localWorld,
        queueBatch: async () => {
          batchSpanIds.push(vendoredTrace.getActiveSpan()?.spanContext().spanId);
          return { messageIds: ["msg_2"] };
        },
        start: async () => {
          startSpanIds.push(vendoredTrace.getActiveSpan()?.spanContext().spanId);
        },
      },
    } as never);

    const { getWorld } = await import("#hosts/workflow/runtime/runtime.js");
    const world = await getWorld();
    const tracer = apiTrace.getTracer("workflow");

    let flowTraceId = "";
    await tracer.startActiveSpan("workflow.route.flow", async (flowSpan) => {
      flowTraceId = flowSpan.spanContext().traceId;
      try {
        await tracer.startActiveSpan("queue.publish", async (publishSpan) => {
          try {
            await world.queue(
              "__wkf_workflow_test" as never,
              { runId: "wrun_1", runSpecVersion: 10 } as never,
            );
            await world.queueBatch?.(
              "__wkf_workflow_test" as never,
              [{ runId: "wrun_2" }] as never,
            );
            await world.start?.();
            await vi.waitFor(() => expect(deliveries).toHaveLength(1));
          } finally {
            publishSpan.end();
          }
        });
      } finally {
        flowSpan.end();
      }
    });

    deliveries[0]!.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));

    await vi.waitFor(() =>
      expect(
        exporter.getFinishedSpans().filter((span) => span.name.startsWith("fetch POST")),
      ).toHaveLength(1),
    );
    const fetchSpan = exporter
      .getFinishedSpans()
      .find((span) => span.name.startsWith("fetch POST"));
    expect(diagnostics.filter((entry) => entry.includes("ended Span"))).toEqual([]);
    expect(fetchSpan?.spanContext().traceId).not.toBe(flowTraceId);
    expect(fetchSpan?.attributes["http.status_code"]).toBe(200);
    expect(batchSpanIds).toEqual([undefined]);
    expect(startSpanIds).toEqual([undefined, undefined]);
  });

  it("preserves the caller span for non-loopback worlds during queue enqueue", async () => {
    onTestFinished(async () => {
      await closeWorkflowWorld();
      apiTrace.disable();
      apiContext.disable();
      apiPropagation.disable();
    });

    const exporter = new InMemorySpanExporter();
    registerOTel({
      instrumentations: [],
      serviceName: "remote-queue-otel",
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    } as never);

    let seenTraceId: string | undefined;
    await installWorkflowWorld({
      world: {
        close: async () => {},
        createQueueHandler: () => async () => new Response(),
        events: {},
        queue: async () => {
          seenTraceId = vendoredTrace.getActiveSpan()?.spanContext().traceId;
          return { messageId: "msg_1" };
        },
        specVersion: 10,
      },
    } as never);

    const { getWorld } = await import("#hosts/workflow/runtime/runtime.js");
    const world = await getWorld();
    const tracer = apiTrace.getTracer("workflow");

    let expectedTraceId = "";
    await tracer.startActiveSpan("queue.publish", async (publishSpan) => {
      expectedTraceId = publishSpan.spanContext().traceId;
      try {
        await world.queue("__wkf_workflow_test" as never, { runId: "wrun_1" } as never);
      } finally {
        publishSpan.end();
      }
    });

    expect(seenTraceId).toBe(expectedTraceId);
  });

  it("closes and unpublishes the World when world.start() fails partway through", async () => {
    const close = vi.fn(async () => {});
    const start = vi.fn(async () => {
      throw new Error("start failed after opening pool");
    });
    const failedWorld = {
      close,
      createQueueHandler: () => undefined,
      events: {},
      specVersion: 9,
      start,
    };

    await expect(installWorkflowWorld({ world: failedWorld } as never)).rejects.toThrow(
      "start failed after opening pool",
    );
    expect(close).toHaveBeenCalledTimes(1);

    await closeWorkflowWorld();
    expect(close).toHaveBeenCalledTimes(1);

    const { getWorld } = await import("#hosts/workflow/runtime/runtime.js");
    const activeWorld = await getWorld().catch(() => undefined);
    expect(activeWorld).not.toBe(failedWorld);
    expect((activeWorld as { start?: unknown } | undefined)?.start).not.toBe(start);
  });

  it("preserves the original start() error when cleanup close() also rejects", async () => {
    const error = captureConsoleError();
    const close = vi.fn(async () => {
      throw new Error("cleanup close failed");
    });
    const start = vi.fn(async () => {
      throw new Error("primary start failure");
    });

    await expect(installWorld(close, start)).rejects.toThrow("primary start failure");
    expect(close).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("cleanup close failed"));
  });
});
