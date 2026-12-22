import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ContextContainer } from "#context/container.js";
import {
  PendingDataPublicationsKey,
  PendingSandboxStoppedKey,
  SessionIdKey,
} from "#context/keys.js";
import {
  installDurableHost,
  registerSessionLineStore,
  type DurableHost,
} from "#execution/hosts.js";
import {
  commitSessionStep,
  openSessionEventPublisher,
  publishTerminalSessionEvent,
} from "#execution/publish-session-events.js";
import { commitOf, transition } from "#harness/session-machine/commit.js";
import { enterSessionProjection } from "#harness/session-machine/current.js";
import { workflowStorage } from "#hosts/runtime/workflow-host.js";
import { ChannelKey } from "#runtime/sessions/runtime-context-keys.js";
import type { SessionLineStore } from "#shared/session-line-store.js";
import { resetTestRealm } from "#testing/reset-test-realm.js";
import { createTestSessionState } from "#testing/session-state.js";

function emptyLineStore(): SessionLineStore {
  return {
    assertReadable: async () => {},
    readable: () =>
      new ReadableStream({
        start(controller) {
          controller.close();
        },
      }),
    tail: async () => -1,
  };
}

function fakeWorkflowHost(): DurableHost {
  return {
    callbackBaseUrl: () => undefined,
    cancelRun: async () => {},
    createRuntime: () => {
      throw new Error("no runtime");
    },
    deliver: async () => {},
    lineStore: emptyLineStore(),
    name: "workflow",
    runStatus: async () => "running",
    stepAttempt: () => undefined,
    subscriptions: {
      deliver: async () => false,
      emit: async () => false,
      find: async () => undefined,
      retire: async () => false,
      start: async () => undefined,
    },
  };
}

function captureWritable(): {
  readonly chunks: string[];
  readonly writable: WritableStream<Uint8Array>;
} {
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  const writable = new WritableStream<Uint8Array>({
    write(chunk) {
      chunks.push(decoder.decode(chunk));
    },
  });
  return { chunks, writable };
}

const target = () => ({
  serializedContext: {},
  sessionState: createTestSessionState(),
  sessionWritable: new WritableStream<Uint8Array>(),
  rerun: false,
});
it("rejects overlapping turn snapshots before restoring or publishing", async () => {
  await expect(
    commitSessionStep(
      target(),
      (view) => [
        transition({ turn: { ...view.turn }, events: [] }),
        transition({ turn: { ...view.turn }, events: [] }),
      ],
      { origin: "relayed" },
    ),
  ).rejects.toThrow("must not overlap");
});
it("rejects overlapping sign-in snapshots before restoring or publishing", async () => {
  await expect(
    commitSessionStep(
      target(),
      (view) => [
        transition({ turn: view.turn, events: [], signIns: [] }),
        transition({ turn: view.turn, events: [], signIns: [] }),
      ],
      { origin: "relayed" },
    ),
  ).rejects.toThrow("must not overlap");
});
it("allows a batch of unchanged transitions", async () => {
  const state = target();
  await expect(
    commitSessionStep(
      state,
      (view) => [
        transition({ turn: view.turn, events: [] }),
        transition({ turn: view.turn, events: [] }),
      ],
      { origin: "relayed" },
    ),
  ).resolves.toEqual({
    serializedContext: state.serializedContext,
    sessionState: state.sessionState,
  });
});

it("rejects a changed turn followed by the original turn snapshot", async () => {
  await expect(
    commitSessionStep(
      target(),
      (view) => [
        transition({ turn: { ...view.turn }, events: [] }),
        transition({ turn: view.turn, events: [] }),
      ],
      { origin: "relayed" },
    ),
  ).rejects.toThrow("must not overlap");
});

describe("publishTerminalSessionEvent", () => {
  beforeEach(() => {
    resetTestRealm();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetTestRealm();
  });

  it("skips the workflow anchor key check for sessions with a registered in-process line store", async () => {
    installDurableHost(fakeWorkflowHost());
    const anchorSpy = vi
      .spyOn(workflowStorage, "assertSessionAnchorKeyAvailable")
      .mockRejectedValue(new Error("workflow anchor check must not run for in-process sessions"));
    const releaseStore = registerSessionLineStore("session_in_process", emptyLineStore());
    const { chunks, writable } = captureWritable();
    try {
      await publishTerminalSessionEvent({
        ending: { outcome: "completed" },
        serializedContext: { "eve.sessionId": "session_in_process" },
        sessionWritable: writable,
      });
      expect(anchorSpy).not.toHaveBeenCalled();
      expect(chunks.join("")).toContain('"type":"session.ended"');
    } finally {
      releaseStore();
    }
  });

  it("checks the workflow anchor key when the workflow host owns the session", async () => {
    installDurableHost(fakeWorkflowHost());
    const anchorSpy = vi
      .spyOn(workflowStorage, "assertSessionAnchorKeyAvailable")
      .mockRejectedValue(new Error("workflow anchor check reached"));
    const { writable } = captureWritable();
    await expect(
      publishTerminalSessionEvent({
        ending: { outcome: "completed" },
        serializedContext: { "eve.sessionId": "session_workflow_owned" },
        sessionWritable: writable,
      }),
    ).rejects.toThrow("workflow anchor check reached");
    expect(anchorSpy).toHaveBeenCalledWith("session_workflow_owned");
  });
});

