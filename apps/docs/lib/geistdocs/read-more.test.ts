import type { Root } from "fumadocs-core/page-tree";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ReadMoreSection } from "@/components/geistdocs/read-more-section";
import { type ReadMoreCandidatePage, selectReadMorePages } from "./read-more";

const makePage = (
  url: string,
  data: Partial<ReadMoreCandidatePage["data"]> = {},
  locale = "en",
): ReadMoreCandidatePage => ({
  data: {
    description: `Description for ${url}`,
    title: data.title ?? url.split("/").at(-1),
    ...data,
  },
  locale,
  url,
});

const sampleTree: Root = {
  children: [
    { name: "Intro", type: "page", url: "/docs/intro" },
    { name: "Cards", type: "page", url: "/docs/cards" },
    { name: "Actions", type: "page", url: "/docs/actions" },
    { name: "Modals", type: "page", url: "/docs/modals" },
    { name: "Reference", type: "separator" },
    { name: "API", type: "page", url: "/docs/api" },
    { name: "Testing", type: "page", url: "/docs/testing" },
  ],
  name: "Docs",
};

describe("selectReadMorePages", () => {
  it("prioritizes related, prerequisites, section siblings, then page tree", () => {
    const pages = [
      makePage("/docs/intro", { title: "Intro" }),
      makePage("/docs/cards", { title: "Cards" }),
      makePage("/docs/actions", {
        prerequisites: ["/docs/cards"],
        related: ["/docs/modals"],
        title: "Actions",
      }),
      makePage("/docs/modals", { title: "Modals" }),
      makePage("/docs/api", { title: "API" }),
      makePage("/docs/testing", { title: "Testing" }),
    ];

    // Order: related (modals) -> prerequisites (cards) -> remaining sibling (intro) -> tree tier (api).
    const items = selectReadMorePages({
      page: pages[2],
      pages,
      tree: sampleTree,
    });

    expect(items.map((item) => item.url)).toEqual([
      "/docs/modals",
      "/docs/cards",
      "/docs/intro",
      "/docs/api",
    ]);
  });

  it("skips previous/next footer neighbors in automatic fallback while keeping curated ones", () => {
    const pages = [
      makePage("/docs/intro", { title: "Intro" }),
      makePage("/docs/cards", { title: "Cards" }),
      makePage("/docs/actions", {
        related: ["/docs/modals"],
        title: "Actions",
      }),
      makePage("/docs/modals", { title: "Modals" }),
      makePage("/docs/api", { title: "API" }),
      makePage("/docs/testing", { title: "Testing" }),
    ];

    // Modals (next) stays because it is curated; Cards (previous) is skipped from fallback.
    const items = selectReadMorePages({
      page: pages[2],
      pages,
      tree: sampleTree,
    });

    expect(items.map((item) => item.url)).toEqual([
      "/docs/modals",
      "/docs/intro",
      "/docs/api",
      "/docs/testing",
    ]);
  });

  it("splits sibling runs across folder boundaries and supports folder index pages", () => {
    const treeWithMidFolder: Root = {
      children: [
        { name: "Before", type: "page", url: "/docs/before" },
        {
          children: [
            { name: "Child A", type: "page", url: "/docs/folder/a" },
            { name: "Child B", type: "page", url: "/docs/folder/b" },
            { name: "Child C", type: "page", url: "/docs/folder/c" },
          ],
          index: { name: "Folder", type: "page", url: "/docs/folder" },
          name: "Folder",
          type: "folder",
        },
        { name: "After", type: "page", url: "/docs/after" },
      ],
      name: "Docs",
    };
    const pages = [
      makePage("/docs/before"),
      makePage("/docs/folder"),
      makePage("/docs/folder/a"),
      makePage("/docs/folder/b"),
      makePage("/docs/folder/c"),
      makePage("/docs/after"),
    ];

    // Folder index sees its own children first (skipping footer previous Before and footer next Child A).
    expect(
      selectReadMorePages({
        page: pages[1],
        pages,
        tree: treeWithMidFolder,
      }).map((item) => item.url),
    ).toEqual(["/docs/folder/b", "/docs/folder/c", "/docs/after"]);

    // Inside the folder, Child B skips prev (Child A) and next (Child C), prefers folder sibling (Folder) before outer tree.
    expect(
      selectReadMorePages({
        page: pages[3],
        pages,
        tree: treeWithMidFolder,
      }).map((item) => item.url),
    ).toEqual(["/docs/folder", "/docs/after", "/docs/before"]);
  });

  it("excludes internal, noindex, excludeFrom sitemap, external tree links, and current page", () => {
    const treeWithExternal: Root = {
      children: [
        { name: "Actions", type: "page", url: "/docs/actions" },
        { external: true, name: "External Match", type: "page", url: "/docs/external-match" },
        { name: "Next Page", type: "page", url: "/docs/next-page" },
        { name: "Hidden Internal", type: "page", url: "/docs/internal" },
        { name: "Hidden Noindex", type: "page", url: "/docs/noindex" },
        { name: "Hidden Sitemap", type: "page", url: "/docs/no-sitemap" },
        { name: "Visible A", type: "page", url: "/docs/visible-a" },
        { name: "Visible B", type: "page", url: "/docs/visible-b" },
      ],
      name: "Docs",
    };
    const pages = [
      makePage("/docs/actions", {
        related: ["/docs/actions", "/docs/internal", "/docs/noindex", "/docs/no-sitemap"],
      }),
      makePage("/docs/external-match"),
      makePage("/docs/next-page"),
      makePage("/docs/internal", { internal: true }),
      makePage("/docs/noindex", { noindex: true }),
      makePage("/docs/no-sitemap", { excludeFrom: ["sitemap"] }),
      makePage("/docs/visible-a"),
      makePage("/docs/visible-b"),
    ];

    // External Match is ignored in both runs and footer calculation, so Next Page is footer next and skipped.
    expect(
      selectReadMorePages({
        page: pages[0],
        pages,
        tree: treeWithExternal,
      }).map((item) => item.url),
    ).toEqual(["/docs/visible-a", "/docs/visible-b"]);
  });

  it("keeps fallback within the owning page-tree root in both outer and nested root:true tabs", () => {
    const tabbedTree: Root = {
      children: [
        { name: "Outer A", type: "page", url: "/docs/outer-a" },
        { name: "Outer B", type: "page", url: "/docs/outer-b" },
        { name: "Outer C", type: "page", url: "/docs/outer-c" },
        {
          children: [
            { name: "Guide A", type: "page", url: "/docs/guides/a" },
            { name: "Guide B", type: "page", url: "/docs/guides/b" },
            { name: "Ref", type: "separator" },
            { name: "Guide C", type: "page", url: "/docs/guides/c" },
          ],
          name: "Guides",
          root: true,
          type: "folder",
        },
        {
          children: [
            { name: "API A", type: "page", url: "/docs/api/a" },
            { name: "API B", type: "page", url: "/docs/api/b" },
          ],
          name: "API",
          root: true,
          type: "folder",
        },
      ],
      name: "Docs",
    };
    const pages = [
      makePage("/docs/outer-a"),
      makePage("/docs/outer-b"),
      makePage("/docs/outer-c"),
      makePage("/docs/guides/a"),
      makePage("/docs/guides/b"),
      makePage("/docs/guides/c"),
      makePage("/docs/api/a"),
      makePage("/docs/api/b"),
    ];

    // Outer A skips footer next (Outer B) and does not cross into nested root:true folders.
    expect(
      selectReadMorePages({
        page: pages[0],
        pages,
        tree: tabbedTree,
      }).map((item) => item.url),
    ).toEqual(["/docs/outer-c"]);

    // Guide A stays inside the Guides root (skipping footer next Guide B).
    expect(
      selectReadMorePages({
        page: pages[3],
        pages,
        tree: tabbedTree,
      }).map((item) => item.url),
    ).toEqual(["/docs/guides/c"]);
  });

  it("resolves unprefixed and trailing-slash related URLs for localized pages", () => {
    const cnTree: Root = {
      children: [
        { name: "Actions", type: "page", url: "/cn/docs/actions" },
        { name: "Modals", type: "page", url: "/cn/docs/modals" },
      ],
      name: "Docs",
    };
    const pages = [
      makePage("/cn/docs/actions", { related: ["/docs/modals/"], title: "Actions CN" }, "cn"),
      makePage("/cn/docs/modals", { title: "Modals CN" }, "cn"),
    ];

    expect(
      selectReadMorePages({
        page: pages[0],
        pages,
        tree: cnTree,
      }),
    ).toEqual([
      {
        description: "Description for /cn/docs/modals",
        title: "Modals CN",
        url: "/cn/docs/modals",
      },
    ]);
  });

  it("returns empty when a page is absent from the tree and has no curated links", () => {
    const pages = [
      makePage("/docs/experimental/preview", { title: "Preview" }),
      makePage("/docs/intro", { title: "Intro" }),
    ];

    expect(
      selectReadMorePages({
        page: pages[0],
        pages,
        tree: sampleTree,
      }),
    ).toEqual([]);
  });

  it("skips automatic fallback when the page ends with an authored closing h2 unless curated", () => {
    const pages = [
      makePage("/docs/intro", { title: "Intro" }),
      makePage("/docs/cards", { title: "Cards" }),
      makePage("/docs/actions", {
        title: "Actions",
        toc: [
          { depth: 2, title: "Overview" },
          { depth: 2, title: "What to read next" },
        ],
      }),
      makePage("/docs/modals", { title: "Modals" }),
      makePage("/docs/api", { title: "API" }),
    ];

    // Authored closing h2 suppresses automatic picks.
    expect(selectReadMorePages({ page: pages[2], pages, tree: sampleTree })).toEqual([]);

    // Non-final closing-like h2 (e.g. an earlier Reference section) does not suppress.
    const withEarlierReference = makePage("/docs/actions", {
      title: "Actions",
      toc: [
        { depth: 2, title: "Reference" },
        { depth: 2, title: "Troubleshooting" },
      ],
    });
    expect(
      selectReadMorePages({ page: withEarlierReference, pages, tree: sampleTree }).map(
        (item) => item.url,
      ),
    ).toEqual(["/docs/intro", "/docs/api"]);

    // Curated related frontmatter still renders even if a closing h2 is present.
    const withCurated = makePage("/docs/actions", {
      related: ["/docs/modals"],
      title: "Actions",
      toc: [{ depth: 2, title: "Continue to deployment" }],
    });
    expect(
      selectReadMorePages({ page: withCurated, pages, tree: sampleTree }).map((item) => item.url),
    ).toEqual(["/docs/modals", "/docs/intro", "/docs/api"]);
  });
});

describe("ReadMoreSection", () => {
  it("renders a semantic list of links and returns empty markup when given no pages", () => {
    const html = renderToStaticMarkup(
      createElement(ReadMoreSection, {
        pages: [
          {
            description: "Build interactive modals.",
            title: "Modals",
            url: "/docs/modals",
          },
        ],
      }),
    );

    expect(html).toContain("<ul");
    expect(html).toContain("<li");
    expect(html).toContain("Read more");
    expect(html).toContain('href="/docs/modals"');
    expect(html).toContain("Modals");
    expect(html).toContain("Build interactive modals.");
    expect(renderToStaticMarkup(createElement(ReadMoreSection, { pages: [] }))).toBe("");
  });
});
