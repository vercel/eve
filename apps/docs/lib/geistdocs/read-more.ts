import { localizeHref } from "@vercel/geistdocs/localize-href";
import {
  type GeistdocsPageVisibilityData,
  isPageVisibleForSurface,
} from "@vercel/geistdocs/page-visibility";
import {
  type Folder,
  flattenTree,
  getPageTreeRoots,
  type Item,
  type Node,
  type Root,
} from "fumadocs-core/page-tree";
import { defaultLanguage } from "./languages";

export interface ReadMoreTocItem {
  depth: number;
  title: unknown;
}

export interface ReadMoreCandidatePage {
  data: {
    description?: string;
    prerequisites?: string[];
    related?: string[];
    title?: string;
    toc?: readonly ReadMoreTocItem[];
  } & GeistdocsPageVisibilityData;
  locale?: string;
  url: string;
}

export interface ReadMoreItem {
  description?: string;
  title: string;
  url: string;
}

export interface SelectReadMorePagesOptions {
  page: ReadMoreCandidatePage;
  pages: readonly ReadMoreCandidatePage[];
  tree: Root;
}

const READ_MORE_COUNT = 4;
const TRAILING_SLASH_PATTERN = /\/$/;
const AUTHORED_CLOSING_HEADING_PATTERN =
  /^(?:what to read next|related(?: guides)?|next steps|continue\b.*|reference)$/i;

const normalizeUrl = (url: string): string =>
  url.length > 1 ? url.replace(TRAILING_SLASH_PATTERN, "") : url;

const tocTitleText = (node: unknown): string => {
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(tocTitleText).join("");
  }
  if (node && typeof node === "object" && "props" in node) {
    return tocTitleText((node as { props?: { children?: unknown } }).props?.children);
  }
  return "";
};

const hasAuthoredClosingSection = (toc: readonly ReadMoreTocItem[] | undefined): boolean => {
  if (!toc || toc.length === 0) {
    return false;
  }
  for (let i = toc.length - 1; i >= 0; i -= 1) {
    if (toc[i].depth === 2) {
      return AUTHORED_CLOSING_HEADING_PATTERN.test(tocTitleText(toc[i].title).trim());
    }
  }
  return false;
};

const collectReadMoreRuns = (root: Root | Folder): string[][] => {
  const runs: string[][] = [];
  const walk = (children: Node[], indexItem?: Item) => {
    let current: string[] = indexItem && !indexItem.external ? [normalizeUrl(indexItem.url)] : [];
    const closeRun = () => {
      if (current.length > 0) {
        runs.push(current);
      }
      current = [];
    };
    for (const node of children) {
      if (node.type === "page") {
        if (!node.external) {
          current.push(normalizeUrl(node.url));
        }
      } else if (node.type === "separator") {
        closeRun();
      } else {
        closeRun();
        if (!node.root) {
          walk(node.children, node.index);
        }
      }
    }
    closeRun();
  };
  walk(root.children, "type" in root ? root.index : undefined);
  return runs;
};

const flattenOwnedPageUrls = (root: Root | Folder): string[] => {
  const urls: string[] = [];
  const walk = (children: Node[], indexItem?: Item) => {
    if (indexItem && !indexItem.external) {
      urls.push(normalizeUrl(indexItem.url));
    }
    for (const node of children) {
      if (node.type === "page") {
        if (!node.external) {
          urls.push(normalizeUrl(node.url));
        }
      } else if (node.type === "folder" && !node.root) {
        walk(node.children, node.index);
      }
    }
  };
  walk(root.children, "type" in root ? root.index : undefined);
  return urls;
};

const rotateAfter = (urls: string[], currentUrl: string): string[] => {
  const index = urls.indexOf(currentUrl);
  if (index === -1) {
    return urls;
  }
  return [...urls.slice(index + 1), ...urls.slice(0, index)];
};

const isEligibleCandidate = (page: ReadMoreCandidatePage): boolean =>
  isPageVisibleForSurface(page, "sitemap");

const getAllRoots = (tree: Root): (Root | Folder)[] => {
  const roots: (Root | Folder)[] = getPageTreeRoots(tree);
  if (tree.fallback) {
    roots.push(tree.fallback);
  }
  return roots;
};

