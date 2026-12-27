import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HookNotFoundError } from "@workflow/errors";
import { issueInboxHandle, readInboxHandle } from "#hosts/workflow/session-inbox/handle.js";
import { resumeRunnableHook } from "#hosts/workflow/session-inbox/owner.js";
import { sessionCommandHookToken, sessionInboxHookToken } from "#shared/session-inbox-address.js";

const runtime = vi.hoisted(() => ({
  getHookByToken: vi.fn(),
  getWorld: vi.fn(),
  resumeHook: vi.fn(),
  start: vi.fn(),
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

describe("ingress handoff portal pre-boot", () => {
  const sessionToken = sessionInboxHookToken(sessionCommandHookToken("wrun_session_1"));
  const ownerHookOn = (deploymentId: string) => ({
    ...hook,
    resumeContext: { ...hook.resumeContext, deploymentId },
    runId: `wrun_${deploymentId}`,
    token: sessionToken,
  });
  const sendPayload = { kind: "send", payload: { message: "Alice follows up." } } as const;

  function portalWorld(options?: { readonly ownerAttributes?: Record<string, string> }) {
    const queue = vi.fn(async () => {});
    const create = vi.fn(async (runId: string, request: Record<string, unknown>) => {
      const eventData = request.eventData as Record<string, unknown>;
      return {
        run: {
          createdAt: new Date("2026-12-01T00:00:00.000Z"),
          deploymentId: eventData.deploymentId,
          encryptionPublicKey: "portal-pub-key",
          executionContext: {
            hookResumeInputVersion: 1,
            nodeVersion: "v22.0.0",
            workflowCoreVersion: "5.13.2",
          },
          runId,
          specVersion: 10,
          startHook: {
            hookId: "hook_portal_1",
            token: (eventData.startHook as { token: string }).token,
          },
          workflowName: "workflow//eve//workflowEntry",
        },
      };
    });
    const runsGet = vi.fn(async (runId: string) => ({
      attributes: options?.ownerAttributes ?? {},
      runId,
    }));
    return {
      capabilities: {
        atomicStartHook: { active: true },
        deploymentAffinity: true,
        hookForceClaim: true,
        hookRetention: { active: true },
        resolvedHookResume: true,
      },
      events: { create },
      queue,
      runs: { get: runsGet },
    };
  }

  function mockPortalStart(options?: { readonly holdCreate?: Promise<void> }) {
    runtime.start.mockImplementation(
      async (_workflow: unknown, _args: unknown[], startOptions: Record<string, unknown>) => {
        const world = startOptions.world as {
          events: { create: (runId: string, request: Record<string, unknown>) => Promise<unknown> };
          queue: (name: string, message: Record<string, unknown>) => Promise<unknown>;
        };
        const runCreationData = {
          deploymentId: startOptions.deploymentId,
          encryptionPublicKey: "portal-pub-key",
          executionContext: {
            hookResumeInputVersion: 1,
            nodeVersion: "v22.0.0",
            workflowCoreVersion: "5.13.2",
          },
          startHook: {
            hookId: "hook_portal_1",
            token: (startOptions.hook as { token: string }).token,
          },
          workflowName: "workflow//eve//workflowEntry",
        };
        await world.queue("workflow", {
          runId: "wrun_portal_1",
          runInput: { ...runCreationData, specVersion: 10 },
        });
        if (options?.holdCreate !== undefined) await options.holdCreate;
        await world.events.create("wrun_portal_1", {
          eventData: runCreationData,
          eventType: "run_created",
          specVersion: 10,
        });
        return { cancel: vi.fn(async () => {}), runId: "wrun_portal_1" };
      },
    );
  }

  it("pre-boots a same-deployment portal in parallel with resumeHook(holder) in one lookup", async () => {
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_new");
    const oldOwnerHook = ownerHookOn("dpl_old_parallel");
    runtime.getWorld.mockResolvedValue(
      portalWorld({ ownerAttributes: { "$eve.handoff_portal": "1" } }),
    );
    runtime.getHookByToken.mockResolvedValue(oldOwnerHook);
    const holdCreate = Promise.withResolvers<void>();
    mockPortalStart({ holdCreate: holdCreate.promise });
    let resumeStartedWhileStartPending = false;
    runtime.resumeHook.mockImplementationOnce(async () => {
      resumeStartedWhileStartPending = true;
      holdCreate.resolve();
      return oldOwnerHook;
    });

    await resumeRunnableHook(sessionToken, sendPayload, undefined, undefined, {
      retention: 0,
      sessionId: "wrun_session_1",
    });

    expect(resumeStartedWhileStartPending).toBe(true);
    expect(runtime.getHookByToken).toHaveBeenCalledExactlyOnceWith(sessionToken);
    expect(runtime.start).toHaveBeenCalledOnce();
    const [, [portalArg], startOpts] = runtime.start.mock.calls[0] as [
      unknown,
      [Record<string, unknown>],
      Record<string, unknown>,
    ];
    expect(portalArg).toMatchObject({
      kind: "handoff-portal",
      ownerDeploymentId: "dpl_new",
      retention: 0,
      sessionId: "wrun_session_1",
    });
    expect(portalArg).not.toHaveProperty("armIdleTimeout");
    expect(startOpts).toMatchObject({
      attributes: expect.objectContaining({ "$eve.handoff_portal": "1" }),
      deploymentId: "dpl_new",
      experimental_retention: 0,
    });
    expect(sendPayload).not.toHaveProperty("handoffPortal");
    expect(runtime.resumeHook).toHaveBeenCalledExactlyOnceWith(
      oldOwnerHook,
      expect.objectContaining({
        ...sendPayload,
        handoffPortal: {
          hook: expect.objectContaining({
            environment: "preview",
            hookId: "hook_portal_1",
            isWebhook: false,
            ownerId: "team_test",
            projectId: "prj_test",
            resumeContext: expect.objectContaining({
              deploymentId: "dpl_new",
              encryptionPublicKey: "portal-pub-key",
              hookResumeInputVersion: 1,
              nodeVersion: "v22.0.0",
              runSpecVersion: 10,
              workflowCoreVersion: "5.13.2",
              workflowName: "workflow//eve//workflowEntry",
            }),
            runId: "wrun_portal_1",
            specVersion: 10,
            token: portalArg.portalToken,
          }),
          retention: 0,
        },
      }),
    );
  });

  it("bypasses a stale cached inbox handle from dpl_old on dpl_new and pre-boots a portal", async () => {
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_new");
    const oldOwnerHook = ownerHookOn("dpl_old_stale_handle");
    const staleHandle = issueInboxHandle(oldOwnerHook)!;
    runtime.getWorld.mockResolvedValue(
      portalWorld({ ownerAttributes: { "$eve.handoff_portal": "1" } }),
    );
    runtime.getHookByToken.mockResolvedValue(oldOwnerHook);
    runtime.resumeHook.mockResolvedValue(oldOwnerHook);
    mockPortalStart();

    await resumeRunnableHook(sessionToken, sendPayload, staleHandle);

    expect(runtime.getHookByToken).toHaveBeenCalledExactlyOnceWith(sessionToken);
    expect(runtime.start).toHaveBeenCalledOnce();
    expect(runtime.resumeHook).toHaveBeenCalledExactlyOnceWith(
      oldOwnerHook,
      expect.objectContaining({
        ...sendPayload,
        handoffPortal: expect.objectContaining({
          hook: expect.objectContaining({ runId: "wrun_portal_1" }),
        }),
      }),
    );
  });

  it("keeps an accepted send when start() fails after world.queue emitted the portal seed", async () => {
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_new");
    const oldOwnerHook = ownerHookOn("dpl_old_late_start_fail");
    const world = portalWorld({ ownerAttributes: { "$eve.handoff_portal": "1" } });
    world.events.create.mockRejectedValueOnce(new Error("run_created failed"));
    runtime.getWorld.mockResolvedValue(world);
    runtime.getHookByToken.mockResolvedValue(oldOwnerHook);
    runtime.resumeHook.mockResolvedValue(oldOwnerHook);
    mockPortalStart();

    const resumed = await resumeRunnableHook(sessionToken, sendPayload);

    expect(resumed).toEqual(oldOwnerHook);
    expect(runtime.resumeHook).toHaveBeenCalledExactlyOnceWith(
      oldOwnerHook,
      expect.objectContaining({
        ...sendPayload,
        handoffPortal: expect.objectContaining({
          hook: expect.objectContaining({ runId: "wrun_portal_1" }),
        }),
      }),
    );
  });

  it("caches non-portal-capable old deployments once owner attributes exist and skips portal pre-boot", async () => {
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_new");
    const legacyHook = ownerHookOn("dpl_old_legacy_cache");
    const world = portalWorld({ ownerAttributes: { "$eve.session": "wrun_session_1" } });
    runtime.getWorld.mockResolvedValue(world);
    runtime.getHookByToken.mockResolvedValue(legacyHook);
    runtime.resumeHook.mockResolvedValue(legacyHook);
    mockPortalStart();

    await resumeRunnableHook(sessionToken, sendPayload);
    expect(runtime.start).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(world.runs.get).toHaveBeenCalledOnce());
    await Promise.resolve();

    runtime.start.mockClear();
    runtime.resumeHook.mockClear();
    await resumeRunnableHook(sessionToken, sendPayload);
    expect(runtime.start).not.toHaveBeenCalled();
    expect(runtime.resumeHook).toHaveBeenCalledExactlyOnceWith(legacyHook, sendPayload);
  });

  it("does not cache false when an in-flight successor has not yet written owner attributes", async () => {
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_new");
    const inflightHook = ownerHookOn("dpl_old_inflight_attrs");
    const world = portalWorld({ ownerAttributes: {} });
    runtime.getWorld.mockResolvedValue(world);
    runtime.getHookByToken.mockResolvedValue(inflightHook);
    runtime.resumeHook.mockResolvedValue(inflightHook);
    mockPortalStart();

    await resumeRunnableHook(sessionToken, sendPayload);
    await vi.waitFor(() => expect(world.runs.get).toHaveBeenCalledOnce());
    await Promise.resolve();

    runtime.start.mockClear();
    await resumeRunnableHook(sessionToken, sendPayload);
    expect(runtime.start).toHaveBeenCalledOnce();
  });

  it("skips portal pre-boot for HITL answer payloads and same-deployment holders", async () => {
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_new");
    const oldOwnerHook = ownerHookOn("dpl_old_answers");
    runtime.getWorld.mockResolvedValue(portalWorld());
    runtime.getHookByToken.mockResolvedValue(oldOwnerHook);
    runtime.resumeHook.mockResolvedValue(oldOwnerHook);
    const answerPayload = {
      kind: "send",
      payload: { answers: [{ interactionId: "req-1", value: "approved" }] },
    };

    await resumeRunnableHook(sessionToken, answerPayload);
    expect(runtime.start).not.toHaveBeenCalled();

    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_old_answers");
    await resumeRunnableHook(sessionToken, sendPayload);
    expect(runtime.start).not.toHaveBeenCalled();
  });

  it("cancels an orphaned portal run if start() succeeds without capturing a seed", async () => {
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_new");
    const oldOwnerHook = ownerHookOn("dpl_old_orphan");
    const cancel = vi.fn(async () => {});
    runtime.getWorld.mockResolvedValue(portalWorld());
    runtime.getHookByToken.mockResolvedValue(oldOwnerHook);
    runtime.start.mockResolvedValue({ cancel, runId: "wrun_portal_orphan" });
    runtime.resumeHook.mockResolvedValue(oldOwnerHook);

    await resumeRunnableHook(sessionToken, sendPayload);

    expect(cancel).toHaveBeenCalledOnce();
    expect(runtime.resumeHook).toHaveBeenCalledExactlyOnceWith(oldOwnerHook, sendPayload);
  });

  it("falls back cleanly to delivering without a portal when portal pre-boot throws", async () => {
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_new");
    const oldOwnerHook = ownerHookOn("dpl_old_throw");
    runtime.getWorld.mockResolvedValue(portalWorld());
    runtime.getHookByToken.mockResolvedValue(oldOwnerHook);
    runtime.start.mockRejectedValue(new Error("start throttled"));
    runtime.resumeHook.mockResolvedValue(oldOwnerHook);

    await resumeRunnableHook(sessionToken, sendPayload);

    expect(runtime.resumeHook).toHaveBeenCalledExactlyOnceWith(oldOwnerHook, sendPayload);
  });

  it("awaits aborting the pre-booted portal if resuming the holder fails", async () => {
    vi.stubEnv("VERCEL_DEPLOYMENT_ID", "dpl_new");
    const oldOwnerHook = ownerHookOn("dpl_old_resume_fail");
    runtime.getWorld.mockResolvedValue(portalWorld());
    runtime.getHookByToken.mockResolvedValue(oldOwnerHook);
    mockPortalStart();
    const deliveryFailure = new Error("holder unavailable");
    runtime.resumeHook.mockRejectedValueOnce(deliveryFailure).mockResolvedValueOnce({});

    await expect(resumeRunnableHook(sessionToken, sendPayload)).rejects.toBe(deliveryFailure);

    expect(runtime.resumeHook).toHaveBeenCalledTimes(2);
    expect(runtime.resumeHook.mock.calls[1]?.[0]).toMatchObject({ runId: "wrun_portal_1" });
    expect(runtime.resumeHook.mock.calls[1]?.[1]).toEqual({ kind: "abort" });
  });
});
