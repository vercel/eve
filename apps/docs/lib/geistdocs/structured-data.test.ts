import { describe, expect, it } from "vitest";
import {
  benchmarksStructuredData,
  breadcrumbListNode,
  challengeStructuredData,
  docsArticleStructuredData,
  docsBreadcrumbs,
  enterpriseStructuredData,
  eventsStructuredData,
  integrationsCollectionStructuredData,
  integrationStructuredData,
  serializeJsonLd,
  webSiteStructuredData,
} from "./structured-data";

const origin = "http://localhost:3000";

const tree = {
  name: "Docs",
  children: [
    { type: "page", name: "Getting Started", url: "/docs/getting-started" },
    {
      type: "folder",
      name: "Channels",
      children: [
        { type: "page", name: "Overview", url: "/docs/channels/overview" },
        { type: "page", name: "Slack", url: "/docs/channels/slack" },
      ],
    },
    {
      type: "folder",
      name: "Sandbox",
      index: { type: "page", name: "Sandbox", url: "/docs/sandbox" },
      children: [{ type: "page", name: "Docker", url: "/docs/sandbox/docker" }],
    },
    {
      type: "folder",
      name: "Guides",
      children: [
        { type: "page", name: "Deployment", url: "/docs/guides/deployment" },
        {
          type: "folder",
          name: "Frontend",
          children: [{ type: "page", name: "Overview", url: "/docs/guides/frontend/overview" }],
        },
      ],
    },
  ],
};