const findOwnedRoot = (
  tree: Root,
  currentUrl: string,
): { ownedUrls: string[]; root: Root | Folder } | undefined => {
  for (const root of getAllRoots(tree)) {
    const ownedUrls = flattenOwnedPageUrls(root);
    if (ownedUrls.includes(currentUrl)) {
      return { ownedUrls, root };
    }
  }
  return undefined;
};

// Matches `@vercel/geistdocs`'s `getPageFooterItems` traversal order and exact URL match.
const getPageFooterNeighborUrls = (tree: Root, pageUrl: string): string[] => {
  for (const root of getAllRoots(tree)) {
    const items = flattenTree(root.children).filter((item) => !item.external);
    const index = items.findIndex((item) => item.url === pageUrl);
    if (index !== -1) {
      const neighbors: string[] = [];
      if (items[index - 1]) {
        neighbors.push(normalizeUrl(items[index - 1].url));
      }
      if (items[index + 1]) {
        neighbors.push(normalizeUrl(items[index + 1].url));
      }
      return neighbors;
    }
  }
  return [];
};

const resolveCuratedUrl = ({
  knownUrls,
  lang,
  url,
}: {
  knownUrls: Set<string>;
  lang?: string;
  url: string;
}): string | undefined => {
  const normalized = normalizeUrl(url);
  if (knownUrls.has(normalized)) {
    return normalized;
  }
  if (lang && lang !== defaultLanguage) {
    const localized = normalizeUrl(localizeHref(normalized, lang, defaultLanguage));
    if (knownUrls.has(localized)) {
      return localized;
    }
  }
  return undefined;
};

/**
 * Picks up to 4 pages for a docs page's "Read more" section in priority order:
 * `related` frontmatter, then `prerequisites`, then section siblings
 * (same `meta.json` run), then the rest of the current page-tree root.
 * Automatic fallback skips the pages already linked by Previous/Next.
 */
export const selectReadMorePages = ({
  page,
  pages,
  tree,
}: SelectReadMorePagesOptions): ReadMoreItem[] => {
  const knownUrls = new Set<string>();
  const byUrl = new Map<string, ReadMoreCandidatePage>();
  for (const candidate of pages) {
    const normalized = normalizeUrl(candidate.url);
    knownUrls.add(normalized);
    if (isEligibleCandidate(candidate)) {
      byUrl.set(normalized, candidate);
    }
  }

  const currentUrl = normalizeUrl(page.url);
  const selected: ReadMoreItem[] = [];
  const seen = new Set<string>([currentUrl]);

  const add = (url: string) => {
    const normalized = normalizeUrl(url);
    const candidate = byUrl.get(normalized);
    if (!candidate || seen.has(normalized) || selected.length >= READ_MORE_COUNT) {
      return;
    }
    seen.add(normalized);
    selected.push({
      description: candidate.data.description,
      title: candidate.data.title ?? candidate.url,
      url: candidate.url,
    });
  };

  const curated = [...(page.data.related ?? []), ...(page.data.prerequisites ?? [])];
  if (curated.length === 0 && hasAuthoredClosingSection(page.data.toc)) {
    return [];
  }

  for (const rawUrl of curated) {
    const resolved = resolveCuratedUrl({
      knownUrls,
      lang: page.locale,
      url: rawUrl,
    });
    if (resolved) {
      add(resolved);
    } else if (process.env.NODE_ENV === "development") {
      console.warn(`read-more: ${page.url} references unknown page ${rawUrl}`);
    }
  }

  if (selected.length < READ_MORE_COUNT) {
    const owned = findOwnedRoot(tree, currentUrl);
    if (owned) {
      for (const neighborUrl of getPageFooterNeighborUrls(tree, page.url)) {
        seen.add(neighborUrl);
      }

      const siblings =
        collectReadMoreRuns(owned.root).find((run) => run.includes(currentUrl)) ?? [];
      for (const url of rotateAfter(siblings, currentUrl)) {
        add(url);
      }

      for (const url of rotateAfter(owned.ownedUrls, currentUrl)) {
        add(url);
      }
    }
  }

  return selected;
};
