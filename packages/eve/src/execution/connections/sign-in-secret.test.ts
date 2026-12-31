import { beforeEach, describe, expect, it, vi } from "vitest";

const writeRunNamespaceValue = vi.hoisted(() => vi.fn());
const readLatestRunNamespaceValue = vi.hoisted(() => vi.fn());

vi.mock("#hosts/runtime/workflow-storage.js", () => ({
  workflowStorage: {
    readFirstRunNamespaceValue: vi.fn(),
    readLatestRunNamespaceValue,
    writeRunNamespaceValue,
  },
}));

import {
  readSignInCallbackSecret,
  recordSignInCallbackSecret,
  revokeSignInCallbackSecret,
} from "#execution/connections/sign-in-secret.js";
import { registerInProcessRun } from "#execution/hosts.js";

describe("sign-in callback secret bindings", () => {
  beforeEach(() => {
    writeRunNamespaceValue.mockReset();
    readLatestRunNamespaceValue.mockReset();
  });

  it("propagates durable storage write failures without caching a phantom binding", async () => {
    writeRunNamespaceValue.mockRejectedValue(new Error("durable stream write failed"));
    readLatestRunNamespaceValue.mockResolvedValue(undefined);

    await expect(
      recordSignInCallbackSecret("wrun_fail", "sec-fail", {
        attemptId: "attempt-1",
        connectionName: "linear",
      }),
    ).rejects.toThrow("durable stream write failed");

    await expect(readSignInCallbackSecret("wrun_fail", "sec-fail")).resolves.toBeUndefined();
    expect(readLatestRunNamespaceValue).toHaveBeenCalledWith("wrun_fail", "eve.sign-in.sec-fail");
  });

  it("reads durable workflow bindings and honors durable revocation across instances", async () => {
    const stored = new Map<string, unknown>();
    writeRunNamespaceValue.mockImplementation(async (runId: string, ns: string, value: unknown) => {
      stored.set(`${runId}:${ns}`, value);
    });
    readLatestRunNamespaceValue.mockImplementation(async (runId: string, ns: string) =>
      stored.get(`${runId}:${ns}`),
    );

    await recordSignInCallbackSecret("wrun_1", "sec-durable", {
      attemptId: "attempt-1",
      connectionName: "linear",
    });

    await expect(readSignInCallbackSecret("wrun_1", "sec-durable")).resolves.toEqual({
      active: true,
      attemptId: "attempt-1",
      connectionName: "linear",
    });

    await revokeSignInCallbackSecret("wrun_1", "sec-durable");
    await expect(readSignInCallbackSecret("wrun_1", "sec-durable")).resolves.toBeUndefined();
  });

  it("stores, reads, and revokes in-process bindings without touching workflow storage", async () => {
    const unregister = registerInProcessRun("local_signin_session", () => ({
      attributes: {},
      createdAt: new Date(),
      runId: "local_signin_session",
      status: "running",
    }));
    try {
      await recordSignInCallbackSecret("local_signin_session", "sec-local", {
        attemptId: "attempt-local",
        connectionName: "github",
      });

      expect(writeRunNamespaceValue).not.toHaveBeenCalled();
      await expect(readSignInCallbackSecret("local_signin_session", "sec-local")).resolves.toEqual({
        active: true,
        attemptId: "attempt-local",
        connectionName: "github",
      });

      await revokeSignInCallbackSecret("local_signin_session", "sec-local");
      await expect(
        readSignInCallbackSecret("local_signin_session", "sec-local"),
      ).resolves.toBeUndefined();
      expect(readLatestRunNamespaceValue).not.toHaveBeenCalled();
    } finally {
      unregister();
    }
  });
});
