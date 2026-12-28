import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ClientSessionStrandedError } from "#client/client-error.js";

import { EveTUIRunner, type AgentTUIRenderer, type AgentTUISessionOptions } from "./runner.js";
import type { AgentTUIConversationView } from "./transcript/conversation-view.js";
import type { DevDiagnostics } from "../diagnostics.js";
import { createStubSessionHandle, replyEvents } from "#testing/tui/stub-session.js";

beforeEach(() => {
  vi.stubEnv("AI_GATEWAY_API_KEY", "");
  vi.stubEnv("VERCEL_OIDC_TOKEN", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function turnTaking(texts: Array<string | undefined>, overrides: Partial<AgentTUIRenderer> = {}) {
  const views: AgentTUIConversationView[] = [];
  const renderer: AgentTUIRenderer = {
    renderConversation: (view) => views.push(view),
    readInput: vi.fn(async (options?: AgentTUISessionOptions) => {
      const closed = new Promise<"closed">((resolve) =>
        options?.signal?.addEventListener("abort", () => resolve("closed"), { once: true }),
      );
      const idle = vi
        .waitFor(() => {
          if (views.at(-1)?.working === true) throw new Error("A turn is still running.");
        })
        .then(() => "idle" as const);
      if ((await Promise.race([closed, idle])) === "closed") return undefined;
      const text = texts.shift();
      return text === undefined ? undefined : ({ type: "submit", text } as const);
    }),
    ...overrides,
  };
  return { renderer, views };
}

describe("EveTUIRunner with a stranded session", () => {
  it("names a stranded session, refuses to clear it, and starts fresh after /new", async () => {
    const stranded = new ClientSessionStrandedError(409, "This session is stranded.", undefined, {
      eveVersion: "0.0.1",
    });
    let sessions = 0;
    let firstSent = false;
    let clearsOnFirst = 0;
    let endsOnFirst = 0;
    let lastSessionId: string | undefined;

    const outcomes: unknown[] = [];
    const renderError = vi.fn();
    await new EveTUIRunner({
      createSession: async () => {
        const id = `session_${++sessions}`;
        lastSessionId = id;
        const first = id === "session_1";
        return createStubSessionHandle({
          id,
          onSend: () => {
            if (first && firstSent) throw stranded;
            firstSent ||= first;
          },
          onClear: () => {
            if (first && ++clearsOnFirst) throw stranded;
          },
          onEnd: () => {
            if (first) endsOnFirst++;
          },
        });
      },
      renderer: turnTaking(
        ["Hello.", "Still there?", "/clear", "/new", "Fresh start.", undefined],
        { finishCommand: (outcome) => outcomes.push(outcome), renderError },
      ).renderer,
    }).run();

    const notice =
      "Session session_1 is stranded (built by eve 0.0.1): the deployment that ran it is no longer available. The session cannot continue. Run /new to end it and start a fresh session.";
    expect(renderError).toHaveBeenCalledWith("Session stranded", notice);
    expect(outcomes).toEqual([
      { kind: "result", message: notice, summary: "Couldn't clear the session" },
      { kind: "dismiss" },
    ]);
    expect(clearsOnFirst).toBe(1);
    expect(endsOnFirst).toBe(1);
    expect(lastSessionId).toBe("session_2");
  });
});

describe("EveTUIRunner diagnostics", () => {
  it("names a tool that fails in the commit that requested it", async () => {
    const replied = replyEvents("The lookup failed.");
    const session = createStubSessionHandle({
      respond: (request) => {
        const events = replied(request);
        const runId = `${request.turnId}.run`;
        const at = events.findIndex((event) => event.type === "model.started") + 1;
        return [
          ...events.slice(0, at),
          {
            data: {
              callId: "call_1",
              capability: { kind: "tool", name: "lookup" },
              owner: { runId },
            },
            scope: { runId, turnId: request.turnId },
            type: "call.requested",
          },
          {
            data: {
              callId: "call_1",
              error: { code: "TOOL_FAILED", message: "The ledger is offline." },
              outcome: "failed",
            },
            scope: { turnId: request.turnId },
            type: "call.settled",
          },
          ...events.slice(at),
        ];
      },
    });
    const append = vi.fn<DevDiagnostics["append"]>();
    const diagnostics: DevDiagnostics = {
      displayPath: "diagnostics.jsonl",
      append,
      recordPrompt: () => {},
      recordStepUsage: () => {},
      recordSubagentDispatch: () => {},
      recordToolCall: () => {},
      reportStats: () => {},
      subscribeLogRecords: () => {},
      unsubscribeLogRecords: () => {},
      close: async () => {},
    };

    await new EveTUIRunner({
      diagnostics,
      renderer: turnTaking(["Look up the ledger.", undefined]).renderer,
      session,
    }).run();

    expect(append).toHaveBeenCalledWith({
      detail: "The ledger is offline.",
      source: "tool",
      summary: "lookup failed",
    });
  });
});

describe("EveTUIRunner send resilience", () => {
  it("retries once on a transient disconnect and restores the draft if sending keeps failing", async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const firstFailed = Promise.withResolvers<void>();
    const secondDone = Promise.withResolvers<void>();
    const restoreDraft = vi.fn();
    const renderError = vi.fn(() => {
      firstFailed.resolve();
    });
    const session = createStubSessionHandle({
      onSend: () => {
        attempts += 1;
        if (attempts <= 3) throw new TypeError("terminated");
      },
      respond: (request) => {
        secondDone.resolve();
        return replyEvents("Recovered.")(request);
      },
    });

    const prompts = ["first try", "second try"];
    const renderer: AgentTUIRenderer = {
      renderConversation: () => {},
      renderError,
      restoreDraft,
      readInput: vi.fn(async () => {
        const next = prompts.shift();
        if (next === "first try") return { type: "submit", text: next } as const;
        if (next === "second try") {
          await firstFailed.promise;
          return { type: "submit", text: next } as const;
        }
        await secondDone.promise;
        return undefined;
      }),
    };

    try {
      const runPromise = new EveTUIRunner({ renderer, session }).run();
      await vi.advanceTimersByTimeAsync(600);
      await vi.advanceTimersByTimeAsync(600);
      await runPromise;
    } finally {
      vi.useRealTimers();
    }

    expect(attempts).toBe(4);
    expect(restoreDraft).toHaveBeenCalledWith("first try", { merge: true, notice: false });
    expect(renderError).toHaveBeenCalledTimes(1);
  });

  it("does not retry or restore draft when /new resets the session during a pending send or retry backoff", async () => {
    vi.useFakeTimers();
    const sentMessages: string[] = [];
    const firstAttemptStarted = Promise.withResolvers<void>();
    const restoreDraft = vi.fn();
    const renderError = vi.fn();
    let createdCount = 0;

    const makeSession = () => {
      const id = `stub-session-${(createdCount += 1)}`;
      return createStubSessionHandle({
        id,
        onSend: (request) => {
          sentMessages.push(`${id}:${request.message}`);
          if (id === "stub-session-1") {
            firstAttemptStarted.resolve();
            throw new TypeError("terminated");
          }
        },
        respond: replyEvents("Fresh session reply."),
      });
    };

    const initialSession = makeSession();
    const inputs: Array<{ readonly type: "submit"; readonly text: string } | undefined> = [
      { type: "submit", text: "stale prompt" },
      { type: "submit", text: "/new" },
      undefined,
    ];
    let step = 0;
    const renderer: AgentTUIRenderer = {
      renderConversation: () => {},
      renderError,
      renderNotice: () => {},
      renderSessionBoundary: () => {},
      restoreDraft,
      readInput: vi.fn(async () => {
        step += 1;
        if (step === 1) return inputs[0];
        if (step === 2) {
          await firstAttemptStarted.promise;
          return inputs[1];
        }
        await vi.advanceTimersByTimeAsync(600);
        return inputs[2];
      }),
    };

    try {
      const runPromise = new EveTUIRunner({
        createSession: async () => makeSession(),
        renderer,
        session: initialSession,
      }).run();
      await vi.advanceTimersByTimeAsync(1_200);
      await runPromise;
    } finally {
      vi.useRealTimers();
    }

    expect(sentMessages).toEqual(["stub-session-1:stale prompt"]);
    expect(restoreDraft).not.toHaveBeenCalled();
    expect(renderError).not.toHaveBeenCalled();
  });

  it("does not retry when a pending send rejects with AbortError", async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const aborted = Promise.withResolvers<void>();
    const restoreDraft = vi.fn();
    const renderError = vi.fn();
    const session = createStubSessionHandle({
      onSend: () => {
        attempts += 1;
        aborted.resolve();
        throw new DOMException("The operation was aborted.", "AbortError");
      },
      respond: replyEvents("Unexpected."),
    });

    let step = 0;
    const renderer: AgentTUIRenderer = {
      renderConversation: () => {},
      renderError,
      restoreDraft,
      readInput: vi.fn(async () => {
        step += 1;
        if (step === 1) return { type: "submit", text: "aborted prompt" } as const;
        await aborted.promise;
        await vi.advanceTimersByTimeAsync(600);
        return undefined;
      }),
    };

    try {
      const runPromise = new EveTUIRunner({ renderer, session }).run();
      await vi.advanceTimersByTimeAsync(1_200);
      await runPromise;
    } finally {
      vi.useRealTimers();
    }

    expect(attempts).toBe(1);
    expect(restoreDraft).not.toHaveBeenCalled();
    expect(renderError).not.toHaveBeenCalled();
  });
});
