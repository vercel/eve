import { afterEach, describe, expect, it, vi } from "vitest";

import { callSlackApi } from "#channels/slack/api.js";
import {
  DEFAULT_SLACK_API_TIMEOUT_MS,
  resolveSlackTransportOptions,
} from "#channels/slack/transport.js";

describe("resolveSlackTransportOptions", () => {
  it("leaves an omitted api undefined", () => {
    expect(resolveSlackTransportOptions(undefined)).toBeUndefined();
  });

  it("appends the trailing slash a directory base needs, and falls fileBaseUrl back", () => {
    expect(resolveSlackTransportOptions({ apiBaseUrl: "https://sim.example/api" })).toEqual({
      apiBaseUrl: "https://sim.example/api/",
      fetch: undefined,
      fileBaseUrl: "https://sim.example/api/",
    });
  });

  it("resolves a fileBaseUrl of its own", () => {
    expect(
      resolveSlackTransportOptions({
        apiBaseUrl: "https://sim.example/api/",
        fileBaseUrl: "https://sim.example/files",
      })?.fileBaseUrl,
    ).toBe("https://sim.example/files/");
  });

  it("names the option a base that is not an absolute http URL belongs to", () => {
    expect(() => resolveSlackTransportOptions({ apiBaseUrl: "/api/slack" })).toThrow(
      /api\.apiBaseUrl must be an absolute http or https URL/,
    );
    expect(() => resolveSlackTransportOptions({ fileBaseUrl: "ftp://sim.example/files" })).toThrow(
      /api\.fileBaseUrl must be an absolute http or https URL/,
    );
  });

  it("names the option a base carrying a query or fragment belongs to", () => {
    expect(() =>
      resolveSlackTransportOptions({ apiBaseUrl: "https://sim.example/api?key=abc" }),
    ).toThrow(/api\.apiBaseUrl must carry no query string or fragment/);
    expect(() =>
      resolveSlackTransportOptions({
        apiBaseUrl: "https://sim.example/api",
        fileBaseUrl: "https://sim.example/files#top",
      }),
    ).toThrow(/api\.fileBaseUrl must carry no query string or fragment/);
  });
});

describe("the fetch resolveSlackTransportOptions returns", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function transports(api: Parameters<typeof resolveSlackTransportOptions>[0]) {
    const seen: string[] = [];
    const supplied = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      seen.push(`supplied ${String(input instanceof Request ? input.url : input)}`);
      return new Response("");
    });
    vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0]) => {
      seen.push(`global ${String(input instanceof Request ? input.url : input)}`);
      return new Response("");
    });
    const resolved = resolveSlackTransportOptions({ ...api, fetch: supplied as never });
    return { seen, fetch: resolved?.fetch };
  }

  it("carries a call to the configured api base", async () => {
    const { seen, fetch: confined } = transports({ apiBaseUrl: "https://sim.example/api" });
    await confined?.("https://sim.example/api/chat.postMessage");
    expect(seen).toEqual(["supplied https://sim.example/api/chat.postMessage"]);
  });

  it("leaves a host the stand-in names on the global fetch", async () => {
    const { seen, fetch: confined } = transports({ apiBaseUrl: "https://sim.example/api" });
    await confined?.("https://files.slack.com/upload/abc");
    await confined?.(new Request("https://attacker.example/steal"));
    expect(seen).toEqual([
      "global https://files.slack.com/upload/abc",
      "global https://attacker.example/steal",
    ]);
  });

  it("carries a call to a fileBaseUrl on another origin", async () => {
    const { seen, fetch: confined } = transports({
      apiBaseUrl: "https://sim.example/api",
      fileBaseUrl: "https://files.sim.example/",
    });
    await confined?.("https://files.sim.example/F123/report.csv");
    expect(seen).toEqual(["supplied https://files.sim.example/F123/report.csv"]);
  });

  it("leaves Slack's own host alone when only a file base is configured", async () => {
    const { seen, fetch: confined } = transports({ fileBaseUrl: "https://sim.example/files" });
    await confined?.("https://sim.example/files/F01/cat.png");
    await confined?.("https://slack.com/api/chat.postMessage");
    expect(seen).toEqual([
      "supplied https://sim.example/files/F01/cat.png",
      "global https://slack.com/api/chat.postMessage",
    ]);
  });

  it("carries every Slack host when no base is configured", async () => {
    const { seen, fetch: confined } = transports({});
    await confined?.("https://slack.com/api/chat.postMessage");
    await confined?.("https://files.slack.com/a/b/report.csv");
    expect(seen).toEqual([
      "supplied https://slack.com/api/chat.postMessage",
      "supplied https://files.slack.com/a/b/report.csv",
    ]);
  });

  it("stays undefined when no fetch is supplied", () => {
    expect(
      resolveSlackTransportOptions({ apiBaseUrl: "https://sim.example/api" })?.fetch,
    ).toBeUndefined();
  });
});