describe("openSessionEventPublisher sandbox.stopped reconciliation", () => {
  it("reconciles orphaned trailing sandbox.stopped and data.emitted lines during step replay", async () => {
    const ctx = new ContextContainer();
    ctx.set(SessionIdKey, "session-replay");
    ctx.set(ChannelKey, { kind: "http", state: {} } as never);
    enterSessionProjection(ctx, undefined);

    const { chunks, writable } = captureWritable();
    const publisher = openSessionEventPublisher({
      ctx,
      origin: "own",
      orphaned: [
        {
          line: {
            at: "2026-10-09T00:00:00.000Z",
            facts: [{ data: {}, type: "session.started" }],
          },
          position: 0,
        },
        {
          line: {
            at: "2026-10-09T00:00:01.000Z",
            facts: [
              {
                data: {
                  provider: "vercel",
                  reason: "requested",
                  usage: { activeCpuMs: 50, durationMs: 1_000, providerSessionId: "sbx_1" },
                },
                type: "sandbox.stopped",
              },
            ],
          },
          position: 1,
        },
        {
          line: {
            at: "2026-10-09T00:00:02.000Z",
            facts: [
              {
                data: { kind: "summary", value: { ok: true } },
                type: "data.emitted",
              },
            ],
          },
          position: 2,
        },
      ],
      sessionWritable: writable,
    });

    await publisher.emit(commitOf([{ data: {}, type: "session.started" }]));
    await publisher.emit(commitOf([{ data: { outcome: "completed" }, type: "session.ended" }]));
    await publisher.release();

    expect(chunks.join("")).toContain('"type":"session.ended"');
    expect(chunks.join("")).not.toContain('"type":"sandbox.stopped"');
  });

  it("drains data emitted after sandbox.stopped publications in the same flush", async () => {
    const ctx = new ContextContainer();
    ctx.set(SessionIdKey, "session-drain");
    ctx.set(ChannelKey, { kind: "http", state: {} } as never);
    enterSessionProjection(ctx, undefined);

    const { chunks, writable } = captureWritable();
    const publisher = openSessionEventPublisher({
      ctx,
      origin: "own",
      sessionWritable: writable,
    });

    await publisher.emit(commitOf([{ data: {}, type: "session.started" }]));
    ctx.setVirtualContext(PendingSandboxStoppedKey, [
      {
        provider: "vercel",
        reason: "requested",
        usage: { activeCpuMs: 50, durationMs: 1_000, providerSessionId: "sbx_drain" },
      },
    ]);
    ctx.setVirtualContext(PendingDataPublicationsKey, [{ data: { kind: "before", value: 1 } }]);

    const originalSet = ctx.setVirtualContext.bind(ctx);
    let queuedFromSandbox = false;
    vi.spyOn(ctx, "setVirtualContext").mockImplementation(originalSet);
    const emitSpy = publisher.emit;
    const origWrite = chunks.push.bind(chunks);
    chunks.push = ((...items: string[]) => {
      const count = origWrite(...items);
      if (!queuedFromSandbox && items.some((item) => item.includes('"type":"sandbox.stopped"'))) {
        queuedFromSandbox = true;
        const pending = ctx.get(PendingDataPublicationsKey) ?? [];
        pending.push({ data: { kind: "from-sandbox-hook", value: 2 } });
        originalSet(PendingDataPublicationsKey, pending);
      }
      return count;
    }) as typeof chunks.push;

    const written = await emitSpy(
      commitOf([{ data: { kind: "trigger", value: 0 }, type: "data.emitted" }]),
    );
    await publisher.dispatcher.react(written);
    await publisher.release();

    const text = chunks.join("");
    expect(text).toContain('"kind":"before"');
    expect(text).toContain('"type":"sandbox.stopped"');
    expect(text).toContain('"kind":"from-sandbox-hook"');
  });
});
