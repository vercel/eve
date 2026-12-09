import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { HookNotFoundError } from "#compiled/@workflow/errors/index.js";
import {
  sessionCommandHookToken,
  sessionInboxHookToken,
} from "#execution/session-inbox/address.js";
import {
  DIRECT_REPLY_UNSUPPORTED_MESSAGE,
  StrandedSessionOwnerError,
} from "#hosts/workflow/session-inbox/owner.js";
import {
  AcceptedSessionIdentityError,
  resolveSessionInbox,
  resumeSessionInbox,
} from "#hosts/workflow/session-inbox/resume.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";

const getHookByTokenMock = vi.fn();
const getWorldMock = vi.fn();
const resumeHookMock = vi.fn();

vi.mock("#hosts/workflow/runtime/runtime.js", () => ({
  getHookByToken: (...args: unknown[]) => getHookByTokenMock(...args),
  getWorld: (...args: unknown[]) => getWorldMock(...args),
  resumeHook: (...args: unknown[]) => resumeHookMock(...args),
}));

const vercelWorld = { capabilities: { deploymentAffinity: true } };

function singleDeploymentWorld(ownerEveVersion: string | undefined) {
  return {
    runs: {
      get: vi.fn(async (runId: string) => ({
        attributes: ownerEveVersion === undefined ? {} : { "$eve.version": ownerEveVersion },
        runId,
      })),
    },
  };
}

beforeEach(() => {
  getWorldMock.mockResolvedValue(vercelWorld);
  getHookByTokenMock.mockImplementation(async (token: string) => {
    if (!token.startsWith(sessionInboxHookToken(""))) throw new HookNotFoundError(token);
    return sessionHook("owner-2", token, { sessionId: "session-1" });
  });
});

afterEach(() => {
  getHookByTokenMock.mockReset();
  getWorldMock.mockReset();
  resumeHookMock.mockReset();
});

