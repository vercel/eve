import { beforeEach, describe, expect, it, vi } from "vitest";

type WorldLifecycleModule = typeof import("#hosts/workflow/world-lifecycle.js");

describe("world-lifecycle", () => {
  let lifecycle: WorldLifecycleModule;

  beforeEach(async () => {
    vi.resetModules();
    lifecycle = await import("#hosts/workflow/world-lifecycle.js");
  });

  it("is a no-op when no lazy loader is registered", async () => {
    await expect(lifecycle.ensureWorkflowWorldInstalled()).resolves.toBeUndefined();
  });

  it("invokes the registered loader once across concurrent and subsequent calls", async () => {
    let resolveLoad!: () => void;
    const loader = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveLoad = resolve;
        }),
    );
    lifecycle.registerWorkflowWorldLoader(loader);

    const first = lifecycle.ensureWorkflowWorldInstalled();
    const second = lifecycle.ensureWorkflowWorldInstalled();
    expect(loader).toHaveBeenCalledTimes(1);

    resolveLoad();
    await Promise.all([first, second]);
    await lifecycle.ensureWorkflowWorldInstalled();
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it("clears a failed load promise so a subsequent request can retry", async () => {
    const loader = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("transient init failure"))
      .mockResolvedValueOnce(undefined);
    lifecycle.registerWorkflowWorldLoader(loader);

    await expect(lifecycle.ensureWorkflowWorldInstalled()).rejects.toThrow(
      "transient init failure",
    );
    await expect(lifecycle.ensureWorkflowWorldInstalled()).resolves.toBeUndefined();
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it("waits for an in-flight load before closing and closes at most once", async () => {
    await expect(lifecycle.closeInstalledWorkflowWorld()).resolves.toBeUndefined();

    let resolveLoad!: () => void;
    const closer = vi.fn(async () => {});
    lifecycle.registerWorkflowWorldLoader(
      () =>
        new Promise<void>((resolve) => {
          resolveLoad = () => {
            lifecycle.registerWorkflowWorldCloser(closer);
            resolve();
          };
        }),
    );

    const loading = lifecycle.ensureWorkflowWorldInstalled();
    const closing = lifecycle.closeInstalledWorkflowWorld();
    expect(closer).not.toHaveBeenCalled();

    resolveLoad();
    await Promise.all([loading, closing]);
    await lifecycle.closeInstalledWorkflowWorld();
    expect(closer).toHaveBeenCalledTimes(1);
  });
});
