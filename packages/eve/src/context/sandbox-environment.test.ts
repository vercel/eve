import { describe, expect, it, vi } from "vitest";

import { ContextContainer, contextStorage } from "#context/container.js";
import { AuthKey } from "#context/keys.js";
import {
  createSandboxEnvironment,
  runWithSandboxConstructorRuntime,
} from "#context/sandbox-environment.js";
import { runWithDetachedAuthSnapshot } from "#context/turn-authority.js";
import type { SandboxProviderRuntime } from "#sandbox/provider.js";
import type { SessionAuthContext } from "#shared/session-types.js";

const alice: SessionAuthContext = {
  attributes: {},
  authenticator: "test",
  principalId: "alice",
  principalType: "human",
};

const bob: SessionAuthContext = {
  attributes: {},
  authenticator: "test",
  principalId: "bob",
  principalType: "human",
};

const fakeProvider: SandboxProviderRuntime = {
  idleTimeoutMs: false,
  implementation: {
    async onSessionEnd() {},
    async prepare() {
      return null;
    },
    async resume() {
      throw new Error("unused");
    },
    async start() {
      throw new Error("unused");
    },
  },
  prepare: undefined,
  providerName: "test-provider",
  stateProtocolVersion: 1,
};

describe("sandbox-environment constructor runtime lookup", () => {
  it("resolves runWithSandboxConstructorRuntime registered inside a detached child context", async () => {
    const parent = new ContextContainer();
    parent.set(AuthKey, alice);
    const environment = createSandboxEnvironment(fakeProvider);
    const session = { id: "sbx-child" };
    const open = vi.fn(async () => session as never);

    await runWithDetachedAuthSnapshot(
      parent,
      { current: { ...bob }, initiator: { ...bob } } as never,
      async () => {
        const opened = await runWithSandboxConstructorRuntime({ open }, () => environment.open());
        expect(opened).toBe(session);
      },
    );

    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith({
      environment,
      options: undefined,
      provider: fakeProvider,
    });
  });

  it("walks the parent chain when constructor runtime is registered on an ancestor context", async () => {
    const parent = new ContextContainer();
    parent.set(AuthKey, alice);
    const environment = createSandboxEnvironment(fakeProvider);
    const session = { id: "sbx-parent" };
    const open = vi.fn(async () => session as never);

    await contextStorage.run(parent, () =>
      runWithSandboxConstructorRuntime({ open }, () =>
        runWithDetachedAuthSnapshot(
          parent,
          { current: { ...bob }, initiator: { ...bob } } as never,
          async () => {
            const opened = await environment.open();
            expect(opened).toBe(session);
          },
        ),
      ),
    );

    expect(open).toHaveBeenCalledTimes(1);
  });

  it("keeps constructor runtimes isolated across concurrent detached child scopes", async () => {
    const parent = new ContextContainer();
    parent.set(AuthKey, alice);
    const environment = createSandboxEnvironment(fakeProvider);
    let releaseFirst!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let resumeFirst!: () => void;
    const allowFirstContinue = new Promise<void>((resolve) => {
      resumeFirst = resolve;
    });

    const firstSession = { id: "sbx-first" };
    const secondSession = { id: "sbx-second" };

    const firstTask = runWithDetachedAuthSnapshot(
      parent,
      { current: { ...alice }, initiator: { ...alice } } as never,
      () =>
        runWithSandboxConstructorRuntime({ open: async () => firstSession as never }, async () => {
          releaseFirst();
          await allowFirstContinue;
          return await environment.open();
        }),
    );

    await firstEntered;

    const secondTask = runWithDetachedAuthSnapshot(
      parent,
      { current: { ...bob }, initiator: { ...bob } } as never,
      () =>
        runWithSandboxConstructorRuntime({ open: async () => secondSession as never }, async () => {
          const opened = await environment.open();
          resumeFirst();
          return opened;
        }),
    );

    expect(await secondTask).toBe(secondSession);
    expect(await firstTask).toBe(firstSession);
  });

  it("throws outside runWithSandboxConstructorRuntime in both root and child contexts", async () => {
    const parent = new ContextContainer();
    parent.set(AuthKey, alice);
    const environment = createSandboxEnvironment(fakeProvider);

    await expect(contextStorage.run(parent, () => environment.open())).rejects.toThrow(
      "Sandbox environments can only open sandboxes inside defineSandbox()",
    );

    await runWithDetachedAuthSnapshot(
      parent,
      { current: { ...bob }, initiator: { ...bob } } as never,
      async () => {
        await expect(environment.open()).rejects.toThrow(
          "Sandbox environments can only open sandboxes inside defineSandbox()",
        );
      },
    );
  });
});
