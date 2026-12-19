import { afterEach, describe, expect, it, vi } from "vitest";

import { HookConflictError } from "#compiled/@workflow/errors/index.js";
import {
  createHook,
  createWebhook,
  lock,
  rateLimit,
  sleep,
} from "#internal/workflow-build/workflow-core-shim.js";

const WORKFLOW_LOCK = Symbol.for("WORKFLOW_LOCK");
const WORKFLOW_RATE_LIMIT = Symbol.for("WORKFLOW_RATE_LIMIT");
const WORKFLOW_SLEEP = Symbol.for("WORKFLOW_SLEEP");
const workflowGlobal = globalThis as typeof globalThis & Record<symbol, unknown>;
const originalLock = workflowGlobal[WORKFLOW_LOCK];
const originalRateLimit = workflowGlobal[WORKFLOW_RATE_LIMIT];
const originalSleep = workflowGlobal[WORKFLOW_SLEEP];

afterEach(() => {
  if (originalLock === undefined) {
    delete workflowGlobal[WORKFLOW_LOCK];
  } else {
    workflowGlobal[WORKFLOW_LOCK] = originalLock;
  }
  if (originalRateLimit === undefined) {
    delete workflowGlobal[WORKFLOW_RATE_LIMIT];
  } else {
    workflowGlobal[WORKFLOW_RATE_LIMIT] = originalRateLimit;
  }
  if (originalSleep === undefined) {
    delete workflowGlobal[WORKFLOW_SLEEP];
  } else {
    workflowGlobal[WORKFLOW_SLEEP] = originalSleep;
  }
});

describe("workflow core shim lock", () => {
  it("forwards lock key and options to the workflow VM implementation", async () => {
    const slot = { key: "exporter", concurrency: 1, fencingToken: 7 };
    const lockImpl = vi.fn(async () => slot);
    workflowGlobal[WORKFLOW_LOCK] = lockImpl;
    const options = { concurrency: 1, lease: "10m" };

    await expect(lock("exporter", options)).resolves.toBe(slot);
    expect(lockImpl).toHaveBeenCalledExactlyOnceWith("exporter", options);
  });

  it("rejects use outside a workflow body with a rejected promise even when options are invalid", async () => {
    delete workflowGlobal[WORKFLOW_LOCK];

    await expect(lock("exporter", { allowReservedKey: true })).rejects.toThrow(
      "`lock()` can only be called inside a workflow function",
    );
  });

  it("rejects allowReservedKey and unknown options with a rejected promise before reaching the workflow VM", async () => {
    const lockImpl = vi.fn(async () => ({}));
    workflowGlobal[WORKFLOW_LOCK] = lockImpl;

    await expect(lock("$reserved", { allowReservedKey: true })).rejects.toThrow(
      "lock(): unknown option. The options are concurrency and lease.",
    );
    expect(lockImpl).not.toHaveBeenCalled();
  });
});

describe("workflow core shim rateLimit", () => {
  it("forwards rate limit options to the workflow VM implementation", async () => {
    const rateLimitImpl = vi.fn(async () => {});
    workflowGlobal[WORKFLOW_RATE_LIMIT] = rateLimitImpl;
    const options = { key: "openai", limit: 60, period: "1m", burst: 10 };

    await expect(rateLimit(options)).resolves.toBeUndefined();
    expect(rateLimitImpl).toHaveBeenCalledExactlyOnceWith(options);
  });

  it("rejects use outside a workflow body", () => {
    delete workflowGlobal[WORKFLOW_RATE_LIMIT];

    expect(() => rateLimit({ key: "openai", limit: 60, period: "1m" })).toThrow(
      "`rateLimit()` can only be called inside a workflow function",
    );
  });
});

describe("workflow core shim sleep", () => {
  it("forwards durable durations to the workflow VM implementation", async () => {
    const sleepImpl = vi.fn(async () => {});
    workflowGlobal[WORKFLOW_SLEEP] = sleepImpl;

    await expect(sleep(2_500)).resolves.toBeUndefined();
    expect(sleepImpl).toHaveBeenCalledExactlyOnceWith(2_500);
  });

  it("rejects use outside a workflow body", () => {
    delete workflowGlobal[WORKFLOW_SLEEP];

    expect(() => sleep(2_500)).toThrow("`sleep()` can only be called inside a workflow function");
  });
});

describe("workflow core shim webhooks", () => {
  afterEach(() => vi.unstubAllGlobals());

  function installHook() {
    const hook = { token: "generated/token", getConflict: vi.fn() };
    const create = vi.fn(() => hook);
    vi.stubGlobal(Symbol.for("WORKFLOW_CREATE_HOOK"), create);
    vi.stubGlobal(Symbol.for("WORKFLOW_CONTEXT"), { url: "https://agent.example" });
    return { create, hook };
  }

  it("creates a publicly resumable webhook with an encoded generated token", () => {
    const { create, hook } = installHook();
    const webhook = createWebhook();
    expect(webhook).toBe(hook);
    expect(webhook.url).toBe(
      "https://agent.example/.well-known/workflow/v1/webhook/generated%2Ftoken",
    );
    expect(create).toHaveBeenCalledExactlyOnceWith({ isWebhook: true, metadata: undefined });
  });

  it.each(["manual", new Response("accepted", { status: 202 })])(
    "preserves the webhook response mode as hook metadata",
    (respondWith) => {
      const { create } = installHook();
      createWebhook({ respondWith });
      expect(create).toHaveBeenCalledExactlyOnceWith({
        isWebhook: true,
        metadata: { respondWith },
      });
    },
  );

  it("rejects authored tokens before creating a public hook", () => {
    const { create } = installHook();
    expect(() => createWebhook({ token: "predictable" })).toThrow("does not accept a `token`");
    expect(create).not.toHaveBeenCalled();
  });
});

describe("workflow core shim hook failures", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    new HookConflictError("occupied"),
    Object.assign(new Error("Registration failed"), { conflictingRunId: "wrun_other" }),
  ])("preserves a registration failure without a known conflict owner: %s", async (error) => {
    vi.stubGlobal(Symbol.for("WORKFLOW_CREATE_HOOK"), () => ({
      getConflict: () => Promise.reject(error),
    }));

    await expect(createHook().getConflict()).rejects.toBe(error);
  });
});
