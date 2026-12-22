import { afterEach, describe, expect, it, vi } from "vitest";

import {
  extractVercelSessionUsage,
  readVercelStoppedSessionUsage,
} from "#sandbox/runtime/bindings/vercel-usage.js";
import type { VercelModule, VercelSandbox } from "#sandbox/runtime/bindings/vercel-sdk-types.js";

function mockSandbox(input: {
  readonly name?: string;
  readonly status: string;
  readonly sessionId?: string;
  readonly duration?: number;
  readonly activeCpuUsageMs?: number;
  readonly vcpus?: number;
  readonly memory?: number;
  readonly region?: string;
  readonly networkTransfer?: { readonly ingress: number; readonly egress: number };
}): VercelSandbox {
  const session = {
    activeCpuUsageMs: input.activeCpuUsageMs,
    duration: input.duration,
    memory: input.memory,
    networkTransfer: input.networkTransfer,
    region: input.region,
    sessionId: input.sessionId,
    status: input.status,
    vcpus: input.vcpus,
  };
  return {
    activeCpuUsageMs: input.activeCpuUsageMs,
    currentSession: () => session,
    memory: input.memory,
    name: input.name ?? "eve-sbx-vercel-test",
    networkTransfer: input.networkTransfer,
    region: input.region ?? "iad1",
    status: input.status,
    vcpus: input.vcpus,
  } as never;
}

function mockModule(get: ReturnType<typeof vi.fn>): VercelModule {
  return { Sandbox: { get } } as never;
}

