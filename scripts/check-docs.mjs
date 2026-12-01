#!/usr/bin/env node
/**
 * Validates the docs/ Markdown the docs site renders, before the site build
 * consumes it, so Vercel preview deploys don't have to catch:
 *
 *   1. pages without `title` and `description` frontmatter, which crash
 *      fumadocs' schema validation at build time;
 *   2. pages no ancestor `meta.json#pages` lists or covers with `"..."`, which
 *      render at their URL but never appear in the sidebar;
 *   3. `meta.json#pages` entries and internal links that resolve to no page.
 *
 * Only the top-level engineer-facing README.md is off the site; nested READMEs
 * are pages and carry a `url:` frontmatter override.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

import { docsMarkdownFiles, docsRoot, finishDocsCheck } from "./lib/maintenance.mjs";

const REQUIRED_FRONTMATTER = ["title", "description"];
const WILDCARD = Symbol("wildcard");

const isExcluded = (file) => file === "README.md";
const posix = (path) => path.split("\\").join("/");
const links = (source) =>
  [...source.matchAll(/\]\((\s*[^)]+?)\s*\)/g)].map((match) => match[1].trim());
const stripQueryAndHash = (target) => target.split("#")[0].split("?")[0];

function parseFrontmatter(source) {
  const match = source.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return null;
  const data = {};
  for (const line of match[1].split(/\r?\n/)) {
    const field = line.match(/^([\w-]+):\s*(.*)$/);
    if (field) data[field[1]] = field[2].trim().replace(/^["']|["']$/g, "");
  }
  return data;
}

function loadMetaJson(dir) {
  try {
    return JSON.parse(readFileSync(`${dir}/meta.json`, "utf8"));
  } catch {
    return null;
  }
}

/** The slug a `meta.json#pages` entry references, WILDCARD, or undefined for separators and links. */
function metaEntrySlug(entry) {
  if (typeof entry !== "string") return undefined;
  if (entry === "..." || entry === "z...z") return WILDCARD;
  if (entry === "---" || /^---.+---$/.test(entry) || entry.startsWith("[")) return undefined;
  if (entry.startsWith("!")) return entry.slice(1);
  return entry.startsWith("...") ? entry.slice(3) : entry;
}

/**
 * Walks every docs folder once, collecting the slugs `meta.json` files list
 * and the folders a wildcard (or a missing `meta.json`) fully includes.
 */
function readNavigation() {
  const nav = { explicit: new Set(), wildcardFolders: new Set(), unresolved: [] };
  const visit = (dir) => {
    const meta = loadMetaJson(dir);
    const relDir = relative(docsRoot, dir);
    if (meta && Array.isArray(meta.pages)) {
      for (const entry of meta.pages) {
        const slug = metaEntrySlug(entry);
        if (slug === undefined) continue;
        if (slug === WILDCARD) {
          nav.wildcardFolders.add(relDir);
          continue;
        }
        nav.explicit.add(posix(relative(docsRoot, resolve(dir, slug))));
        if ([slug, `${slug}.md`, `${slug}.mdx`].some((path) => existsSync(resolve(dir, path))))
          continue;
        nav.unresolved.push({
          file: `${relDir || "."}/meta.json`,
          issue: `meta.json#pages entry \`${entry}\` does not resolve to a page or navigation folder`,
        });
      }
    } else if (dir !== docsRoot) {
      nav.wildcardFolders.add(relDir);
    }
    for (const entry of readdirSync(dir)) {
      const full = resolve(dir, entry);
      if (statSync(full).isDirectory()) visit(full);
    }
  };
  visit(docsRoot);
  return nav;
}

function isCoveredByNav(file, nav) {
  const slug = file.replace(/\.mdx?$/, "");
  if (nav.explicit.has(slug)) return true;
  if (slug.endsWith("/index") && nav.explicit.has(slug.slice(0, -"/index".length))) return true;
  const lastSlash = slug.lastIndexOf("/");
  const folder = lastSlash === -1 ? "" : slug.slice(0, lastSlash);
  return nav.wildcardFolders.has(folder) || (lastSlash !== -1 && nav.explicit.has(folder));
}

