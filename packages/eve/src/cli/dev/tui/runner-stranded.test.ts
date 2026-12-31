import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ClientSessionStrandedError } from "#client/client-error.js";
import { SessionNotActiveError } from "#shared/session-not-active-error.js";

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

  it("still starts a fresh session on /new when the previous session is already inactive", async () => {
    let sessions = 0;
    let lastSessionId: string | undefined;
    const outcomes: unknown[] = [];
    const reset = vi.fn();

    await new EveTUIRunner({
      createSession: async () => {
        const id = `session_${++sessions}`;
        lastSessionId = id;
        return createStubSessionHandle({
          id,
          onEnd: () => {
            if (id === "session_1") throw new SessionNotActiveError();
          },
        });
      },
      renderer: turnTaking(["Hello.", "/new", "Fresh start.", undefined], {
        finishCommand: (outcome) => outcomes.push(outcome),
        reset,
      }).renderer,
    }).run();

    expect(outcomes).toEqual([{ kind: "dismiss" }]);
    expect(reset).toHaveBeenCalledOnce();
    expect(lastSessionId).toBe("session_2");
  });

  it("does not swallow retryable SessionNotActiveError on /new", async () => {
    let sessions = 0;
    const outcomes: unknown[] = [];
    const reset = vi.fn();

    await new EveTUIRunner({
      createSession: async () =>
        createStubSessionHandle({
          id: `session_${++sessions}`,
          onEnd: () => {
            throw new SessionNotActiveError({ retryable: true });
          },
        }),
      renderer: turnTaking(["Hello.", "/new", undefined], {
        finishCommand: (outcome) => outcomes.push(outcome),
        reset,
      }).renderer,
    }).run();

    expect(outcomes).toEqual([
      {
        kind: "result",
        message:
          "Couldn't end the session: The session is not ready to accept commands. Retry shortly.",
      },
    ]);
    expect(reset).not.toHaveBeenCalled();
    expect(sessions).toBe(1);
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
