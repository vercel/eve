import { afterAll, describe, expect, it } from "vitest";

import { uninstallTestFetch, withTestFetch } from "#testing/scoped-fetch.js";

afterAll(() => {
  uninstallTestFetch();
});

describe("withTestFetch", () => {
  it("isolates concurrent async fetch handlers without mutating global state between scopes", async () => {
    const [alpha, beta] = await Promise.all([
      withTestFetch(
        async (input) => {
          await new Promise((resolve) => setTimeout(resolve, 15));
          return new Response(`alpha:${String(input)}`, { status: 200 });
        },
        async () => (await fetch("https://example.test/a")).text(),
      ),
      withTestFetch(
        async (input) => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          return new Response(`beta:${String(input)}`, { status: 200 });
        },
        async () => (await fetch("https://example.test/b")).text(),
      ),
    ]);

    expect(alpha).toBe("alpha:https://example.test/a");
    expect(beta).toBe("beta:https://example.test/b");
  });

  it("supports nested overrides and restores outer handlers on exit", async () => {
    const seen = await withTestFetch(
      () => new Response("outer", { status: 200 }),
      async () => {
        const before = await (await fetch("https://example.test/1")).text();
        const inner = await withTestFetch(
          () => new Response("inner", { status: 201 }),
          async () => {
            const response = await fetch("https://example.test/2");
            return `${response.status}:${await response.text()}`;
          },
        );
        const after = await (await fetch("https://example.test/3")).text();
        return { after, before, inner };
      },
    );

    expect(seen).toEqual({ after: "outer", before: "outer", inner: "201:inner" });
  });
});