describe("structured data", () => {
  it("escapes HTML start characters in serialized JSON-LD", () => {
    expect(serializeJsonLd({ name: "</script>" })).toBe('{"name":"\\u003c/script>"}');
  });

  it("links Home, Docs, and enclosing folders to their index or first page", () => {
    expect(docsBreadcrumbs({ pageUrl: "/docs/channels/slack", title: "Slack", tree })).toEqual([
      { name: "Home", pathname: "/" },
      { name: "Docs", pathname: "/docs/getting-started" },
      { name: "Channels", pathname: "/docs/channels/overview" },
      { name: "Slack", pathname: "/docs/channels/slack" },
    ]);
    expect(docsBreadcrumbs({ pageUrl: "/docs/sandbox/docker", title: "Docker", tree })).toEqual([
      { name: "Home", pathname: "/" },
      { name: "Docs", pathname: "/docs/getting-started" },
      { name: "Sandbox", pathname: "/docs/sandbox" },
      { name: "Docker", pathname: "/docs/sandbox/docker" },
    ]);
  });

  it("deduplicates adjacent entries on getting-started and folder landing pages", () => {
    expect(
      breadcrumbListNode(
        docsBreadcrumbs({ pageUrl: "/docs/getting-started", title: "Get started", tree }),
      )?.itemListElement,
    ).toEqual([
      { "@type": "ListItem", item: `${origin}/`, name: "Home", position: 1 },
      {
        "@type": "ListItem",
        item: `${origin}/docs/getting-started`,
        name: "Get started",
        position: 2,
      },
    ]);
    expect(
      breadcrumbListNode(docsBreadcrumbs({ pageUrl: "/docs/sandbox", title: "Sandbox", tree }))
        ?.itemListElement,
    ).toEqual([
      { "@type": "ListItem", item: `${origin}/`, name: "Home", position: 1 },
      { "@type": "ListItem", item: `${origin}/docs/getting-started`, name: "Docs", position: 2 },
      { "@type": "ListItem", item: `${origin}/docs/sandbox`, name: "Sandbox", position: 3 },
    ]);
  });

  it("keeps the page name when a nested folder links to the current page", () => {
    const entries = docsBreadcrumbs({
      pageUrl: "/docs/guides/frontend/overview",
      title: "Build a chat UI",
      tree,
    });
    expect(breadcrumbListNode(entries)?.itemListElement).toEqual([
      { "@type": "ListItem", item: `${origin}/`, name: "Home", position: 1 },
      { "@type": "ListItem", item: `${origin}/docs/getting-started`, name: "Docs", position: 2 },
      {
        "@type": "ListItem",
        item: `${origin}/docs/guides/deployment`,
        name: "Guides",
        position: 3,
      },
      {
        "@type": "ListItem",
        item: `${origin}/docs/guides/frontend/overview`,
        name: "Build a chat UI",
        position: 4,
      },
    ]);
  });

  it("describes a docs page as a TechArticle with author, dateModified, and breadcrumbs", () => {
    const modified = new Date("2026-08-01T12:00:00.000Z");
    const data = docsArticleStructuredData({
      breadcrumbs: docsBreadcrumbs({ pageUrl: "/docs/channels/slack", title: "Slack", tree }),
      dateModified: modified,
      description: "Mention your agent in Slack.",
      image: "https://example.com/og.jpg",
      lang: "en",
      pathname: "/docs/channels/slack",
      title: "Slack",
    });
    expect(data).toEqual({
      "@context": "https://schema.org",
      "@graph": [
        {
          "@type": "TechArticle",
          headline: "Slack",
          description: "Mention your agent in Slack.",
          dateModified: "2026-08-01T12:00:00.000Z",
          image: "https://example.com/og.jpg",
          inLanguage: "en",
          author: {
            "@type": "Organization",
            "@id": "https://vercel.com/#organization",
            name: "Vercel",
            url: "https://vercel.com",
          },
          isPartOf: {
            "@type": "WebSite",
            "@id": `${origin}/#website`,
            name: "eve",
            url: `${origin}/`,
          },
          mainEntityOfPage: {
            "@type": "WebPage",
            "@id": `${origin}/docs/channels/slack`,
          },
          publisher: {
            "@type": "Organization",
            "@id": "https://vercel.com/#organization",
            name: "Vercel",
            url: "https://vercel.com",
          },
          url: `${origin}/docs/channels/slack`,
        },
        {
          "@type": "BreadcrumbList",
          itemListElement: [
            { "@type": "ListItem", item: `${origin}/`, name: "Home", position: 1 },
            {
              "@type": "ListItem",
              item: `${origin}/docs/getting-started`,
              name: "Docs",
              position: 2,
            },
            {
              "@type": "ListItem",
              item: `${origin}/docs/channels/overview`,
              name: "Channels",
              position: 3,
            },
            {
              "@type": "ListItem",
              item: `${origin}/docs/channels/slack`,
              name: "Slack",
              position: 4,
            },
          ],
        },
      ],
    });
  });

  it("emits homepage Organization, WebSite, WebPage, and SoftwareApplication graph", () => {
    const data = webSiteStructuredData("Like Next.js for agents.");
    expect(data).toMatchObject({
      "@context": "https://schema.org",
      "@graph": [
        {
          "@type": "Organization",
          "@id": "https://vercel.com/#organization",
          name: "Vercel",
          url: "https://vercel.com",
        },
        {
          "@type": "WebSite",
          "@id": `${origin}/#website`,
          name: "eve",
          url: `${origin}/`,
          description: "Like Next.js for agents.",
          inLanguage: "en",
          publisher: { "@id": "https://vercel.com/#organization" },
        },
        {
          "@type": "WebPage",
          "@id": `${origin}/#webpage`,
          url: `${origin}/`,
          isPartOf: { "@id": `${origin}/#website` },
          about: { "@id": `${origin}/#software` },
          relatedLink: ["https://vercel.com/templates/eve"],
        },
        {
          "@type": "SoftwareApplication",
          "@id": `${origin}/#software`,
          name: "eve",
          applicationCategory: "DeveloperApplication",
          isAccessibleForFree: true,
          softwareHelp: {
            "@type": "CreativeWork",
            url: `${origin}/docs/getting-started`,
          },
        },
      ],
    });
  });

  it("emits structured data for integrations, benchmarks, challenge FAQs, and events", () => {
    expect(
      integrationStructuredData({
        description: "Connect Slack to eve.",
        image: `${origin}/integrations/slack/opengraph-image`,
        name: "Slack",
        pathname: "/integrations/slack",
      }),
    ).toMatchObject({
      "@context": "https://schema.org",
      "@graph": [
        {
          "@type": "SoftwareApplication",
          name: "Slack Integration for eve",
          description: "Connect Slack to eve.",
          url: `${origin}/integrations/slack`,
        },
        {
          "@type": "BreadcrumbList",
          itemListElement: [
            { "@type": "ListItem", item: `${origin}/`, name: "Home", position: 1 },
            {
              "@type": "ListItem",
              item: `${origin}/integrations`,
              name: "Integrations",
              position: 2,
            },
            {
              "@type": "ListItem",
              item: `${origin}/integrations/slack`,
              name: "Slack",
              position: 3,
            },
          ],
        },
      ],
    });

    expect(
      integrationsCollectionStructuredData({
        description: "Browse integrations.",
        items: [{ name: "Slack", pathname: "/integrations/slack" }],
      }),
    ).toMatchObject({
      "@context": "https://schema.org",
      "@graph": [
        {
          "@type": "CollectionPage",
          url: `${origin}/integrations`,
          mainEntity: {
            "@type": "ItemList",
            itemListElement: [
              {
                "@type": "ListItem",
                name: "Slack",
                position: 1,
                url: `${origin}/integrations/slack`,
              },
            ],
          },
        },
        { "@type": "BreadcrumbList" },
      ],
    });

    expect(
      benchmarksStructuredData({
        dateModified: "2026-08-01T00:00:00.000Z",
        description: "Compare harnesses.",
      }),
    ).toMatchObject({
      "@context": "https://schema.org",
      "@graph": [
        {
          "@type": "Dataset",
          name: "eve Benchmarks",
          dateModified: "2026-08-01T00:00:00.000Z",
          url: `${origin}/benchmarks`,
        },
        { "@type": "BreadcrumbList" },
      ],
    });

    expect(
      enterpriseStructuredData({
        description: "Build governed enterprise agents with eve.",
        faqs: [{ question: "Does eve lock us in?", answer: "No, eve is Apache-2.0." }],
      }),
    ).toMatchObject({
      "@context": "https://schema.org",
      "@graph": [
        {
          "@type": "WebPage",
          name: "eve for Enterprise",
          description: "Build governed enterprise agents with eve.",
          url: `${origin}/enterprise`,
        },
        {
          "@type": "FAQPage",
          mainEntity: [
            {
              "@type": "Question",
              name: "Does eve lock us in?",
              acceptedAnswer: { "@type": "Answer", text: "No, eve is Apache-2.0." },
            },
          ],
        },
        { "@type": "BreadcrumbList" },
      ],
    });

    expect(
      challengeStructuredData({
        faqs: [{ question: "What counts?", answer: "Any eve project." }],
        title: "eve Builder Challenge",
      }),
    ).toMatchObject({
      "@context": "https://schema.org",
      "@graph": [
        {
          "@type": "FAQPage",
          mainEntity: [
            {
              "@type": "Question",
              name: "What counts?",
              acceptedAnswer: { "@type": "Answer", text: "Any eve project." },
            },
          ],
        },
        { "@type": "BreadcrumbList" },
      ],
    });

    expect(
      eventsStructuredData([
        {
          locationName: "San Francisco",
          name: "eve eves – San Francisco",
          startDate: "2026-08-27T17:30:00-07:00",
          url: "https://luma.com/eveSF",
        },
      ]),
    ).toMatchObject({
      "@context": "https://schema.org",
      "@type": "ItemList",
      itemListElement: [
        {
          "@type": "ListItem",
          position: 1,
          item: {
            "@type": "Event",
            name: "eve eves – San Francisco",
            startDate: "2026-08-27T17:30:00-07:00",
            url: "https://luma.com/eveSF",
          },
        },
      ],
    });
  });
});
