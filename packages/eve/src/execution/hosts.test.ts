import { beforeEach, describe, expect, it } from "vitest";

import {
  cancelRoutedRun,
  installDurableHost,
  installedDurableHost,
  installedSubscriptionOwners,
  isRetriedStep,
  registerHost,
  registerInProcessSubscriptions,
  registerSessionLineStore,
  resumeRoutedHook,
  resumeRoutedSessionInbox,
  routedRunEnded,
  routedRunLive,
  sessionLineStore,
  sessionSignInCallbacks,
  type DurableHost,
  type HostedRoute,
} from "#execution/hosts.js";
import {
  readSessionRecordHistory,
  readSessionStreamTailIndex,
} from "#execution/session-event-stream.js";
import { resetTestRealm } from "#testing/reset-test-realm.js";
import type { DeliverHookPayload } from "#channel/types.js";
import { sessionCommandHookToken, sessionInboxHookToken } from "#shared/session-inbox-address.js";
import type { SessionLineStore } from "#shared/session-line-store.js";
import { HookNotFoundError } from "#shared/run-errors.js";

function fixedStore(records: readonly unknown[]): SessionLineStore {
  const encoder = new TextEncoder();
  return {
    assertReadable: async () => {},
    readable: (_sessionId, startIndex = 0) =>
      new ReadableStream({
        start(controller) {
          for (const record of records.slice(startIndex))
            controller.enqueue(encoder.encode(`${JSON.stringify(record)}\n`));
          controller.close();
        },
      }),
    tail: async () => records.length - 1,
  };
}

async function readAll(stream: ReadableStream<unknown>): Promise<unknown[]> {
  const records: unknown[] = [];
  for await (const record of stream) records.push(record);
  return records;
}

const delivery: DeliverHookPayload = { kind: "deliver", payloads: [{ message: "Hi" }] };

const durable = {
  reached: [] as string[],
  attempt: undefined as number | undefined,
  callbackBaseUrl: undefined as string | undefined,
};

function durableHost(name: string): DurableHost {
  return {
    name,
    deliver: async (to) => {
      if ("hook" in to) durable.reached.push(`resume ${to.hook}`);
      else if ("session" in to)
        durable.reached.push(
          `inbox ${typeof to.session === "string" ? to.session : to.session.sessionId}`,
        );
    },
    runStatus: async (runId) => {
      if (runId === "run-gone") throw new HookNotFoundError(runId);
      if (runId === "run-unreadable") throw new Error("the World is down");
      return runId === "run-done" ? "completed" : "running";
    },
    cancelRun: async (runId) => {
      durable.reached.push(`cancel ${runId}`);
    },
    lineStore: fixedStore([{ line: "kept by the durable host" }]),
    stepAttempt: () => durable.attempt,
    callbackBaseUrl: () => durable.callbackBaseUrl,
    createRuntime: () => {
      throw new Error("no runtime in this test");
    },
    subscriptions: {
      start: async () => undefined,
      find: async () => undefined,
      retire: async (bindingId) => {
        durable.reached.push(`retire ${bindingId}`);
        return true;
      },
      emit: async () => false,
      deliver: async () => false,
    },
  };
}