describe("vercel sandbox usage reader", () => {
  it("extracts raw usage immediately when the stop response already contains stopped figures", async () => {
    const get = vi.fn();
    const sandbox = mockSandbox({ sessionId: "sbx_1", status: "running" });

    const usage = await readVercelStoppedSessionUsage({
      createOptions: { projectId: "prj_1", teamId: "team_1", token: "tok_1" },
      pollIntervalMs: 0,
      sandbox,
      sandboxModule: mockModule(get),
      stopResult: {
        activeCpuDurationMs: 420,
        duration: 12_500,
        id: "sbx_1",
        memory: 4096,
        networkTransfer: { egress: 1024, ingress: 8192 },
        region: "fra1",
        status: "stopped",
        vcpus: 2,
      },
    });

    expect(usage).toEqual({
      activeCpuMs: 420,
      durationMs: 12_500,
      memoryMb: 4096,
      networkEgressBytes: 1024,
      networkIngressBytes: 8192,
      providerSessionId: "sbx_1",
      region: "fra1",
      vcpus: 2,
    });
    expect(get).not.toHaveBeenCalled();
  });

  it("polls with resume: false until stopped usage figures appear", async () => {
    const get = vi
      .fn()
      .mockResolvedValueOnce(mockSandbox({ sessionId: "sbx_1", status: "stopping" }))
      .mockResolvedValueOnce(mockSandbox({ sessionId: "sbx_1", status: "stopped" }))
      .mockResolvedValueOnce(
        mockSandbox({
          activeCpuUsageMs: 310,
          duration: 9_000,
          memory: 2048,
          networkTransfer: { egress: 256, ingress: 512 },
          region: "iad1",
          sessionId: "sbx_1",
          status: "stopped",
          vcpus: 1,
        }),
      );

    const usage = await readVercelStoppedSessionUsage({
      createOptions: { projectId: "prj_1", teamId: "team_1", token: "tok_1" },
      maxAttempts: 5,
      pollIntervalMs: 0,
      sandbox: mockSandbox({ sessionId: "sbx_1", status: "stopping" }),
      sandboxModule: mockModule(get),
    });

    expect(usage).toEqual({
      activeCpuMs: 310,
      durationMs: 9_000,
      memoryMb: 2048,
      networkEgressBytes: 256,
      networkIngressBytes: 512,
      providerSessionId: "sbx_1",
      region: "iad1",
      vcpus: 1,
    });
    expect(get).toHaveBeenCalledTimes(3);
    expect(get).toHaveBeenCalledWith(
      expect.objectContaining({ name: "eve-sbx-vercel-test", resume: false }),
    );
  });

  it("does not poll when stop left the sandbox running without a stopped transition", async () => {
    const get = vi.fn();
    const usage = await readVercelStoppedSessionUsage({
      createOptions: { projectId: "prj_1", teamId: "team_1", token: "tok_1" },
      pollIntervalMs: 0,
      sandbox: mockSandbox({ sessionId: "sbx_1", status: "running" }),
      sandboxModule: mockModule(get),
    });

    expect(usage).toBeUndefined();
    expect(get).not.toHaveBeenCalled();
  });

  it("stops polling when a newer session resumes or the session fails", async () => {
    const resumedGet = vi
      .fn()
      .mockResolvedValueOnce(mockSandbox({ sessionId: "sbx_2", status: "running" }));
    const resumed = await readVercelStoppedSessionUsage({
      createOptions: { projectId: "prj_1", teamId: "team_1", token: "tok_1" },
      maxAttempts: 5,
      pollIntervalMs: 0,
      sandbox: mockSandbox({ sessionId: "sbx_1", status: "stopping" }),
      sandboxModule: mockModule(resumedGet),
    });
    expect(resumed).toBeUndefined();
    expect(resumedGet).toHaveBeenCalledTimes(1);

    const failedGet = vi
      .fn()
      .mockResolvedValueOnce(mockSandbox({ sessionId: "sbx_1", status: "failed" }));
    const failed = await readVercelStoppedSessionUsage({
      createOptions: { projectId: "prj_1", teamId: "team_1", token: "tok_1" },
      maxAttempts: 5,
      pollIntervalMs: 0,
      sandbox: mockSandbox({ sessionId: "sbx_1", status: "stopping" }),
      sandboxModule: mockModule(failedGet),
    });
    expect(failed).toBeUndefined();
    expect(failedGet).toHaveBeenCalledTimes(1);
  });

  it("swallows lookup failures and respects abort signals without throwing", async () => {
    const failingGet = vi.fn().mockRejectedValueOnce(new Error("transient network error"));
    const failed = await readVercelStoppedSessionUsage({
      createOptions: { projectId: "prj_1", teamId: "team_1", token: "tok_1" },
      maxAttempts: 3,
      pollIntervalMs: 0,
      sandbox: mockSandbox({ sessionId: "sbx_1", status: "stopping" }),
      sandboxModule: mockModule(failingGet),
    });
    expect(failed).toBeUndefined();

    const controller = new AbortController();
    controller.abort();
    const abortedGet = vi.fn();
    const aborted = await readVercelStoppedSessionUsage({
      createOptions: { projectId: "prj_1", teamId: "team_1", token: "tok_1" },
      maxAttempts: 3,
      pollIntervalMs: 10,
      sandbox: mockSandbox({ sessionId: "sbx_1", status: "stopping" }),
      sandboxModule: mockModule(abortedGet),
      signal: controller.signal,
    });
    expect(aborted).toBeUndefined();
    expect(abortedGet).not.toHaveBeenCalled();
  });

  it("returns undefined when stopped session carries no metering fields", () => {
    const sandbox = mockSandbox({
      memory: 4096,
      region: "iad1",
      sessionId: "sbx_1",
      status: "stopped",
      vcpus: 2,
    });
    expect(extractVercelSessionUsage(sandbox)).toBeUndefined();
  });

  it("bounds total wall-clock elapsed time across sleep and slow lookups", async () => {
    vi.useFakeTimers();
    const slowGet = vi.fn(
      async ({ signal }: { readonly signal?: AbortSignal }) =>
        await new Promise<VercelSandbox>((resolve, reject) => {
          const timer = setTimeout(
            () => resolve(mockSandbox({ sessionId: "sbx_1", status: "stopping" })),
            2_000,
          );
          signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              reject(signal.reason);
            },
            { once: true },
          );
        }),
    );

    const pending = readVercelStoppedSessionUsage({
      createOptions: { projectId: "prj_1", teamId: "team_1", token: "tok_1" },
      maxAttempts: 5,
      maxWaitMs: 5_000,
      pollIntervalMs: 1_000,
      sandbox: mockSandbox({ sessionId: "sbx_1", status: "stopping" }),
      sandboxModule: mockModule(slowGet),
    });

    await vi.advanceTimersByTimeAsync(5_000);
    await expect(pending).resolves.toBeUndefined();
    expect(slowGet).toHaveBeenCalledTimes(2);
    expect(slowGet.mock.calls[1]?.[0]?.signal?.aborted).toBe(true);
  });

  it("aborts a hanging lookup when maxWaitMs elapses", async () => {
    vi.useFakeTimers();
    let seenSignal: AbortSignal | undefined;
    const hangingGet = vi.fn(
      ({ signal }: { readonly signal?: AbortSignal }) =>
        new Promise<VercelSandbox>((_resolve, reject) => {
          seenSignal = signal;
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    );

    const pending = readVercelStoppedSessionUsage({
      createOptions: { projectId: "prj_1", teamId: "team_1", token: "tok_1" },
      maxAttempts: 5,
      maxWaitMs: 5_000,
      pollIntervalMs: 1_000,
      sandbox: mockSandbox({ sessionId: "sbx_1", status: "stopping" }),
      sandboxModule: mockModule(hangingGet),
    });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(hangingGet).toHaveBeenCalledTimes(1);
    expect(seenSignal?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(4_000);
    await expect(pending).resolves.toBeUndefined();
    expect(seenSignal?.aborted).toBe(true);
  });
});

afterEach(() => {
  vi.useRealTimers();
});
