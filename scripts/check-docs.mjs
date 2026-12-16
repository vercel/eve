#!/usr/bin/env node
/**
 * CI lint that validates the markdown roots the docs site renders, before the
 * site build consumes them.
 *
 * Two classes of failure are caught here so Vercel preview deploys don't have
 * to catch them:
 *
 *   1. Every site-page markdown file (anything under a configured root that
 *      is not explicitly excluded) must start with YAML frontmatter
 *      containing the fields required by that root. Missing fields crash
 *      fumadocs' schema validation at build time.
 *
 *   2. For roots whose ordering is driven by `meta.json` (i.e. /docs),
 *      every site-page markdown file must be reachable from the sidebar nav
 *      — either listed by slug in an ancestor `meta.json#pages` or covered
 *      by a `"..."` token in that array. Otherwise the page renders at its
 *      URL but never appears in the sidebar (easy to miss in review).
 *
 * Files intentionally not part of the site (the top-level engineer-facing
 * README.md in each root) are skipped via isExcluded().
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_DOCS_DIR = resolve(fileURLToPath(new URL("../docs", import.meta.url)));

// Only the top-level README.md and `_parts/` partials are excluded from
// frontmatter/sidebar checks. Directory landing pages should use `index.md` /
// `index.mdx` so their rendered URL matches their filesystem path.
const isPart = (relPath) => relPath.split("/").includes("_parts");
const isExcluded = (relPath) => relPath === "README.md" || isPart(relPath);

function walkMarkdown(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = `${dir}/${entry}`;
    const stat = statSync(full);
    if (stat.isDirectory()) {
      out.push(...walkMarkdown(full));
    } else if (entry.endsWith(".md") || entry.endsWith(".mdx")) {
      out.push(full);
    }
  }
  return out;
}

function parseFrontmatter(source) {
  const match = source.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return null;
  const data = {};
  let activeListKey = null;
  for (const line of match[1].split(/\r?\n/)) {
    const listItem = line.match(/^\s+-\s+(.*)$/);
    if (listItem && activeListKey) {
      if (!Array.isArray(data[activeListKey])) data[activeListKey] = [];
      data[activeListKey].push(listItem[1].trim().replace(/^["']|["']$/g, ""));
      continue;
    }
    const m = line.match(/^([\w-]+):\s*(.*)$/);
    if (!m) {
      activeListKey = null;
      continue;
    }
    const [, key, rawValue] = m;
    const trimmed = rawValue.trim();
    if (trimmed === "") {
      activeListKey = key;
      data[key] = [];
      continue;
    }
    activeListKey = null;
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      const inner = trimmed.slice(1, -1).trim();
      data[key] = inner
        ? inner.split(",").map((item) => item.trim().replace(/^["']|["']$/g, ""))
        : [];
      continue;
    }
    data[key] = trimmed.replace(/^["']|["']$/g, "");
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

// Collect every slug a meta.json references, plus whether that folder uses
// a `"..."` wildcard. Sibling files in a wildcard folder are auto-included.
function collectNavReferences(rootDir) {
  const result = { explicit: new Set(), wildcardFolders: new Set() };

  const visit = (dir) => {
    const meta = loadMetaJson(dir);
    const relDir = relative(rootDir, dir);
    if (meta && Array.isArray(meta.pages)) {
      for (const entry of meta.pages) {
        if (typeof entry !== "string") continue;
        if (entry === "..." || entry === "z...z") {
          result.wildcardFolders.add(relDir);
          continue;
        }
        if (entry === "---") continue;
        if (/^---.+---$/.test(entry)) continue; // labeled separator: ---Group name---
        if (entry.startsWith("[")) continue; // [Title](url) custom link
        const slug = entry.startsWith("!")
          ? entry.slice(1)
          : entry.startsWith("...")
            ? entry.slice(3)
            : entry;
        const key = relative(rootDir, resolve(dir, slug)).split("\\").join("/");
        result.explicit.add(key);
      }
    } else if (dir !== rootDir) {
      // A folder with no meta.json behaves like an implicit wildcard — every
      // sibling .md is auto-included by fumadocs.
      result.wildcardFolders.add(relDir);
    }
    for (const entry of readdirSync(dir)) {
      const full = `${dir}/${entry}`;
      if (statSync(full).isDirectory()) visit(full);
    }
  };

  visit(rootDir);
  return result;
}

function isCoveredByNav(relPath, nav) {
  // relPath looks like "foo.md", "human-in-the-loop.md",
  // "channels/index.mdx". We map to the slug form meta.json uses.
  const slug = relPath.replace(/\.mdx?$/, "");

  // Direct match: slug listed in an ancestor meta.json pages[].
  if (nav.explicit.has(slug)) return true;

  // Folder-indexes: fumadocs treats `channels/index.md` as the landing for
  // the `channels` folder; a `"channels"` entry in root meta.json covers it.
  if (slug.endsWith("/index")) {
    const folderSlug = slug.slice(0, -"/index".length);
    if (nav.explicit.has(folderSlug)) return true;
  }

  // A root-level file is covered by the root "..." wildcard.
  const lastSlash = slug.lastIndexOf("/");
  const folder = lastSlash === -1 ? "" : slug.slice(0, lastSlash);
  if (nav.wildcardFolders.has(folder)) return true;

  // A folder reference in an ancestor meta pulls in the whole folder.
  if (lastSlash !== -1 && nav.explicit.has(folder)) return true;

  return false;
}

function filesystemRoute(relPath) {
  const slug = relPath.replace(/\.mdx?$/, "").replace(/(^|\/)index$/, "");
  return `/${slug}`.replace(/\/+$/, "") || "/";
}

function renderedUrl(relPath, source) {
  const override = parseFrontmatter(source)?.url;
  const route = override || filesystemRoute(relPath);
  return `/docs${route === "/" ? "" : route}`.replace(/\/$/, "");
}

function resolveFilesystemDoc(rootDir, absSourcePath, target, isSite) {
  const basePath = isSite
    ? resolve(rootDir, target.slice("/docs/".length))
    : resolve(dirname(absSourcePath), target);
  const candidates = [
    basePath,
    `${basePath}.md`,
    `${basePath}.mdx`,
    `${basePath}/index.md`,
    `${basePath}/index.mdx`,
  ];
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    if (!statSync(candidate).isFile()) continue;
    const rel = relative(rootDir, candidate).split("\\").join("/");
    if (!rel.startsWith("..")) return rel;
  }
  return null;
}

function stripFencedCodeBlocks(source) {
  return source.replace(/^```[\s\S]*?^```/gm, "");
}

function extractInternalLinks(source) {
  const targets = [];
  const linkRe = /\]\((\s*[^)]+?)\s*\)/g;
  let m;
  while ((m = linkRe.exec(source)) !== null) {
    targets.push(m[1].trim());
  }
  const jsxHrefRe = /\bhref=["']([^"']+)["']/g;
  const proseOnly = stripFencedCodeBlocks(source);
  while ((m = jsxHrefRe.exec(proseOnly)) !== null) {
    targets.push(m[1].trim());
  }
  return targets;
}

export function validateDocs(rootDir = DEFAULT_DOCS_DIR, options = {}) {
  const { checkChannelHub = true, checkReadme = true } = options;
  const failures = [];
  let validatedCount = 0;

  const allFiles = walkMarkdown(rootDir);
  const nav = collectNavReferences(rootDir);

  for (const absPath of allFiles) {
    const relPath = relative(rootDir, absPath).split("\\").join("/");
    if (isExcluded(relPath)) continue;

    validatedCount += 1;
    const source = readFileSync(absPath, "utf8");
    const fm = parseFrontmatter(source);

    if (!fm) {
      failures.push({
        root: "docs",
        file: relPath,
        issue: "no frontmatter block (expected `---` ... `---` at top)",
      });
      continue;
    }
    for (const field of ["title", "description"]) {
      if (fm[field]) continue;
      failures.push({
        root: "docs",
        file: relPath,
        issue: `frontmatter missing \`${field}\``,
      });
    }
    if (fm.url) {
      const normalizedOverride = fm.url.replace(/\/+$/, "") || "/";
      const expectedRoute = filesystemRoute(relPath);
      if (normalizedOverride !== expectedRoute) {
        failures.push({
          root: "docs",
          file: relPath,
          issue: `frontmatter \`url: ${fm.url}\` diverges from filesystem path \`docs/${relPath}\` (expected \`${expectedRoute}\`); move the file or align its URL so bundled \`node_modules/eve/docs/\` links resolve on disk`,
        });
      }
    }
    if (!isCoveredByNav(relPath, nav)) {
      failures.push({
        root: "docs",
        file: relPath,
        issue:
          "not referenced in any meta.json#pages and not covered by a `...` wildcard — page would be orphaned from the sidebar",
      });
    }
  }

  // 3. Internal links resolve on both the docs site and the bundled filesystem.
  //    Every relative (./ ../) or site-absolute (/docs/) link in a doc page
  //    must resolve to a rendered doc URL AND to the exact same markdown file
  //    under docs/ so coding agents reading node_modules/eve/docs/ never hit
  //    dead paths.
  const urlToRelPath = new Map();
  const partParentUrl = new Map();
  for (const abs of allFiles) {
    const rel = relative(rootDir, abs).split("\\").join("/");
    if (isExcluded(rel)) continue;
    const source = readFileSync(abs, "utf8");
    const sourceUrl = renderedUrl(rel, source);
    urlToRelPath.set(sourceUrl, rel);
    for (const rawTarget of extractInternalLinks(source)) {
      const includeMatch = rawTarget.match(/^(\S+)\s+"eve:include"$/);
      if (!includeMatch) continue;
      const absInc = resolve(dirname(abs), includeMatch[1]);
      if (existsSync(absInc) && statSync(absInc).isFile()) {
        partParentUrl.set(relative(rootDir, absInc).split("\\").join("/"), sourceUrl);
      }
    }
  }

  for (const abs of allFiles) {
    const rel = relative(rootDir, abs).split("\\").join("/");
    if (rel === "README.md") continue;
    const partial = isPart(rel);
    const source = readFileSync(abs, "utf8");
    const sourceUrl = partial ? partParentUrl.get(rel) : renderedUrl(rel, source);
    if (partial && !sourceUrl) {
      failures.push({
        root: "docs",
        file: rel,
        issue: "orphaned _parts/ file is not referenced by any `eve:include` directive",
      });
      continue;
    }
    if (!partial) {
      const fm = parseFrontmatter(source);
      for (const field of ["related", "prerequisites"]) {
        const entries = fm?.[field];
        if (!Array.isArray(entries)) continue;
        for (const rawEntry of entries) {
          const normalized = rawEntry.replace(/\/$/, "");
          if (!normalized.startsWith("/docs/") || !urlToRelPath.has(normalized)) {
            failures.push({
              root: "docs",
              file: rel,
              issue: `frontmatter \`${field}\` entry \`${rawEntry}\` does not resolve to a rendered docs page`,
            });
          }
        }
      }
    }
    for (const rawTarget of extractInternalLinks(source)) {
      if (!rawTarget) continue;
      const includeMatch = rawTarget.match(/^(\S+)\s+"eve:include"$/);
      if (includeMatch) {
        const incPath = includeMatch[1];
        const absInc = resolve(dirname(abs), incPath);
        if (!existsSync(absInc) || !statSync(absInc).isFile()) {
          failures.push({
            root: "docs",
            file: rel,
            issue: `broken eve:include target → \`${incPath}\` (no such partial file)`,
          });
        }
        continue;
      }
      const unquoted = rawTarget.replace(/\s+"[^"]*"$/, "").trim();
      const isRel = unquoted.startsWith("./") || unquoted.startsWith("../");
      const isSite = unquoted.startsWith("/docs/") || unquoted === "/docs";
      if (!isRel && !isSite) continue;
      const target = unquoted.split("#")[0].split("?")[0];
      if (!target || target === "/docs") continue;

      if (partial && isRel) {
        failures.push({
          root: "docs",
          file: rel,
          issue: `relative link inside _parts/ → \`${rawTarget}\` breaks when read on disk; use a site-absolute \`/docs/...\` link instead`,
        });
        continue;
      }

      const resolvedUrl = new URL(target, `https://eve.dev${sourceUrl}`).pathname
        .replace(/\/$/, "")
        .replace(/\.mdx?$/, "");
      const siteRelPath = resolvedUrl === "/docs" ? null : (urlToRelPath.get(resolvedUrl) ?? null);
      const fsRelPath = resolveFilesystemDoc(rootDir, abs, target, isSite);

      if (resolvedUrl !== "/docs" && !siteRelPath) {
        failures.push({
          root: "docs",
          file: rel,
          issue: `broken internal link → \`${rawTarget}\` (resolves to \`${resolvedUrl}\`, no such page)`,
        });
        continue;
      }
      if (!fsRelPath) {
        failures.push({
          root: "docs",
          file: rel,
          issue: `broken filesystem link → \`${rawTarget}\` (resolves on site to \`${resolvedUrl}\`, but no matching file exists on disk relative to \`docs/${rel}\`; use a canonical \`/docs/...\` path or align the target file path)`,
        });
        continue;
      }
      if (siteRelPath && fsRelPath !== siteRelPath) {
        failures.push({
          root: "docs",
          file: rel,
          issue: `ambiguous internal link → \`${rawTarget}\` resolves to \`docs/${fsRelPath}\` on disk but \`${resolvedUrl}\` (\`docs/${siteRelPath}\`) on the docs site; use a canonical \`/docs/...\` link`,
        });
      }
    }
  }

  const visitMeta = (dir) => {
    const meta = loadMetaJson(dir);
    if (meta && Array.isArray(meta.pages)) {
      for (const entry of meta.pages) {
        if (typeof entry !== "string") continue;
        if (entry === "..." || entry === "z...z" || entry === "---") continue;
        if (/^---.+---$/.test(entry)) continue;
        if (entry.startsWith("[")) continue;

        const slug = entry.startsWith("!")
          ? entry.slice(1)
          : entry.startsWith("...")
            ? entry.slice(3)
            : entry;
        const candidates = [
          resolve(dir, slug),
          resolve(dir, `${slug}.md`),
          resolve(dir, `${slug}.mdx`),
        ];
        if (candidates.some((candidate) => existsSync(candidate))) continue;

        failures.push({
          root: "docs",
          file: `${relative(rootDir, dir) || "."}/meta.json`,
          issue: `meta.json#pages entry \`${entry}\` does not resolve to a page or navigation folder`,
        });
      }
    }

    for (const entry of readdirSync(dir)) {
      const full = resolve(dir, entry);
      if (statSync(full).isDirectory()) visitMeta(full);
    }
  };
  visitMeta(rootDir);

  if (checkReadme) {
    const readmePath = resolve(rootDir, "README.md");
    if (existsSync(readmePath)) {
      const source = readFileSync(readmePath, "utf8");
      const linkRe = /\]\((\s*[^)]+?)\s*\)/g;
      let match;
      while ((match = linkRe.exec(source)) !== null) {
        const target = match[1].trim().split("#")[0].split("?")[0];
        if (!target || target.startsWith("/") || /^[a-z]+:/i.test(target)) continue;
        if (existsSync(resolve(dirname(readmePath), target))) continue;

        failures.push({
          root: "docs",
          file: relative(rootDir, readmePath),
          issue: `broken repository link → \`${match[1].trim()}\``,
        });
      }
    }
  }

  if (checkChannelHub) {
    const hubPath = resolve(rootDir, "channels/index.mdx");
    if (existsSync(hubPath)) {
      const source = readFileSync(hubPath, "utf8");
      const linkedRoutes = new Set();
      const linkRe = /\]\((\s*[^)]+?)\s*\)/g;
      let match;

      while ((match = linkRe.exec(source)) !== null) {
        const target = match[1].trim().split("#")[0].split("?")[0];
        if (!target || (!target.startsWith("./") && !target.startsWith("/docs/"))) continue;
        linkedRoutes.add(new URL(target, "https://eve.dev/docs/channels").pathname);
      }

      const meta = loadMetaJson(resolve(rootDir, "channels"));
      for (const slug of meta?.pages ?? []) {
        if (typeof slug !== "string") continue;
        const expected = `/docs/channels/${slug}`;
        if (linkedRoutes.has(expected)) continue;

        failures.push({
          root: "docs",
          file: "channels/index.mdx",
          issue: `channel hub does not link to canonical child route \`${expected}\``,
        });
      }
    }
  }

  return { failures, validatedCount };
}

if (fileURLToPath(import.meta.url) === resolve(process.argv[1] ?? "")) {
  const { failures, validatedCount } = validateDocs();

  if (failures.length === 0) {
    process.stdout.write(
      `[docs:check] ok — ${validatedCount} file${validatedCount === 1 ? "" : "s"} validated.\n`,
    );
    process.exit(0);
  }

  process.stderr.write("[docs:check] FAIL\n\n");
  for (const { root, file, issue } of failures) {
    process.stderr.write(`  ${root}/${file}\n    → ${issue}\n\n`);
  }
  process.stderr.write(
    [
      "Every site-page markdown file under /docs must:",
      "  1. Start with frontmatter containing `title` and `description`.",
      "  2. Be reachable from the sidebar nav via an ancestor meta.json —",
      '     either listed by slug in `pages[]`, or covered by a `"..."`',
      "     wildcard entry.",
      "  3. Keep its filesystem path aligned with its rendered URL and use",
      "     internal links that resolve to the same page on both eve.dev and",
      "     bundled `node_modules/eve/docs/`.",
      "",
      "Files intentionally kept off the site (engineer-facing READMEs, etc.)",
      "should be excluded by updating isExcluded() in scripts/check-docs.mjs.",
      "",
    ].join("\n"),
  );
  process.exit(1);
}