describe("session inbox resume", () => {
  it("resumes the current owner while preserving public session identity", async () => {
    const token = sessionCommandHookToken("session-1");
    const hook = sessionHook("owner-2", token, { sessionId: "session-1" });
    resumeHookMock.mockResolvedValue(hook);

    const receipt = await resumeSessionInbox(token, {
      deliveryId: "clear-delivery",
      kind: "clear",
    });
    expect(receipt.ownerRunId).toBe("owner-2");
    await expect(receipt.sessionId).resolves.toBe("session-1");
    expect(resumeHookMock).toHaveBeenCalledWith(sessionInboxHookToken(token), {
      deliveryId: "clear-delivery",
      kind: "clear",
    });
    expect(getHookByTokenMock).not.toHaveBeenCalled();
  });

  it("reads a runnable owner's version once per process", async () => {
    const world = singleDeploymentWorld(resolveInstalledPackageInfo().version);
    getWorldMock.mockResolvedValue(world);
    const hook = sessionHook("owner-runnable", "channel:runnable", { sessionId: "session-1" });
    getHookByTokenMock.mockResolvedValue(hook);
    resumeHookMock.mockResolvedValue(hook);

    await resumeSessionInbox("channel:runnable", { deliveryId: "clear-delivery", kind: "clear" });
    await resumeSessionInbox("channel:runnable", {
      deliveryId: "compact-delivery",
      kind: "compact",
    });

    expect(world.runs.get).toHaveBeenCalledOnce();
    expect(resumeHookMock).toHaveBeenNthCalledWith(1, sessionInboxHookToken("channel:runnable"), {
      deliveryId: "clear-delivery",
      kind: "clear",
    });
    expect(resumeHookMock).toHaveBeenNthCalledWith(2, sessionInboxHookToken("channel:runnable"), {
      deliveryId: "compact-delivery",
      kind: "compact",
    });
  });

  it("resolves a saved public address through the stable token", async () => {
    const token = sessionCommandHookToken("session-1");
    const hook = sessionHook("owner-2", token, { sessionId: "session-1" });
    resumeHookMock.mockResolvedValue(hook);

    await resumeSessionInbox(
      { sessionId: "session-1" },
      { deliveryId: "compact-delivery", kind: "compact" },
    );
    expect(resumeHookMock).toHaveBeenCalledWith(sessionInboxHookToken(token), {
      deliveryId: "compact-delivery",
      kind: "compact",
    });
  });
  it("does not hydrate metadata until an accepted alias caller asks for identity", async () => {
    const metadata = vi.fn(() => Promise.resolve({ sessionId: "anchor" }));
    const acceptance = Promise.withResolvers<{
      readonly runId: string;
      readonly metadata: Promise<unknown>;
    }>();
    resumeHookMock.mockReturnValue(acceptance.promise);
    const delivery = resumeSessionInbox("channel:alias", {
      deliveryId: "clear-delivery",
      kind: "clear",
    });
    expect(metadata).not.toHaveBeenCalled();
    acceptance.resolve({
      runId: "successor",
      get metadata() {
        return metadata();
      },
    });
    const receipt = await delivery;
    expect(metadata).not.toHaveBeenCalled();
    await expect(receipt.sessionId).resolves.toBe("anchor");
    await expect(receipt.sessionId).resolves.toBe("anchor");
    expect(metadata).toHaveBeenCalledOnce();
    expect(resumeHookMock).toHaveBeenCalledOnce();
  });

  it("never reads metadata for a known session address", async () => {
    resumeHookMock.mockResolvedValue({
      runId: "successor",
      get metadata() {
        throw new Error("Metadata must not be read");
      },
    });
    const receipt = await resumeSessionInbox(
      { sessionId: "anchor" },
      { deliveryId: "clear-delivery", kind: "clear" },
    );
    await expect(receipt.sessionId).resolves.toBe("anchor");
  });

  it("does not substitute the executor for missing session identity", async () => {
    resumeHookMock.mockResolvedValue({ runId: "successor", metadata: Promise.resolve(undefined) });
    const receipt = await resumeSessionInbox("alias", {
      deliveryId: "clear-delivery",
      kind: "clear",
    });
    await expect(receipt.sessionId).rejects.toThrow("command accepted");
    expect(resumeHookMock).toHaveBeenCalledOnce();
  });

  it.each([
    ["reports an owner whose deployment was deleted as stranded", "Deployment not found.", true],
    ["keeps any other key failure an accepted command", "Project not found.", false],
  ])("%s", async (_name, reason, stranded) => {
    getWorldMock.mockResolvedValue({
      ...vercelWorld,
      runs: { get: vi.fn(async (runId: string) => ({ attributes: {}, runId })) },
    });
    const keyFailure = runKeyFailure(reason);
    resumeHookMock.mockResolvedValue({
      runId: "owner-2",
      get metadata() {
        return Promise.reject(keyFailure);
      },
    });

    const receipt = await resumeSessionInbox("channel:alias", {
      kind: "send",
      payload: { message: "Alice asks about the release." },
    });
    const failure = await receipt.sessionId.catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(
      stranded ? StrandedSessionOwnerError : AcceptedSessionIdentityError,
    );
    if (stranded) expect(failure).toMatchObject({ ownerRunId: "owner-2" });
    expect(resumeHookMock).toHaveBeenCalledOnce();
  });

  it("delivers to the live replacement of an owner whose deployment was deleted", async () => {
    resumeHookMock
      .mockRejectedValueOnce(runKeyFailure("Deployment not found."))
      .mockResolvedValueOnce(sessionHook("replacement", "channel:alias", { sessionId: "fresh" }));
    getHookByTokenMock.mockResolvedValue(
      sessionHook("replacement", "channel:alias", { sessionId: "fresh" }),
    );

    const receipt = await resumeSessionInbox("channel:alias", {
      kind: "send",
      payload: { message: "Alice adds the rollout date." },
    });

    expect(receipt.ownerRunId).toBe("replacement");
    await expect(receipt.sessionId).resolves.toBe("fresh");
    expect(resumeHookMock).toHaveBeenCalledTimes(2);
  });

  it("refuses a retired owner before committing the command", async () => {
    getWorldMock.mockResolvedValue(singleDeploymentWorld("0.0.1"));

    const refusal = await resumeSessionInbox("channel:alias", {
      kind: "send",
      payload: { message: "Alice follows up." },
    }).catch((error: unknown) => error);

    expect(refusal).toBeInstanceOf(StrandedSessionOwnerError);
    expect(refusal).toMatchObject({ eveVersion: "0.0.1", ownerRunId: "owner-2" });
    await expect((refusal as StrandedSessionOwnerError).hook?.metadata).resolves.toEqual({
      sessionId: "session-1",
    });
    expect(resumeHookMock).not.toHaveBeenCalled();
  });

  it("refuses an owner that recorded no eve version as retired", async () => {
    getWorldMock.mockResolvedValue(singleDeploymentWorld(undefined));

    const refusal = await resumeSessionInbox("channel:alias", {
      kind: "send",
      payload: { message: "Alice follows up." },
    }).catch((error: unknown) => error);

    expect(refusal).toBeInstanceOf(StrandedSessionOwnerError);
    expect(refusal).toMatchObject({ eveVersion: undefined, ownerRunId: "owner-2" });
    expect(resumeHookMock).not.toHaveBeenCalled();
  });

  it("refuses a pre-1.0 owner reached through its legacy inbox address", async () => {
    getWorldMock.mockResolvedValue(singleDeploymentWorld("0.50.0"));
    getHookByTokenMock.mockImplementation(async (token: string) => {
      if (token.startsWith(sessionInboxHookToken(""))) throw new HookNotFoundError(token);
      return sessionHook("wrun_pre_v1", token, { sessionInboxWireVersion: 7 });
    });
    resumeHookMock.mockImplementation(async (token: string) => {
      if (token.startsWith(sessionInboxHookToken(""))) throw new HookNotFoundError(token);
      return sessionHook("wrun_pre_v1", token, { sessionInboxWireVersion: 7 });
    });

    const refusal = await resumeSessionInbox("slack:C1:1700000000.000100", {
      kind: "send",
      payload: { message: "Alice follows up after the upgrade." },
    }).catch((error: unknown) => error);

    expect(refusal).toBeInstanceOf(StrandedSessionOwnerError);
    expect(refusal).toMatchObject({ eveVersion: "0.50.0", ownerRunId: "wrun_pre_v1" });
    expect(resumeHookMock).not.toHaveBeenCalledWith(
      "slack:C1:1700000000.000100",
      expect.anything(),
    );
  });

  it("treats a pre-0.45 owner reached through its legacy inbox address as not found", async () => {
    const world = singleDeploymentWorld("0.40.0");
    getWorldMock.mockResolvedValue(world);
    getHookByTokenMock.mockImplementation(async (token: string) => {
      if (token.startsWith(sessionInboxHookToken(""))) throw new HookNotFoundError(token);
      return sessionHook("wrun_pre_v045", token, {});
    });
    resumeHookMock.mockImplementation(async (token: string) => {
      throw new HookNotFoundError(token);
    });

    const refusal = await resumeSessionInbox("slack:C1:1600000000.000100", {
      kind: "send",
      payload: { message: "Alice follows up on an old thread." },
    }).catch((error: unknown) => error);

    expect(HookNotFoundError.is(refusal)).toBe(true);
    expect(world.runs.get).not.toHaveBeenCalled();
  });
});

