import { describe, expect, it, vi } from "vitest";

import { createTestAgentInfoResult } from "#internal/testing/agent-info-fixture.js";
import type { SessionHandle } from "#shared/session.js";

import type { CommandLifecycle } from "../../shutdown.js";
import type { AgentTUIConversationView } from "./conversation-view.js";
import { interruptedError } from "./errors.js";
import { EveTUIRunner, type AgentTUIAgentHeader, type AgentTUIRenderer } from "./runner.js";
import { createStubSessionHandle, replyEvents } from "./test/stub-session.js";

function sampleAgentInfo(name = "weather-agent") {
  return createTestAgentInfoResult({
    agentRoot: `/tmp/${name}/agent`,
    appRoot: `/tmp/${name}`,
    modelId: "openai/gpt-5",
    name,
  });
}

function createFakeSessionHandle(replyText: string): {
  readonly handle: SessionHandle;
  readonly sentMessages: string[];
} {
  const sentMessages: string[] = [];
  const handle = createStubSessionHandle({
    id: "sess_async_1",
    onSend: ({ message }) => {
      sentMessages.push(typeof message === "string" ? message : "");
    },
    respond: replyEvents(replyText),
  });
  return { handle, sentMessages };
}

describe("EveTUIRunner async boot", () => {
  it("mounts the prompt immediately while compiling and populates agentInfo once ready", async () => {
    const serverReady = Promise.withResolvers<void>();
    const inputPromptOpened = Promise.withResolvers<void>();
    const releaseExit = Promise.withResolvers<void>();
    const info = sampleAgentInfo("weather-agent");
    const readAgentInfo = vi.fn(async () => info);
    const phases: Array<string | undefined> = [];
    const headers: AgentTUIAgentHeader[] = [];
    let exit = false;

    const renderer: AgentTUIRenderer = {
      exitRequested: () => exit,
      readInput: vi.fn(async () => {
        inputPromptOpened.resolve();
        await releaseExit.promise;
        exit = true;
        return undefined;
      }),
      renderAgentHeader: (header) => headers.push(header),
      setStartupPhase: (phase) => phases.push(phase),
    };

    const runner = new EveTUIRunner({
      createSession: vi.fn(async () => createFakeSessionHandle("ok").handle),
      name: "Weather Agent",
      readAgentInfo,
      renderer,
      serverReady: serverReady.promise,
      serverUrl: "http://127.0.0.1:2000",
    });

    const runPromise = runner.run();
    await inputPromptOpened.promise;

    expect(phases).toEqual(["compiling"]);
    expect(readAgentInfo).not.toHaveBeenCalled();
    expect(headers).toHaveLength(1);
    expect(headers[0]?.info).toBeUndefined();

    serverReady.resolve();
    await vi.waitFor(() => {
      expect(headers.at(-1)?.info).toEqual(info);
    });
    expect(readAgentInfo).toHaveBeenCalledOnce();
    expect(phases).toEqual(["compiling", undefined]);

    releaseExit.resolve();
    await runPromise;
  });

  it("queues early messages submitted before server readiness and dispatches them once ready", async () => {
    const serverReady = Promise.withResolvers<void>();
    const secondRead = Promise.withResolvers<void>();
    const replyReceived = Promise.withResolvers<void>();
    const fakeSession = createFakeSessionHandle("Sunny and 72F");
    const createSession = vi.fn(async () => fakeSession.handle);
    const queuedSnapshots: Array<readonly string[]> = [];
    const views: AgentTUIConversationView[] = [];
    let readCount = 0;
    let exit = false;

    const renderer: AgentTUIRenderer = {
      exitRequested: () => exit,
      readInput: vi.fn(async () => {
        readCount += 1;
        if (readCount === 1) {
          return { text: "What is the weather?", type: "submit" as const };
        }
        secondRead.resolve();
        await replyReceived.promise;
        exit = true;
        return undefined;
      }),
      renderConversation: (view) => {
        views.push(view);
        if (JSON.stringify(view).includes("Sunny and 72F")) replyReceived.resolve();
      },
      renderError: vi.fn(),
      setQueuedMessages: (messages) => queuedSnapshots.push([...messages]),
    };

    const runner = new EveTUIRunner({
      createSession,
      name: "Weather Agent",
      readAgentInfo: async () => sampleAgentInfo("weather-agent"),
      renderer,
      serverReady: serverReady.promise,
      serverUrl: "http://127.0.0.1:2000",
    });

    const runPromise = runner.run();
    await secondRead.promise;

    expect(createSession).not.toHaveBeenCalled();
    expect(fakeSession.sentMessages).toEqual([]);
    expect(queuedSnapshots).toEqual([["What is the weather?"]]);

    serverReady.resolve();
    await runPromise;

    expect(createSession).toHaveBeenCalledOnce();
    expect(fakeSession.sentMessages).toEqual(["What is the weather?"]);
    expect(queuedSnapshots).toEqual([["What is the weather?"], []]);
    expect(JSON.stringify(views)).toContain("Sunny and 72F");
  });

  it("surfaces initial compile failure in the UI and restores any queued message to the draft", async () => {
    const serverReady = Promise.withResolvers<void>();
    const secondRead = Promise.withResolvers<void>();
    const errorRendered = Promise.withResolvers<void>();
    const createSession = vi.fn(async () => createFakeSessionHandle("unused").handle);
    const phases: Array<string | undefined> = [];
    const errors: Array<{ readonly title: string; readonly message: string }> = [];
    const restoredDrafts: Array<{ readonly text: string; readonly notice?: boolean }> = [];
    let readCount = 0;
    let exit = false;

    const renderer: AgentTUIRenderer = {
      exitRequested: () => exit,
      readInput: vi.fn(async () => {
        readCount += 1;
        if (readCount === 1) {
          return { text: "Check forecast", type: "submit" as const };
        }
        if (readCount === 2) {
          secondRead.resolve();
          await errorRendered.promise;
          return { text: "Try again after failure", type: "submit" as const };
        }
        exit = true;
        return undefined;
      }),
      renderError: (title, message) => {
        errors.push({ message, title });
        errorRendered.resolve();
      },
      restoreDraft: (text, options) => {
        restoredDrafts.push({ notice: options?.notice, text });
      },
      setQueuedMessages: vi.fn(),
      setStartupPhase: (phase) => phases.push(phase),
    };

    const runner = new EveTUIRunner({
      createSession,
      name: "Weather Agent",
      readAgentInfo: async () => sampleAgentInfo("weather-agent"),
      renderer,
      serverReady: serverReady.promise,
      serverUrl: "http://127.0.0.1:2000",
    });

    const runPromise = runner.run();
    await secondRead.promise;

    serverReady.reject(new Error("SyntaxError: Unexpected token in agent/agent.ts"));
    await runPromise;

    expect(createSession).not.toHaveBeenCalled();
    expect(phases).toEqual(["compiling", undefined]);
    expect(errors).toEqual([
      {
        message: "SyntaxError: Unexpected token in agent/agent.ts",
        title: "Startup failed",
      },
      {
        message: "SyntaxError: Unexpected token in agent/agent.ts",
        title: "Startup failed",
      },
    ]);
    expect(restoredDrafts).toEqual([{ notice: false, text: "Check forecast" }]);
  });

  it("exits cleanly on Ctrl+C during pending async boot without surfacing shutdown as an error", async () => {
    const serverReady = Promise.withResolvers<void>();
    const inputPromptOpened = Promise.withResolvers<void>();
    const controller = new AbortController();
    const stopped = Promise.withResolvers<NodeJS.Signals | undefined>();
    const lifecycle: CommandLifecycle = {
      dispose: () => {},
      requestStop: () => {
        controller.abort("SIGINT");
        stopped.resolve("SIGINT");
      },
      signal: controller.signal,
      stopped: stopped.promise,
    };
    const renderError = vi.fn();
    let rejectRead: ((error: Error) => void) | undefined;

    const renderer: AgentTUIRenderer = {
      readInput: vi.fn(
        async () =>
          await new Promise<undefined>((_resolve, reject) => {
            rejectRead = reject;
            inputPromptOpened.resolve();
          }),
      ),
      renderError,
      requestInterrupt: () => {
        rejectRead?.(interruptedError());
      },
    };

    const runner = new EveTUIRunner({
      createSession: vi.fn(async () => createFakeSessionHandle("unused").handle),
      lifecycle,
      name: "Weather Agent",
      readAgentInfo: async () => sampleAgentInfo("weather-agent"),
      renderer,
      serverReady: serverReady.promise,
      serverUrl: "http://127.0.0.1:2000",
    });

    const runPromise = runner.run();
    await inputPromptOpened.promise;

    lifecycle.requestStop();
    serverReady.reject(new Error("In-process development server was closed during startup."));
    await runPromise;

    expect(renderError).not.toHaveBeenCalled();
  });
});
