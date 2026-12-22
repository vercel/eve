import { describe, expect, it, vi } from "vitest";

import { installShutdownSignal, waitForShutdownSignal } from "#cli/shutdown.js";

describe("installShutdownSignal", () => {
  it("removes its process listeners when disposed", () => {
    const sigint = process.listenerCount("SIGINT");
    const sigterm = process.listenerCount("SIGTERM");
    const lifecycle = installShutdownSignal();

    expect(process.listenerCount("SIGINT")).toBe(sigint + 1);
    expect(process.listenerCount("SIGTERM")).toBe(sigterm + 1);
    lifecycle.requestStop();
    lifecycle.requestStop();
    lifecycle.dispose();

    expect(process.listenerCount("SIGINT")).toBe(sigint);
    expect(process.listenerCount("SIGTERM")).toBe(sigterm);
  });

  it("removes listeners when an owned server stops itself", async () => {
    const sigint = process.listenerCount("SIGINT");
    const sigterm = process.listenerCount("SIGTERM");

    await waitForShutdownSignal({ close: async () => {}, wait: async () => {} });

    expect(process.listenerCount("SIGINT")).toBe(sigint);
    expect(process.listenerCount("SIGTERM")).toBe(sigterm);
  });

  it("invokes onForceStop before exiting on a second SIGTERM", () => {
    const onStop = vi.fn();
    const onForceStop = vi.fn();
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const lifecycle = installShutdownSignal({ onForceStop, onStop });
    try {
      process.emit("SIGTERM", "SIGTERM");
      expect(onStop).toHaveBeenCalledOnce();
      expect(onForceStop).not.toHaveBeenCalled();
      expect(exitSpy).not.toHaveBeenCalled();

      process.emit("SIGTERM", "SIGTERM");
      expect(onForceStop).toHaveBeenCalledOnce();
      expect(exitSpy).toHaveBeenCalledWith(143);
    } finally {
      lifecycle.dispose();
      exitSpy.mockRestore();
    }
  });
});