function runKeyFailure(reason: string) {
  return Object.assign(
    new Error(
      `Failed to fetch run key for owner-2 (deployment dpl_old): HTTP 404 Not Found — {"error":{"code":"not_found","message":"${reason}"}}`,
    ),
    { name: "RunKeyFetchError", status: 404 },
  );
}

describe("remembering a continuation's owner", () => {
  const guardedWorld = { capabilities: { deploymentAffinity: true, resolvedHookResume: true } };
  function routableHook(runId: string, token: string, sessionId: string) {
    return {
      createdAt: new Date("2026-11-01T00:00:00Z"),
      environment: "preview",
      hookId: `hook-${runId}`,
      metadata: Promise.resolve({ sessionId }),
      ownerId: "team_test",
      projectId: "prj_test",
      resumeContext: {
        deploymentId: "dpl_test",
        encryptionPublicKey: "public-key",
        workflowName: "session",
      },
      runId,
      token,
    };
  }
  const send = { kind: "send", payload: { message: "Alice follows up in the thread." } } as const;

  it("resumes the owner it resolved before without a lookup", async () => {
    getWorldMock.mockResolvedValue(guardedWorld);
    const token = sessionInboxHookToken("slack:remembered");
    const { metadata: _metadata, ...descriptor } = routableHook("owner-1", token, "session-1");
    resumeHookMock
      .mockResolvedValueOnce(routableHook("owner-1", token, "session-1"))
      .mockResolvedValueOnce({ ...descriptor, metadata: Promise.resolve(undefined) });
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect((await resumeSessionInbox("slack:remembered", send)).sessionId).resolves.toBe(
        "session-1",
      );
    }
    expect(resumeHookMock.mock.calls.map(([target]) => target)).toEqual([token, descriptor]);
  });

  it("reports a remembered owner whose deployment was deleted as stranded", async () => {
    getWorldMock.mockResolvedValue({
      ...guardedWorld,
      getEncryptionKeyForRun: vi.fn().mockRejectedValue(runKeyFailure("Deployment not found.")),
      runs: { get: vi.fn(async (runId: string) => ({ attributes: {}, runId })) },
    });
    const token = sessionInboxHookToken("slack:deleted");
    const { metadata: _metadata, ...descriptor } = routableHook("owner-1", token, "session-1");
    resumeHookMock
      .mockResolvedValueOnce(routableHook("owner-1", token, "session-1"))
      .mockResolvedValueOnce({ ...descriptor, metadata: Promise.resolve(undefined) });
    await expect((await resumeSessionInbox("slack:deleted", send)).sessionId).resolves.toBe(
      "session-1",
    );
    const receipt = await resumeSessionInbox("slack:deleted", send);
    await expect(receipt.sessionId).rejects.toBeInstanceOf(StrandedSessionOwnerError);
    expect(resumeHookMock.mock.calls[1]?.[0]).toEqual(descriptor);
  });

  it.each([
    [
      "reports a sealed-box reset owner whose deployment was deleted as stranded",
      "Deployment not found.",
      true,
    ],
    ["keeps an accepted sealed-box reset on any other key error", "Project not found.", false],
  ])("%s", async (_name, reason, stranded) => {
    const world = {
      ...guardedWorld,
      getEncryptionKeyForRun: vi.fn().mockRejectedValue(runKeyFailure(reason)),
      runs: {
        get: vi.fn(async (runId: string) => ({ attributes: {}, deploymentId: "dpl_old", runId })),
      },
    };
    getWorldMock.mockResolvedValue(world);
    const token = sessionInboxHookToken(sessionCommandHookToken("session-reset"));
    resumeHookMock.mockResolvedValue(routableHook("owner-2", token, "session-reset"));

    const receipt = await resumeSessionInbox(
      { sessionId: "session-reset" },
      { deliveryId: "reset-1", kind: "reset" },
    );
    if (stranded) {
      await expect(receipt.sessionId).rejects.toBeInstanceOf(StrandedSessionOwnerError);
    } else {
      await expect(receipt.sessionId).resolves.toBe("session-reset");
    }
    expect(world.getEncryptionKeyForRun).toHaveBeenCalledWith("owner-2", {
      deploymentId: "dpl_test",
    });
  });

  it("reports a start-hook-only session on a deleted deployment as stranded on reset", async () => {
    const startToken = sessionInboxHookToken("channel:start-only");
    const world = {
      ...guardedWorld,
      hooks: {
        get: vi.fn().mockResolvedValue({
          hookId: "start-hook-1",
          runId: "wrun_start_only",
          token: startToken,
        }),
      },
      runs: {
        get: vi
          .fn()
          .mockResolvedValue({ attributes: {}, deploymentId: "dpl_old", runId: "wrun_start_only" }),
      },
    };
    getWorldMock.mockResolvedValue(world);
    resumeHookMock
      .mockRejectedValueOnce(
        new HookNotFoundError(sessionInboxHookToken("eve:session:wrun_start_only")),
      )
      .mockRejectedValueOnce(runKeyFailure("Deployment not found."));

    await expect(
      resumeSessionInbox(
        { sessionId: "wrun_start_only" },
        { deliveryId: "reset-start-1", kind: "reset" },
      ),
    ).rejects.toBeInstanceOf(StrandedSessionOwnerError);
  });

  it("reports a sealed-box start-hook-only session on a deleted deployment as stranded on reset", async () => {
    const startToken = sessionInboxHookToken("channel:start-sealed");
    const world = {
      ...guardedWorld,
      getEncryptionKeyForRun: vi.fn().mockRejectedValue(runKeyFailure("Deployment not found.")),
      hooks: {
        get: vi.fn().mockResolvedValue({
          hookId: "start-hook-2",
          runId: "wrun_start_sealed",
          token: startToken,
        }),
      },
      runs: {
        get: vi.fn().mockResolvedValue({
          attributes: {},
          deploymentId: "dpl_old",
          runId: "wrun_start_sealed",
        }),
      },
    };
    getWorldMock.mockResolvedValue(world);
    resumeHookMock
      .mockRejectedValueOnce(
        new HookNotFoundError(sessionInboxHookToken("eve:session:wrun_start_sealed")),
      )
      .mockResolvedValueOnce(routableHook("wrun_start_sealed", startToken, "wrun_start_sealed"));

    await expect(
      resumeSessionInbox(
        { sessionId: "wrun_start_sealed" },
        { deliveryId: "reset-start-2", kind: "reset" },
      ),
    ).rejects.toBeInstanceOf(StrandedSessionOwnerError);
    expect(world.getEncryptionKeyForRun).toHaveBeenCalledWith("wrun_start_sealed", {
      deploymentId: "dpl_test",
    });
  });

  it("resolves the owner again after the remembered one refuses", async () => {
    getWorldMock.mockResolvedValue(guardedWorld);
    const token = sessionInboxHookToken("slack:moved");
    const { metadata: _metadata, ...first } = routableHook("owner-1", token, "session-1");
    const { metadata: _successorMetadata, ...successor } = routableHook(
      "owner-2",
      token,
      "session-2",
    );
    resumeHookMock
      .mockResolvedValueOnce(routableHook("owner-1", token, "session-1"))
      .mockRejectedValueOnce(new HookNotFoundError(token))
      .mockResolvedValue(routableHook("owner-2", token, "session-2"));
    for (const expected of ["session-1", "session-2", "session-2"]) {
      await expect((await resumeSessionInbox("slack:moved", send)).sessionId).resolves.toBe(
        expected,
      );
    }
    expect(resumeHookMock.mock.calls.map(([target]) => target)).toEqual([
      token,
      first,
      token,
      successor,
    ]);
  });

  it("forgets a refused owner even when no caller reads the session", async () => {
    getWorldMock.mockResolvedValue(guardedWorld);
    const token = sessionInboxHookToken("slack:handed-off");
    const { metadata: _metadata, ...first } = routableHook("owner-1", token, "session-1");
    resumeHookMock
      .mockResolvedValueOnce(routableHook("owner-1", token, "session-1"))
      .mockRejectedValueOnce(new HookNotFoundError(token))
      .mockResolvedValue(routableHook("owner-2", token, "session-2"));
    await (
      await resumeSessionInbox("slack:handed-off", send)
    ).sessionId;
    await resumeSessionInbox("slack:handed-off", send);
    await resumeSessionInbox("slack:handed-off", send);
    expect(resumeHookMock.mock.calls.map(([target]) => target)).toEqual([
      token,
      first,
      token,
      token,
    ]);
  });

  it("reuses the hook cached by resolveSessionInbox on the next resume", async () => {
    getWorldMock.mockResolvedValue(guardedWorld);
    const token = sessionInboxHookToken("slack:resolved-then-sent");
    const hook = routableHook("owner-1", token, "session-1");
    const { metadata: _metadata, ...cached } = hook;
    getHookByTokenMock.mockResolvedValueOnce(hook);
    resumeHookMock.mockResolvedValueOnce(hook);

    await expect(resolveSessionInbox("slack:resolved-then-sent")).resolves.toEqual({
      sessionId: "session-1",
    });
    const receipt = await resumeSessionInbox("slack:resolved-then-sent", send);
    await expect(receipt.sessionId).resolves.toBe("session-1");

    expect(getHookByTokenMock).toHaveBeenCalledTimes(1);
    expect(resumeHookMock).toHaveBeenCalledWith(cached, send);
  });

  it("evicts a remembered owner when resolveSessionInbox sees HookNotFoundError", async () => {
    getWorldMock.mockResolvedValue(guardedWorld);
    const token = sessionInboxHookToken("slack:resolved-then-ended");
    const hook = routableHook("owner-1", token, "session-1");
    getHookByTokenMock.mockResolvedValueOnce(hook);
    await resolveSessionInbox("slack:resolved-then-ended");

    getHookByTokenMock.mockRejectedValue(new HookNotFoundError(token));
    await expect(resolveSessionInbox("slack:resolved-then-ended")).rejects.toBeInstanceOf(
      HookNotFoundError,
    );

    resumeHookMock.mockResolvedValueOnce(routableHook("owner-2", token, "session-2"));
    await resumeSessionInbox("slack:resolved-then-ended", send);
    expect(resumeHookMock).toHaveBeenCalledWith(token, send);
  });
});

