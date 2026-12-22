import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HookNotFoundError } from "@workflow/errors";
import { issueInboxHandle, readInboxHandle } from "#hosts/workflow/session-inbox/handle.js";
import { resumeRunnableHook } from "#hosts/workflow/session-inbox/owner.js";

const runtime = vi.hoisted(() => ({
  resumeHook: vi.fn(),
  getWorld: vi.fn(),
}));
vi.mock("#hosts/workflow/runtime/runtime.js", async (importActual) => ({
  ...(await importActual<typeof import("#hosts/workflow/runtime/runtime.js")>()),
  ...runtime,
}));

const hook = {
  runId: "wrun_original",
  hookId: "hook_inbox",
  token: "inbox-token",
  ownerId: "team_test",
  projectId: "prj_test",
  environment: "preview",
  createdAt: new Date("2026-10-26T00:00:00Z"),
  resumeContext: {
    deploymentId: "dpl_test",
    workflowName: "session",
    encryptionPublicKey: "public-key",
  },
};
const payload = { kind: "message", message: "How do preview deployments work?" };

beforeEach(() => {
  vi.stubEnv("EVE_INBOX_HANDLE_SECRET", "test-inbox-key-with-at-least-32-characters");
});
afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

describe("reusing a session inbox handle", () => {
  it("does not expose user metadata, cached capabilities, or server trace baggage", () => {
    const handle = issueInboxHandle({
      ...hook,
      get metadata() {
        throw new Error("User metadata must not be hydrated to issue a handle");
      },
      resumeCapabilities: { hookResumeDedupVersion: 1 },
      resumeContext: {
        ...hook.resumeContext,
        traceCarrier: { traceparent: "parent", baggage: "private=value" },
      },
    })!;
    const descriptor = JSON.parse(Buffer.from(handle.split(".")[1]!, "base64url").toString());
    expect(descriptor.metadata).toBeUndefined();
    expect(descriptor.resumeCapabilities).toBeUndefined();
    expect(descriptor.resumeContext.traceCarrier).toBeUndefined();
    expect(readInboxHandle(handle)).toEqual(hook);
  });

  it.each([
    { ...hook, hookId: undefined },
    { ...hook, createdAt: "invalid" },
    { ...hook, resumeContext: { ...hook.resumeContext, deploymentId: 123 } },
    { ...hook, resumeContext: { ...hook.resumeContext, encryptionPublicKey: undefined } },
  ])("does not issue a handle for an invalid or unencrypted descriptor: %j", (descriptor) => {
    expect(issueInboxHandle(descriptor)).toBeUndefined();
  });

  it("does not reuse a signed handle for another token", async () => {
    runtime.getWorld.mockResolvedValue({
      capabilities: { deploymentAffinity: true, resolvedHookResume: true },
    });
    runtime.resumeHook.mockResolvedValue(hook);
    await resumeRunnableHook("another-token", payload, issueInboxHandle(hook));
    expect(runtime.resumeHook).toHaveBeenCalledExactlyOnceWith("another-token", payload);
  });

  it("does not reuse a handle through an adapter without the guarded write contract", async () => {
    const handle = issueInboxHandle(hook)!;
    runtime.getWorld.mockResolvedValue({ capabilities: { deploymentAffinity: true } });
    runtime.resumeHook.mockResolvedValue(hook);
    await resumeRunnableHook(hook.token, payload, handle);
    expect(runtime.resumeHook).toHaveBeenCalledExactlyOnceWith(hook.token, payload);
  });

  it("uses the resolved inbox and refreshes it only after a definite stale-owner refusal", async () => {
    runtime.getWorld.mockResolvedValue({
      capabilities: { deploymentAffinity: true, resolvedHookResume: true },
    });
    runtime.resumeHook
      .mockRejectedValueOnce(new HookNotFoundError(hook.token))
      .mockResolvedValueOnce({ ...hook, runId: "wrun_successor", hookId: "hook_successor" });
    const result = await resumeRunnableHook(hook.token, payload, issueInboxHandle(hook));
    expect(runtime.resumeHook.mock.calls.map(([target]) => target)).toEqual([hook, hook.token]);
    expect(result.runId).toBe("wrun_successor");
  });

  it("does not redeliver when the resolved write has an uncertain outcome", async () => {
    runtime.getWorld.mockResolvedValue({
      capabilities: { deploymentAffinity: true, resolvedHookResume: true },
    });
    const timeout = new Error("The write response timed out");
    runtime.resumeHook.mockRejectedValue(timeout);
    await expect(resumeRunnableHook(hook.token, payload, issueInboxHandle(hook))).rejects.toBe(
      timeout,
    );
    expect(runtime.resumeHook).toHaveBeenCalledTimes(1);
  });

  it("rejects modified routing and encryption fields before a delivery", async () => {
    const handle = issueInboxHandle(hook)!;
    const [version, body, mac] = handle.split(".");
    const descriptor = JSON.parse(Buffer.from(body!, "base64url").toString());
    descriptor.runId = "wrun_another_session";
    descriptor.resumeContext.encryptionPublicKey = "attacker-key";
    const tampered = `${version}.${Buffer.from(JSON.stringify(descriptor)).toString("base64url")}.${mac}`;
    expect(readInboxHandle(tampered)).toBeUndefined();
    runtime.getWorld.mockResolvedValue({
      capabilities: { deploymentAffinity: true, resolvedHookResume: true },
    });
    runtime.resumeHook.mockResolvedValue(hook);
    await resumeRunnableHook(hook.token, payload, tampered);
    expect(runtime.resumeHook).toHaveBeenCalledExactlyOnceWith(hook.token, payload);
    vi.stubEnv("EVE_INBOX_HANDLE_SECRET", "a-different-secret-with-at-least-32-characters");
    expect(readInboxHandle(handle)).toBeUndefined();
    vi.stubEnv("EVE_INBOX_HANDLE_SECRET", "");
    expect(issueInboxHandle(hook)).toBeUndefined();
  });

  it("skips a cached or remembered owner whose deploymentId differs from the current deployment", async () => {
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_new");
    runtime.getWorld.mockResolvedValue({
      capabilities: { deploymentAffinity: true, resolvedHookResume: true },
    });
    const successor = {
      ...hook,
      hookId: "hook_new",
      resumeContext: { ...hook.resumeContext, deploymentId: "dpl_new" },
      runId: "wrun_new",
    };
    runtime.resumeHook.mockResolvedValue(successor);

    const viaRemembered = await resumeRunnableHook(hook.token, payload, undefined, hook);
    expect(viaRemembered).toEqual(successor);
    expect(runtime.resumeHook).toHaveBeenCalledExactlyOnceWith(hook.token, payload);

    runtime.resumeHook.mockClear();
    const viaMatchingDeployment = await resumeRunnableHook(
      hook.token,
      payload,
      undefined,
      successor,
    );
    expect(viaMatchingDeployment).toEqual(successor);
    expect(runtime.resumeHook).toHaveBeenCalledExactlyOnceWith(successor, payload);
  });

  it.each(["malformed", JSON.stringify(hook)])(
    "resolves the token normally for an unsigned hint: %s",
    async (hint) => {
      runtime.getWorld.mockResolvedValue({
        capabilities: { deploymentAffinity: true, resolvedHookResume: true },
      });
      runtime.resumeHook.mockResolvedValue(hook);
      await resumeRunnableHook(hook.token, payload, hint);
      expect(runtime.resumeHook).toHaveBeenCalledExactlyOnceWith(hook.token, payload);
    },
  );
});