function renderedUrl(file, source) {
  const slug = file.replace(/\.mdx?$/, "").replace(/(^|\/)index$/, "");
  const route = parseFrontmatter(source)?.url || `/${slug}`;
  return `/docs${route}`.replace(/\/$/, "");
}

const nav = readNavigation();
const pages = docsMarkdownFiles()
  .filter((file) => !isExcluded(file))
  .map((file) => ({ file, source: readFileSync(join(docsRoot, file), "utf8") }));
const failures = [];

for (const { file, source } of pages) {
  const frontmatter = parseFrontmatter(source);
  if (!frontmatter) {
    failures.push({ file, issue: "no frontmatter block (expected `---` ... `---` at top)" });
    continue;
  }
  for (const field of REQUIRED_FRONTMATTER) {
    if (!frontmatter[field]) failures.push({ file, issue: `frontmatter missing \`${field}\`` });
  }
  if (!isCoveredByNav(file, nav)) {
    failures.push({
      file,
      issue:
        "not referenced in any meta.json#pages and not covered by a `...` wildcard — page would be orphaned from the sidebar",
    });
  }
}

const renderedUrls = new Set(pages.map(({ file, source }) => renderedUrl(file, source)));
for (const { file, source } of pages) {
  const sourceUrl = renderedUrl(file, source);
  for (const link of links(source)) {
    const isRelative = link.startsWith("./") || link.startsWith("../");
    if (!isRelative && !link.startsWith("/docs/") && link !== "/docs") continue;
    const target = stripQueryAndHash(link);
    if (!target) continue;
    const resolvedUrl = new URL(target, `https://eve.dev${sourceUrl}`).pathname
      .replace(/\/$/, "")
      .replace(/\.mdx?$/, "");
    if (resolvedUrl === "/docs" || renderedUrls.has(resolvedUrl)) continue;
    failures.push({
      file,
      issue: `broken internal link → \`${link}\` (resolves to \`${resolvedUrl}\`, no such page)`,
    });
  }
}

failures.push(...nav.unresolved);

const readmePath = join(docsRoot, "README.md");
for (const link of links(readFileSync(readmePath, "utf8"))) {
  const target = stripQueryAndHash(link);
  if (!target || target.startsWith("/") || /^[a-z]+:/i.test(target)) continue;
  if (existsSync(resolve(dirname(readmePath), target))) continue;
  failures.push({ file: "README.md", issue: `broken repository link → \`${link}\`` });
}

const hubLinks = new Set(
  links(readFileSync(join(docsRoot, "channels/index.mdx"), "utf8"))
    .map(stripQueryAndHash)
    .filter((target) => target.startsWith("./") || target.startsWith("/docs/"))
    .map((target) => new URL(target, "https://eve.dev/docs/channels").pathname),
);
for (const slug of loadMetaJson(join(docsRoot, "channels"))?.pages ?? []) {
  if (typeof slug !== "string" || hubLinks.has(`/docs/channels/${slug}`)) continue;
  failures.push({
    file: "channels/index.mdx",
    issue: `channel hub does not link to canonical child route \`/docs/channels/${slug}\``,
  });
}

finishDocsCheck(
  "docs:check",
  failures,
  `${pages.length} file${pages.length === 1 ? "" : "s"} validated.`,
  [
    "Every site-page markdown file under /docs must:",
    "  1. Start with frontmatter containing `title` and `description`.",
    "  2. Be reachable from the sidebar nav via an ancestor meta.json —",
    '     either listed by slug in `pages[]`, or covered by a `"..."`',
    "     wildcard entry.",
    "",
    "Files intentionally kept off the site (engineer-facing READMEs, etc.)",
    "should be excluded by updating isExcluded() in scripts/check-docs.mjs.",
    "",
  ].join("\n"),
);
