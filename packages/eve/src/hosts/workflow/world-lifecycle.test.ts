import { afterEach, describe, expect, it, vi } from "vitest";
import { eveGlobalRegistry } from "#shared/eve-global.js";

import {
  closeInstalledWorkflowWorld,
  ensureWorkflowWorldInstalled,
  registerWorkflowWorldCloser,
  registerWorkflowWorldLoader,
  registerWorkflowWorldShutdownTask,
} from "#hosts/workflow/world-lifecycle.js";

const LIFECYCLE_GLOBAL_KEY = "eve.workflow-world-lifecycle";

describe("world-lifecycle", () => {
  afterEach(() => {
    eveGlobalRegistry().delete(LIFECYCLE_GLOBAL_KEY);
  });

  it("is a no-op when no lazy loader is registered", async () => {
    await expect(ensureWorkflowWorldInstalled()).resolves.toBeUndefined();
  });

  it("invokes the registered loader once across concurrent and subsequent calls", async () => {
    let resolveLoad!: () => void;
    const loader = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveLoad = resolve;
        }),
    );
    registerWorkflowWorldLoader(loader);

    const first = ensureWorkflowWorldInstalled();
    const second = ensureWorkflowWorldInstalled();
    expect(loader).toHaveBeenCalledTimes(1);

    resolveLoad();
    await Promise.all([first, second]);
    await ensureWorkflowWorldInstalled();
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it("clears a failed load promise so a subsequent request can retry", async () => {
    const loader = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("transient init failure"))
      .mockResolvedValueOnce(undefined);
    registerWorkflowWorldLoader(loader);

    await expect(ensureWorkflowWorldInstalled()).rejects.toThrow("transient init failure");
    await expect(ensureWorkflowWorldInstalled()).resolves.toBeUndefined();
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it("waits for an in-flight load before closing and closes at most once", async () => {
    await expect(closeInstalledWorkflowWorld()).resolves.toBeUndefined();

    let resolveLoad!: () => void;
    const closer = vi.fn(async () => {});
    registerWorkflowWorldLoader(
      () =>
        new Promise<void>((resolve) => {
          resolveLoad = () => {
            registerWorkflowWorldCloser(closer);
            resolve();
          };
        }),
    );

    const loading = ensureWorkflowWorldInstalled();
    const closing = closeInstalledWorkflowWorld();
    expect(closer).not.toHaveBeenCalled();

    resolveLoad();
    await Promise.all([loading, closing]);
    await closeInstalledWorkflowWorld();
    expect(closer).toHaveBeenCalledTimes(1);
  });

  it("runs shutdown tasks once after the World closes, even when the close fails", async () => {
    const order: string[] = [];
    registerWorkflowWorldCloser(async () => {
      order.push("world");
      throw new Error("close failed");
    });
    const task = vi.fn(async () => {
      order.push("task");
    });
    registerWorkflowWorldShutdownTask(task);

    await expect(closeInstalledWorkflowWorld()).rejects.toThrow("close failed");
    await closeInstalledWorkflowWorld();

    expect(order).toEqual(["world", "task"]);
    expect(task).toHaveBeenCalledTimes(1);
  });
});
