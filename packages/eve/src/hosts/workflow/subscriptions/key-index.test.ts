import { expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
}));

vi.mock("#hosts/workflow/runtime/runtime.js", () => ({
  getWorld: async () => ({ hooks: { list: mocks.list } }),
}));

const { listSubscriptionKeyTokens } = await import("./key-index.js");
const { subscriptionHookToken, subscriptionKeyHookToken } =
  await import("#runtime/subscriptions/state.js");

const keyToken = (name: string) =>
  subscriptionKeyHookToken({ kind: "channel", name }, "owner/repo#1");

it("lists the token of every subscription key hook across pages, and skips the other hooks", async () => {
  mocks.list
    .mockResolvedValueOnce({
      data: [{ token: keyToken("github") }, { token: subscriptionHookToken("binding-1") }],
      hasMore: true,
      cursor: "page-2",
    })
    .mockResolvedValueOnce({ data: [{ token: keyToken("slack") }], hasMore: false, cursor: null });

  const tokens: string[] = [];
  for await (const token of listSubscriptionKeyTokens()) tokens.push(token);

  expect(tokens).toEqual([keyToken("github"), keyToken("slack")]);
  expect(mocks.list).toHaveBeenNthCalledWith(1, {
    pagination: { cursor: undefined, limit: 100 },
    resolveData: "none",
  });
  expect(mocks.list).toHaveBeenNthCalledWith(2, {
    pagination: { cursor: "page-2", limit: 100 },
    resolveData: "none",
  });
});

it("passes the requested sort order to every page", async () => {
  mocks.list.mockResolvedValue({ data: [], hasMore: false, cursor: null });

  for await (const _token of listSubscriptionKeyTokens({ sortOrder: "desc" })) {
    // The page is empty.
  }

  expect(mocks.list).toHaveBeenLastCalledWith({
    pagination: { cursor: undefined, limit: 100, sortOrder: "desc" },
    resolveData: "none",
  });
});
