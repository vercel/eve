import { beforeEach, describe, expect, it, vi } from "vitest";

const writeRunNamespaceValue = vi.hoisted(() => vi.fn());
const readLatestRunNamespaceValue = vi.hoisted(() => vi.fn());

vi.mock("#hosts/runtime/workflow-host.js", () => ({
  workflowStorage: {
    readFirstRunNamespaceValue: vi.fn(),
    readLatestRunNamespaceValue,
    writeRunNamespaceValue,
  },
}));

import { readRemoteReplySecret, recordRemoteReplySecret } from "#execution/child-binding.js";
import { registerInProcessRun } from "#execution/hosts.js";

describe("remote reply secret bindings", () => {
  beforeEach(() => {
    writeRunNamespaceValue.mockReset();
    readLatestRunNamespaceValue.mockReset();
  });

  it("propagates durable storage write failures without caching a phantom binding", async () => {
    writeRunNamespaceValue.mockRejectedValue(new Error("durable stream write failed"));
    readLatestRunNamespaceValue.mockResolvedValue(undefined);

    await expect(
      recordRemoteReplySecret("wrun_fail", "sec-fail", {
        callId: "call-1",
        childSessionId: "child-1",
        name: "remote-helper",
      }),
    ).rejects.toThrow("durable stream write failed");

    await expect(readRemoteReplySecret("wrun_fail", "sec-fail")).resolves.toBeUndefined();
    expect(readLatestRunNamespaceValue).toHaveBeenCalledWith(
      "wrun_fail",
      "eve.remote-reply.sec-fail",
    );
  });

  it("stores and reads in-process bindings without touching workflow storage", async () => {
    const unregister = registerInProcessRun("local_parent", () => ({
      attributes: {},
      createdAt: new Date(),
      runId: "local_parent",
      status: "running",
    }));
    try {
      await recordRemoteReplySecret("local_parent", "sec-local", {
        callId: "call-local",
        childSessionId: "child-local",
        name: "remote-helper",
      });

      expect(writeRunNamespaceValue).not.toHaveBeenCalled();
      await expect(readRemoteReplySecret("local_parent", "sec-local")).resolves.toEqual({
        active: true,
        callId: "call-local",
        childSessionId: "child-local",
        name: "remote-helper",
      });
    } finally {
      unregister();
    }
  });
});
