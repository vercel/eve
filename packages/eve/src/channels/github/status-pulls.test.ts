import { describe, expect, it, vi } from "vitest";

import { filterStatusByPullRequest } from "#channels/github/status-pulls.js";
import type { ChannelOnEvent } from "#shared/channel-subscriptions.js";
import type { JsonObject } from "#shared/json.js";

const SHA = "a".repeat(40);

const pull = (overrides: { state?: string; repo?: string; sha?: string } = {}) => ({
  number: 42,
  state: overrides.state ?? "open",
  base: { repo: { full_name: overrides.repo ?? "Vercel/Eve" } },
  head: { sha: overrides.sha ?? SHA },
});

function run(input: {
  readonly respond?: () => Response;
  readonly event?: string;
  readonly subscription?: JsonObject;
  readonly repository?: string;
}) {
  const fetchMock = vi.fn<typeof fetch>(async () => input.respond?.() ?? Response.json(pull()));
  const onEvent = vi.fn<ChannelOnEvent>(() => "message");
  const filtered = filterStatusByPullRequest(onEvent, {
    api: { fetch: fetchMock },
    credentials: { installationToken: "ghs_test" },
  });
  const decision = filtered({
    auth: null,
    sessionId: "s1",
    event: {
      id: "delivery-1",
      name: input.event ?? "status",
      data: {
        delivery: "delivery-1",
        owner: "vercel",
        repository: input.repository ?? "Vercel/Eve",
        numbers: [],
        sender: "ci",
        payload: { sha: SHA, state: "success", installation: { id: 55 } },
      },
    },
    subscription: {
      id: "sub-1",
      channelName: "github",
      event: input.event ?? "status",
      input: input.subscription ?? { owner: "vercel", repo: "eve", number: 42 },
    },
  });
  return { decision, fetchMock, onEvent };
}

describe("filterStatusByPullRequest", () => {
  it("delivers a status to a pull request's subscription while the pull request is open at that commit", async () => {
    const { decision, fetchMock, onEvent } = run({});
    await expect(decision).resolves.toBe("message");
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "https://api.github.com/repos/Vercel/Eve/pulls/42",
    ]);
    expect(onEvent.mock.calls[0]![0].event.data).toMatchObject({ numbers: [42] });
  });

  it.each([
    ["its head moved to another commit", { sha: "b".repeat(40) }],
    ["it is closed", { state: "closed" }],
    ["it targets another repository", { repo: "other/eve" }],
  ])("drops a status for a pull request when %s", async (_reason, overrides) => {
    const { decision, onEvent } = run({ respond: () => Response.json(pull(overrides)) });
    await expect(decision).resolves.toBeNull();
    expect(onEvent).not.toHaveBeenCalled();
  });

  it("retires a merged pull request even when the status is for another commit", async () => {
    const { decision, onEvent } = run({
      respond: () =>
        Response.json({ ...pull({ state: "closed", sha: "b".repeat(40) }), merged: true }),
    });
    await expect(decision).resolves.toEqual({ retire: true });
    expect(onEvent).not.toHaveBeenCalled();
  });

  it.each([
    [403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1700000120" }, "Forbidden", 120],
    [403, { "retry-after": "30" }, "Forbidden", 30],
    [403, {}, "You have exceeded a secondary rate limit.", null],
    [429, { "retry-after": "15" }, "Too Many Requests", 15],
  ] as const)(
    "retries throttled reads (%i, %j) after GitHub's delay or a fallback",
    async (status, headers, message, seconds) => {
      const now = 1700000000000;
      vi.useFakeTimers({ now });
      try {
        const { decision, onEvent } = run({
          respond: () => Response.json({ message }, { status, headers }),
        });
        await expect(decision).rejects.toMatchObject({
          retryAfter: seconds === null ? null : new Date(now + seconds * 1000),
        });
        expect(onEvent).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([403, 404])(
    "drops a status with a warning when GitHub answers %i for the pull request",
    async (status) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const { decision, onEvent } = run({
          respond: () => Response.json({ message: "Not Found" }, { status }),
        });
        await expect(decision).resolves.toBeNull();
        expect(onEvent).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    },
  );

  it("fails the delivery so it is retried when GitHub errors", async () => {
    const { decision, onEvent } = run({
      respond: () => Response.json({ message: "Server Error" }, { status: 500 }),
    });
    await expect(decision).rejects.toThrow("HTTP 500");
    expect(onEvent).not.toHaveBeenCalled();
  });

  it.each([
    ["a repository's status subscription", "status", { owner: "vercel", repo: "eve" }],
    ["a pull request's check suite subscription", "check_suite", { owner: "vercel", number: 42 }],
  ])("passes %s through without reading the pull request", async (_name, event, subscription) => {
    const { decision, fetchMock } = run({ event, subscription });
    await expect(decision).resolves.toBe("message");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reads the pull request of a repository whose owner has an underscore", async () => {
    const { decision, fetchMock } = run({
      repository: "mona_octo/web",
      subscription: { owner: "mona_octo", repo: "web", number: 42 },
      respond: () => Response.json(pull({ repo: "mona_octo/web" })),
    });
    await expect(decision).resolves.toBe("message");
    expect(fetchMock.mock.calls[0]![0]).toBe("https://api.github.com/repos/mona_octo/web/pulls/42");
  });
});
