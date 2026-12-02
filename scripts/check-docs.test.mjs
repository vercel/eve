import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { validateDocs } from "./check-docs.mjs";

function withFixture(files, fn) {
  const dir = mkdtempSync(join(tmpdir(), "eve-check-docs-"));
  try {
    for (const [relPath, content] of Object.entries(files)) {
      const full = join(dir, relPath);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
    }
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const page = (title, body, extraFrontmatter = "") =>
  `---\ntitle: "${title}"\ndescription: "${title} description"\n${extraFrontmatter}---\n\n${body}\n`;

test("passes when site-absolute and relative links resolve identically on site and disk", () => {
  withFixture(
    {
      "meta.json": JSON.stringify({ pages: ["getting-started", "tools", "subagents"] }),
      "getting-started.mdx": page(
        "Getting Started",
        "See [Tools](./tools) and [Tasks](/docs/tools/tasks).",
      ),
      "tools/index.mdx": page(
        "Tools",
        "See [Tasks](/docs/tools/tasks) and [Subagents](/docs/subagents).",
      ),
      "tools/tasks.md": page("Tasks", "Back to [Getting Started](../getting-started)."),
      "subagents/index.mdx": page("Subagents", 'Read <a href="/docs/tools/tasks">Tasks</a>.'),
    },
    (dir) => {
      const { failures, validatedCount } = validateDocs(dir, {
        checkChannelHub: false,
        checkReadme: false,
      });
      assert.equal(validatedCount, 4);
      assert.deepEqual(failures, []);
    },
  );
});

test("rejects frontmatter url overrides that diverge from the filesystem path", () => {
  withFixture(
    {
      "meta.json": JSON.stringify({ pages: ["tools", "getting-started"] }),
      "getting-started.mdx": page("Getting Started", "See [HITL](/docs/human-in-the-loop)."),
      "tools/human-in-the-loop.md": page("HITL", "Content.", "url: /human-in-the-loop\n"),
    },
    (dir) => {
      const { failures } = validateDocs(dir, { checkChannelHub: false, checkReadme: false });
      assert.ok(
        failures.some(
          (f) =>
            f.file === "tools/human-in-the-loop.md" &&
            f.issue.includes("diverges from filesystem path"),
        ),
      );
      assert.ok(
        failures.some(
          (f) => f.file === "getting-started.mdx" && f.issue.includes("broken filesystem link"),
        ),
      );
    },
  );
});

test("rejects relative links on index pages that fail filesystem resolution", () => {
  withFixture(
    {
      "meta.json": JSON.stringify({ pages: ["subagents", "skills"] }),
      "skills.mdx": page("Skills", "Skill docs."),
      "subagents/index.mdx": page("Subagents", "Use a [skill](./skills) instead."),
    },
    (dir) => {
      const { failures } = validateDocs(dir, { checkChannelHub: false, checkReadme: false });
      assert.ok(
        failures.some(
          (f) =>
            f.file === "subagents/index.mdx" &&
            f.issue.includes("broken filesystem link") &&
            f.issue.includes("./skills"),
        ),
      );
    },
  );
});

test("rejects ambiguous relative links that resolve to different pages on disk vs site", () => {
  withFixture(
    {
      "meta.json": JSON.stringify({ pages: ["tools", "other"] }),
      "other.md": page("Other", "Root other."),
      "tools/index.mdx": page("Tools", "See [Other](./other)."),
      "tools/other.md": page("Tools Other", "Nested other."),
    },
    (dir) => {
      const { failures } = validateDocs(dir, { checkChannelHub: false, checkReadme: false });
      assert.ok(
        failures.some(
          (f) =>
            f.file === "tools/index.mdx" &&
            f.issue.includes("ambiguous internal link") &&
            f.issue.includes("./other"),
        ),
      );
    },
  );
});

test("rejects broken JSX href links outside fenced code blocks", () => {
  withFixture(
    {
      "meta.json": JSON.stringify({ pages: ["use-cases"] }),
      "use-cases.mdx": page(
        "Use Cases",
        '```tsx\n<a href="/docs/does-not-exist-in-code">ignored</a>\n```\n\n<a href="/docs/missing-page">broken</a>',
      ),
    },
    (dir) => {
      const { failures } = validateDocs(dir, { checkChannelHub: false, checkReadme: false });
      assert.equal(failures.length, 1);
      assert.equal(failures[0].file, "use-cases.mdx");
      assert.match(failures[0].issue, /\/docs\/missing-page/);
    },
  );
});
