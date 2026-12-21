import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  installDurableHost,
  registerSessionLineStore,
  type DurableHost,
} from "#execution/hosts.js";
import {
  commitSessionStep,
  publishTerminalSessionEvent,
} from "#execution/publish-session-events.js";
import { transition } from "#harness/session-machine/commit.js";
import { workflowStorage } from "#hosts/runtime/workflow-host.js";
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
