import { templateGalleryUrl } from "../templates/links";
import { defaultLanguage } from "./languages";
import { siteName } from "./metadata-title";
import { getSiteOrigin } from "./url";

type JsonLdNode = Record<string, unknown>;

export interface BreadcrumbEntry {
  name: string;
  /** Site-relative pathname. */
  pathname: string;
}

/** Serializes JSON-LD for an inline script, escaping `<` so content cannot close the tag. */
export const serializeJsonLd = (data: JsonLdNode): string =>
  JSON.stringify(data).replace(/</g, "\\u003c");

const absoluteUrl = (pathname: string): string => new URL(pathname, getSiteOrigin()).toString();

const publisherId = "https://vercel.com/#organization";
const webSiteId = (): string => absoluteUrl("/#website");

const publisherReference = (): JsonLdNode => ({ "@id": publisherId });

const publisher = (): JsonLdNode => ({
  "@type": "Organization",
  "@id": publisherId,
  name: "Vercel",
  url: "https://vercel.com",
});

const webSiteReference = (): JsonLdNode => ({
  "@type": "WebSite",
  "@id": webSiteId(),
  name: siteName,
  url: absoluteUrl("/"),
});

const validIsoDate = (value: Date | string | null | undefined): string | undefined => {
  if (!value) return;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
};

/** Site identity for search engines, rendered once on the homepage. */
export const webSiteStructuredData = (description: string): JsonLdNode => ({
  "@context": "https://schema.org",
  "@graph": [
    {
      ...publisher(),
      sameAs: ["https://github.com/vercel/eve", "https://x.com/eve"],
    },
    {
      ...webSiteReference(),
      description,
      inLanguage: defaultLanguage,
      publisher: publisherReference(),
    },
    {
      "@type": "WebPage",
      "@id": absoluteUrl("/#webpage"),
      url: absoluteUrl("/"),
      name: siteName,
      description,
      inLanguage: defaultLanguage,
      isPartOf: { "@id": webSiteId() },
      about: { "@id": absoluteUrl("/#software") },
      relatedLink: [templateGalleryUrl],
    },
    {
      "@type": "SoftwareApplication",
      "@id": absoluteUrl("/#software"),
      name: siteName,
      description,
      url: absoluteUrl("/"),
      applicationCategory: "DeveloperApplication",
      operatingSystem: "Node.js",
      license: "https://www.apache.org/licenses/LICENSE-2.0",
      isAccessibleForFree: true,
      offers: {
        "@type": "Offer",
        price: "0",
        priceCurrency: "USD",
      },
      softwareHelp: {
        "@type": "CreativeWork",
        url: absoluteUrl("/docs/getting-started"),
      },
      author: publisherReference(),
      publisher: publisherReference(),
      sameAs: "https://github.com/vercel/eve",
    },
  ],
});

/** Returns a BreadcrumbList, or undefined when there is no trail beyond the page itself. */
export const breadcrumbListNode = (entries: BreadcrumbEntry[]): JsonLdNode | undefined => {
  // When a folder links to the current page, keep the page's own name.
  const unique = entries.filter((entry, index) => entry.pathname !== entries[index + 1]?.pathname);
  if (unique.length < 2) return;
  return {
    "@type": "BreadcrumbList",
    itemListElement: unique.map((entry, index) => ({
      "@type": "ListItem",
      item: absoluteUrl(entry.pathname),
      name: entry.name,
      position: index + 1,
    })),
  };
};

interface DocsArticleOptions {
  breadcrumbs: BreadcrumbEntry[];
  dateModified?: Date;
  description?: string;
  image: string;
  lang: string;
  pathname: string;
  title: string;
}

export const docsArticleStructuredData = ({
  breadcrumbs,
  dateModified,
  description,
  image,
  lang,
  pathname,
  title,
}: DocsArticleOptions): JsonLdNode => {
  const url = absoluteUrl(pathname);
  const modified = validIsoDate(dateModified);
  const graph: JsonLdNode[] = [
    {
      "@type": "TechArticle",
      headline: title,
      // JSON serialization drops undefined optional fields.
      description,
      dateModified: modified,
      image,
      inLanguage: lang,
      author: publisher(),
      isPartOf: webSiteReference(),
      mainEntityOfPage: { "@type": "WebPage", "@id": url },
      publisher: publisher(),
      url,
    },
  ];
  const breadcrumbList = breadcrumbListNode(breadcrumbs);
  if (breadcrumbList) graph.push(breadcrumbList);
  return { "@context": "https://schema.org", "@graph": graph };
};

export const integrationStructuredData = ({
  description,
  image,
  name,
  pathname,
}: {
  description?: string;
  image?: string;
  name: string;
  pathname: string;
}): JsonLdNode => {
  const url = absoluteUrl(pathname);
  const graph: JsonLdNode[] = [
    {
      "@type": "SoftwareApplication",
      name: `${name} Integration for eve`,
      description,
      image,
      url,
      applicationCategory: "DeveloperApplication",
      isPartOf: webSiteReference(),
      publisher: publisher(),
    },
  ];
  const breadcrumbList = breadcrumbListNode([
    { name: "Home", pathname: "/" },
    { name: "Integrations", pathname: "/integrations" },
    { name, pathname },
  ]);
  if (breadcrumbList) graph.push(breadcrumbList);
  return { "@context": "https://schema.org", "@graph": graph };
};

