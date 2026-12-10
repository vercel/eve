import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  ensureLazyWorkflowWorldInstalled,
  isLazyWorkflowWorldInstalled,
  registerLazyWorkflowWorld,
} from "#hosts/workflow/runtime/lazy-world.js";

const LAZY_WORLD_KEY = Symbol.for("eve.lazy-workflow-world");

describe("lazy workflow world", () => {
  beforeEach(() => {
    delete (globalThis as Record<symbol, unknown>)[LAZY_WORLD_KEY];
  });

  it("reports installed when no lazy initializer is registered", async () => {
    expect(isLazyWorkflowWorldInstalled()).toBe(true);
    await expect(ensureLazyWorkflowWorldInstalled()).resolves.toBeUndefined();
  });

  it("memoizes initialization across concurrent callers", async () => {
    let resolveInit!: () => void;
    const initializer = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveInit = resolve;
        }),
    );
    registerLazyWorkflowWorld(initializer);
    expect(isLazyWorkflowWorldInstalled()).toBe(false);

    const first = ensureLazyWorkflowWorldInstalled();
    const second = ensureLazyWorkflowWorldInstalled();
    resolveInit();
    await Promise.all([first, second]);

    expect(initializer).toHaveBeenCalledTimes(1);
    expect(isLazyWorkflowWorldInstalled()).toBe(true);

    await ensureLazyWorkflowWorldInstalled();
    expect(initializer).toHaveBeenCalledTimes(1);
  });

  it("retries initialization after a transient rejection", async () => {
    const initializer = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce(undefined);
    registerLazyWorkflowWorld(initializer);

    await expect(ensureLazyWorkflowWorldInstalled()).rejects.toThrow("boom");
    expect(isLazyWorkflowWorldInstalled()).toBe(false);

    await expect(ensureLazyWorkflowWorldInstalled()).resolves.toBeUndefined();
    expect(isLazyWorkflowWorldInstalled()).toBe(true);
    expect(initializer).toHaveBeenCalledTimes(2);
  });
});
