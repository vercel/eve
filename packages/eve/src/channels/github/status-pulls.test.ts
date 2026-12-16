import { describe, expect, it, vi } from "vitest";

import { resolveStatusPulls } from "#channels/github/status-pulls.js";
import type { JsonObject } from "#shared/json.js";

const SHA = "a".repeat(40);
const pageUrl = (page: number) =>
  `https://api.github.com/repos/Vercel/Eve/commits/${SHA}/pulls?per_page=100&page=${page}`;
const scope = (number: number) => ({ owner: "vercel", repo: "eve", number });
const pull = (o: { number?: number; state?: string; repo?: string; sha?: string } = {}) => ({
  number: o.number ?? 42,
  state: o.state ?? "open",
  base: { repo: { full_name: o.repo ?? "Vercel/Eve" } },
  head: { sha: o.sha ?? SHA },
});
const closed = (n: number, start: number) =>
  Array.from({ length: n }, (_, i) => pull({ number: start + i, state: "closed" }));

function run(
  respond: (url: string) => Response = () => Response.json([pull()]),
  data?: JsonObject,
) {
  const fetchMock = vi.fn<typeof fetch>(async (url) => respond(String(url)));
  const result = resolveStatusPulls(
    { api: { fetch: fetchMock }, credentials: { installationToken: "ghs_test" } },
    data ?? {
      delivery: "delivery-1",
      owner: "vercel",
      repository: "Vercel/Eve",
      numbers: [],
      sender: "ci",
      payload: { sha: SHA, state: "success", installation: { id: 55 } },
    },
  );
  return { result, fetchMock };
}

describe("resolveStatusPulls", () => {
  it("filters open matching pulls, lowercases scopes, paginates full pages, and deduplicates", async () => {
    const pages = [
      [
        pull({ number: 42 }),
        pull({ number: 42 }),
        pull({ number: 43, repo: "vercel/eve" }),
        pull({ number: 44, state: "closed" }),
        pull({ number: 45, sha: "b".repeat(40) }),
        pull({ number: 46, repo: "other/eve" }),
        ...closed(94, 100),
      ],
      [pull({ number: 43 }), pull({ number: 47 })],
    ];
    let index = 0;
    const { result, fetchMock } = run(() => Response.json(pages[index++] ?? []));
    await expect(result).resolves.toEqual([scope(42), scope(43), scope(47)]);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([pageUrl(1), pageUrl(2)]);
  });

  const headUrl =
    "https://api.github.com/repos/Vercel/Eve/pulls?state=open&head=vercel%3Atrunk%2Fnext&per_page=100&page=1";
  it.each([
    ["is", SHA, headUrl, [scope(42)]],
    ["is not", "b".repeat(40), pageUrl(1), []],
  ] as const)(
    "uses a single lookup when the status %s at the default branch tip",
    async (_, tip, url, expected) => {
      const { result, fetchMock } = run(
        (request) => Response.json(request === headUrl ? [pull()] : closed(1, 3)),
        {
          repository: "Vercel/Eve",
          payload: {
            sha: SHA,
            repository: { default_branch: "trunk/next" },
            branches: [
              { name: "feature", commit: { sha: SHA } },
              { name: "trunk/next", commit: { sha: tip } },
            ],
          },
        },
      );
      await expect(result).resolves.toEqual(expected);
      expect(fetchMock.mock.calls.map(([request]) => request)).toEqual([url]);
    },
  );

  it("caps pagination at 5 full pages", async () => {
    let page = 0;
    const { result, fetchMock } = run(() =>
      Response.json(
        ++page <= 5 ? [pull({ number: page }), ...closed(99, page * 1000)] : [pull({ number: 6 })],
      ),
    );
    await expect(result).resolves.toEqual([1, 2, 3, 4, 5].map(scope));
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([1, 2, 3, 4, 5].map(pageUrl));
  });

  it.each([
    [403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1700000120" }, "Forbidden", 120],
    [403, { "retry-after": "30" }, "Forbidden", 30],
    [403, {}, "You have exceeded a secondary rate limit.", null],
    [429, { "retry-after": "15" }, "Too Many Requests", 15],
  ] as const)(
    "retries throttled lookups (%i, %j) after GitHub's delay or a fallback",
    async (status, headers, message, seconds) => {
      const now = 1700000000000;
      vi.useFakeTimers({ now });
      try {
        const { result } = run(() => Response.json({ message }, { status, headers }));
        await expect(result).rejects.toMatchObject({
          retryAfter: seconds === null ? null : new Date(now + seconds * 1000),
        });
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([403, 404])("returns no scopes when GitHub answers %i", async (status) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { result } = run(() => Response.json({ message: "Not Found" }, { status }));
      await expect(result).resolves.toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  it("rejects when GitHub answers 500", async () => {
    const { result } = run(() => Response.json({ message: "Server Error" }, { status: 500 }));
    await expect(result).rejects.toThrow("HTTP 500");
  });

  it.each<[string, JsonObject]>([
    ["invalid repository", { repository: "vercel/..", payload: { sha: SHA } }],
    ["invalid sha", { repository: "Vercel/Eve", payload: { sha: "not-a-sha" } }],
    ["missing fields", {}],
  ])("returns no scopes without calling GitHub for %s", async (_name, data) => {
    const { result, fetchMock } = run(undefined, data);
    await expect(result).resolves.toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
