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
});