describe("the hosts in a realm", () => {
  beforeEach(() => {
    resetTestRealm();
    durable.reached = [];
    durable.attempt = undefined;
    durable.callbackBaseUrl = undefined;
  });

  it("without a durable host, an id no route holds is gone and no step is a retry", async () => {
    await expect(resumeRoutedHook("hook-alice", {})).rejects.toThrow(HookNotFoundError);
    await expect(routedRunLive("run-bob")).resolves.toBe(false);
    await expect(routedRunEnded("run-bob")).resolves.toBe(true);
    expect(isRetriedStep()).toBe(false);
    expect(installedDurableHost()).toBeUndefined();
    expect(() => sessionLineStore("session-alice")).toThrow(
      'No host in this realm holds session "session-alice".',
    );
  });

  it("keeps the first durable host, and refuses a different one", () => {
    installDurableHost(durableHost("durable"));
    installDurableHost(durableHost("durable"));
    expect(() => installDurableHost(durableHost("other"))).toThrow(
      `This realm's durable host is "durable"; "other" can't replace it.`,
    );
    expect(installedDurableHost()?.name).toBe("durable");
  });

  it("reads whether the step running now is a retry from the durable host", () => {
    installDurableHost(durableHost("durable"));
    durable.attempt = 1;
    expect(isRetriedStep()).toBe(false);
    durable.attempt = 2;
    expect(isRetriedStep()).toBe(true);
    durable.attempt = undefined;
    expect(isRetriedStep()).toBe(false);
  });

  it("asks the route running a session how it's called back, and the durable host for others", () => {
    installDurableHost(durableHost("durable"));
    const deliver: DurableHost["deliver"] = async () => {};
    const release = registerHost({
      deliver: async () => undefined,
      runEnded: () => undefined,
      cancelRun: () => undefined,
      signInCallbacks: (sessionId) =>
        sessionId === "session-alice"
          ? { callbackBaseUrl: "http://alice.example", deliver }
          : undefined,
    });
    try {
      expect(sessionSignInCallbacks("session-alice")).toEqual({
        callbackBaseUrl: "http://alice.example",
        deliver,
      });
      expect(sessionSignInCallbacks("session-bob")).toBeUndefined();
      durable.callbackBaseUrl = "https://bob.example";
      expect(sessionSignInCallbacks("session-bob")?.callbackBaseUrl).toBe("https://bob.example");
    } finally {
      durable.callbackBaseUrl = undefined;
      release();
    }
  });

  it("asks the routes first, and the durable host for what no route holds", async () => {
    installDurableHost(durableHost("durable"));
    const delivered: string[] = [];
    const route: HostedRoute = {
      deliver: async (token) => {
        if (token === "hook-gone") return "gone";
        if (token === sessionInboxHookToken(sessionCommandHookToken("session-alice"))) {
          delivered.push("inbox session-alice");
          return "delivered";
        }
        if (token !== "hook-held") return undefined;
        delivered.push(token);
        return "delivered";
      },
      runEnded: (runId) => (runId === "run-held" ? true : undefined),
      cancelRun: (runId) =>
        runId === "run-held" ? true : runId === "run-held-ended" ? false : undefined,
    };
    const release = registerHost(route);
    try {
      await resumeRoutedHook("hook-held", {});
      await expect(resumeRoutedHook("hook-gone", {})).rejects.toThrow(HookNotFoundError);
      await expect(routedRunEnded("run-held")).resolves.toBe(true);
      await expect(routedRunLive("run-held")).resolves.toBe(false);
      await expect(cancelRoutedRun("run-held", "stop")).resolves.toBe(true);
      await expect(cancelRoutedRun("run-held-ended", "stop")).resolves.toBe(false);
      await resumeRoutedSessionInbox({ sessionId: "session-alice" }, delivery);
      expect(delivered).toEqual(["hook-held", "inbox session-alice"]);
      expect(durable.reached).toEqual([]);

      await resumeRoutedHook("hook-durable", {});
      await expect(cancelRoutedRun("run-durable", "stop")).resolves.toBe(true);
      await resumeRoutedSessionInbox({ sessionId: "session-bob" }, delivery);
      expect(durable.reached).toEqual([
        "resume hook-durable",
        "cancel run-durable",
        "inbox session-bob",
      ]);
    } finally {
      release();
    }
  });

  it("reads a durable run's end and liveness from its status", async () => {
    installDurableHost(durableHost("durable"));
    await expect(routedRunEnded("run-done")).resolves.toBe(true);
    await expect(routedRunEnded("run-open")).resolves.toBe(false);
    await expect(routedRunEnded("run-gone")).resolves.toBe(true);
    await expect(routedRunEnded("run-unreadable")).rejects.toThrow("the World is down");
    await expect(routedRunLive("run-open")).resolves.toBe(true);
    await expect(routedRunLive("run-gone")).resolves.toBe(false);
    await expect(routedRunLive("run-unreadable")).resolves.toBe(true);
  });

  it("reads a registered session from its store, and the durable host's once released", async () => {
    installDurableHost(durableHost("durable"));
    const store = fixedStore([{ line: "Alice" }, { line: "Bob" }]);
    const release = registerSessionLineStore("session-alice", store);
    try {
      expect(sessionLineStore("session-alice")).toBe(store);
      await expect(readSessionStreamTailIndex("session-alice")).resolves.toBe(1);
      await expect(readAll(readSessionRecordHistory("session-alice", -1))).resolves.toEqual([
        { line: "Bob" },
      ]);
    } finally {
      release();
    }
    await expect(readAll(readSessionRecordHistory("session-alice", 0))).resolves.toEqual([
      { line: "kept by the durable host" },
    ]);
  });

  it("refuses a second store for the same session", () => {
    const release = registerSessionLineStore("session-alice", fixedStore([]));
    try {
      expect(() => registerSessionLineStore("session-alice", fixedStore([]))).toThrow(
        'Session "session-alice" already has a line store.',
      );
    } finally {
      release();
    }
  });

  it("tracks in-process subscription owners through eve.hosts and clears them on resetTestRealm", () => {
    const host = durableHost("durable");
    installDurableHost(host);
    expect(installedSubscriptionOwners()).toBe(host.subscriptions);

    const localOwners = {
      deliver: async () => true,
      emit: async () => true,
      find: async () => undefined,
      retire: async () => true,
      retireSession: async () => {},
      start: async () => undefined,
    };
    const restore = registerInProcessSubscriptions(localOwners);
    expect(installedSubscriptionOwners()).toBe(localOwners);
    expect(
      (globalThis as Record<PropertyKey, unknown>)[Symbol.for("eve.in-process-subscriptions")],
    ).toBeUndefined();

    restore();
    expect(installedSubscriptionOwners()).toBe(host.subscriptions);

    registerInProcessSubscriptions(localOwners);
    resetTestRealm();
    expect(installedSubscriptionOwners()).toBeUndefined();
  });
});