describe("direct reply owner capability checks", () => {
  const replyCommand = {
    kind: "send",
    payload: { message: "Bob here: your refund went out today." },
    reply: true,
    turnPolicy: "queue",
  } as const;

  it("rejects a reply when a multi-deployment owner lacks direct-reply support", async () => {
    const world = {
      ...vercelWorld,
      runs: {
        get: vi.fn(async (runId: string) => ({
          attributes: { "$eve.version": "1.9.0" },
          runId,
        })),
      },
    };
    getWorldMock.mockResolvedValue(world);

    await expect(
      resumeSessionInbox({ sessionId: "session-old-owner" }, replyCommand),
    ).rejects.toThrow(DIRECT_REPLY_UNSUPPORTED_MESSAGE);
    expect(resumeHookMock).not.toHaveBeenCalled();
  });

  it("accepts and caches a multi-deployment owner that supports direct replies", async () => {
    const token = sessionCommandHookToken("session-direct-ok");
    const hook = sessionHook("owner-direct-ok", token, { sessionId: "session-direct-ok" });
    const world = {
      ...vercelWorld,
      runs: {
        get: vi.fn(async (runId: string) => ({
          attributes: { "$eve.direct_reply": "1" },
          runId,
        })),
      },
    };
    getWorldMock.mockResolvedValue(world);
    getHookByTokenMock.mockResolvedValue(hook);
    resumeHookMock.mockResolvedValue(hook);

    await resumeSessionInbox({ sessionId: "session-direct-ok" }, replyCommand);
    await resumeSessionInbox({ sessionId: "session-direct-ok" }, replyCommand);

    expect(world.runs.get).toHaveBeenCalledOnce();
    expect(resumeHookMock).toHaveBeenCalledTimes(2);
  });

  it("checks the live holder when a remembered owner lacks direct-reply support", async () => {
    const guardedWorld = {
      capabilities: { deploymentAffinity: true, resolvedHookResume: true },
      runs: {
        get: vi.fn(async (runId: string) => ({
          attributes: runId === "owner-upgraded" ? { "$eve.direct_reply": "1" } : {},
          runId,
        })),
      },
    };
    getWorldMock.mockResolvedValue(guardedWorld);
    const token = sessionInboxHookToken(sessionCommandHookToken("session-handoff-reply"));
    const oldHook = {
      createdAt: new Date("2026-11-01T00:00:00Z"),
      environment: "preview",
      hookId: "hook-old",
      metadata: Promise.resolve({ sessionId: "session-handoff-reply" }),
      ownerId: "team_test",
      projectId: "prj_test",
      resumeContext: {
        deploymentId: "dpl_old",
        encryptionPublicKey: "public-key",
        workflowName: "session",
      },
      runId: "owner-pre-reply",
      token,
    };
    const upgradedHook = sessionHook("owner-upgraded", token, {
      sessionId: "session-handoff-reply",
    });

    resumeHookMock.mockResolvedValueOnce(oldHook);
    await (
      await resumeSessionInbox(
        { sessionId: "session-handoff-reply" },
        { kind: "send", payload: { message: "hello" } },
      )
    ).sessionId;

    getHookByTokenMock.mockResolvedValueOnce(upgradedHook);
    resumeHookMock.mockResolvedValueOnce(upgradedHook);
    const receipt = await resumeSessionInbox({ sessionId: "session-handoff-reply" }, replyCommand);
    expect(receipt.ownerRunId).toBe("owner-upgraded");
    expect(resumeHookMock).toHaveBeenNthCalledWith(2, token, replyCommand);
  });

  it("rejects a reply on a start-hook-only session whose owner lacks direct-reply support", async () => {
    const startToken = sessionInboxHookToken("channel:start-only-old");
    const world = {
      ...vercelWorld,
      hooks: {
        get: vi.fn().mockResolvedValue({
          hookId: "start-hook-old",
          runId: "wrun_start_old",
          token: startToken,
        }),
      },
      runs: {
        get: vi.fn().mockResolvedValue({ attributes: {}, runId: "wrun_start_old" }),
      },
    };
    getWorldMock.mockResolvedValue(world);
    getHookByTokenMock.mockRejectedValueOnce(
      new HookNotFoundError(sessionInboxHookToken(sessionCommandHookToken("wrun_start_old"))),
    );

    await expect(resumeSessionInbox({ sessionId: "wrun_start_old" }, replyCommand)).rejects.toThrow(
      DIRECT_REPLY_UNSUPPORTED_MESSAGE,
    );
    expect(resumeHookMock).not.toHaveBeenCalled();
  });

  it("still reports StrandedSessionOwnerError for a retired single-deployment owner on reply", async () => {
    getWorldMock.mockResolvedValue(singleDeploymentWorld("0.0.1"));

    await expect(
      resumeSessionInbox({ sessionId: "session-retired-reply" }, replyCommand),
    ).rejects.toBeInstanceOf(StrandedSessionOwnerError);
    expect(resumeHookMock).not.toHaveBeenCalled();
  });
});

function sessionHook(runId: string, token: string, metadata: Record<string, unknown>) {
  return {
    hookId: `hook-${runId}`,
    metadata: Promise.resolve(metadata),
    runId,
    specVersion: 6,
    token,
  };
}