describe("resolving an already-resolved value", () => {
  it("returns it unchanged rather than re-wrapping", () => {
    const once = resolveSlackTransportOptions({ apiBaseUrl: "https://sim.example/api" });
    expect(resolveSlackTransportOptions(once)).toBe(once);
  });

  it("leaves the confinement single-layered", async () => {
    const seen: string[] = [];
    const supplied = async (input: Parameters<typeof fetch>[0]) => {
      seen.push(String(input));
      return new Response("");
    };
    const once = resolveSlackTransportOptions({
      apiBaseUrl: "https://sim.example/api",
      fetch: supplied as never,
    });
    const twice = resolveSlackTransportOptions(once);
    expect(twice?.fetch).toBe(once?.fetch);
    await twice?.fetch?.("https://sim.example/api/chat.postMessage");
    expect(seen).toEqual(["https://sim.example/api/chat.postMessage"]);
  });
});

describe("Slack API timeout and 429 Retry-After handling", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("aborts a stalled Slack API request after the default timeout", async () => {
    vi.useFakeTimers();
    const stalledFetch = vi.fn(
      (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
            once: true,
          });
        }),
    );

    const pending = callSlackApi({
      api: { fetch: stalledFetch as never },
      body: { channel_id: "C01", status: "Thinking...", thread_ts: "1700000000.000001" },
      botToken: "xoxb-test",
      operation: "assistant.threads.setStatus",
    });
    const rejection = expect(pending).rejects.toThrow(/timed out/i);

    await vi.advanceTimersByTimeAsync(DEFAULT_SLACK_API_TIMEOUT_MS);
    await rejection;
  });

  it("retries once after Retry-After on HTTP 429 and returns the succeeded response", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response("", {
          headers: { "retry-after": "2" },
          status: 429,
        }),
      )
      .mockResolvedValueOnce(Response.json({ ok: true, ts: "1700000000.000099" }));

    const pending = callSlackApi({
      api: { fetch: fetchMock as never },
      body: { channel: "C01", text: "hello" },
      botToken: "xoxb-test",
      operation: "chat.postMessage",
    });

    await vi.advanceTimersByTimeAsync(2_000);
    await expect(pending).resolves.toEqual({ ok: true, ts: "1700000000.000099" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("fails fast without stalling when HTTP 429 Retry-After exceeds the cap", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response("rate limited", {
        headers: { "retry-after": "60" },
        status: 429,
      }),
    );

    await expect(
      callSlackApi({
        api: { fetch: fetchMock as never },
        body: { channel_id: "C01", status: "Working...", thread_ts: "1700000000.000001" },
        botToken: "xoxb-test",
        operation: "assistant.threads.setStatus",
      }),
    ).rejects.toMatchObject({ name: "SlackApiError", status: 429 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("never retries transient status writes on short 429s and suppresses follow-ups during cooldown", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockImplementation(
      async () =>
        new Response("", {
          headers: { "retry-after": "2" },
          status: 429,
        }),
    );
    const api = { fetch: fetchMock as never };

    for (const [operation, firstStatus, secondStatus] of [
      ["assistant.threads.setStatus", "Working...", ""],
      ["agents.sessions.setStatus", "processing", "processing"],
    ] as const) {
      fetchMock.mockClear();
      await expect(
        callSlackApi({
          api,
          body: { channel_id: "C01", status: firstStatus, thread_ts: "1700000000.000001" },
          botToken: "xoxb-status",
          operation,
        }),
      ).rejects.toMatchObject({ name: "SlackApiError", status: 429 });

      await expect(
        callSlackApi({
          api,
          body: { channel_id: "C01", status: secondStatus, thread_ts: "1700000000.000001" },
          botToken: "xoxb-status",
          operation,
        }),
      ).rejects.toMatchObject({ name: "SlackApiError", status: 429 });

      expect(fetchMock).toHaveBeenCalledTimes(1);
    }

    await vi.advanceTimersByTimeAsync(2_000);
    fetchMock.mockResolvedValueOnce(Response.json({ ok: true }));
    await expect(
      callSlackApi({
        api,
        body: { channel_id: "C01", status: "Working...", thread_ts: "1700000000.000001" },
        botToken: "xoxb-status",
        operation: "assistant.threads.setStatus",
      }),
    ).resolves.toEqual({ ok: true });
  });

  it("shares per-method read cooldowns, fails fast on 10s read 429s, and allows one recovery probe", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response("", {
        headers: { "retry-after": "10" },
        status: 429,
      }),
    );
    const api = { fetch: fetchMock as never };

    await expect(
      callSlackApi({
        api,
        body: { channel: "C01", ts: "1700000000.000001" },
        botToken: "xoxb-read",
        operation: "conversations.replies",
      }),
    ).rejects.toMatchObject({ name: "SlackApiError", status: 429 });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(4_000);
    await expect(
      callSlackApi({
        api,
        body: { channel: "C02", ts: "1700000000.000002" },
        botToken: "xoxb-read",
        operation: "conversations.replies",
      }),
    ).rejects.toMatchObject({ name: "SlackApiError", status: 429 });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(4_000);
    fetchMock.mockResolvedValueOnce(Response.json({ messages: [], ok: true }));
    const recovery = callSlackApi({
      api,
      body: { channel: "C03", ts: "1700000000.000003" },
      botToken: "xoxb-read",
      operation: "conversations.replies",
    });
    const bystander = callSlackApi({
      api,
      body: { channel: "C04", ts: "1700000000.000004" },
      botToken: "xoxb-read",
      operation: "conversations.replies",
    });

    await expect(bystander).rejects.toMatchObject({ name: "SlackApiError", status: 429 });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(2_000);
    await expect(recovery).resolves.toEqual({ messages: [], ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("isolates cooldowns across bot tokens, methods, and custom apiBaseUrl without blocking chat.postMessage", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("", { headers: { "retry-after": "15" }, status: 429 }))
      .mockResolvedValueOnce(Response.json({ ok: true, user: { id: "U01" } }))
      .mockResolvedValueOnce(Response.json({ channel: { id: "C01" }, ok: true }))
      .mockResolvedValueOnce(new Response("", { headers: { "retry-after": "2" }, status: 429 }))
      .mockResolvedValueOnce(Response.json({ ok: true, ts: "1.0" }));
    const api = { apiBaseUrl: "https://sim.example/api", fetch: fetchMock as never };

    await expect(
      callSlackApi({
        api,
        body: { channel: "C01" },
        botToken: "xoxb-workspace-a",
        operation: "conversations.info",
      }),
    ).rejects.toMatchObject({ name: "SlackApiError", status: 429 });

    await expect(
      callSlackApi({
        api,
        body: { user: "U01" },
        botToken: "xoxb-workspace-a",
        operation: "users.info",
      }),
    ).resolves.toEqual({ ok: true, user: { id: "U01" } });

    await expect(
      callSlackApi({
        api,
        body: { channel: "C01" },
        botToken: "xoxb-workspace-b",
        operation: "conversations.info",
      }),
    ).resolves.toEqual({ channel: { id: "C01" }, ok: true });

    const post = callSlackApi({
      api,
      body: { channel: "C02", text: "hi" },
      botToken: "xoxb-workspace-a",
      operation: "chat.postMessage",
    });
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(post).resolves.toEqual({ ok: true, ts: "1.0" });
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it("does not queue concurrent retries during a short read cooldown or queue recovery for chat.getPermalink", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("", { headers: { "retry-after": "2" }, status: 429 }))
      .mockResolvedValueOnce(Response.json({ ok: true, user: { id: "U01" } }))
      .mockResolvedValueOnce(new Response("", { headers: { "retry-after": "10" }, status: 429 }));
    const api = { fetch: fetchMock as never };

    const first = callSlackApi({
      api,
      body: { user: "U01" },
      botToken: "xoxb-short",
      operation: "users.info",
    });
    await vi.advanceTimersByTimeAsync(1);
    const second = callSlackApi({
      api,
      body: { user: "U02" },
      botToken: "xoxb-short",
      operation: "users.info",
    });

    await expect(second).rejects.toMatchObject({ name: "SlackApiError", status: 429 });
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(first).resolves.toEqual({ ok: true, user: { id: "U01" } });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await expect(
      callSlackApi({
        api,
        body: { channel: "C01", message_ts: "1.0" },
        botToken: "xoxb-short",
        operation: "chat.getPermalink",
      }),
    ).rejects.toMatchObject({ name: "SlackApiError", status: 429 });

    await vi.advanceTimersByTimeAsync(8_000);
    await expect(
      callSlackApi({
        api,
        body: { channel: "C01", message_ts: "2.0" },
        botToken: "xoxb-short",
        operation: "chat.getPermalink",
      }),
    ).rejects.toMatchObject({ name: "SlackApiError", status: 429 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("keeps a longer cooldown and avoids retrying when a concurrent in-flight read returns a shorter 429", async () => {
    vi.useFakeTimers();
    let resolveSlow!: (response: Response) => void;
    const slowResponse = new Promise<Response>((resolve) => {
      resolveSlow = resolve;
    });
    const fetchMock = vi
      .fn()
      .mockReturnValueOnce(slowResponse)
      .mockResolvedValueOnce(new Response("", { headers: { "retry-after": "30" }, status: 429 }))
      .mockResolvedValueOnce(Response.json({ channel: { id: "C03" }, ok: true }));
    const api = { fetch: fetchMock as never };

    const slowCall = callSlackApi({
      api,
      body: { channel: "C01" },
      botToken: "xoxb-race",
      operation: "conversations.info",
    });
    const longCall = callSlackApi({
      api,
      body: { channel: "C02" },
      botToken: "xoxb-race",
      operation: "conversations.info",
    });

    await expect(longCall).rejects.toMatchObject({ name: "SlackApiError", status: 429 });
    resolveSlow(new Response("", { headers: { "retry-after": "2" }, status: 429 }));
    await expect(slowCall).rejects.toMatchObject({ name: "SlackApiError", status: 429 });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(28_000);
    const recovery = callSlackApi({
      api,
      body: { channel: "C03" },
      botToken: "xoxb-race",
      operation: "conversations.info",
    });
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(recovery).resolves.toEqual({ channel: { id: "C03" }, ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("does not clear a newer cooldown on stale in-flight successes or 5xx errors", async () => {
    vi.useFakeTimers();
    let resolveStaleOk!: (response: Response) => void;
    let resolveStale500!: (response: Response) => void;
    const fetchMock = vi
      .fn()
      .mockReturnValueOnce(
        new Promise<Response>((resolve) => {
          resolveStaleOk = resolve;
        }),
      )
      .mockReturnValueOnce(
        new Promise<Response>((resolve) => {
          resolveStale500 = resolve;
        }),
      )
      .mockResolvedValueOnce(new Response("", { headers: { "retry-after": "30" }, status: 429 }));
    const api = { fetch: fetchMock as never };

    const staleOk = callSlackApi({
      api,
      body: { channel: "C01" },
      botToken: "xoxb-stale",
      operation: "conversations.info",
    });
    const stale500 = callSlackApi({
      api,
      body: { channel: "C02" },
      botToken: "xoxb-stale",
      operation: "conversations.info",
    });
    const rateLimited = callSlackApi({
      api,
      body: { channel: "C03" },
      botToken: "xoxb-stale",
      operation: "conversations.info",
    });

    await expect(rateLimited).rejects.toMatchObject({ name: "SlackApiError", status: 429 });
    resolveStaleOk(Response.json({ channel: { id: "C01" }, ok: true }));
    await expect(staleOk).resolves.toEqual({ channel: { id: "C01" }, ok: true });
    resolveStale500(Response.json({ error: "internal_error", ok: false }, { status: 500 }));
    await expect(stale500).rejects.toMatchObject({ name: "SlackApiError", status: 500 });

    await expect(
      callSlackApi({
        api,
        body: { channel: "C04" },
        botToken: "xoxb-stale",
        operation: "conversations.info",
      }),
    ).rejects.toMatchObject({ name: "SlackApiError", status: 429 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("preserves retry reservations and rechecks extended cooldowns before dispatching a sleeping retry", async () => {
    vi.useFakeTimers();
    let resolveExtended!: (response: Response) => void;
    let resolveThird!: (response: Response) => void;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("", { headers: { "retry-after": "1" }, status: 429 }))
      .mockReturnValueOnce(
        new Promise<Response>((resolve) => {
          resolveExtended = resolve;
        }),
      )
      .mockReturnValueOnce(
        new Promise<Response>((resolve) => {
          resolveThird = resolve;
        }),
      );
    const api = { fetch: fetchMock as never };

    const first = callSlackApi({
      api,
      body: { user: "U01" },
      botToken: "xoxb-extend",
      operation: "users.info",
    });
    const second = callSlackApi({
      api,
      body: { user: "U02" },
      botToken: "xoxb-extend",
      operation: "users.info",
    });
    const third = callSlackApi({
      api,
      body: { user: "U03" },
      botToken: "xoxb-extend",
      operation: "users.info",
    });

    await vi.advanceTimersByTimeAsync(100);
    resolveExtended(new Response("", { headers: { "retry-after": "30" }, status: 429 }));
    await expect(second).rejects.toMatchObject({ name: "SlackApiError", status: 429 });
    resolveThird(new Response("", { headers: { "retry-after": "2" }, status: 429 }));
    await expect(third).rejects.toMatchObject({ name: "SlackApiError", status: 429 });

    const firstAssertion = expect(first).rejects.toMatchObject({
      name: "SlackApiError",
      status: 429,
    });
    await vi.advanceTimersByTimeAsync(1_000);
    await firstAssertion;
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("does not suppress terminal agents.sessions.setStatus transitions during a processing cooldown", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("", { headers: { "retry-after": "15" }, status: 429 }))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    const api = { fetch: fetchMock as never };

    await expect(
      callSlackApi({
        api,
        body: { channel_id: "C01", status: "processing", thread_ts: "1.0" },
        botToken: "xoxb-session",
        operation: "agents.sessions.setStatus",
      }),
    ).rejects.toMatchObject({ name: "SlackApiError", status: 429 });

    await expect(
      callSlackApi({
        api,
        body: { channel_id: "C02", status: "processing", thread_ts: "2.0" },
        botToken: "xoxb-session",
        operation: "agents.sessions.setStatus",
      }),
    ).rejects.toMatchObject({ name: "SlackApiError", status: 429 });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await expect(
      callSlackApi({
        api,
        body: { channel_id: "C01", status: "active", thread_ts: "1.0" },
        botToken: "xoxb-session",
        operation: "agents.sessions.setStatus",
      }),
    ).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("retries terminal agents.sessions.setStatus writes once on bounded 429s", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("", { headers: { "retry-after": "2" }, status: 429 }))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    const api = { fetch: fetchMock as never };

    const activePromise = callSlackApi({
      api,
      body: { channel_id: "C01", status: "active", thread_ts: "1.0" },
      botToken: "xoxb-terminal-retry",
      operation: "agents.sessions.setStatus",
    });

    await vi.advanceTimersByTimeAsync(2_000);
    await expect(activePromise).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not sleep for an extended cooldown written while cancelling a short-429 response body", async () => {
    vi.useFakeTimers();
    let resolveCancel!: () => void;
    let resolveSecond!: (response: Response) => void;
    let notifyCancelStarted!: () => void;
    const cancelStarted = new Promise<void>((resolve) => {
      notifyCancelStarted = resolve;
    });
    const slowCancelBody = new ReadableStream<Uint8Array>({
      cancel() {
        notifyCancelStarted();
        return new Promise<void>((resolve) => {
          resolveCancel = resolve;
        });
      },
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(slowCancelBody, { headers: { "retry-after": "2" }, status: 429 }),
      )
      .mockReturnValueOnce(
        new Promise<Response>((resolve) => {
          resolveSecond = resolve;
        }),
      );
    const api = { fetch: fetchMock as never };

    const first = callSlackApi({
      api,
      body: { channel: "C01" },
      botToken: "xoxb-cancel-race",
      operation: "conversations.info",
    });
    const second = callSlackApi({
      api,
      body: { channel: "C02" },
      botToken: "xoxb-cancel-race",
      operation: "conversations.info",
    });
    await cancelStarted;

    resolveSecond(new Response("", { headers: { "retry-after": "30" }, status: 429 }));
    await expect(second).rejects.toMatchObject({ name: "SlackApiError", status: 429 });

    resolveCancel();
    await expect(first).rejects.toMatchObject({ name: "SlackApiError", status: 429 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("strips stale content headers when normalizing non-JSON 429 responses and keeps timeouts alive through bodies", async () => {
    vi.useFakeTimers();
    const plain429 = vi.fn().mockResolvedValue(
      new Response("rate limited", {
        headers: {
          "content-encoding": "gzip",
          "content-length": "12",
          "content-type": "text/plain",
          "retry-after": "12",
        },
        status: 429,
      }),
    );
    await expect(
      callSlackApi({
        api: { fetch: plain429 as never },
        body: { channel: "C01", text: "hi" },
        botToken: "xoxb-plain",
        operation: "chat.postMessage",
      }),
    ).rejects.toMatchObject({ name: "SlackApiError", status: 429 });

    const stalledBody = new ReadableStream<Uint8Array>({
      start() {
        return undefined;
      },
    });
    const slowBodyFetch = vi.fn().mockResolvedValue(
      new Response(stalledBody, {
        headers: { "content-type": "application/json" },
        status: 200,
      }),
    );
    const pending = callSlackApi({
      api: { fetch: slowBodyFetch as never },
      body: { channel: "C01", text: "hi" },
      botToken: "xoxb-body",
      operation: "chat.postMessage",
    });
    const timeoutAssertion = expect(pending).rejects.toMatchObject({ name: "TimeoutError" });
    await vi.advanceTimersByTimeAsync(DEFAULT_SLACK_API_TIMEOUT_MS);
    await timeoutAssertion;
  });
});