export const integrationsCollectionStructuredData = ({
  description,
  items,
}: {
  description: string;
  items: ReadonlyArray<{ name: string; pathname: string }>;
}): JsonLdNode => {
  const url = absoluteUrl("/integrations");
  const graph: JsonLdNode[] = [
    {
      "@type": "CollectionPage",
      name: "Integrations",
      description,
      url,
      isPartOf: webSiteReference(),
      mainEntity: {
        "@type": "ItemList",
        itemListElement: items.map((item, index) => ({
          "@type": "ListItem",
          name: item.name,
          position: index + 1,
          url: absoluteUrl(item.pathname),
        })),
      },
    },
  ];
  const breadcrumbList = breadcrumbListNode([
    { name: "Home", pathname: "/" },
    { name: "Integrations", pathname: "/integrations" },
  ]);
  if (breadcrumbList) graph.push(breadcrumbList);
  return { "@context": "https://schema.org", "@graph": graph };
};

export const benchmarksStructuredData = ({
  dateModified,
  description,
}: {
  dateModified?: Date | string | null;
  description: string;
}): JsonLdNode => {
  const url = absoluteUrl("/benchmarks");
  const graph: JsonLdNode[] = [
    {
      "@type": "Dataset",
      name: "eve Benchmarks",
      description,
      url,
      dateModified: validIsoDate(dateModified),
      creator: publisher(),
      isPartOf: webSiteReference(),
    },
  ];
  const breadcrumbList = breadcrumbListNode([
    { name: "Home", pathname: "/" },
    { name: "Benchmarks", pathname: "/benchmarks" },
  ]);
  if (breadcrumbList) graph.push(breadcrumbList);
  return { "@context": "https://schema.org", "@graph": graph };
};

export const enterpriseStructuredData = ({
  description,
  faqs,
}: {
  description: string;
  faqs: ReadonlyArray<{ answer: string; question: string }>;
}): JsonLdNode => {
  const url = absoluteUrl("/enterprise");
  const graph: JsonLdNode[] = [
    {
      "@type": "WebPage",
      "@id": `${url}#webpage`,
      url,
      name: "eve for Enterprise",
      description,
      inLanguage: defaultLanguage,
      isPartOf: webSiteReference(),
      about: { "@id": absoluteUrl("/#software") },
      publisher: publisher(),
    },
    {
      "@type": "FAQPage",
      mainEntity: faqs.map(({ question, answer }) => ({
        "@type": "Question",
        name: question,
        acceptedAnswer: {
          "@type": "Answer",
          text: answer,
        },
      })),
    },
  ];
  const breadcrumbList = breadcrumbListNode([
    { name: "Home", pathname: "/" },
    { name: "Enterprise", pathname: "/enterprise" },
  ]);
  if (breadcrumbList) graph.push(breadcrumbList);
  return { "@context": "https://schema.org", "@graph": graph };
};

export const challengeStructuredData = ({
  faqs,
  title,
}: {
  faqs: ReadonlyArray<{ answer: string; question: string }>;
  title: string;
}): JsonLdNode => {
  const graph: JsonLdNode[] = [
    {
      "@type": "FAQPage",
      mainEntity: faqs.map(({ question, answer }) => ({
        "@type": "Question",
        name: question,
        acceptedAnswer: {
          "@type": "Answer",
          text: answer,
        },
      })),
    },
  ];
  const breadcrumbList = breadcrumbListNode([
    { name: "Home", pathname: "/" },
    { name: title, pathname: "/challenge" },
  ]);
  if (breadcrumbList) graph.push(breadcrumbList);
  return { "@context": "https://schema.org", "@graph": graph };
};

export const eventsStructuredData = (
  events: ReadonlyArray<{
    locationName: string;
    name: string;
    startDate: string;
    url: string;
  }>,
): JsonLdNode => ({
  "@context": "https://schema.org",
  "@type": "ItemList",
  itemListElement: events.map((event, index) => ({
    "@type": "ListItem",
    position: index + 1,
    item: {
      "@type": "Event",
      name: event.name,
      startDate: event.startDate,
      eventAttendanceMode: "https://schema.org/OfflineEventAttendanceMode",
      eventStatus: "https://schema.org/EventScheduled",
      location: {
        "@type": "Place",
        name: event.locationName,
      },
      organizer: publisher(),
      url: event.url,
    },
  })),
});

// Geistdocs owns the page-tree version, which can differ from the docs app's Fumadocs version.
interface TreeNode {
  children?: TreeNode[];
  index?: TreeNode;
  name?: unknown;
  type?: string;
  url?: string;
}

const firstPageUrl = (node: TreeNode): string | undefined => {
  if (node.index?.url) return node.index.url;
  for (const child of node.children ?? []) {
    if (child.type === "page" && child.url) return child.url;
    if (child.type === "folder") {
      const url = firstPageUrl(child);
      if (url) return url;
    }
  }
};

const findFolderTrail = (node: TreeNode, url: string): TreeNode[] | undefined => {
  for (const child of node.children ?? []) {
    if (child.type === "page" && child.url === url) return [];
    if (child.type !== "folder") continue;
    if (child.index?.url === url) return [child];
    const trail = findFolderTrail(child, url);
    if (trail) return [child, ...trail];
  }
};

/**
 * Builds the docs breadcrumb trail from the sidebar tree: each enclosing folder,
 * linked to its index or first page, followed by the page itself.
 */
export const docsBreadcrumbs = ({
  pageUrl,
  title,
  tree,
}: {
  pageUrl: string;
  title: string;
  tree: TreeNode;
}): BreadcrumbEntry[] => {
  const folders = findFolderTrail(tree, pageUrl) ?? [];
  const entries = folders.flatMap((folder) => {
    const pathname = firstPageUrl(folder);
    return typeof folder.name === "string" && pathname ? [{ name: folder.name, pathname }] : [];
  });
  return [
    { name: "Home", pathname: "/" },
    { name: "Docs", pathname: "/docs/getting-started" },
    ...entries,
    { name: title, pathname: pageUrl },
  ];
};
